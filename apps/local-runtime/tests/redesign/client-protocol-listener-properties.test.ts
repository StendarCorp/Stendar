import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { Server } from 'node:tls';
import { Socket } from 'node:net';
import { Schema } from 'effect';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CeremonyMethodSchema } from '@stendar/client-protocol';
import { propertyRunParameters } from '../../../../control/tests/support/property-runs.js';
import type { ClientProtocolListenerOptions } from '../../src/adapters/client-protocol-listener.js';
import { createFixtureProtocolDispatcher } from '../fixtures/redesign/client-protocol-fixture.js';
import {
  localIpcHost,
  startTlsLocalIpcTestListener,
  type TlsLocalIpcTestListener,
} from '../fixtures/redesign/tls-local-ipc-listener.js';

const requestTimeoutMs = 150;
const handlerDeadlineMs = 400;
const closeBoundMs = handlerDeadlineMs + 2 * requestTimeoutMs;
const schedulingAllowanceMs = 500;
const largeAnswerBytes = 63_000;
const tailBodyBytes = 96;
const backlogRequests = 40;
const propertyTimeoutMs = 120_000;
const closingAnswerStatuses: readonly number[] = [408, 503];

const HandlerDelaySchema = Schema.Literals(['fast', 'slow', 'over-deadline']);
type HandlerDelay = typeof HandlerDelaySchema.Type;

const handlerDelayMs: Record<HandlerDelay, number> = {
  fast: 5,
  slow: requestTimeoutMs + 60,
  'over-deadline': handlerDeadlineMs + 150,
};

const CeremonyPayloadSchema = Schema.Struct({
  id: Schema.String,
  delay: HandlerDelaySchema,
  large: Schema.Boolean,
});
type CeremonyPayload = typeof CeremonyPayloadSchema.Type;

type StalledPart = 'headers' | 'body';
type StallFollowUp = 'stays-stalled' | 'trickles' | 'completes-while-closing';
type Reader = 'reads' | 'never-reads' | 'hangs-up-on-first-byte';

interface ScenarioRequest {
  readonly delay: HandlerDelay;
  readonly large: boolean;
}

interface Scenario {
  readonly backlog: boolean;
  readonly requests: readonly ScenarioRequest[];
  readonly stall:
    | { readonly kind: 'none' }
    | { readonly kind: 'stall'; readonly part: StalledPart; readonly followUp: StallFollowUp };
  readonly reader: Reader;
}

const scenarios: fc.Arbitrary<Scenario> = fc.record({
  backlog: fc.boolean(),
  requests: fc.array(
    fc.record({
      delay: fc.constantFrom<HandlerDelay>('fast', 'slow', 'over-deadline'),
      large: fc.boolean(),
    }),
    { minLength: 1, maxLength: 5 },
  ),
  stall: fc.oneof(
    fc.constant({ kind: 'none' as const }),
    fc.record({
      kind: fc.constant('stall' as const),
      part: fc.constantFrom<StalledPart>('headers', 'body'),
      followUp: fc.constantFrom<StallFollowUp>(
        'stays-stalled',
        'trickles',
        'completes-while-closing',
      ),
    }),
  ),
  reader: fc.constantFrom<Reader>('reads', 'never-reads', 'hangs-up-on-first-byte'),
});

const handledIds = new Set<string>();

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const protocolDispatcher = createFixtureProtocolDispatcher();

const listenerOptions = (): ClientProtocolListenerOptions => ({
  authenticate: () => undefined,
  protocolMajor: 1,
  catalogRevision: 'catalog_2026_09_19',
  requestBytes: 2048,
  responseBytes: 65_536,
  maximumWaitMs: 50,
  facilities: ['describe', 'invoke', 'query', 'recover', 'wait'],
  ceremonyMethods: CeremonyMethodSchema.options,
  ceremony: async (request) => {
    const payload = Schema.decodeUnknownSync(CeremonyPayloadSchema)(request.payload);
    handledIds.add(payload.id);
    await sleep(handlerDelayMs[payload.delay]);
    return {
      kind: 'ceremony-result',
      method: request.method,
      payload: payload.large ? { ...payload, fill: 'a'.repeat(largeAnswerBytes) } : payload,
    };
  },
  describe: () => undefined,
  invocationExecutionShape: protocolDispatcher.invocationExecutionShape,
  invoke: protocolDispatcher.invoke,
  query: protocolDispatcher.query,
  recover: protocolDispatcher.recover,
  wait: protocolDispatcher.wait,
  requestTimeoutMs,
  handlerDeadlineMs,
  maximumRequestsPerWindow: 100_000,
  rateLimitWindowMs: 1000,
});

const ceremonyBody = (payload: CeremonyPayload, bytes?: number): string => {
  const body = JSON.stringify({ method: 'identity.authentication.complete', payload });
  return bytes === undefined ? body : body.padEnd(bytes, ' ');
};

const ceremonyHeaders = (body: string): readonly string[] => [
  'POST /stendar/v1/ceremonies HTTP/1.1',
  `Host: ${localIpcHost}`,
  'Content-Type: application/json',
  'Stendar-Protocol-Major: 1',
  `Content-Length: ${Buffer.byteLength(body)}`,
];

const completeRequest = (payload: CeremonyPayload): string => {
  const body = ceremonyBody(payload);
  return [...ceremonyHeaders(body), '', body].join('\r\n');
};

const stalledRequest = (
  payload: CeremonyPayload,
  part: StalledPart,
): { readonly sent: string; readonly completion: string } => {
  const body = ceremonyBody(payload, tailBodyBytes);
  const [requestLine = '', hostLine = '', ...restHeaders] = ceremonyHeaders(body);
  if (part === 'headers') {
    return {
      sent: `${requestLine}\r\n${hostLine}\r\n`,
      completion: [...restHeaders, '', body].join('\r\n'),
    };
  }
  const head = [requestLine, hostLine, ...restHeaders, '', ''].join('\r\n');
  return { sent: `${head}${body.slice(0, 1)}`, completion: body.slice(1) };
};

interface Answer {
  readonly status: number;
  readonly text: string;
}

const answersIn = (received: string): readonly Answer[] => {
  const starts = [...received.matchAll(/HTTP\/1\.1 (\d{3}) /g)];
  return starts.map((match, index) => ({
    status: Number(match[1]),
    text: received.slice(match.index, starts[index + 1]?.index ?? received.length),
  }));
};

interface ServerConnection {
  readonly socket: Promise<Socket>;
  readonly closingStarted: Promise<void>;
  readonly stop: () => void;
}

const watchNextServerConnection = (): ServerConnection => {
  let found = (_socket: Socket): void => undefined;
  const socket = new Promise<Socket>((resolve) => {
    found = resolve;
  });
  let closingStarted = (): void => undefined;
  const closing = new Promise<void>((resolve) => {
    closingStarted = resolve;
  });
  const watchedServers = new Set<Server>();
  let seen: Socket | undefined;
  const onClientError = (error: Error, clientSocket: unknown): void => {
    if (clientSocket === seen && 'code' in error && error.code === 'ERR_HTTP_REQUEST_TIMEOUT')
      closingStarted();
  };
  const onRequestStart = (message: unknown): void => {
    if (typeof message !== 'object' || message === null) return;
    if (seen === undefined && 'socket' in message && message.socket instanceof Socket) {
      seen = message.socket;
      found(message.socket);
    }
    if (
      'server' in message &&
      message.server instanceof Server &&
      !watchedServers.has(message.server)
    ) {
      watchedServers.add(message.server);
      message.server.prependListener('clientError', onClientError);
    }
  };
  subscribe('http.server.request.start', onRequestStart);
  return {
    socket,
    closingStarted: closing,
    stop: () => {
      unsubscribe('http.server.request.start', onRequestStart);
      for (const server of watchedServers) server.off('clientError', onClientError);
    },
  };
};

interface Observation {
  readonly closedAfterMs: number | undefined;
  readonly answers: readonly Answer[];
  readonly ids: readonly string[];
  readonly tailId: string;
}

let runCounter = 0;

const drive = async (
  listener: TlsLocalIpcTestListener,
  scenario: Scenario,
): Promise<Observation> => {
  runCounter += 1;
  const run = `run${String(runCounter)}`;
  const backlog: readonly ScenarioRequest[] = scenario.backlog
    ? Array.from({ length: backlogRequests }, () => ({ delay: 'fast', large: true }))
    : [];
  const requests = [...backlog, ...scenario.requests];
  const ids = requests.map((_, index) => `${run}-${String(index)}`);
  const tailId = `${run}-tail`;
  const serverConnection = watchNextServerConnection();
  const client = listener.connect();
  client.on('error', () => undefined);
  let received = '';
  let trickle: NodeJS.Timeout | undefined;
  const clientClosed = new Promise<void>((resolve) => {
    client.once('close', () => {
      resolve();
    });
  });
  try {
    await new Promise<void>((resolve) => {
      client.once('secureConnect', () => {
        resolve();
      });
    });
    if (scenario.reader === 'never-reads') client.pause();
    else {
      client.setEncoding('utf8');
      client.on('data', (chunk: string) => {
        received += chunk;
        if (scenario.reader === 'hangs-up-on-first-byte') client.destroy();
      });
    }
    const complete = requests
      .map((request, index) => completeRequest({ id: ids[index] ?? '', ...request }))
      .join('');
    const stall =
      scenario.stall.kind === 'stall'
        ? stalledRequest({ id: tailId, delay: 'fast', large: false }, scenario.stall.part)
        : undefined;
    client.write(complete + (stall?.sent ?? ''));
    const sentAt = Date.now();
    const socket = await serverConnection.socket;
    const serverClosed = new Promise<number>((resolve) => {
      if (socket.destroyed) resolve(Date.now());
      else
        socket.once('close', () => {
          resolve(Date.now());
        });
    });
    if (scenario.stall.kind === 'stall' && scenario.stall.followUp === 'trickles') {
      trickle = setInterval(() => {
        if (!client.destroyed) client.write('X');
      }, requestTimeoutMs / 4);
    }
    if (scenario.stall.kind === 'stall' && scenario.stall.followUp === 'completes-while-closing') {
      const completion = stall?.completion ?? '';
      void Promise.race([serverConnection.closingStarted, serverClosed]).then(() => {
        if (!client.destroyed) client.write(completion);
      });
    }
    const closedAt = await Promise.race([
      serverClosed,
      sleep(closeBoundMs + schedulingAllowanceMs + 1500).then(() => undefined),
    ]);
    if (scenario.reader === 'reads') {
      client.resume();
      await Promise.race([clientClosed, sleep(requestTimeoutMs)]);
    }
    return {
      closedAfterMs: closedAt === undefined ? undefined : closedAt - sentAt,
      answers: answersIn(received),
      ids,
      tailId,
    };
  } finally {
    clearInterval(trickle);
    serverConnection.stop();
    client.destroy();
  }
};

const answeredInOrder = (observation: Observation): boolean =>
  observation.ids.every((id, index) => {
    const answer = observation.answers[index];
    if (answer === undefined) return false;
    if (answer.status === 200) return answer.text.includes(`"id":"${id}"`);
    return answer.status === 503 && answer.text.includes('"code":"REQUEST_TIMEOUT"');
  });

describe('client protocol listener under generated client behaviour', () => {
  let listener: TlsLocalIpcTestListener;

  beforeAll(async () => {
    listener = await startTlsLocalIpcTestListener(listenerOptions());
  });

  afterAll(async () => {
    await listener.close();
  });

  it(
    'closes every connection within its bound, answers each admitted request in order with its answer or a REQUEST_TIMEOUT, and runs no handler for a request completed after closing starts',
    async () => {
      await fc.assert(
        fc.asyncProperty(scenarios, async (scenario) => {
          const observation = await drive(listener, scenario);
          expect(observation.closedAfterMs).toBeDefined();
          expect(observation.closedAfterMs).toBeLessThanOrEqual(
            closeBoundMs + schedulingAllowanceMs,
          );
          expect(handledIds.has(observation.tailId)).toBe(false);
          if (scenario.reader === 'reads') {
            expect(answeredInOrder(observation)).toBe(true);
            for (const extra of observation.answers.slice(observation.ids.length))
              expect(closingAnswerStatuses).toContain(extra.status);
          }
        }),
        propertyRunParameters(process.env.STENDAR_PROPERTY_SEED, { random: 150, seeded: 40 }),
      );
    },
    propertyTimeoutMs,
  );
});
