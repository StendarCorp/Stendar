import { Schema } from 'effect';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { propertyRunParameters } from '../../../../control/tests/support/property-runs.js';
import {
  answersIn,
  largeAnswerFill,
  listenerTestOptions,
  watchClosingStarts,
  watchServerConnections,
  type ReceivedAnswer,
} from '../fixtures/redesign/client-protocol-listener.js';
import {
  localIpcHost,
  startTlsLocalIpcTestListener,
  type TlsLocalIpcTestListener,
} from '../fixtures/redesign/tls-local-ipc-listener.js';

const requestTimeoutMs = 150;
const handlerDeadlineMs = 400;
const closeBoundMs = handlerDeadlineMs + 2 * requestTimeoutMs;
const schedulingAllowanceMs = 500;
const unclosedWaitMs = closeBoundMs + schedulingAllowanceMs + 1500;
const tailBodyBytes = 96;
const backlogRequests = 40;
const propertyTimeoutMs = 120_000;
const closingAnswerStatuses: readonly number[] = [408, 503];
const timedOut = 'REQUEST_TIMEOUT';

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

const stallParts = ['headers', 'body'] as const;
const stallFollowUps = ['stays-stalled', 'trickles', 'completes-while-closing'] as const;
const readers = ['reads', 'never-reads', 'hangs-up-on-first-byte'] as const;

const anyStall = fc.oneof(
  fc.constant({ kind: 'none' as const }),
  fc.record({
    kind: fc.constant('stall' as const),
    part: fc.constantFrom(...stallParts),
    followUp: fc.constantFrom(...stallFollowUps),
  }),
);

const stallCompletingWhileClosing = fc.record({
  kind: fc.constant('stall' as const),
  part: fc.constantFrom(...stallParts),
  followUp: fc.constant('completes-while-closing' as const),
});

const anyReader = fc.constantFrom(...readers);

const scenariosWith = <Stall, Reader>(parts: {
  readonly stall: fc.Arbitrary<Stall>;
  readonly reader: fc.Arbitrary<Reader>;
}) =>
  fc.record({
    backlog: fc.boolean(),
    requests: fc.array(
      fc.record({
        delay: fc.constantFrom(...HandlerDelaySchema.literals),
        large: fc.boolean(),
      }),
      { minLength: 1, maxLength: 5 },
    ),
    stall: parts.stall,
    reader: parts.reader,
  });

const anyScenario = scenariosWith({ stall: anyStall, reader: anyReader });

type Scenario = typeof anyScenario extends fc.Arbitrary<infer Generated> ? Generated : never;
type ScenarioRequest = Scenario['requests'][number];

const trickleWithoutReadingPastFullBuffers: Scenario = {
  backlog: true,
  requests: [{ delay: 'fast', large: false }],
  stall: { kind: 'stall', part: 'headers', followUp: 'trickles' },
  reader: 'never-reads',
};

const runParameters = () =>
  propertyRunParameters(process.env.STENDAR_PROPERTY_SEED, { random: 150, seeded: 40 });

const handledIds = new Set<string>();

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const listenerOptions = () =>
  listenerTestOptions({
    authenticate: () => undefined,
    responseBytes: 65_536,
    maximumWaitMs: 50,
    ceremony: async (request) => {
      const payload = Schema.decodeUnknownSync(CeremonyPayloadSchema)(request.payload);
      handledIds.add(payload.id);
      await sleep(handlerDelayMs[payload.delay]);
      return {
        kind: 'ceremony-result',
        method: request.method,
        payload: payload.large ? { ...payload, fill: largeAnswerFill() } : payload,
      };
    },
    requestTimeoutMs,
    handlerDeadlineMs,
    maximumRequestsPerWindow: 100_000,
  });

const ceremonyBody = (payload: CeremonyPayload, bytes?: number): string => {
  const body = JSON.stringify({ method: 'identity.authentication.complete', payload });
  return bytes === undefined ? body : body.padEnd(bytes, ' ');
};

const ceremonyHeaders = (body: string): readonly [string, string, ...string[]] => [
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
  part: (typeof stallParts)[number],
): { readonly sent: string; readonly completion: string } => {
  const body = ceremonyBody(payload, tailBodyBytes);
  const [requestLine, hostLine, ...restHeaders] = ceremonyHeaders(body);
  if (part === 'headers') {
    return {
      sent: `${requestLine}\r\n${hostLine}\r\n`,
      completion: [...restHeaders, '', body].join('\r\n'),
    };
  }
  const head = [requestLine, hostLine, ...restHeaders, '', ''].join('\r\n');
  return { sent: `${head}${body.slice(0, 1)}`, completion: body.slice(1) };
};

interface Observation {
  readonly closedAfterMs: number | undefined;
  readonly answers: readonly ReceivedAnswer[];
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
  const requests = [...backlog, ...scenario.requests].map((request, index) => ({
    id: `${run}-${String(index)}`,
    ...request,
  }));
  const tailId = `${run}-tail`;
  const { result } = await watchServerConnections(async (_closedAt, { firstClosedAt }) => {
    const closing = watchClosingStarts();
    const client = listener.connect();
    client.on('error', () => undefined);
    let received = '';
    let trickle: NodeJS.Timeout | undefined;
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
      const complete = requests.map(completeRequest).join('');
      const sentAt = Date.now();
      if (scenario.stall.kind === 'none') client.write(complete);
      else {
        const stall = stalledRequest(
          { id: tailId, delay: 'fast', large: false },
          scenario.stall.part,
        );
        client.write(complete + stall.sent);
        if (scenario.stall.followUp === 'trickles') {
          trickle = setInterval(() => {
            if (!client.destroyed) client.write('X');
          }, requestTimeoutMs / 4);
        }
        if (scenario.stall.followUp === 'completes-while-closing') {
          void Promise.race([closing.started, firstClosedAt]).then(() => {
            if (!client.destroyed) client.write(stall.completion);
          });
        }
      }
      const closedAt = await Promise.race([
        firstClosedAt,
        sleep(unclosedWaitMs).then(() => undefined),
      ]);
      if (scenario.reader === 'reads') {
        await Promise.race([
          new Promise<void>((resolve) => {
            if (client.destroyed) resolve();
            else
              client.once('close', () => {
                resolve();
              });
          }),
          sleep(requestTimeoutMs),
        ]);
      }
      return {
        closedAfterMs: closedAt === undefined ? undefined : closedAt - sentAt,
        answers: answersIn(received),
        ids: requests.map((request) => request.id),
        tailId,
      };
    } finally {
      clearInterval(trickle);
      closing.stop();
      client.destroy();
    }
  });
  return result;
};

const answeredIdOrTimeout = (answer: ReceivedAnswer): string => {
  if (answer.status === 200) return /"id":"([^"]+)"/u.exec(answer.text)?.[1] ?? 'no id';
  if (answer.status === 503 && answer.text.includes(`"code":"${timedOut}"`)) return timedOut;
  return `status ${String(answer.status)}`;
};

describe('client protocol listener under generated client behaviour', () => {
  let listener: TlsLocalIpcTestListener;

  beforeAll(async () => {
    listener = await startTlsLocalIpcTestListener(listenerOptions());
  });

  afterAll(async () => {
    await listener.close();
  });

  it(
    'closes every connection within the handler deadline plus two request timeouts',
    async () => {
      await fc.assert(
        fc.asyncProperty(anyScenario, async (scenario) => {
          const { closedAfterMs } = await drive(listener, scenario);
          expect(closedAfterMs, 'the listener left the connection open').toBeDefined();
          expect(closedAfterMs).toBeLessThanOrEqual(closeBoundMs + schedulingAllowanceMs);
        }),
        { ...runParameters(), examples: [[trickleWithoutReadingPastFullBuffers]] },
      );
    },
    propertyTimeoutMs,
  );

  it(
    'answers each request a reading client sent in order, with its own answer or a 503 REQUEST_TIMEOUT, and after them only 408 or 503',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          scenariosWith({ stall: anyStall, reader: fc.constant('reads' as const) }),
          async (scenario) => {
            const { answers, ids } = await drive(listener, scenario);
            const answered = answers
              .slice(0, ids.length)
              .map(answeredIdOrTimeout)
              .map((answer, index) => (answer === timedOut ? ids[index] : answer));
            expect(answered).toEqual(ids);
            const otherStatuses = answers
              .slice(ids.length)
              .map((answer) => answer.status)
              .filter((status) => !closingAnswerStatuses.includes(status));
            expect(otherStatuses).toEqual([]);
          },
        ),
        runParameters(),
      );
    },
    propertyTimeoutMs,
  );

  it(
    'runs no handler for a request whose bytes complete after the connection starts closing',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          scenariosWith({ stall: stallCompletingWhileClosing, reader: anyReader }),
          async (scenario) => {
            const { tailId } = await drive(listener, scenario);
            expect([...handledIds].filter((id) => id === tailId)).toEqual([]);
          },
        ),
        runParameters(),
      );
    },
    propertyTimeoutMs,
  );
});
