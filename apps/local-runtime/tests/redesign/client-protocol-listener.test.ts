import { addAbortListener, once } from 'node:events';
import { createServer as createNetServer, Socket, type Server as NetServer } from 'node:net';
import {
  createSecureContext,
  createServer as createTlsServer,
  type ConnectionOptions,
} from 'node:tls';
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  CeremonyMethodSchema,
  CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL,
  ClientProtocolError,
  createClientProtocolAuthorizationHeader,
  createClientProtocolClient,
  createPinnedLocalIpcClientProtocolTransport,
  isOutcomeUnknownProtocolCode,
  OUTCOME_UNKNOWN_PROTOCOL_CODES,
} from '@stendar/client-protocol';
import {
  createTlsLocalIpcClientProtocolListener,
  InsecureLocalIpcDirectory,
  InsecureLocalIpcSocket,
  localIpcEndpoint,
  LocalIpcStartupOccupied,
  LocalIpcSocketOccupied,
  PeerAccountSelfTestFailed,
  type ClientProtocolAuthenticationRequest,
  type ClientProtocolListenerOptions,
  type TlsLocalIpcClientProtocolListener,
  type TlsLocalIpcClientProtocolListenerOptions,
} from '../../src/adapters/client-protocol-listener.js';
import {
  loadPeerUidReader,
  PeerUidUnavailable,
  type PeerUidReader,
} from '../../src/adapters/peer-uid.js';
import {
  createFixtureProtocolDispatcher,
  FixtureDurableAcceptanceSchema,
  FixtureQueryPageSchema,
  fixtureContractArtifact,
  fixtureDurableOperation,
  fixtureOperation,
  fixturePrincipal,
  hiddenFixtureOperationId,
  otherFixturePrincipal,
} from '../fixtures/redesign/client-protocol-fixture.js';
import { encodeInstallationCertificate } from '../../src/adapters/installation-certificate.js';
import { createProtectedSecretCustodyResource } from '@stendar/control/resources/protected-secret-custody';
import {
  largeAnswerOverrides,
  listenerTestOptions,
  statusCodesIn,
  watchClosingStarts,
  watchServerConnections,
} from '../fixtures/redesign/client-protocol-listener.js';
import {
  connectToLocalIpc,
  createTlsListenerIdentity,
  fetchOverLocalIpc,
  localIpcHost,
  pemCertificate,
  startTlsLocalIpcTestListener,
  type TlsLocalIpcTestListener,
} from '../fixtures/redesign/tls-local-ipc-listener.js';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { matching } from '../../../../tests/matchers.js';

const authorization = (secret: string) =>
  createClientProtocolAuthorizationHeader({
    kind: 'non-human-credential',
    secret,
  });

const withTlsClient = async <T>(
  listenerOptions: Partial<ClientProtocolListenerOptions>,
  operation: (input: {
    readonly client: ReturnType<typeof createClientProtocolClient>;
    readonly socketPath: string;
  }) => Promise<T>,
): Promise<T> =>
  withListener(listenerTestOptions(listenerOptions), (server) =>
    operation({ client: clientFor(server), socketPath: server.socketPath }),
  );

const withListener = async <T>(
  listenerOptions: ClientProtocolListenerOptions & { readonly peerUidReader?: PeerUidReader },
  operation: (server: TlsLocalIpcTestListener) => Promise<T>,
): Promise<T> => {
  await using listener = await startTlsLocalIpcTestListener(listenerOptions);
  return await operation(listener);
};

const closeOnceStarted = async (
  starting: Promise<Pick<TlsLocalIpcClientProtocolListener, 'close'>>,
): Promise<void> => {
  const listener = await starting;
  await listener.close();
};

const clientFor = (
  server: TlsLocalIpcTestListener,
  protocolMajor = 1,
  bearerToken = 'fixture-token',
) =>
  createClientProtocolClient({
    protocolMajor,
    transport: server.transport({
      kind: 'non-human-credential',
      secret: bearerToken,
    }),
  });

const ceremonyRequestTo = (host: string, credentialHeaders: readonly string[]): string => {
  const body = JSON.stringify({ method: 'identity.authentication.complete', payload: {} });
  return [
    'POST /stendar/v1/ceremonies HTTP/1.1',
    `Host: ${host}`,
    ...credentialHeaders,
    'Content-Type: application/json',
    'Stendar-Protocol-Major: 1',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n');
};

const ceremonyRequest = (): string =>
  ceremonyRequestTo(localIpcHost, [`Authorization: ${authorization('fixture-token')}`]);

const completingCeremonyBody = JSON.stringify({
  method: 'identity.authentication.complete',
  payload: {},
}).padEnd(64, ' ');

type StalledPipelinedRequest = readonly [part: string, stalledRequest: string, completion: string];

const stalledPipelinedRequests = (
  host: string,
): readonly [StalledPipelinedRequest, ...StalledPipelinedRequest[]] => [
  [
    'its headers',
    `POST /stendar/v1/ceremonies HTTP/1.1\r\nHost: ${host}\r\n`,
    [
      'Content-Type: application/json',
      'Stendar-Protocol-Major: 1',
      'Content-Length: 64',
      '',
      completingCeremonyBody,
    ].join('\r\n'),
  ],
  [
    'its body',
    [
      'POST /stendar/v1/ceremonies HTTP/1.1',
      `Host: ${host}`,
      'Content-Type: application/json',
      'Stendar-Protocol-Major: 1',
      'Content-Length: 64',
      '',
      '{',
    ].join('\r\n'),
    completingCeremonyBody.slice(1),
  ],
];

const stalledInvocationBody = (
  host: string,
): readonly [stalledRequest: string, completion: string] => [
  [
    'POST /stendar/v1/invocations HTTP/1.1',
    `Host: ${host}`,
    `Authorization: ${authorization('fixture-token')}`,
    'Content-Type: application/json',
    'Stendar-Protocol-Major: 1',
    'Content-Length: 64',
    '',
    '{',
  ].join('\r\n'),
  `${' '.repeat(62)}}`,
];

const rawSocketExchange = (socket: Socket) => {
  let received = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    received += chunk;
  });
  socket.on('error', () => undefined);
  const opened = Date.now();
  const closedAfter = new Promise<number>((resolve) => {
    socket.once('close', () => {
      resolve(Date.now() - opened);
    });
  });
  const statusCodes = (): number[] =>
    [...received.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((match) => Number(match[1]));
  return {
    write: (text: string): void => {
      socket.write(text);
    },
    text: (): string => received,
    statuses: (count: number, withinMs: number): Promise<number[]> =>
      new Promise((resolve) => {
        const started = Date.now();
        const check = (): void => {
          if (statusCodes().length >= count || socket.destroyed || Date.now() - started > withinMs)
            resolve(statusCodes());
          else setTimeout(check, 10);
        };
        check();
      }),
    closedWithin: (withinMs: number): Promise<number | undefined> =>
      Promise.race([
        closedAfter,
        new Promise<undefined>((resolve) => {
          setTimeout(resolve, withinMs, undefined);
        }),
      ]),
    close: (): void => {
      socket.destroy();
    },
  };
};

const rawHttpExchange = (server: TlsLocalIpcTestListener) => rawSocketExchange(server.connect());

const openPipes = (): number =>
  process.getActiveResourcesInfo().filter((resource) => resource === 'PipeWrap').length;

const settledOpenPipes = async (): Promise<number> => {
  let previous = -1;
  await expect
    .poll(
      () => {
        const current = openPipes();
        const settled = current === previous;
        previous = current;
        return settled;
      },
      { interval: 100 },
    )
    .toBe(true);
  return previous;
};

const rawTlsExchange = (socketPath: string) => rawSocketExchange(connectToLocalIpc(socketPath));

type WithRawServer = (
  overrides: Partial<ClientProtocolListenerOptions>,
  operation: (openClient: () => Socket, request: string) => Promise<void>,
) => Promise<void>;

interface ServerConnectionClose {
  readonly serverConnections: number;
}

interface StoppedReadingClose extends ServerConnectionClose {
  readonly closedAfterMs: number;
}

interface ClosedWhileWriting extends ServerConnectionClose {
  readonly writesWhileClosing: number;
  readonly closedAfterClosingStartedMs: number;
}

const clientThatStopsReading = async (input: {
  readonly pipelinedRequests: number;
  readonly lastHandlerHangs: boolean;
  readonly withServer: WithRawServer;
}): Promise<StoppedReadingClose> => {
  let handled = 0;
  let allHandledAt = 0;
  const { result: closedAfterMs, serverConnections } = await watchServerConnections(
    async ({ closedAt }) => {
      await input.withServer(
        {
          ...largeAnswerOverrides(100, async () => {
            handled += 1;
            if (input.lastHandlerHangs && handled === input.pipelinedRequests)
              await new Promise<void>(() => undefined);
          }),
          handlerDeadlineMs: input.lastHandlerHangs ? 300 : 60_000,
        },
        async (openClient, request) => {
          const client = openClient();
          client.on('error', () => undefined);
          client.pause();
          try {
            client.write(request.repeat(input.pipelinedRequests));
            await expect.poll(() => handled, { timeout: 3000 }).toBe(input.pipelinedRequests);
            allHandledAt = Date.now();
            await expect.poll(() => closedAt.length, { timeout: 3000 }).toBe(1);
          } finally {
            client.destroy();
          }
        },
      );
      return (closedAt[0] ?? 0) - allHandledAt;
    },
  );
  return { serverConnections, closedAfterMs };
};

const withTlsRawServer: WithRawServer = async (overrides, operation) => {
  await withTlsClient(overrides, async ({ socketPath }) => {
    await operation(
      () => connectToLocalIpc(socketPath),
      ceremonyRequestTo('stendar.localhost', []),
    );
  });
};

const closingRequestTimeoutMs = 500;
const unchangedWaitMilliseconds = 1000;

const clientThatTricklesAStalledRequestWithoutReading = async (input: {
  readonly answeredRequests: number;
  readonly stalledHeaders: string;
  readonly withServer: WithRawServer;
}): Promise<ClosedWhileWriting> => {
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let allReceived = (): void => undefined;
  const received = new Promise<void>((resolve) => {
    allReceived = resolve;
  });
  let handled = 0;
  let writesWhileClosing = 0;
  const { result: closedAfterClosingStartedMs, serverConnections } = await watchServerConnections(
    async ({ closedAt }) => {
      let closingStartedAt = 0;
      await input.withServer(
        largeAnswerOverrides(closingRequestTimeoutMs, async () => {
          handled += 1;
          if (handled <= input.answeredRequests) return received;
          allReceived();
          return gate;
        }),
        async (openClient, request) => {
          const client = openClient();
          client.on('error', () => undefined);
          client.pause();
          const closing = watchClosingStarts();
          let closingStarted = false;
          void closing.started.then(() => {
            closingStarted = true;
          });
          const trickle = setInterval(() => {
            if (closingStarted && closedAt.length === 0) writesWhileClosing += 1;
            client.write('X');
          }, closingRequestTimeoutMs / 4);
          try {
            client.write(request.repeat(input.answeredRequests + 1) + input.stalledHeaders);
            await expect.poll(() => handled, { timeout: 3000 }).toBe(input.answeredRequests + 1);
            await expect.poll(() => closedAt.length, { timeout: 3000 }).toBe(1);
            closingStartedAt = closing.startedAt();
          } finally {
            closing.stop();
            clearInterval(trickle);
            client.destroy();
            open();
          }
        },
      );
      return (closedAt[0] ?? 0) - closingStartedAt;
    },
  );
  return { serverConnections, writesWhileClosing, closedAfterClosingStartedMs };
};

const answersReadAfterAStallWithNothingBeingHandled = async (input: {
  readonly pipelinedRequests: number;
  readonly stalledHeaders: string;
  readonly withServer: WithRawServer;
}): Promise<readonly number[]> => {
  const requestTimeoutMs = 1000;
  let handled = 0;
  let received = '';
  await input.withServer(
    largeAnswerOverrides(requestTimeoutMs, async () => {
      handled += 1;
    }),
    async (openClient, request) => {
      const client = openClient();
      client.on('error', () => undefined);
      client.pause();
      const closed = new Promise<void>((resolve) => {
        client.once('close', () => {
          resolve();
        });
      });
      const closing = watchClosingStarts();
      try {
        client.write(request.repeat(input.pipelinedRequests) + input.stalledHeaders);
        await expect
          .poll(() => handled, { timeout: requestTimeoutMs })
          .toBe(input.pipelinedRequests);
        await Promise.race([closing.started, closed]);
        await new Promise((resolve) => {
          setTimeout(resolve, 0.5 * requestTimeoutMs);
        });
        client.setEncoding('utf8');
        client.on('data', (chunk: string) => {
          received += chunk;
        });
        client.resume();
        await closed;
      } finally {
        closing.stop();
        client.destroy();
      }
    },
  );
  return statusCodesIn(received);
};

interface AnswersAfterClosing {
  readonly statuses: readonly number[];
  readonly handled: number;
  readonly text: string;
}

const answerOncePipelinedRequestsArrive = (pipelinedRequests: number) => {
  let handled = 0;
  let allReceived = (): void => undefined;
  const pipelinedRequestsReceived = new Promise<void>((resolve) => {
    allReceived = resolve;
  });
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    beforeAnswer: async (): Promise<void> => {
      handled += 1;
      if (handled < pipelinedRequests) return pipelinedRequestsReceived;
      if (handled > pipelinedRequests) return gate;
      allReceived();
    },
    handled: (): number => handled,
    releaseLateHandlers: (): void => {
      open();
    },
  };
};

const answersReadAfterCompletingAStalledRequest = async (input: {
  readonly pipelinedRequests: number;
  readonly stalledRequest: string;
  readonly completion: string;
  readonly withServer: WithRawServer;
  readonly overrides?: Partial<ClientProtocolListenerOptions>;
}): Promise<AnswersAfterClosing> => {
  const requestTimeoutMs = 1000;
  const handlers = answerOncePipelinedRequestsArrive(input.pipelinedRequests);
  let received = '';
  await input.withServer(
    { ...largeAnswerOverrides(requestTimeoutMs, handlers.beforeAnswer), ...input.overrides },
    async (openClient, request) => {
      const client = openClient();
      client.on('error', () => undefined);
      client.pause();
      const closed = new Promise<void>((resolve) => {
        client.once('close', () => {
          resolve();
        });
      });
      const closing = watchClosingStarts();
      try {
        client.write(request.repeat(input.pipelinedRequests) + input.stalledRequest);
        await expect
          .poll(handlers.handled, { timeout: requestTimeoutMs })
          .toBe(input.pipelinedRequests);
        await Promise.race([closing.started, closed]);
        client.write(input.completion);
        await new Promise((resolve) => {
          setTimeout(resolve, 0.25 * requestTimeoutMs);
        });
        client.setEncoding('utf8');
        client.on('data', (chunk: string) => {
          received += chunk;
        });
        client.resume();
        await closed;
      } finally {
        closing.stop();
        client.destroy();
        handlers.releaseLateHandlers();
      }
    },
  );
  return { statuses: statusCodesIn(received), handled: handlers.handled(), text: received };
};

const readerBytesPerRead = 65_536;

const closedRecheckMilliseconds = 5;

const closedOnceRecorded = (
  closedAt: readonly number[],
): { readonly closed: Promise<void>; readonly stop: () => void } => {
  let check: NodeJS.Timeout | undefined;
  const closed = new Promise<void>((resolve) => {
    check = setInterval(() => {
      if (closedAt.length > 0) resolve();
    }, closedRecheckMilliseconds);
  });
  return { closed, stop: () => clearInterval(check) };
};

const clientThatKeepsReadingAndPipeliningAfterAStall = async (input: {
  readonly pipelinedRequests: number;
  readonly stalledHeaders: string;
  readonly completion: string;
  readonly withServer: WithRawServer;
}): Promise<ClosedWhileWriting & { readonly handled: number }> => {
  const handlers = answerOncePipelinedRequestsArrive(input.pipelinedRequests);
  let writesWhileClosing = 0;
  const { result: closedAfterClosingStartedMs, serverConnections } = await watchServerConnections(
    async ({ closedAt }) => {
      let closingStartedAt = 0;
      await input.withServer(
        largeAnswerOverrides(closingRequestTimeoutMs, handlers.beforeAnswer),
        async (openClient, request) => {
          const client = openClient();
          client.on('error', () => undefined);
          client.pause();
          let reading: NodeJS.Timeout | undefined;
          let pipelining: NodeJS.Timeout | undefined;
          const closing = watchClosingStarts();
          const serverClosed = closedOnceRecorded(closedAt);
          try {
            client.write(request.repeat(input.pipelinedRequests) + input.stalledHeaders);
            await expect.poll(handlers.handled, { timeout: 3000 }).toBe(input.pipelinedRequests);
            await Promise.race([closing.started, serverClosed.closed]);
            client.write(input.completion);
            reading = setInterval(() => {
              client.read(Math.min(client.readableLength, readerBytesPerRead));
            }, closingRequestTimeoutMs / 20);
            pipelining = setInterval(() => {
              if (closedAt.length === 0) writesWhileClosing += 1;
              if (!client.destroyed) client.write(request);
            }, closingRequestTimeoutMs / 4);
            await expect.poll(() => closedAt.length, { timeout: 3000 }).toBe(1);
            closingStartedAt = closing.startedAt();
          } finally {
            closing.stop();
            serverClosed.stop();
            clearInterval(reading);
            clearInterval(pipelining);
            client.destroy();
            handlers.releaseLateHandlers();
          }
        },
      );
      return (closedAt[0] ?? 0) - closingStartedAt;
    },
  );
  return {
    serverConnections,
    writesWhileClosing,
    closedAfterClosingStartedMs,
    handled: handlers.handled(),
  };
};

const acceptedRecord = async (
  server: TlsLocalIpcTestListener,
  input: {
    readonly requestId: string;
    readonly idempotencyKey: string;
    readonly amount?: number;
  },
) => {
  const result = await clientFor(server).invoke({
    operation: fixtureDurableOperation,
    input: { amount: input.amount ?? 1 },
    requestId: input.requestId,
    idempotencyKey: input.idempotencyKey,
  });
  if (result.kind !== 'normalized-result') {
    throw new Error('fixture durable invocation was not accepted');
  }
  return FixtureDurableAcceptanceSchema.parse(result.output);
};

describe('client protocol listener', () => {
  it('returns only the complete unauthenticated liveness envelope', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      const response = await server.fetch('/stendar/v1/live', {
        headers: {
          'stendar-protocol-major': '1',
        },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        kind: 'live',
      });
    });
  });

  it('returns every capability field without host identity or paths', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      await expect(clientFor(server).capabilities()).resolves.toEqual({
        kind: 'capabilities',
        selectedMajor: 1,
        runtimeInstanceId: matching.stringMatching(/^instance_[a-f0-9]{32}$/),
        catalogRevision: 'catalog_2026_09_19',
        limits: {
          requestBytes: 2048,
          responseBytes: 2048,
          maximumWaitMs: 5000,
        },
        facilities: ['describe', 'invoke', 'query', 'recover', 'wait'],
        ceremonyMethods: CeremonyMethodSchema.options,
        operations: [],
      });
    });
  });

  it('mints a different opaque runtime identity for each listener instance', async () => {
    await using first = await startTlsLocalIpcTestListener(listenerTestOptions());
    await using second = await startTlsLocalIpcTestListener(listenerTestOptions());
    const firstCapabilities = await clientFor(first).capabilities();
    const secondCapabilities = await clientFor(second).capabilities();

    expect(firstCapabilities.runtimeInstanceId).not.toBe(secondCapabilities.runtimeInstanceId);
  });

  it('returns the visible fixture contract artifact', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      await expect(clientFor(server).describe(fixtureOperation.operationId)).resolves.toEqual({
        kind: 'operation-described',
        contract: fixtureOperation,
        artifact: fixtureContractArtifact,
        availability: 'available',
        restoringUnit: null,
        blocker: null,
      });
    });
  });

  it('routes every negotiated ceremony method through the handler seam', async () => {
    const received: string[] = [];
    await withListener(
      listenerTestOptions({
        ceremony: async (request) => {
          received.push(request.method);
          return {
            kind: 'ceremony-result',
            method: request.method,
            payload: request.payload,
          };
        },
      }),
      async (server) => {
        const client = clientFor(server);
        for (const method of CeremonyMethodSchema.options) {
          await expect(
            client.ceremony({
              method,
              payload: {
                request: method,
              },
            }),
          ).resolves.toEqual({
            kind: 'ceremony-result',
            method,
            payload: {
              request: method,
            },
          });
        }
      },
    );

    expect(received).toEqual(CeremonyMethodSchema.options);
  });

  it('rejects an unknown ceremony method as malformed protocol framing', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      const response = await server.fetch('/stendar/v1/ceremonies', {
        method: 'POST',
        headers: {
          authorization: authorization('fixture-token'),
          'content-type': 'application/json',
          'stendar-protocol-major': '1',
        },
        body: JSON.stringify({
          method: 'identity.unknown.begin',
          payload: {},
        }),
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        kind: 'protocol-error',
        code: 'MALFORMED_FRAME',
        message: 'ceremony request framing is malformed',
      });
    });
  });

  it('passes each parsed credential kind to authentication without exposing raw framing', async () => {
    const credentials: unknown[] = [];
    const authenticationRequests: unknown[] = [];
    const humanPrincipal = HumanSessionPrincipalContextSchema.parse({
      kind: 'human-session',
      humanId: 'human-1',
      authenticator: {
        methodClass: 'secret-knowledge',
        strength: 'single-factor',
      },
      runtimeInstanceId: 'instance-1',
      sessionId: 'session-1',
      authenticatedAt: '2026-09-22T12:00:00.000Z',
      authorityEpoch: 1,
      workspaceId: 'workspace-1',
      scopes: ['fixture.read'],
    });
    await withListener(
      listenerTestOptions({
        authenticate: (credential, request) => {
          credentials.push(credential);
          authenticationRequests.push(request);
          return credential.kind === 'human-session-proof' ? humanPrincipal : fixturePrincipal;
        },
      }),
      async (server) => {
        await expect(clientFor(server).capabilities()).resolves.toMatchObject({
          kind: 'capabilities',
        });
        await expect(
          createClientProtocolClient({
            protocolMajor: 1,
            transport: server.transport({
              kind: 'human-session-proof',
              sessionId: 'session-1',
              signature: 'c2lnbmF0dXJl',
              transcript: {
                revision: 'human-session-transcript.v1',
                runtimeInstanceId: 'instance-1',
                sessionId: 'session-1',
                method: 'identity.session.end',
                payloadDigest: '1'.repeat(64),
                requestId: 'request-human-1',
                timestamp: '2026-09-22T12:00:00.000Z',
              },
            }),
          }).capabilities(),
        ).resolves.toMatchObject({
          kind: 'capabilities',
        });
      },
    );

    expect(credentials).toEqual([
      {
        kind: 'non-human-credential',
        secret: 'fixture-token',
      },
      {
        kind: 'human-session-proof',
        sessionId: 'session-1',
        signature: 'c2lnbmF0dXJl',
        transcript: {
          revision: 'human-session-transcript.v1',
          runtimeInstanceId: 'instance-1',
          sessionId: 'session-1',
          method: 'identity.session.end',
          payloadDigest: '1'.repeat(64),
          requestId: 'request-human-1',
          timestamp: '2026-09-22T12:00:00.000Z',
        },
      },
    ]);
    expect(authenticationRequests).toEqual([
      {
        method: 'POST /stendar/v1/capabilities',
        payloadDigest: createHash('sha256').update('{}').digest('hex'),
        payload: Buffer.from('{}'),
        requestId: undefined,
      },
      {
        method: 'POST /stendar/v1/capabilities',
        payloadDigest: createHash('sha256').update('{}').digest('hex'),
        payload: Buffer.from('{}'),
        requestId: undefined,
      },
    ]);
  });

  it('rejects malformed authentication framing before calling authentication', async () => {
    let authentications = 0;
    await withListener(
      listenerTestOptions({
        authenticate: () => {
          authentications += 1;
          return fixturePrincipal;
        },
      }),
      async (server) => {
        const response = await server.fetch('/stendar/v1/capabilities', {
          method: 'POST',
          headers: {
            authorization: 'Bearer fixture-token',
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: '{}',
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
          kind: 'protocol-error',
          code: 'MALFORMED_FRAME',
          message: 'authentication framing is malformed',
        });
      },
    );

    expect(authentications).toBe(0);
  });

  it('deduplicates a durable invocation and rejects a changed intent without another record', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const client = clientFor(server);
        const first = await client.invoke({
          operation: fixtureDurableOperation,
          input: {
            amount: 10,
          },
          requestId: 'request-1',
          idempotencyKey: 'intent-1',
        });
        const repeated = await client.invoke({
          operation: fixtureDurableOperation,
          input: {
            amount: 10,
          },
          requestId: 'request-2',
          idempotencyKey: 'intent-1',
        });
        const changed = await client.invoke({
          operation: fixtureDurableOperation,
          input: {
            amount: 11,
          },
          requestId: 'request-3',
          idempotencyKey: 'intent-1',
        });

        expect(first).toMatchObject({
          kind: 'normalized-result',
        });
        expect(repeated).toMatchObject({
          kind: 'normalized-result',
          output: first.kind === 'normalized-result' ? first.output : undefined,
        });
        expect(changed).toMatchObject({
          kind: 'invocation-rejected',
          code: 'IDEMPOTENCY_KEY_REUSED',
        });
        expect(dispatcher.recordCount()).toBe(1);
      },
    );
  });

  it('recovers an accepted record only for the owning principal', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        authenticate: (credential) =>
          credential.kind === 'non-human-credential' && credential.secret === 'fixture-token'
            ? fixturePrincipal
            : credential.kind === 'non-human-credential' && credential.secret === 'other-token'
              ? otherFixturePrincipal
              : undefined,
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const output = await acceptedRecord(server, {
          requestId: 'request-4',
          idempotencyKey: 'intent-2',
          amount: 10,
        });

        await expect(
          clientFor(server).recover({
            operationId: fixtureDurableOperation.operationId,
            idempotencyKey: 'intent-2',
            requestId: 'request-5',
          }),
        ).resolves.toMatchObject({
          kind: 'record-recovered',
          record: {
            recordId: output.record.recordId,
          },
          version: {
            value: output.version.value,
          },
        });
        await expect(
          clientFor(server, 1, 'other-token').recover({
            operationId: fixtureDurableOperation.operationId,
            idempotencyKey: 'intent-2',
            requestId: 'request-6',
          }),
        ).resolves.toEqual({
          kind: 'record-unknown',
        });
      },
    );
  });

  it('keeps delimiter-colliding principal and workspace components isolated', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    const firstPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
      ...fixturePrincipal,
      principalId: 'a:b',
      workspaceId: 'c',
    });
    const secondPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
      ...otherFixturePrincipal,
      principalId: 'a',
      workspaceId: 'b:c',
    });
    await withListener(
      listenerTestOptions({
        authenticate: (credential) =>
          credential.kind === 'non-human-credential' && credential.secret === 'first-token'
            ? firstPrincipal
            : credential.kind === 'non-human-credential' && credential.secret === 'second-token'
              ? secondPrincipal
              : undefined,
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const accepted = await clientFor(server, 1, 'first-token').invoke({
          operation: fixtureDurableOperation,
          input: { amount: 1 },
          requestId: 'request-collision-1',
          idempotencyKey: 'intent-collision',
        });
        expect(accepted).toMatchObject({
          kind: 'normalized-result',
        });

        await expect(
          clientFor(server, 1, 'second-token').recover({
            operationId: fixtureDurableOperation.operationId,
            idempotencyKey: 'intent-collision',
            requestId: 'request-collision-2',
          }),
        ).resolves.toEqual({
          kind: 'record-unknown',
        });
      },
    );
  });

  it('returns a changed record when the fixture advances during a wait', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        maximumWaitMs: 25,
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const output = await acceptedRecord(server, {
          requestId: 'request-7',
          idempotencyKey: 'intent-3',
        });
        const changedWait = clientFor(server).wait({
          record: output.record,
          lastObservedVersion: output.version,
          durationMs: 1000,
          requestId: 'request-8',
        });
        setTimeout(() => {
          dispatcher.advance(output.record, {
            state: 'advanced',
          });
        }, 5);
        await expect(changedWait).resolves.toMatchObject({
          kind: 'record-changed',
          version: {
            value: 2,
          },
          value: {
            state: 'advanced',
          },
        });
      },
    );
  });

  it('caps a wait above the negotiated maximum and returns current continuation timing', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        maximumWaitMs: 25,
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const output = await acceptedRecord(server, {
          requestId: 'request-9',
          idempotencyKey: 'intent-4',
        });
        const startedAt = Date.now();
        await expect(
          clientFor(server).wait({
            record: output.record,
            lastObservedVersion: output.version,
            durationMs: unchangedWaitMilliseconds,
            requestId: 'request-10',
          }),
        ).resolves.toMatchObject({
          kind: 'record-unchanged',
          version: {
            value: 1,
          },
          continuationAfterMs: 25,
        });
        expect(Date.now() - startedAt).toBeLessThan(unchangedWaitMilliseconds);
      },
    );
  });

  it('does not mutate a durable record when a waiting client disconnects', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        maximumWaitMs: 25,
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const output = await acceptedRecord(server, {
          requestId: 'request-11',
          idempotencyKey: 'intent-5',
        });
        const controller = new AbortController();
        const disconnected = server.fetch('/stendar/v1/waits', {
          method: 'POST',
          headers: {
            authorization: authorization('fixture-token'),
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: JSON.stringify({
            record: output.record,
            lastObservedVersion: {
              revision: 'record-version.v1',
              kind: 'record-version',
              value: 1,
            },
            durationMs: 25,
            requestId: 'request-12',
          }),
          signal: controller.signal,
        });
        controller.abort();
        await expect(disconnected).rejects.toThrow();
        expect(dispatcher.version(output.record)?.value).toBe(1);
      },
    );
  });

  it('rejects an unknown query kind with a stable invocation code', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const client = clientFor(server);
        await expect(
          client.query({
            queryKind: OperationIdSchema.parse('fixture.unknown.read'),
            contractVersion: 1,
            contractDigest: fixtureOperation.contractDigest,
            arguments: {},
            requestId: 'request-11',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'QUERY_KIND_UNKNOWN',
        });
      },
    );
  });

  it('rejects a mismatched query digest with a stable invocation code', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        await expect(
          clientFor(server).query({
            queryKind: fixtureOperation.operationId,
            contractVersion: fixtureOperation.contractVersion,
            contractDigest: '9'.repeat(64),
            arguments: {},
            requestId: 'request-12',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'QUERY_CONTRACT_MISMATCH',
        });
      },
    );
  });

  it('rejects a query argument above its declared bound', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        await expect(
          clientFor(server).query({
            queryKind: fixtureOperation.operationId,
            contractVersion: fixtureOperation.contractVersion,
            contractDigest: fixtureOperation.contractDigest,
            arguments: {
              limit: 3,
            },
            requestId: 'request-13',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'QUERY_ARGUMENTS_INVALID',
        });
      },
    );
  });

  it('rejects malformed and unsupported typed query arguments', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        for (const argumentsValue of [null, 'limit', { limit: '2' }, { unknown: true }]) {
          await expect(
            clientFor(server).query({
              queryKind: fixtureOperation.operationId,
              contractVersion: fixtureOperation.contractVersion,
              contractDigest: fixtureOperation.contractDigest,
              arguments: argumentsValue,
              requestId: 'request-invalid-arguments',
            }),
          ).resolves.toMatchObject({
            kind: 'invocation-rejected',
            code: 'QUERY_ARGUMENTS_INVALID',
          });
        }
      },
    );
  });

  it('rejects a cursor when another principal presents it', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        authenticate: (credential) =>
          credential.kind === 'non-human-credential' && credential.secret === 'fixture-token'
            ? fixturePrincipal
            : credential.kind === 'non-human-credential' && credential.secret === 'other-token'
              ? otherFixturePrincipal
              : undefined,
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const page = await clientFor(server).query({
          queryKind: fixtureOperation.operationId,
          contractVersion: fixtureOperation.contractVersion,
          contractDigest: fixtureOperation.contractDigest,
          arguments: {
            limit: 1,
          },
          requestId: 'request-14',
        });
        if (page.kind !== 'normalized-result') {
          throw new Error('fixture query did not return a page');
        }
        const cursor = FixtureQueryPageSchema.parse(page.output).nextCursor;
        await expect(
          clientFor(server, 1, 'other-token').query({
            queryKind: fixtureOperation.operationId,
            contractVersion: fixtureOperation.contractVersion,
            contractDigest: fixtureOperation.contractDigest,
            arguments: {
              limit: 1,
            },
            cursor,
            requestId: 'request-15',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'CURSOR_INVALID',
        });
      },
    );
  });

  it('rejects missing durable identities before invocation dispatch', async () => {
    let invocations = 0;
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: () => 'durable',
        invoke: async () => {
          invocations += 1;
          return {
            revision: 'normalized-invocation-result.v1',
            kind: 'normalized-result',
            output: {},
            trace: TraceCorrelationSchema.parse({
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: 'fixture-trace',
              requestId: 'fixture-request',
            }),
          };
        },
      }),
      async (server) => {
        await expect(
          clientFor(server).invoke({
            operation: fixtureDurableOperation,
            input: {},
            requestId: 'request-16',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'DURABLE_IDENTITY_REQUIRED',
        });
        await expect(
          clientFor(server).invoke({
            operation: fixtureDurableOperation,
            input: {},
            idempotencyKey: 'intent-4',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'DURABLE_IDENTITY_REQUIRED',
        });
        expect(invocations).toBe(0);
      },
    );
  });

  it('rejects an unavailable invocation before dispatcher execution', async () => {
    let invocations = 0;
    await withListener(
      listenerTestOptions({
        invoke: async () => {
          invocations += 1;
          return {
            revision: 'normalized-invocation-result.v1',
            kind: 'normalized-result',
            output: {},
            trace: TraceCorrelationSchema.parse({
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: 'fixture-trace',
              requestId: 'fixture-request',
            }),
          };
        },
      }),
      async (server) => {
        await expect(
          clientFor(server).invoke({
            operation: {
              ...fixtureOperation,
              operationId: OperationIdSchema.parse('fixture.unknown.invoke'),
            },
            input: {},
            requestId: 'request-17',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'OPERATION_UNAVAILABLE',
        });
        expect(invocations).toBe(0);
      },
    );
  });

  it('rejects a durable invocation with a mismatched exact contract before record creation', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        await expect(
          clientFor(server).invoke({
            operation: OperationReferenceSchema.parse({
              ...fixtureDurableOperation,
              contractDigest: '9'.repeat(64),
            }),
            input: {},
            requestId: 'request-contract-mismatch',
            idempotencyKey: 'intent-contract-mismatch',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'OPERATION_CONTRACT_MISMATCH',
        });
        expect(dispatcher.recordCount()).toBe(0);
      },
    );
  });

  it('rejects a wait for another principal without disclosing the record', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        authenticate: (credential) =>
          credential.kind === 'non-human-credential' && credential.secret === 'fixture-token'
            ? fixturePrincipal
            : credential.kind === 'non-human-credential' && credential.secret === 'other-token'
              ? otherFixturePrincipal
              : undefined,
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const output = await acceptedRecord(server, {
          requestId: 'request-18',
          idempotencyKey: 'intent-5',
        });

        await expect(
          clientFor(server, 1, 'other-token').wait({
            record: output.record,
            lastObservedVersion: output.version,
            durationMs: 1,
            requestId: 'request-19',
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'RECORD_UNKNOWN',
        });
      },
    );
  });

  it('rechecks record access before returning a changed wait result', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        const output = await acceptedRecord(server, {
          requestId: 'request-20',
          idempotencyKey: 'intent-6',
        });
        const pending = clientFor(server).wait({
          record: output.record,
          lastObservedVersion: output.version,
          durationMs: 50,
          requestId: 'request-21',
        });
        setTimeout(() => {
          dispatcher.denyRecordAccess(fixturePrincipal);
          dispatcher.advance(output.record, {
            state: 'advanced',
          });
        }, 5);

        await expect(pending).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'RECORD_UNKNOWN',
        });
      },
    );
  });

  it('treats a malformed invocation, query, recovery or wait body as a protocol error naming that request kind', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      for (const [path, requestKind] of [
        ['/stendar/v1/invocations', 'invocation'],
        ['/stendar/v1/queries', 'query'],
        ['/stendar/v1/recoveries', 'recovery'],
        ['/stendar/v1/waits', 'wait'],
      ] as const) {
        const response = await server.fetch(path, {
          method: 'POST',
          headers: {
            authorization: authorization('fixture-token'),
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: '{}',
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
          kind: 'protocol-error',
          code: 'MALFORMED_FRAME',
          message: `${requestKind} request framing is malformed`,
        });
      }
    });
  });

  it('returns typed results for the maximum accepted request identifier length', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    const requestId = `r${'x'.repeat(255)}`;
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        query: dispatcher.query,
        recover: dispatcher.recover,
        wait: dispatcher.wait,
      }),
      async (server) => {
        await expect(
          clientFor(server).invoke({
            operation: fixtureOperation,
            input: {},
            requestId,
          }),
        ).resolves.toMatchObject({
          kind: 'normalized-result',
          trace: {
            requestId,
          },
        });
        await expect(
          clientFor(server).invoke({
            operation: fixtureDurableOperation,
            input: {},
            requestId,
          }),
        ).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'DURABLE_IDENTITY_REQUIRED',
          trace: {
            requestId,
          },
        });
      },
    );
  });

  it('returns a hidden operation result indistinguishable from an unknown operation', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      await expect(clientFor(server).describe(hiddenFixtureOperationId)).resolves.toEqual({
        kind: 'operation-unavailable',
      });
      await expect(
        clientFor(server).describe(OperationIdSchema.parse('fixture.unknown.read')),
      ).resolves.toEqual({
        kind: 'operation-unavailable',
      });
    });
  });

  it('returns the documented protocol error for an unsupported major', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      await expect(clientFor(server, 2).capabilities()).rejects.toMatchObject({
        status: 426,
        code: 'UNSUPPORTED_PROTOCOL_MAJOR',
      });
    });
  });

  it('returns the documented protocol error for an unsafe downgrade', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      const downgrade = await server.fetch('/stendar/v1/capabilities', {
        method: 'POST',
        headers: {
          authorization: authorization('fixture-token'),
          'content-type': 'application/json',
          'stendar-protocol-major': '0',
        },
        body: '{}',
      });
      expect(downgrade.status).toBe(426);
      await expect(downgrade.json()).resolves.toEqual({
        kind: 'protocol-error',
        code: 'UNSAFE_PROTOCOL_DOWNGRADE',
        message: 'protocol major cannot downgrade below the selected major',
      });
    });
  });

  it('returns the documented protocol error for malformed major framing', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      const malformed = await server.fetch('/stendar/v1/capabilities', {
        method: 'POST',
        headers: {
          authorization: authorization('fixture-token'),
          'content-type': 'application/json',
          'stendar-protocol-major': 'one',
        },
        body: '{}',
      });
      expect(malformed.status).toBe(400);
      const malformedBody: unknown = await malformed.json();
      expect(malformedBody).toEqual({
        kind: 'protocol-error',
        code: 'MALFORMED_FRAME',
        message: 'protocol major framing is malformed',
      });
      expect(malformedBody).not.toHaveProperty('kind', 'invocation-rejected');
    });
  });

  it('returns the documented protocol error for malformed operation identifier framing', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      const malformed = await server.fetch('/stendar/v1/operations/%E0%A4%A', {
        method: 'POST',
        headers: {
          authorization: authorization('fixture-token'),
          'content-type': 'application/json',
          'stendar-protocol-major': '1',
        },
        body: '{}',
      });

      expect(malformed.status).toBe(400);
      await expect(malformed.json()).resolves.toEqual({
        kind: 'protocol-error',
        code: 'MALFORMED_FRAME',
        message: 'operation identifier framing is malformed',
      });
    });
  });

  it('rejects a decoded operation identifier that fails the shared operation-id schema before description dispatch', async () => {
    let descriptions = 0;
    await withListener(
      listenerTestOptions({
        describe: () => {
          descriptions += 1;
          return {
            contract: fixtureOperation,
            artifact: fixtureContractArtifact,
          };
        },
      }),
      async (server) => {
        const malformed = await server.fetch('/stendar/v1/operations/foo%2Fbar', {
          method: 'POST',
          headers: {
            authorization: authorization('fixture-token'),
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: '{}',
        });

        expect(malformed.status).toBe(400);
        await expect(malformed.json()).resolves.toEqual({
          kind: 'protocol-error',
          code: 'MALFORMED_FRAME',
          message: 'operation identifier framing is malformed',
        });
        expect(descriptions).toBe(0);
      },
    );
  });

  it('forwards the verified principal to the describe callback', async () => {
    const seen: Array<{
      readonly operationId: string;
      readonly principal: VerifiedPrincipalContext;
    }> = [];
    await withListener(
      listenerTestOptions({
        describe: (operationId, principal) => {
          seen.push({ operationId, principal });
          return {
            contract: fixtureOperation,
            artifact: fixtureContractArtifact,
          };
        },
      }),
      async (server) => {
        await expect(clientFor(server).describe(fixtureOperation.operationId)).resolves.toEqual({
          kind: 'operation-described',
          contract: fixtureOperation,
          artifact: fixtureContractArtifact,
          availability: 'available',
          restoringUnit: null,
          blocker: null,
        });
        expect(seen).toEqual([
          {
            operationId: fixtureOperation.operationId,
            principal: fixturePrincipal,
          },
        ]);
      },
    );
  });

  it('rejects a body over the negotiated request limit before description dispatch', async () => {
    let descriptions = 0;
    await withListener(
      listenerTestOptions({
        requestBytes: 256,
        describe: () => {
          descriptions += 1;
          return {
            contract: fixtureOperation,
            artifact: fixtureContractArtifact,
          };
        },
      }),
      async (server) => {
        const response = await server.fetch(
          `/stendar/v1/operations/${fixtureOperation.operationId}`,
          {
            method: 'POST',
            headers: {
              authorization: authorization('fixture-token'),
              'content-type': 'application/json',
              'stendar-protocol-major': '1',
            },
            body: JSON.stringify({
              padding: 'x'.repeat(300),
            }),
          },
        );

        expect(response.status).toBe(413);
        await expect(response.json()).resolves.toEqual({
          kind: 'protocol-error',
          code: 'REQUEST_BODY_TOO_LARGE',
          message: 'request body exceeds the negotiated limit',
        });
        expect(descriptions).toBe(0);
      },
    );
  });

  it('rate limits requests within the configured window', async () => {
    await withListener(
      listenerTestOptions({
        maximumRequestsPerWindow: 1,
      }),
      async (server) => {
        await expect(clientFor(server).liveness()).resolves.toEqual({
          kind: 'live',
        });

        await expect(clientFor(server).liveness()).rejects.toMatchObject({
          status: 429,
          code: 'RATE_LIMITED',
        });
      },
    );
  });

  it('rate limits malformed protocol-major framing on the public liveness path', async () => {
    await withListener(
      listenerTestOptions({
        maximumRequestsPerWindow: 1,
      }),
      async (server) => {
        const malformed = await server.fetch('/stendar/v1/live', {
          headers: {
            'stendar-protocol-major': 'one',
          },
        });
        expect(malformed.status).toBe(400);
        await expect(malformed.json()).resolves.toEqual({
          kind: 'protocol-error',
          code: 'MALFORMED_FRAME',
          message: 'protocol major framing is malformed',
        });

        await expect(clientFor(server).liveness()).rejects.toMatchObject({
          status: 429,
          code: 'RATE_LIMITED',
        });
      },
    );
  });

  it('counts unsupported authenticated protocol attempts against pre-authentication rate limits', async () => {
    await withListener(
      listenerTestOptions({
        maximumRequestsPerWindow: 1,
      }),
      async (server) => {
        await expect(clientFor(server, 2).capabilities()).rejects.toMatchObject({
          status: 426,
          code: 'UNSUPPORTED_PROTOCOL_MAJOR',
        });

        await expect(clientFor(server).capabilities()).rejects.toMatchObject({
          status: 429,
          code: 'RATE_LIMITED',
        });
      },
    );
  });

  it('unauthenticated authenticator recovery cannot consume the authenticated request allowance', async () => {
    await withListener(
      listenerTestOptions({
        maximumRequestsPerWindow: 1,
      }),
      async (server) => {
        const recover = await server.fetch('/stendar/v1/ceremonies', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: JSON.stringify({
            method: 'identity.authenticator.recover',
            payload: { humanId: 'human-1' },
          }),
        });
        expect(recover.status).toBe(200);

        await expect(clientFor(server).capabilities()).resolves.toMatchObject({
          kind: 'capabilities',
          selectedMajor: 1,
        });
      },
    );
  });

  it('serves each pre-session ceremony without a credential on the unauthenticated budget', async () => {
    const preSessionCeremonyMethods = [
      'identity.enrollment.begin',
      'identity.enrollment.complete',
      'identity.enrollment.receipt',
      'identity.enrollment.cancel',
      'identity.authentication.begin',
      'identity.authentication.complete',
      'identity.authenticator.recovery.begin',
      'identity.authenticator.recover',
      'identity.authenticator.recovery.receipt',
    ] as const;
    for (const method of preSessionCeremonyMethods) {
      await withListener(
        listenerTestOptions({
          maximumRequestsPerWindow: 1,
        }),
        async (server) => {
          const response = await server.fetch('/stendar/v1/ceremonies', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'stendar-protocol-major': '1',
            },
            body: JSON.stringify({
              method,
              payload: { humanId: 'human-1' },
            }),
          });
          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toMatchObject({
            kind: 'ceremony-result',
            method,
          });

          await expect(clientFor(server).capabilities()).resolves.toMatchObject({
            kind: 'capabilities',
            selectedMajor: 1,
          });
        },
      );
    }
  });

  it('returns only the enrollment kind from an unauthenticated enrollment begin', async () => {
    const enrollmentState = {
      kind: 'uninitialized',
      attemptId: 'attempt-1',
      version: 4,
      expiresAt: '2026-09-25T18:00:00.000Z',
    };
    await withListener(
      listenerTestOptions({
        ceremony: async (request) => ({
          kind: 'ceremony-result',
          method: request.method,
          payload: enrollmentState,
        }),
      }),
      async (server) => {
        const anonymous = await server.fetch('/stendar/v1/ceremonies', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: JSON.stringify({
            method: 'identity.enrollment.begin',
            payload: {},
          }),
        });
        expect(anonymous.status).toBe(200);
        await expect(anonymous.json()).resolves.toEqual({
          kind: 'ceremony-result',
          method: 'identity.enrollment.begin',
          payload: { kind: 'uninitialized' },
        });

        await expect(
          clientFor(server).ceremony({
            method: 'identity.enrollment.begin',
            payload: {},
          }),
        ).resolves.toEqual({
          kind: 'ceremony-result',
          method: 'identity.enrollment.begin',
          payload: enrollmentState,
        });
      },
    );
  });

  it('requires a credential for session end and decision challenges', async () => {
    for (const method of ['identity.session.end', 'authority.decision-challenge.begin'] as const) {
      await withListener(listenerTestOptions(), async (server) => {
        const response = await server.fetch('/stendar/v1/ceremonies', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: JSON.stringify({ method, payload: {} }),
        });
        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toEqual({
          kind: 'protocol-error',
          code: 'AUTHENTICATION_REQUIRED',
          message: 'authentication is required',
        });
      });
    }
  });

  it('refuses an unauthenticated ceremony the listener does not offer', async () => {
    await withListener(
      listenerTestOptions({
        ceremonyMethods: ['identity.authenticator.recover'],
      }),
      async (server) => {
        const response = await server.fetch('/stendar/v1/ceremonies', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: JSON.stringify({
            method: 'identity.enrollment.begin',
            payload: {},
          }),
        });
        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toMatchObject({
          code: 'AUTHENTICATION_REQUIRED',
        });
      },
    );
  });

  it('unauthenticated traffic cannot consume the authenticated request allowance', async () => {
    await withListener(
      listenerTestOptions({
        maximumRequestsPerWindow: 1,
      }),
      async (server) => {
        const unauthenticated = await server.fetch('/stendar/v1/capabilities', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: '{}',
        });
        expect(unauthenticated.status).toBe(401);

        await expect(clientFor(server).capabilities()).resolves.toMatchObject({
          kind: 'capabilities',
          selectedMajor: 1,
        });
      },
    );
  });

  it('unauthenticated malformed protocol-major traffic cannot consume the authenticated allowance', async () => {
    await withListener(
      listenerTestOptions({
        maximumRequestsPerWindow: 1,
      }),
      async (server) => {
        const malformed = await server.fetch('/stendar/v1/capabilities', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stendar-protocol-major': 'one',
          },
          body: '{}',
        });
        expect(malformed.status).toBe(400);
        await expect(malformed.json()).resolves.toEqual({
          kind: 'protocol-error',
          code: 'MALFORMED_FRAME',
          message: 'protocol major framing is malformed',
        });

        await expect(clientFor(server).capabilities()).resolves.toMatchObject({
          kind: 'capabilities',
          selectedMajor: 1,
        });
      },
    );
  });

  it('rate limits invalid credentials before another authentication attempt', async () => {
    await withListener(
      listenerTestOptions({
        maximumRequestsPerWindow: 1,
      }),
      async (server) => {
        const invalidRequest = () =>
          server.fetch('/stendar/v1/capabilities', {
            method: 'POST',
            headers: {
              authorization: authorization('invalid-token'),
              'content-type': 'application/json',
              'stendar-protocol-major': '1',
            },
            body: '{}',
          });

        expect((await invalidRequest()).status).toBe(401);
        expect((await invalidRequest()).status).toBe(429);
        await expect(clientFor(server).capabilities()).rejects.toMatchObject({
          status: 429,
          code: 'RATE_LIMITED',
        });
      },
    );
  });

  it('bounds concurrent authentication before invoking the authentication seam', async () => {
    let authentications = 0;
    let releaseAuthentication: (() => void) | undefined;
    let authenticationStarted: (() => void) | undefined;
    const blockedAuthentication = new Promise<void>((resolve) => {
      releaseAuthentication = resolve;
    });
    const startedAuthentication = new Promise<void>((resolve) => {
      authenticationStarted = resolve;
    });
    await withListener(
      listenerTestOptions({
        maximumRequestsPerWindow: 1,
        authenticate: async (credential) => {
          authentications += 1;
          authenticationStarted!();
          await blockedAuthentication;
          return credential.kind === 'non-human-credential' && credential.secret === 'fixture-token'
            ? fixturePrincipal
            : undefined;
        },
      }),
      async (server) => {
        const first = clientFor(server).capabilities();
        await startedAuthentication;
        await expect(clientFor(server).capabilities()).rejects.toMatchObject({
          status: 429,
          code: 'RATE_LIMITED',
        });
        expect(authentications).toBe(1);
        releaseAuthentication!();
        await expect(first).resolves.toMatchObject({
          kind: 'capabilities',
        });
      },
    );
  });

  it('refuses a response limit too small for the mandatory protocol error envelope', async () => {
    await expect(
      closeOnceStarted(
        startTlsLocalIpcTestListener(
          listenerTestOptions({
            responseBytes: 1,
          }),
        ),
      ),
    ).rejects.toThrow(
      'client protocol listener limits must be positive integers and request timeout must exceed maximum wait',
    );
  });

  it('bounds an oversized describe response with a protocol error inside the negotiated limit', async () => {
    await withListener(
      listenerTestOptions({
        responseBytes: 128,
        describe: () => ({
          contract: fixtureOperation,
          artifact: {
            content: 'x'.repeat(1024),
          },
        }),
      }),
      async (server) => {
        const response = await server.fetch(
          `/stendar/v1/operations/${fixtureOperation.operationId}`,
          {
            method: 'POST',
            headers: {
              authorization: authorization('fixture-token'),
              'content-type': 'application/json',
              'stendar-protocol-major': '1',
            },
            body: '{}',
          },
        );

        const bytes = Buffer.from(await response.arrayBuffer());
        expect(response.status).toBe(500);
        expect(bytes.byteLength).toBeLessThanOrEqual(128);
        expect(JSON.parse(bytes.toString('utf8'))).toEqual({
          kind: 'protocol-error',
          code: 'MALFORMED_RESPONSE',
          message: 'protocol response exceeds the negotiated limit',
        });
      },
    );
  });

  it('terminates a stalled request body within the configured timeout and closes cleanly', async () => {
    await using listener = await startTlsLocalIpcTestListener(
      listenerTestOptions({
        requestTimeoutMs: 50,
        maximumWaitMs: 25,
      }),
    );
    const host = localIpcHost;
    const exchange = rawHttpExchange(listener);
    try {
      exchange.write(
        [
          'POST /stendar/v1/capabilities HTTP/1.1',
          `Host: ${host}`,
          `Authorization: ${authorization('fixture-token')}`,
          'Content-Type: application/json',
          'Stendar-Protocol-Major: 1',
          'Content-Length: 10',
          '',
          '{',
        ].join('\r\n'),
      );
      await expect(exchange.closedWithin(1000)).resolves.toBeLessThan(1000);
      expect(['', 'HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n']).toContain(
        exchange.text(),
      );
    } finally {
      exchange.close();
    }
    await expect(clientFor(listener).capabilities()).resolves.toMatchObject({
      kind: 'capabilities',
      selectedMajor: 1,
    });
    await expect(listener.close()).resolves.toBeUndefined();
  });

  it('serves a later request after a client disconnects before the body finishes', async () => {
    await using listener = await startTlsLocalIpcTestListener(
      listenerTestOptions({
        requestTimeoutMs: 1000,
        maximumWaitMs: 500,
      }),
    );
    const host = localIpcHost;
    const closed = new Promise<void>((resolve, reject) => {
      const socket = listener.connect();
      socket.once('secureConnect', () => {
        socket.write(
          [
            'POST /stendar/v1/capabilities HTTP/1.1',
            `Host: ${host}`,
            `Authorization: ${authorization('fixture-token')}`,
            'Content-Type: application/json',
            'Stendar-Protocol-Major: 1',
            'Content-Length: 10',
            '',
            '{',
          ].join('\r\n'),
        );
        socket.destroy();
      });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('client disconnect did not close the request socket'));
      }, 1000);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    await closed;
    await expect(clientFor(listener).capabilities()).resolves.toMatchObject({
      kind: 'capabilities',
      selectedMajor: 1,
    });
    await expect(listener.close()).resolves.toBeUndefined();
  });

  it('refuses invalid protocol and limit configuration before binding', async () => {
    await expect(
      closeOnceStarted(
        startTlsLocalIpcTestListener(
          listenerTestOptions({
            requestBytes: 0,
          }),
        ),
      ),
    ).rejects.toThrow(
      'client protocol listener limits must be positive integers and request timeout must exceed maximum wait',
    );
  });

  it.each([
    ['equal to the request timeout', 6000],
    ['below the request timeout', 5999],
    ['not an integer', 6000.5],
  ])('refuses a handler deadline %s before binding', async (_case, handlerDeadlineMs) => {
    await expect(
      closeOnceStarted(startTlsLocalIpcTestListener(listenerTestOptions({ handlerDeadlineMs }))),
    ).rejects.toThrow(
      'client protocol handler deadline must be an integer above the request timeout',
    );
  });

  it('answers both of two pipelined requests that are still being handled when the socket idle timeout passes', async () => {
    const delays = [200, 600];
    await withListener(
      listenerTestOptions({
        requestTimeoutMs: 100,
        maximumWaitMs: 50,
        ceremony: async (request) => {
          await new Promise((resolve) => {
            setTimeout(resolve, delays.shift() ?? 0);
          });
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
      async (server) => {
        const exchange = rawHttpExchange(server);
        exchange.write(ceremonyRequest() + ceremonyRequest());
        await expect(exchange.statuses(2, 2000)).resolves.toEqual([200, 200]);
      },
    );
  });

  it('answers a malformed request pipelined behind one still being handled with 400 Bad Request and closes the connection', async () => {
    let calls = 0;
    await withListener(
      listenerTestOptions({
        ceremony: () => {
          calls += 1;
          return new Promise<never>(() => undefined);
        },
      }),
      async (server) => {
        const exchange = rawHttpExchange(server);
        exchange.write(ceremonyRequest());
        await expect.poll(() => calls, { timeout: 2000 }).toBe(1);
        exchange.write('NOT A REQUEST\r\n\r\n');
        await expect(exchange.closedWithin(2000)).resolves.toBeDefined();
        expect(exchange.text()).toBe('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      },
    );
  });

  it('answers many pipelined requests held behind a slow first request without a listener warning', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning.name);
    };
    process.on('warning', onWarning);
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let calls = 0;
    try {
      await withListener(
        listenerTestOptions({
          ceremony: async (request) => {
            calls += 1;
            if (calls === 1) await gate;
            return { kind: 'ceremony-result', method: request.method, payload: {} };
          },
        }),
        async (server) => {
          const exchange = rawHttpExchange(server);
          exchange.write(ceremonyRequest().repeat(15));
          await expect.poll(() => calls, { timeout: 2000 }).toBe(15);
          open();
          await expect(exchange.statuses(15, 2000)).resolves.toEqual(
            Array.from({ length: 15 }, () => 200),
          );
        },
      );
    } finally {
      process.off('warning', onWarning);
    }
    expect(warnings).toEqual([]);
  });

  it('leaves no timer holding the runtime open once a pipelined request loses its connection before its answer', async () => {
    let calls = 0;
    await withListener(
      listenerTestOptions({
        handlerDeadlineMs: 60_000,
        ceremony: async (request) => {
          calls += 1;
          await new Promise<void>(() => undefined);
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
      async (server) => {
        const timers = (): number =>
          process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;
        await new Promise((resolve) => {
          setTimeout(resolve, 300);
        });
        const before = timers();
        const exchange = rawHttpExchange(server);
        exchange.write(ceremonyRequest().repeat(2));
        await expect.poll(() => calls, { timeout: 2000 }).toBe(2);
        exchange.close();
        await new Promise((resolve) => {
          setTimeout(resolve, 300);
        });
        expect(timers()).toBe(before);
      },
    );
  });

  it('writes nothing for a late handler result after the deadline answer and keeps the connection usable', async () => {
    const finished = { count: 0 };
    await withListener(
      listenerTestOptions({
        requestTimeoutMs: 1000,
        maximumWaitMs: 50,
        handlerDeadlineMs: 1100,
        ceremony: async (request) => {
          await new Promise((resolve) => {
            setTimeout(resolve, 1500);
          });
          finished.count += 1;
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
      async (server) => {
        const exchange = rawHttpExchange(server);
        exchange.write(ceremonyRequest());
        await expect(exchange.statuses(1, 2000)).resolves.toEqual([503]);
        expect(finished.count).toBe(0);
        await new Promise((resolve) => {
          setTimeout(resolve, 500);
        });
        expect(finished.count).toBe(1);
        exchange.write(
          [
            'GET /stendar/v1/live HTTP/1.1',
            `Host: ${localIpcHost}`,
            'Stendar-Protocol-Major: 1',
            '',
            '',
          ].join('\r\n'),
        );
        await expect(exchange.statuses(2, 2000)).resolves.toEqual([503, 200]);
        expect(exchange.text()).toContain('"code":"REQUEST_TIMEOUT"');
        expect(exchange.text()).not.toContain('ceremony-result');
      },
    );
  });

  it('closes the connection of a client that stops reading once a handler queued behind its blocked answers passes the handler deadline', async () => {
    const { serverConnections, closedAfterMs } = await clientThatStopsReading({
      pipelinedRequests: 40,
      lastHandlerHangs: true,
      withServer: withTlsRawServer,
    });
    expect(serverConnections).toBe(1);
    expect(closedAfterMs).toBeLessThan(1500);
  });

  it('answers every request still being handled with a typed REQUEST_TIMEOUT before closing when a pipelined request behind them stalls', async () => {
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    await withListener(
      listenerTestOptions({
        requestTimeoutMs: 100,
        maximumWaitMs: 50,
        handlerDeadlineMs: 60_000,
        ceremony: async (request) => {
          await gate;
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
      async (server) => {
        const exchange = rawHttpExchange(server);
        try {
          const [[, stalledHeaders]] = stalledPipelinedRequests(localIpcHost);
          exchange.write(ceremonyRequest().repeat(3) + stalledHeaders);
          await expect(exchange.closedWithin(1500)).resolves.toBeLessThan(1500);
          await expect(exchange.statuses(3, 0)).resolves.toEqual([503, 503, 503]);
          expect(exchange.text().match(/"code":"REQUEST_TIMEOUT"/g)).toHaveLength(3);
          expect(exchange.text()).not.toContain('ceremony-result');
        } finally {
          open();
          exchange.close();
        }
      },
    );
  });

  it.each([
    [
      'a malformed request line',
      'NOT HTTP\r\n\r\n',
      'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n',
    ],
    [
      'request headers over the header size limit',
      `GET /stendar/v1/live HTTP/1.1\r\nX-Fill: ${'a'.repeat(20_000)}\r\n\r\n`,
      'HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n',
    ],
    [
      'a request body chunk whose extension is over the chunk extension size limit',
      [
        'POST /stendar/v1/ceremonies HTTP/1.1',
        `Host: ${localIpcHost}`,
        'Content-Type: application/json',
        'Stendar-Protocol-Major: 1',
        'Transfer-Encoding: chunked',
        '',
        `1;${'a'.repeat(20_000)}`,
        '',
      ].join('\r\n'),
      'HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n',
    ],
  ])(
    'answers %s with only the bare HTTP framing error and closes the connection',
    async (_case, request, answer) => {
      await withListener(listenerTestOptions(), async (server) => {
        const exchange = rawHttpExchange(server);
        try {
          exchange.write(request);
          await expect(exchange.closedWithin(1000)).resolves.toBeLessThan(1000);
          expect(exchange.text()).toBe(answer);
        } finally {
          exchange.close();
        }
      });
    },
  );

  it('refuses a request timeout that cannot cover the negotiated maximum wait', async () => {
    await expect(
      closeOnceStarted(
        startTlsLocalIpcTestListener(
          listenerTestOptions({
            maximumWaitMs: 1000,
            requestTimeoutMs: 1000,
          }),
        ),
      ),
    ).rejects.toThrow(
      'client protocol listener limits must be positive integers and request timeout must exceed maximum wait',
    );
  });

  it('requires authentication for capabilities without exposing an invocation rejection', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      const client = createClientProtocolClient({
        protocolMajor: 1,
        transport: server.transport({
          kind: 'non-human-credential',
          secret: 'wrong-token',
        }),
      });

      await expect(client.capabilities()).rejects.toEqual(
        new ClientProtocolError({
          status: 401,
          code: 'AUTHENTICATION_REJECTED',
          message: 'authentication was rejected',
          origin: 'daemon',
        }),
      );
    });
  });
});

describe('client protocol listener request framing, routing and limits', () => {
  const protocolRequest = (
    server: TlsLocalIpcTestListener,
    path: string,
    init: {
      readonly method?: string;
      readonly secret?: string;
      readonly body?: string;
    } = {},
  ): Promise<Response> =>
    server.fetch(path, {
      method: init.method ?? 'POST',
      headers: {
        ...(init.secret === undefined ? {} : { authorization: authorization(init.secret) }),
        'content-type': 'application/json',
        'stendar-protocol-major': '1',
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    });

  const protocolErrorOf = async (
    response: Response,
  ): Promise<{ readonly status: number; readonly body: unknown }> => ({
    status: response.status,
    body: await response.json(),
  });

  const withClockAt = async <T>(
    operation: (setElapsedMs: (elapsedMs: number) => void) => Promise<T>,
  ): Promise<T> => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      return await operation((elapsedMs) => {
        vi.setSystemTime(start + elapsedMs);
      });
    } finally {
      vi.useRealTimers();
    }
  };

  const rateLimited = {
    kind: 'protocol-error',
    code: 'RATE_LIMITED',
    message: 'request rate exceeds the listener limit',
  };

  it('accepts a body of exactly the request limit and refuses one a byte longer', async () => {
    const bodyOf = (bytes: number): string =>
      JSON.stringify({ padding: 'x'.repeat(bytes - '{"padding":""}'.length) });
    await withListener(listenerTestOptions({ requestBytes: 256 }), async (server) => {
      const atLimit = await protocolRequest(server, '/stendar/v1/capabilities', {
        secret: 'fixture-token',
        body: bodyOf(256),
      });
      expect(atLimit.status).toBe(200);
      await expect(atLimit.json()).resolves.toMatchObject({ kind: 'capabilities' });
      await expect(
        protocolErrorOf(
          await protocolRequest(server, '/stendar/v1/capabilities', {
            secret: 'fixture-token',
            body: bodyOf(257),
          }),
        ),
      ).resolves.toEqual({
        status: 413,
        body: {
          kind: 'protocol-error',
          code: 'REQUEST_BODY_TOO_LARGE',
          message: 'request body exceeds the negotiated limit',
        },
      });
    });
  });

  it('reads an empty authenticated body as an empty request and authenticates its empty payload', async () => {
    const requests: ClientProtocolAuthenticationRequest[] = [];
    await withListener(
      listenerTestOptions({
        authenticate: (_credential, request) => {
          requests.push(request);
          return fixturePrincipal;
        },
      }),
      async (server) => {
        const response = await protocolRequest(server, '/stendar/v1/capabilities', {
          secret: 'fixture-token',
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ kind: 'capabilities' });
      },
    );
    expect(requests).toEqual([
      {
        method: 'POST /stendar/v1/capabilities',
        payloadDigest: createHash('sha256').update('').digest('hex'),
        payload: Buffer.alloc(0),
        requestId: undefined,
      },
    ]);
  });

  it('refuses a body that is not JSON as malformed framing without authenticating it', async () => {
    let authentications = 0;
    await withListener(
      listenerTestOptions({
        authenticate: () => {
          authentications += 1;
          return fixturePrincipal;
        },
      }),
      async (server) => {
        await expect(
          protocolErrorOf(
            await protocolRequest(server, '/stendar/v1/capabilities', {
              secret: 'fixture-token',
              body: '{"unterminated',
            }),
          ),
        ).resolves.toEqual({
          status: 400,
          body: {
            kind: 'protocol-error',
            code: 'MALFORMED_FRAME',
            message: 'request body framing is malformed',
          },
        });
      },
    );
    expect(authentications).toBe(0);
  });

  it('hands authentication a request id only when the JSON body carries one as a string', async () => {
    const requestIds: unknown[] = [];
    await withListener(
      listenerTestOptions({
        authenticate: (_credential, request) => {
          requestIds.push(request.requestId);
          return fixturePrincipal;
        },
      }),
      async (server) => {
        for (const body of [
          '{"requestId":"request-1"}',
          '{"requestId":5}',
          '{}',
          'null',
          '[]',
          '"request-2"',
        ]) {
          const response = await protocolRequest(server, '/stendar/v1/capabilities', {
            secret: 'fixture-token',
            body,
          });
          expect(response.status).toBe(200);
        }
      },
    );
    expect(requestIds).toEqual([
      'request-1',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('reads the protocol major only from a header of decimal digits', async () => {
    const malformedMajor = {
      status: 400,
      body: {
        kind: 'protocol-error',
        code: 'MALFORMED_FRAME',
        message: 'protocol major framing is malformed',
      },
    };
    await withListener(listenerTestOptions(), async (server) => {
      const livenessWith = async (major: string | undefined) =>
        protocolErrorOf(
          await server.fetch('/stendar/v1/live', {
            headers: major === undefined ? {} : { 'stendar-protocol-major': major },
          }),
        );
      for (const major of [undefined, '', 'x1', '1x', '1.0', '-1']) {
        await expect(livenessWith(major)).resolves.toEqual(malformedMajor);
      }
      await expect(livenessWith('10')).resolves.toEqual({
        status: 426,
        body: {
          kind: 'protocol-error',
          code: 'UNSUPPORTED_PROTOCOL_MAJOR',
          message: 'protocol major is not supported',
        },
      });
    });
  });

  it('answers an authenticated request that matches no POST route with the generic malformed-framing error and runs no handler', async () => {
    const handled: string[] = [];
    await withListener(
      listenerTestOptions({
        describe: () => {
          handled.push('describe');
          return undefined;
        },
        invoke: async () => {
          handled.push('invoke');
          throw new Error('fixture invocation must not run');
        },
        query: async () => {
          handled.push('query');
          throw new Error('fixture query must not run');
        },
        recover: async () => {
          handled.push('recover');
          throw new Error('fixture recovery must not run');
        },
        wait: async () => {
          handled.push('wait');
          throw new Error('fixture wait must not run');
        },
        ceremony: async () => {
          handled.push('ceremony');
          throw new Error('fixture ceremony must not run');
        },
      }),
      async (server) => {
        for (const [method, path] of [
          ['PUT', '/stendar/v1/capabilities'],
          ['PUT', `/stendar/v1/operations/${fixtureOperation.operationId}`],
          ['PUT', '/stendar/v1/invocations'],
          ['PUT', '/stendar/v1/queries'],
          ['PUT', '/stendar/v1/recoveries'],
          ['PUT', '/stendar/v1/waits'],
          ['PUT', '/stendar/v1/ceremonies'],
          ['POST', '/stendar/v1/operations'],
          ['POST', '/stendar/v1/unknown'],
        ] as const) {
          await expect(
            protocolErrorOf(
              await protocolRequest(server, path, { method, secret: 'fixture-token', body: '{}' }),
            ),
          ).resolves.toEqual({
            status: 400,
            body: {
              kind: 'protocol-error',
              code: 'MALFORMED_FRAME',
              message: 'protocol request framing is malformed',
            },
          });
        }
      },
    );
    expect(handled).toEqual([]);
  });

  it('serves nothing without a credential except liveness by GET and pre-session ceremonies by POST to the ceremony route', async () => {
    let ceremonies = 0;
    const preSessionCeremony = JSON.stringify({
      method: 'identity.authentication.begin',
      payload: {},
    });
    await withListener(
      listenerTestOptions({
        ceremony: async (request) => {
          ceremonies += 1;
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
      async (server) => {
        for (const [method, path, body] of [
          ['POST', '/stendar/v1/live', '{}'],
          ['GET', '/stendar/v1/capabilities', undefined],
          ['PUT', '/stendar/v1/ceremonies', preSessionCeremony],
          ['POST', '/stendar/v1/capabilities', preSessionCeremony],
        ] as const) {
          await expect(
            protocolErrorOf(
              await protocolRequest(server, path, {
                method,
                ...(body === undefined ? {} : { body }),
              }),
            ),
          ).resolves.toEqual({
            status: 401,
            body: {
              kind: 'protocol-error',
              code: 'AUTHENTICATION_REQUIRED',
              message: 'authentication is required',
            },
          });
        }
      },
    );
    expect(ceremonies).toBe(0);
  });

  it.each([
    ['is not JSON', '{"method":'],
    ['is JSON but not a ceremony request', '{"payload":{}}'],
  ])(
    'refuses an unauthenticated ceremony body that %s as needing authentication without running a ceremony',
    async (_case, body) => {
      let ceremonies = 0;
      await withListener(
        listenerTestOptions({
          ceremony: async (request) => {
            ceremonies += 1;
            return { kind: 'ceremony-result', method: request.method, payload: {} };
          },
        }),
        async (server) => {
          await expect(
            protocolErrorOf(await protocolRequest(server, '/stendar/v1/ceremonies', { body })),
          ).resolves.toEqual({
            status: 401,
            body: {
              kind: 'protocol-error',
              code: 'AUTHENTICATION_REQUIRED',
              message: 'authentication is required',
            },
          });
        },
      );
      expect(ceremonies).toBe(0);
    },
  );

  it('refuses an authenticated ceremony whose method the listener does not offer as malformed framing without running it', async () => {
    let ceremonies = 0;
    await withListener(
      listenerTestOptions({
        ceremonyMethods: ['identity.authenticator.recover'],
        ceremony: async (request) => {
          ceremonies += 1;
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
      async (server) => {
        await expect(
          protocolErrorOf(
            await protocolRequest(server, '/stendar/v1/ceremonies', {
              secret: 'fixture-token',
              body: JSON.stringify({ method: 'identity.session.end', payload: {} }),
            }),
          ),
        ).resolves.toEqual({
          status: 400,
          body: {
            kind: 'protocol-error',
            code: 'MALFORMED_FRAME',
            message: 'ceremony request framing is malformed',
          },
        });
      },
    );
    expect(ceremonies).toBe(0);
  });

  it('refuses an unauthenticated ceremony body over the request limit before running the ceremony', async () => {
    let ceremonies = 0;
    await withListener(
      listenerTestOptions({
        requestBytes: 256,
        ceremony: async (request) => {
          ceremonies += 1;
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
      async (server) => {
        await expect(
          protocolErrorOf(
            await protocolRequest(server, '/stendar/v1/ceremonies', {
              body: JSON.stringify({
                method: 'identity.authentication.begin',
                payload: { padding: 'x'.repeat(300) },
              }),
            }),
          ),
        ).resolves.toEqual({
          status: 413,
          body: {
            kind: 'protocol-error',
            code: 'REQUEST_BODY_TOO_LARGE',
            message: 'request body exceeds the negotiated limit',
          },
        });
      },
    );
    expect(ceremonies).toBe(0);
  });

  it('returns the whole result of an unauthenticated pre-session ceremony other than enrollment begin', async () => {
    const challenge = { kind: 'challenge', challengeId: 'challenge-1', nonce: 'bm9uY2U=' };
    await withListener(
      listenerTestOptions({
        ceremony: async (request) => ({
          kind: 'ceremony-result',
          method: request.method,
          payload: challenge,
        }),
      }),
      async (server) => {
        const response = await protocolRequest(server, '/stendar/v1/ceremonies', {
          body: JSON.stringify({ method: 'identity.authentication.begin', payload: {} }),
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
          kind: 'ceremony-result',
          method: 'identity.authentication.begin',
          payload: challenge,
        });
      },
    );
  });

  it('returns the startup nonce in the liveness answer when the runtime has one', async () => {
    const startupNonce = 'startup-nonce-0123456789';
    await withListener(listenerTestOptions({ startupNonce }), async (server) => {
      await expect(clientFor(server).liveness()).resolves.toEqual({
        kind: 'live',
        startupNonce,
      });
    });
  });

  it('returns the availability, restoring unit and blocker that the describe port reports', async () => {
    const blocker = {
      revision: 'blocker.v1',
      kind: 'blocker',
      code: 'FIXTURE_BLOCKED',
      retryable: true,
      message: 'fixture operation is blocked',
    } as const;
    await withListener(
      listenerTestOptions({
        describe: () => ({
          contract: fixtureOperation,
          artifact: fixtureContractArtifact,
          availability: 'limited',
          restoringUnit: 'M2',
          blocker,
        }),
      }),
      async (server) => {
        await expect(clientFor(server).describe(fixtureOperation.operationId)).resolves.toEqual({
          kind: 'operation-described',
          contract: fixtureOperation,
          artifact: fixtureContractArtifact,
          availability: 'limited',
          restoringUnit: 'M2',
          blocker,
        });
      },
    );
  });

  it('lists the operations that its operations port scopes to the authenticated principal', async () => {
    const principals: VerifiedPrincipalContext[] = [];
    const listing = {
      operationId: fixtureOperation.operationId,
      availability: 'limited',
      restoringUnit: 'M2',
      blocker: null,
    } as const;
    await withListener(
      listenerTestOptions({
        operations: (principal) => {
          principals.push(principal);
          return [listing];
        },
      }),
      async (server) => {
        await expect(clientFor(server).capabilities()).resolves.toMatchObject({
          kind: 'capabilities',
          operations: [listing],
        });
      },
    );
    expect(principals).toEqual([fixturePrincipal]);
  });

  it.each([
    {
      shape: undefined,
      identity: { requestId: 'request-unavailable' },
      code: 'OPERATION_UNAVAILABLE',
      field: 'operation',
      message: 'operation is not available',
      tracedRequestId: 'request-unavailable',
    },
    {
      shape: undefined,
      identity: {},
      code: 'OPERATION_UNAVAILABLE',
      field: 'operation',
      message: 'operation is not available',
      tracedRequestId: 'unknown-operation',
    },
    {
      shape: 'contract-mismatch',
      identity: { requestId: 'request-mismatch' },
      code: 'OPERATION_CONTRACT_MISMATCH',
      field: 'operation',
      message: 'operation contract does not match the accepted contract',
      tracedRequestId: 'request-mismatch',
    },
    {
      shape: 'contract-mismatch',
      identity: {},
      code: 'OPERATION_CONTRACT_MISMATCH',
      field: 'operation',
      message: 'operation contract does not match the accepted contract',
      tracedRequestId: 'contract-mismatch',
    },
    {
      shape: 'durable',
      identity: { requestId: 'request-durable' },
      code: 'DURABLE_IDENTITY_REQUIRED',
      field: 'idempotencyKey',
      message: 'idempotencyKey is required for durable acceptance',
      tracedRequestId: 'request-durable',
    },
    {
      shape: 'durable',
      identity: { idempotencyKey: 'intent-durable' },
      code: 'DURABLE_IDENTITY_REQUIRED',
      field: 'requestId',
      message: 'requestId is required for durable acceptance',
      tracedRequestId: 'missing-request-id',
    },
  ] as const)(
    'answers an invocation the listener rejects itself as $code on $field with a complete non-retryable rejection traced to $tracedRequestId',
    async ({ shape, identity, code, field, message, tracedRequestId }) => {
      let invocations = 0;
      await withListener(
        listenerTestOptions({
          invocationExecutionShape: () => shape,
          invoke: async () => {
            invocations += 1;
            throw new Error('fixture invocation must not run');
          },
        }),
        async (server) => {
          await expect(
            clientFor(server).invoke({ operation: fixtureOperation, input: {}, ...identity }),
          ).resolves.toEqual({
            revision: 'invocation-rejected.v1',
            kind: 'invocation-rejected',
            code,
            retryable: false,
            fieldIssues: [
              { revision: 'field-issue.v1', kind: 'field-issue', path: [field], code, message },
            ],
            nextActions: [],
            trace: {
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: matching.stringMatching(/^trace_[a-f0-9]{64}$/),
              requestId: tracedRequestId,
            },
          });
        },
      );
      expect(invocations).toBe(0);
    },
  );

  it('delivers an answer of exactly the response limit and refuses one a byte longer', async () => {
    const describeOptions = (responseBytes: number) =>
      listenerTestOptions({
        responseBytes,
        describe: () => ({ contract: fixtureOperation, artifact: { fill: 'x' } }),
      });
    const describeAnswer = async (responseBytes: number) =>
      withListener(describeOptions(responseBytes), async (server) => {
        const response = await protocolRequest(
          server,
          `/stendar/v1/operations/${fixtureOperation.operationId}`,
          { secret: 'fixture-token', body: '{}' },
        );
        return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
      });
    const unbounded = await describeAnswer(2048);
    expect(unbounded.status).toBe(200);
    const answerBytes = unbounded.bytes.byteLength;
    await expect(describeAnswer(answerBytes)).resolves.toEqual(unbounded);
    const overLimit = await describeAnswer(answerBytes - 1);
    expect(overLimit.status).toBe(500);
    expect(JSON.parse(overLimit.bytes.toString('utf8'))).toEqual({
      kind: 'protocol-error',
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response exceeds the negotiated limit',
    });
  });

  it('labels an answer, a protocol error and the over-limit error as JSON', async () => {
    await withListener(
      listenerTestOptions({
        responseBytes: 128,
        describe: () => ({ contract: fixtureOperation, artifact: { fill: 'x'.repeat(1024) } }),
      }),
      async (server) => {
        const answers = [
          await server.fetch('/stendar/v1/live', { headers: { 'stendar-protocol-major': '1' } }),
          await protocolRequest(server, '/stendar/v1/capabilities'),
          await protocolRequest(server, `/stendar/v1/operations/${fixtureOperation.operationId}`, {
            secret: 'fixture-token',
            body: '{}',
          }),
        ];
        expect(answers.map((answer) => answer.status)).toEqual([200, 401, 500]);
        expect(answers.map((answer) => answer.headers.get('content-type'))).toEqual([
          'application/json',
          'application/json',
          'application/json',
        ]);
      },
    );
  });

  it('admits requests again once the rate window has fully passed, and not a millisecond before', async () => {
    await withClockAt(async (setElapsedMs) => {
      await withListener(
        listenerTestOptions({ maximumRequestsPerWindow: 1, rateLimitWindowMs: 1000 }),
        async (server) => {
          const liveness = async () =>
            protocolErrorOf(
              await server.fetch('/stendar/v1/live', {
                headers: { 'stendar-protocol-major': '1' },
              }),
            );
          await expect(liveness()).resolves.toEqual({ status: 200, body: { kind: 'live' } });
          setElapsedMs(999);
          await expect(liveness()).resolves.toEqual({ status: 429, body: rateLimited });
          setElapsedMs(1000);
          await expect(liveness()).resolves.toEqual({ status: 200, body: { kind: 'live' } });
          setElapsedMs(1999);
          await expect(liveness()).resolves.toEqual({ status: 429, body: rateLimited });
        },
      );
    });
  });

  it('bounds authentications in progress even after the rate window resets, and frees the slot once authentication finishes', async () => {
    let authentications = 0;
    let started = (): void => undefined;
    const authenticationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish = (): void => undefined;
    const authenticationFinished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await withClockAt(async (setElapsedMs) => {
      await withListener(
        listenerTestOptions({
          maximumRequestsPerWindow: 1,
          rateLimitWindowMs: 1000,
          authenticate: async () => {
            authentications += 1;
            if (authentications === 1) {
              started();
              await authenticationFinished;
            }
            return fixturePrincipal;
          },
        }),
        async (server) => {
          const capabilities = () =>
            protocolRequest(server, '/stendar/v1/capabilities', { secret: 'fixture-token' });
          const first = capabilities();
          await authenticationStarted;
          setElapsedMs(1000);
          await expect(protocolErrorOf(await capabilities())).resolves.toEqual({
            status: 429,
            body: rateLimited,
          });
          expect(authentications).toBe(1);
          finish();
          expect((await first).status).toBe(200);
          setElapsedMs(2000);
          expect((await capabilities()).status).toBe(200);
          expect(authentications).toBe(2);
        },
      );
    });
  });

  it('refuses an authenticated request over the authenticated allowance even when the authentication window has just reset', async () => {
    let authentications = 0;
    await withClockAt(async (setElapsedMs) => {
      await withListener(
        listenerTestOptions({
          maximumRequestsPerWindow: 2,
          rateLimitWindowMs: 1000,
          authenticate: (credential, request) => {
            authentications += 1;
            return listenerTestOptions().authenticate(credential, request);
          },
        }),
        async (server) => {
          const statusWith = async (secret: string) =>
            (await protocolRequest(server, '/stendar/v1/capabilities', { secret })).status;
          setElapsedMs(1000);
          const statuses = [await statusWith('invalid-token')];
          setElapsedMs(1500);
          statuses.push(await statusWith('fixture-token'));
          setElapsedMs(2000);
          statuses.push(await statusWith('fixture-token'), await statusWith('fixture-token'));
          expect(statuses).toEqual([401, 200, 200, 429]);
        },
      );
    });
    expect(authentications).toBe(4);
  });
});

describe('installation-authenticated TLS local IPC listener', () => {
  const withSocketPath = async <T>(operation: (socketPath: string) => Promise<T>): Promise<T> => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-path-'));
    try {
      return await operation(join(root, 'ipc', 'runtime.sock'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  const listenAt = async (
    socketPath: string,
    options: Partial<TlsLocalIpcClientProtocolListenerOptions> = {},
  ): Promise<TlsLocalIpcClientProtocolListener> =>
    createTlsLocalIpcClientProtocolListener({
      ...listenerTestOptions(),
      socketPath,
      secureContext: (await createTlsListenerIdentity()).secureContext,
      ...options,
    });

  const refusalOf = (starting: Promise<TlsLocalIpcClientProtocolListener>): Promise<unknown> =>
    starting.then(
      async (listener) => {
        await listener.close();
        return undefined;
      },
      (cause: unknown) => cause,
    );

  const livenessStatusAt = async (socketPath: string): Promise<number> =>
    (
      await fetchOverLocalIpc(socketPath, '/stendar/v1/live', {
        headers: { 'stendar-protocol-major': '1' },
      })
    ).status;

  const listenOn = (server: NetServer, path: string): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });

  const staleSocketAt = async (path: string, mode: number): Promise<void> => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await using holder = createNetServer();
    await listenOn(holder, `${path}.holder`);
    await link(`${path}.holder`, path);
    await chmod(path, mode);
  };

  const tlsHandshake = (
    socketPath: string,
    options: Pick<ConnectionOptions, 'maxVersion' | 'ALPNProtocols'>,
  ): Promise<string | false | null> =>
    new Promise((resolve, reject) => {
      const socket = connectToLocalIpc(socketPath, options);
      socket.once('secureConnect', () => {
        resolve(socket.alpnProtocol);
        socket.destroy();
      });
      socket.once('error', reject);
    });

  it('declares Unix sockets and Windows named pipes as the platform endpoints', () => {
    expect(
      localIpcEndpoint({
        platform: 'linux',
        unixSocketPath: '/state/ipc/runtime.sock',
        windowsPipePath: String.raw`\\.\pipe\stendar-runtime`,
      }),
    ).toEqual({
      kind: 'unix-domain-socket',
      path: '/state/ipc/runtime.sock',
    });
    expect(
      localIpcEndpoint({
        platform: 'win32',
        unixSocketPath: '/state/ipc/runtime.sock',
        windowsPipePath: String.raw`\\.\pipe\stendar-runtime`,
      }),
    ).toEqual({
      kind: 'windows-named-pipe',
      path: String.raw`\\.\pipe\stendar-runtime`,
    });
  });

  it('serves the client group from a 0750 socket directory with a 0660 socket when asked for group access', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-group-'));
    try {
      const socketDirectory = join(root, 'ipc');
      await mkdir(socketDirectory, { mode: 0o750 });
      await chmod(socketDirectory, 0o750);
      const identity = await createTlsListenerIdentity();
      const listener = await createTlsLocalIpcClientProtocolListener({
        ...listenerTestOptions(),
        socketPath: join(socketDirectory, 'runtime.sock'),
        socketAccess: 'owner-and-group',
        secureContext: identity.secureContext,
      });
      try {
        expect((await stat(socketDirectory)).mode & 0o777).toBe(0o750);
        expect((await stat(listener.socketPath)).mode & 0o777).toBe(0o660);
      } finally {
        await listener.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a socket directory that other accounts can read, even with group access', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-group-'));
    try {
      const socketDirectory = join(root, 'ipc');
      await mkdir(socketDirectory, { mode: 0o755 });
      await chmod(socketDirectory, 0o755);
      const identity = await createTlsListenerIdentity();
      await expect(
        closeOnceStarted(
          createTlsLocalIpcClientProtocolListener({
            ...listenerTestOptions(),
            socketPath: join(socketDirectory, 'runtime.sock'),
            socketAccess: 'owner-and-group',
            secureContext: identity.secureContext,
          }),
        ),
      ).rejects.toEqual(new InsecureLocalIpcDirectory({ path: socketDirectory, mode: '0755' }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to serve from a group-readable socket directory with the observed mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-permissions-'));
    try {
      const socketDirectory = join(root, 'ipc');
      await mkdir(socketDirectory, { mode: 0o750 });
      await chmod(socketDirectory, 0o750);
      expect((await stat(socketDirectory)).mode & 0o777).toBe(0o750);
      const identity = await createTlsListenerIdentity();
      await expect(
        closeOnceStarted(
          createTlsLocalIpcClientProtocolListener({
            ...listenerTestOptions(),
            socketPath: join(socketDirectory, 'runtime.sock'),
            secureContext: identity.secureContext,
          }),
        ),
      ).rejects.toEqual(
        new InsecureLocalIpcDirectory({
          path: socketDirectory,
          mode: '0750',
        }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['owner', 0o700, 0o600],
    ['owner-and-group', 0o750, 0o660],
  ] as const)(
    'creates a missing socket directory and its socket with only the permissions that %s access grants',
    async (socketAccess, directoryMode, socketMode) => {
      const previousUmask = process.umask(0o022);
      try {
        await withSocketPath(async (socketPath) => {
          const listener = await listenAt(socketPath, { socketAccess });
          try {
            expect((await stat(dirname(socketPath))).mode & 0o777).toBe(directoryMode);
            expect((await stat(socketPath)).mode & 0o777).toBe(socketMode);
          } finally {
            await listener.close();
          }
        });
      } finally {
        process.umask(previousUmask);
      }
    },
  );

  it('refuses a socket directory reached through a symbolic link', async () => {
    await withSocketPath(async (socketPath) => {
      const socketDirectory = dirname(socketPath);
      const target = `${socketDirectory}-target`;
      await mkdir(target, { mode: 0o700 });
      await symlink(target, socketDirectory);
      const refused = await refusalOf(listenAt(socketPath));
      expect(refused).toBeInstanceOf(InsecureLocalIpcDirectory);
      expect(refused).toMatchObject({ path: socketDirectory });
    });
  });

  it('refuses a socket directory that another account owns, even when only its owner can enter it', async () => {
    await withSocketPath(async (socketPath) => {
      const ownUid = process.getuid?.() ?? 0;
      const otherAccount = vi.spyOn(process, 'getuid').mockReturnValue(ownUid + 1);
      try {
        expect(await refusalOf(listenAt(socketPath))).toEqual(
          new InsecureLocalIpcDirectory({ path: dirname(socketPath), mode: '0700' }),
        );
      } finally {
        otherAccount.mockRestore();
      }
    });
  });

  it('refuses a socket directory when the system cannot report which account the listener runs as', async () => {
    await withSocketPath(async (socketPath) => {
      const getuid = process.getuid;
      delete process.getuid;
      try {
        expect(await refusalOf(listenAt(socketPath))).toEqual(
          new InsecureLocalIpcDirectory({ path: dirname(socketPath), mode: '0700' }),
        );
      } finally {
        Reflect.set(process, 'getuid', getuid);
      }
    });
  });

  it('refuses a socket name too long for the file system on every attempt, binding nothing in the socket directory', async () => {
    await withSocketPath(async (socketPath) => {
      const socketDirectory = dirname(socketPath);
      const longSocketPath = join(socketDirectory, 's'.repeat(300));
      const refusals = [
        await refusalOf(listenAt(longSocketPath)),
        await refusalOf(listenAt(longSocketPath)),
      ];
      expect(refusals).toEqual([
        matching.objectContaining({ code: 'ENAMETOOLONG' }),
        matching.objectContaining({ code: 'ENAMETOOLONG' }),
      ]);
      await expect(readdir(socketDirectory)).resolves.toEqual([]);
    });
  });

  it('refuses to replace a regular file at the socket path and leaves the file in place', async () => {
    await withSocketPath(async (socketPath) => {
      await mkdir(dirname(socketPath), { mode: 0o700 });
      await writeFile(socketPath, 'not a socket', { mode: 0o600 });
      expect(await refusalOf(listenAt(socketPath))).toEqual(
        new InsecureLocalIpcSocket({ path: socketPath, mode: '0600' }),
      );
      await expect(readFile(socketPath, 'utf8')).resolves.toBe('not a socket');
    });
  });

  it('refuses to replace a stale socket that other accounts can reach and leaves it in place', async () => {
    await withSocketPath(async (socketPath) => {
      await staleSocketAt(socketPath, 0o666);
      expect(await refusalOf(listenAt(socketPath))).toEqual(
        new InsecureLocalIpcSocket({ path: socketPath, mode: '0666' }),
      );
      expect((await lstat(socketPath)).isSocket()).toBe(true);
    });
  });

  it('replaces a stale socket that no listener answers on and serves from its path', async () => {
    await withSocketPath(async (socketPath) => {
      await staleSocketAt(socketPath, 0o600);
      const listener = await listenAt(socketPath);
      try {
        await expect(livenessStatusAt(socketPath)).resolves.toBe(200);
      } finally {
        await listener.close();
      }
    });
  });

  it('keeps a running listener as the only owner of its socket path, reachable, until it closes', async () => {
    await withSocketPath(async (socketPath) => {
      const running = await listenAt(socketPath);
      try {
        expect(await refusalOf(listenAt(socketPath))).toEqual(
          new LocalIpcSocketOccupied({ path: socketPath }),
        );
        await expect(livenessStatusAt(socketPath)).resolves.toBe(200);
      } finally {
        await running.close();
      }
      const replacement = await listenAt(socketPath);
      await replacement.close();
    });
  });

  it('refuses to start while another listener for the same socket path is still starting, and leaves that listener and its socket in place', async () => {
    await withSocketPath(async (socketPath) => {
      const ownUid = process.getuid?.() ?? 0;
      let accountCheckReleased = false;
      let selfTestArrived = (): void => undefined;
      const selfTestConnection = new Promise<void>((resolve) => {
        selfTestArrived = resolve;
      });
      await using startup = new AsyncDisposableStack();
      const stillStarting = listenAt(socketPath, {
        peerUidReader: () => {
          if (accountCheckReleased) return ownUid;
          selfTestArrived();
          return ownUid + 1;
        },
      });
      startup.defer(async () => {
        await refusalOf(stillStarting);
      });
      await Promise.race([selfTestConnection, stillStarting]);
      const socketWhileStarting = await lstat(socketPath);
      expect(await refusalOf(listenAt(socketPath))).toEqual(
        new LocalIpcStartupOccupied({ path: socketPath }),
      );
      const socketAfterRefusal = await lstat(socketPath);
      expect({ socket: socketAfterRefusal.isSocket(), inode: socketAfterRefusal.ino }).toEqual({
        socket: true,
        inode: socketWhileStarting.ino,
      });
      accountCheckReleased = true;
      const ownConnection = rawTlsExchange(socketPath);
      await stillStarting.finally(() => {
        ownConnection.close();
      });
      await expect(livenessStatusAt(socketPath)).resolves.toBe(200);
    });
  });

  it('releases the socket path, the startup lease and every server it opened when startup fails after binding', async () => {
    await withSocketPath(async (socketPath) => {
      const pipesBefore = await settledOpenPipes();
      const refused = await refusalOf(
        listenAt(socketPath, {
          peerUidReader: () => {
            throw new PeerUidUnavailable({ reason: 'fixture' });
          },
        }),
      );
      expect(refused).toBeInstanceOf(PeerAccountSelfTestFailed);
      await expect(lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect.poll(openPipes).toBe(pipesBefore);
      const replacement = await listenAt(socketPath);
      await replacement.close();
    });
  });

  it('refuses a client that offers only TLS 1.2', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      await expect(
        tlsHandshake(server.socketPath, {
          maxVersion: 'TLSv1.2',
          ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
        }),
      ).rejects.toMatchObject({ code: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });
    });
  });

  it('refuses a client that offers only another application protocol', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      await expect(
        tlsHandshake(server.socketPath, { ALPNProtocols: ['http/1.1'] }),
      ).rejects.toMatchObject({ code: 'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL' });
      await expect(
        tlsHandshake(server.socketPath, {
          ALPNProtocols: ['http/1.1', CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
        }),
      ).resolves.toBe(CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL);
    });
  });

  it('serves the installation certificate through the custody installation identity secure context', async () => {
    const values = new Map<string, string>();
    const custody = createProtectedSecretCustodyResource({
      get: (secretRef) => Effect.succeed(values.get(secretRef) ?? null),
      set: (secretRef, value) =>
        Effect.sync(() => {
          values.set(secretRef, value);
        }),
      remove: (secretRef) => Effect.sync(() => values.delete(secretRef)),
    });
    const key = await Effect.runPromise(
      custody.generate({
        purpose: 'installation-identity',
        rotation: 'forbid',
        installationStaging: {
          installationId: 'installation-listener-test',
          stagingId: 'staging-listener-test',
        },
      }),
    );
    const certificatePem = pemCertificate(
      await encodeInstallationCertificate({
        installationId: 'installation-listener-test',
        publicKeyPem: key.publicKeyPem,
        notBefore: new Date('2026-09-22T12:00:00.000Z'),
        serial: Uint8Array.from([1, 2, 3, 4]),
        sign: (payload) =>
          Effect.runPromise(custody.sign({ purpose: 'installation-identity', payload })),
      }),
    );
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-custody-'));
    const socketPath = join(root, 'ipc', 'runtime.sock');
    try {
      const listener = await createTlsLocalIpcClientProtocolListener({
        ...listenerTestOptions(),
        socketPath,
        secureContext: await Effect.runPromise(
          custody.installationIdentitySecureContext({ certificatePem }),
        ),
      });
      try {
        const client = createClientProtocolClient({
          protocolMajor: 1,
          transport: createPinnedLocalIpcClientProtocolTransport({
            socketPath,
            trustRecordReader: {
              read: () =>
                Effect.succeed({
                  certificatePem,
                  generation: 1,
                  publicKeyFingerprint: key.fingerprint,
                }),
            },
          }),
        });

        await expect(client.liveness()).resolves.toEqual({ kind: 'live' });
      } finally {
        await listener.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serves enrollment begin over pinned TLS without a credential and returns only the enrollment kind', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-client-'));
    const identity = await createTlsListenerIdentity();
    const socketPath = join(root, 'ipc', 'runtime.sock');
    const enrollmentState = {
      kind: 'uninitialized',
      attemptId: 'attempt-1',
      version: 4,
      expiresAt: '2026-09-25T18:00:00.000Z',
    };
    const listener = await createTlsLocalIpcClientProtocolListener({
      ...listenerTestOptions({
        ceremony: async (request) => ({
          kind: 'ceremony-result',
          method: request.method,
          payload: enrollmentState,
        }),
      }),
      socketPath,
      secureContext: identity.secureContext,
    });
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: createPinnedLocalIpcClientProtocolTransport({
        socketPath,
        trustRecordReader: {
          read: () =>
            Effect.succeed({
              certificatePem: identity.certificatePem,
              generation: 1,
              publicKeyFingerprint: identity.fingerprint,
            }),
        },
      }),
    });
    try {
      await expect(
        client.ceremony({
          method: 'identity.enrollment.begin',
          payload: {},
        }),
      ).resolves.toEqual({
        kind: 'ceremony-result',
        method: 'identity.enrollment.begin',
        payload: { kind: 'uninitialized' },
      });
      await expect(client.capabilities()).rejects.toMatchObject({
        name: 'ClientProtocolError',
        code: 'AUTHENTICATION_REQUIRED',
      });
    } finally {
      await listener.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a replacement listener reachable during concurrent normal shutdown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-restart-'));
    const identity = await createTlsListenerIdentity();
    const socketPath = join(root, 'ipc', 'runtime.sock');
    const first = await createTlsLocalIpcClientProtocolListener({
      ...listenerTestOptions(),
      socketPath,
      secureContext: identity.secureContext,
    });
    const closing = first.close();
    const replacement = (async () => {
      for (;;) {
        try {
          return await createTlsLocalIpcClientProtocolListener({
            ...listenerTestOptions(),
            socketPath,
            secureContext: identity.secureContext,
          });
        } catch (cause) {
          if (cause instanceof LocalIpcStartupOccupied || cause instanceof LocalIpcSocketOccupied) {
            await new Promise((resolve) => {
              setTimeout(resolve, 1);
            });
            continue;
          }
          throw cause;
        }
      }
    })();
    const second = await replacement;
    try {
      await closing;
      const client = createClientProtocolClient({
        protocolMajor: 1,
        transport: createPinnedLocalIpcClientProtocolTransport({
          socketPath,
          credential: {
            kind: 'non-human-credential',
            secret: 'fixture-token',
          },
          trustRecordReader: {
            read: () =>
              Effect.succeed({
                certificatePem: identity.certificatePem,
                generation: 1,
                publicKeyFingerprint: identity.fingerprint,
              }),
          },
        }),
      });
      await expect(client.capabilities()).resolves.toMatchObject({
        kind: 'capabilities',
      });
    } finally {
      await second.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('sends no application bytes when the trust record fingerprint mismatches', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-mismatch-'));
    const socketDirectory = join(root, 'ipc');
    const socketPath = join(socketDirectory, 'runtime.sock');
    await mkdir(socketDirectory, { mode: 0o700 });
    const identity = await createTlsListenerIdentity();
    let applicationBytes = 0;
    const server = createTlsServer({
      cert: identity.certificatePem,
      key: identity.privateKeyPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
    });
    server.on('secureConnection', (socket) => {
      socket.on('data', (bytes: Buffer) => {
        applicationBytes += bytes.byteLength;
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    try {
      const client = createClientProtocolClient({
        protocolMajor: 1,
        transport: createPinnedLocalIpcClientProtocolTransport({
          socketPath,
          credential: {
            kind: 'non-human-credential',
            secret: 'fixture-token',
          },
          trustRecordReader: {
            read: () =>
              Effect.succeed({
                certificatePem: identity.certificatePem,
                generation: 1,
                publicKeyFingerprint: '0'.repeat(64),
              }),
          },
        }),
      });

      await expect(client.capabilities()).rejects.toMatchObject({
        code: 'INSTALLATION_IDENTITY_MISMATCH',
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      expect(applicationBytes).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((cause) => (cause ? reject(cause) : resolve()));
      });
      await rm(root, { recursive: true, force: true });
    }
  });

  it('still serves a matching client after a mismatched fingerprint on the TLS local IPC listener', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-https-mismatch-'));
    const socketPath = join(root, 'ipc', 'runtime.sock');
    const presented = await createTlsListenerIdentity();
    const listener = await createTlsLocalIpcClientProtocolListener({
      ...listenerTestOptions(),
      socketPath,
      secureContext: presented.secureContext,
    });
    const mismatched = createClientProtocolClient({
      protocolMajor: 1,
      transport: createPinnedLocalIpcClientProtocolTransport({
        socketPath,
        credential: {
          kind: 'non-human-credential',
          secret: 'fixture-token',
        },
        trustRecordReader: {
          read: () =>
            Effect.succeed({
              certificatePem: presented.certificatePem,
              generation: 1,
              publicKeyFingerprint: '0'.repeat(64),
            }),
        },
      }),
    });
    const matched = createClientProtocolClient({
      protocolMajor: 1,
      transport: createPinnedLocalIpcClientProtocolTransport({
        socketPath,
        credential: {
          kind: 'non-human-credential',
          secret: 'fixture-token',
        },
        trustRecordReader: {
          read: () =>
            Effect.succeed({
              certificatePem: presented.certificatePem,
              generation: 1,
              publicKeyFingerprint: presented.fingerprint,
            }),
        },
      }),
    });
    try {
      await expect(mismatched.capabilities()).rejects.toMatchObject({
        code: 'INSTALLATION_IDENTITY_MISMATCH',
      });
      await expect(matched.capabilities()).resolves.toMatchObject({ kind: 'capabilities' });
    } finally {
      await listener.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not attempt a connection when the trust record is unavailable', async () => {
    let reads = 0;
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: createPinnedLocalIpcClientProtocolTransport({
        socketPath: '/tmp/stendar-unreachable.sock',
        credential: {
          kind: 'non-human-credential',
          secret: 'fixture-token',
        },
        trustRecordReader: {
          read: () =>
            Effect.sync(() => {
              reads += 1;
              throw new Error('missing trust record');
            }),
        },
      }),
    });

    await expect(client.capabilities()).rejects.toMatchObject({
      code: 'INSTALLATION_TRUST_UNAVAILABLE',
    });
    expect(reads).toBe(1);
  });
});

describe('client protocol listener unfinished TLS handshakes', () => {
  const connectWithoutHandshake = (server: TlsLocalIpcTestListener) =>
    rawSocketExchange(new Socket().connect(server.socketPath));

  const closeTiming = (closedAfterMs: number | undefined, limitMs: number): string => {
    if (closedAfterMs === undefined) return 'still open';
    const onTime = closedAfterMs >= limitMs - 50 && closedAfterMs <= limitMs + 1000;
    return onTime ? 'on time' : `closed after ${closedAfterMs} ms`;
  };

  const livenessStatus = async (server: TlsLocalIpcTestListener): Promise<number> =>
    (await server.fetch('/stendar/v1/live', { headers: { 'stendar-protocol-major': '1' } })).status;

  it('closes a connection that has not finished the TLS handshake after 10 seconds, even while it keeps sending', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      const silent = connectWithoutHandshake(server);
      const sending = connectWithoutHandshake(server);
      sending.write('\u0016\u0003\u0001\u0002');
      const keepSending = setInterval(() => {
        sending.write('\u0000');
      }, 500);
      try {
        const closedAfter = await Promise.all([
          silent.closedWithin(15_000),
          sending.closedWithin(15_000),
        ]);
        expect(closedAfter.map((closedAfterMs) => closeTiming(closedAfterMs, 10_000))).toEqual([
          'on time',
          'on time',
        ]);
      } finally {
        clearInterval(keepSending);
        silent.close();
        sending.close();
      }
    });
  });

  it('refuses a connection while 32 others are still in the TLS handshake, and serves clients that finished theirs', async () => {
    await withListener(listenerTestOptions(), async (server) => {
      await expect(livenessStatus(server)).resolves.toBe(200);
      const connected = rawHttpExchange(server);
      connected.write(ceremonyRequest());
      await expect(connected.statuses(1, 2000)).resolves.toEqual([200]);
      const unfinished = Array.from({ length: 32 }, () => connectWithoutHandshake(server));
      const refused = connectWithoutHandshake(server);
      try {
        await expect(refused.closedWithin(2000)).resolves.toEqual(matching.any(Number));
        await expect(
          Promise.all(unfinished.map((connection) => connection.closedWithin(100))),
        ).resolves.toEqual(unfinished.map(() => undefined));
        connected.write(ceremonyRequest());
        await expect(connected.statuses(2, 2000)).resolves.toEqual([200, 200]);
        unfinished[0]?.close();
        await expect.poll(() => livenessStatus(server).catch(() => 'refused')).toBe(200);
      } finally {
        for (const connection of [connected, refused, ...unfinished]) connection.close();
      }
    });
  });

  it.each([
    ['at once without a shutdown bound', 0, {}],
    ['at its shutdown bound', 300, { shutdownBoundMs: 300 }],
  ] as const)(
    'closes a connection that is still in the TLS handshake %s when it closes',
    async (_case, limitMs, overrides) => {
      const listener = await startTlsLocalIpcTestListener(listenerTestOptions(overrides));
      const unfinished = connectWithoutHandshake(listener);
      let closing: Promise<void> | undefined;
      try {
        await expect(livenessStatus(listener)).resolves.toBe(200);
        const closeRequestedAt = Date.now();
        closing = listener.close();
        const closed = (await unfinished.closedWithin(3000)) !== undefined;
        const closedAfterMs = closed ? Date.now() - closeRequestedAt : undefined;
        expect(closeTiming(closedAfterMs, limitMs)).toBe('on time');
      } finally {
        unfinished.close();
        await (closing ?? listener.close());
      }
    },
  );
});

describe('client protocol listener handling time over pinned TLS', () => {
  const slowCeremony =
    (milliseconds: number, finished: { count: number }) =>
    async (request: { readonly method: string }) => {
      await new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
      });
      finished.count += 1;
      return {
        kind: 'ceremony-result' as const,
        method: request.method as 'identity.authentication.complete',
        payload: { slow: true },
      };
    };

  it('answers a request that is still being handled when the socket idle timeout passes', async () => {
    const finished = { count: 0 };
    await withTlsClient(
      {
        requestTimeoutMs: 100,
        maximumWaitMs: 50,
        handlerDeadlineMs: 5000,
        ceremony: slowCeremony(400, finished),
      },
      async ({ client }) => {
        await expect(
          client.ceremony({ method: 'identity.authentication.complete', payload: {} }),
        ).resolves.toEqual({
          kind: 'ceremony-result',
          method: 'identity.authentication.complete',
          payload: { slow: true },
        });
        expect(finished.count).toBe(1);
      },
    );
  });

  it('answers a typed retryable REQUEST_TIMEOUT once handling passes the handler deadline', async () => {
    const finished = { count: 0 };
    await withTlsClient(
      {
        requestTimeoutMs: 100,
        maximumWaitMs: 50,
        handlerDeadlineMs: 300,
        ceremony: slowCeremony(800, finished),
      },
      async ({ client }) => {
        const started = Date.now();
        const refused = await client
          .ceremony({ method: 'identity.authentication.complete', payload: {} })
          .then(
            () => undefined,
            (cause: unknown) => cause,
          );
        expect(refused).toBeInstanceOf(ClientProtocolError);
        expect(refused).toMatchObject({
          status: 503,
          code: 'REQUEST_TIMEOUT',
          message:
            'request handling did not finish within the listener deadline; it may still complete, so retry it',
        });
        expect(Date.now() - started).toBeLessThan(800);
        expect(finished.count).toBe(0);
      },
    );
  });

  it.each(stalledPipelinedRequests('stendar.localhost'))(
    "answers a request still being handled with a typed REQUEST_TIMEOUT, then closes the connection long before Node's 30 s connection check, when a pipelined request behind it stalls in %s",
    async (_part, stalledRequest) => {
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let calls = 0;
      try {
        await withTlsClient(
          {
            requestTimeoutMs: 100,
            maximumWaitMs: 50,
            handlerDeadlineMs: 60_000,
            ceremony: async (request) => {
              calls += 1;
              await gate;
              return { kind: 'ceremony-result', method: request.method, payload: {} };
            },
          },
          async ({ socketPath }) => {
            const body = JSON.stringify({
              method: 'identity.authentication.complete',
              payload: {},
            });
            const exchange = rawTlsExchange(socketPath);
            try {
              exchange.write(
                [
                  'POST /stendar/v1/ceremonies HTTP/1.1',
                  'Host: stendar.localhost',
                  'Content-Type: application/json',
                  'Stendar-Protocol-Major: 1',
                  `Content-Length: ${Buffer.byteLength(body)}`,
                  '',
                  body,
                ].join('\r\n') + stalledRequest,
              );
              await expect(exchange.closedWithin(1500)).resolves.toBeLessThan(1500);
              await expect(exchange.statuses(2, 0)).resolves.toEqual([503]);
              expect(exchange.text()).toContain('"code":"REQUEST_TIMEOUT"');
              expect(exchange.text()).not.toContain('ceremony-result');
              expect(calls).toBe(1);
            } finally {
              exchange.close();
            }
          },
        );
      } finally {
        open();
      }
    },
  );

  it('closes the connection of a client that stops reading, instead of holding its queued answers open, once every pipelined request is fully received and answered', async () => {
    const { serverConnections, closedAfterMs } = await clientThatStopsReading({
      pipelinedRequests: 40,
      lastHandlerHangs: false,
      withServer: withTlsRawServer,
    });
    expect(serverConnections).toBe(1);
    expect(closedAfterMs).toBeLessThan(1000);
  });

  it('closes the connection of a client that never reads within a deadline its trickled bytes cannot extend, once a pipelined request stalls behind a request still being handled', async () => {
    const [[, stalledHeaders]] = stalledPipelinedRequests('stendar.localhost');
    const { serverConnections, writesWhileClosing, closedAfterClosingStartedMs } =
      await clientThatTricklesAStalledRequestWithoutReading({
        answeredRequests: 40,
        stalledHeaders,
        withServer: withTlsRawServer,
      });
    expect(serverConnections).toBe(1);
    expect(writesWhileClosing).toBeGreaterThan(0);
    expect(closedAfterClosingStartedMs).toBeLessThan(2 * closingRequestTimeoutMs);
  });

  it('delivers every queued answer to a client that resumes reading after a pipelined request stalls with no request still being handled', async () => {
    const [[, stalledHeaders]] = stalledPipelinedRequests('stendar.localhost');
    await expect(
      answersReadAfterAStallWithNothingBeingHandled({
        pipelinedRequests: 40,
        stalledHeaders,
        withServer: withTlsRawServer,
      }),
    ).resolves.toEqual(Array.from({ length: 40 }, () => 200));
  });

  it.each(stalledPipelinedRequests('stendar.localhost'))(
    'answers a stalled request the client completes after the connection starts closing with a typed REQUEST_TIMEOUT, without running its handler, when the stall was in %s',
    async (_part, stalledRequest, completion) => {
      const { statuses, handled, text } = await answersReadAfterCompletingAStalledRequest({
        pipelinedRequests: 40,
        stalledRequest,
        completion,
        withServer: withTlsRawServer,
      });
      expect(statuses).toEqual([...Array.from({ length: 40 }, () => 200), 503]);
      expect(text).toContain('"code":"REQUEST_TIMEOUT"');
      expect(text).toContain('a later request on this connection stalled');
      expect(handled).toBe(40);
    },
  );

  it('answers an authenticated invocation whose body completes after the connection starts closing with a typed REQUEST_TIMEOUT, without authenticating it, so it is never invoked', async () => {
    const [stalledRequest, completion] = stalledInvocationBody('stendar.localhost');
    const invocationsAuthenticated: string[] = [];
    const { statuses, text } = await answersReadAfterCompletingAStalledRequest({
      pipelinedRequests: 40,
      stalledRequest,
      completion,
      withServer: withTlsRawServer,
      overrides: {
        authenticate: (credential, request) => {
          if (request.method === 'POST /stendar/v1/invocations')
            invocationsAuthenticated.push(request.method);
          return listenerTestOptions().authenticate(credential, request);
        },
      },
    });
    expect(statuses).toEqual([...Array.from({ length: 40 }, () => 200), 503]);
    expect(text).toContain('"code":"REQUEST_TIMEOUT"');
    expect(text).toContain('a later request on this connection stalled');
    expect(invocationsAuthenticated).toEqual([]);
  });

  it('closes a closing connection at its fixed deadline, running none of the requests it admits, even while the client keeps reading answers and pipelining requests', async () => {
    const [[, stalledHeaders, completion]] = stalledPipelinedRequests('stendar.localhost');
    const { serverConnections, writesWhileClosing, closedAfterClosingStartedMs, handled } =
      await clientThatKeepsReadingAndPipeliningAfterAStall({
        pipelinedRequests: 200,
        stalledHeaders,
        completion,
        withServer: withTlsRawServer,
      });
    expect(serverConnections).toBe(1);
    expect(writesWhileClosing).toBeGreaterThan(0);
    expect(closedAfterClosingStartedMs).toBeLessThan(2 * closingRequestTimeoutMs);
    expect(handled).toBe(200);
  });

  it('still closes a connection whose request body stalls, before any handler deadline', async () => {
    const finished = { count: 0 };
    await withTlsClient(
      {
        requestTimeoutMs: 100,
        maximumWaitMs: 50,
        handlerDeadlineMs: 5000,
        ceremony: slowCeremony(0, finished),
      },
      async ({ socketPath }) => {
        const started = Date.now();
        const closedAfter = await new Promise<number>((resolve, reject) => {
          const socket = connectToLocalIpc(socketPath);
          socket.once('secureConnect', () => {
            socket.write(
              [
                'POST /stendar/v1/ceremonies HTTP/1.1',
                'Host: stendar.localhost',
                'Content-Type: application/json',
                'Stendar-Protocol-Major: 1',
                'Content-Length: 64',
                '',
                '{',
              ].join('\r\n'),
            );
          });
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('stalled request remained open'));
          }, 3000);
          socket.on('data', () => undefined);
          socket.once('close', () => {
            clearTimeout(timer);
            resolve(Date.now() - started);
          });
          socket.once('error', () => undefined);
        });
        expect(closedAfter).toBeLessThan(1000);
        expect(finished.count).toBe(0);
      },
    );
  });
});

describe('client protocol listener answers after the invocation handler ran', () => {
  const invocationResult = (output: Record<string, unknown>) => ({
    revision: 'normalized-invocation-result.v1' as const,
    kind: 'normalized-result' as const,
    output,
    trace: TraceCorrelationSchema.parse({
      revision: 'trace-correlation.v1' as const,
      kind: 'trace-correlation' as const,
      traceId: 'fixture-trace',
      requestId: 'fixture-request',
    }),
  });
  const postHandlerFailures = [
    {
      failure: 'the handler throws',
      overrides: {},
      invoke: async () => {
        throw new Error('fixture handler failed after it ran');
      },
    },
    {
      failure: 'the handler answer exceeds the response limit',
      overrides: {},
      invoke: async () => invocationResult({ padding: 'x'.repeat(4096) }),
    },
    {
      failure: 'the handler passes the handler deadline',
      overrides: { requestTimeoutMs: 100, maximumWaitMs: 50, handlerDeadlineMs: 300 },
      invoke: async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 800);
        });
        return invocationResult({});
      },
    },
  ];

  it('answers each post-handler failure it drives with a shared outcome-unknown protocol code, and between them uses every code in that list', async () => {
    const answered: {
      readonly failure: string;
      readonly status: unknown;
      readonly code: unknown;
    }[] = [];
    for (const { failure, overrides, invoke } of postHandlerFailures) {
      let invocations = 0;
      await withListener(
        listenerTestOptions({
          ...overrides,
          invoke: async () => {
            invocations += 1;
            return invoke();
          },
        }),
        async (server) => {
          const refused = await clientFor(server)
            .invoke({ operation: fixtureOperation, input: {}, requestId: 'request-post-handler' })
            .then(
              () => undefined,
              (cause: unknown) => cause,
            );
          expect(refused).toBeInstanceOf(ClientProtocolError);
          if (refused instanceof ClientProtocolError) {
            answered.push({ failure, status: refused.status, code: refused.code });
            expect(isOutcomeUnknownProtocolCode(refused.code)).toBe(true);
          }
          expect(invocations).toBe(1);
        },
      );
    }
    expect(answered).toEqual([
      { failure: 'the handler throws', status: 500, code: 'MALFORMED_RESPONSE' },
      {
        failure: 'the handler answer exceeds the response limit',
        status: 500,
        code: 'MALFORMED_RESPONSE',
      },
      { failure: 'the handler passes the handler deadline', status: 503, code: 'REQUEST_TIMEOUT' },
    ]);
    expect([...new Set(answered.map(({ code }) => code))].sort()).toEqual(
      [...OUTCOME_UNKNOWN_PROTOCOL_CODES].sort(),
    );
  });
});

describe('the connecting account on a system install', () => {
  it('hands authentication the account that opened the socket, read once at accept', async () => {
    const requests: ClientProtocolAuthenticationRequest[] = [];
    await withListener(
      {
        ...listenerTestOptions({
          authenticate: (credential, request) => {
            requests.push(request);
            return credential.kind === 'non-human-credential' ? fixturePrincipal : undefined;
          },
        }),
        peerUidReader: loadPeerUidReader(),
      },
      async (server) => {
        await expect(clientFor(server).capabilities()).resolves.toMatchObject({
          kind: 'capabilities',
        });
      },
    );
    expect(requests.map((request) => request.peer)).toEqual([
      { kind: 'account', uid: process.getuid?.() },
    ]);
  });

  it('leaves only its listening socket open once the account check of its own test connection passes', async () => {
    const pipesBefore = await settledOpenPipes();
    await withListener({ ...listenerTestOptions(), peerUidReader: loadPeerUidReader() }, () =>
      expect.poll(openPipes).toBe(pipesBefore + 1),
    );
  });

  it('passes no account when the listener has no account check', async () => {
    const requests: ClientProtocolAuthenticationRequest[] = [];
    await withListener(
      listenerTestOptions({
        authenticate: (_credential, request) => {
          requests.push(request);
          return fixturePrincipal;
        },
      }),
      async (server) => {
        await clientFor(server).capabilities();
      },
    );
    expect(requests.map((request) => request.peer)).toEqual([undefined]);
  });

  it('refuses to start when it cannot read the account of its own test connection', async () => {
    await expect(
      closeOnceStarted(
        startTlsLocalIpcTestListener({
          ...listenerTestOptions(),
          peerUidReader: () => {
            throw new PeerUidUnavailable({ reason: 'fixture' });
          },
        }),
      ),
    ).rejects.toEqual(
      new PeerAccountSelfTestFailed({
        reason: 'the listener could not read the connecting account',
      }),
    );
  });

  it('refuses to start when the account check reads a different account for its own connection', async () => {
    await expect(
      closeOnceStarted(
        startTlsLocalIpcTestListener({
          ...listenerTestOptions({ requestTimeoutMs: 200, maximumWaitMs: 50 }),
          peerUidReader: () => (process.getuid?.() ?? 0) + 1,
        }),
      ),
    ).rejects.toEqual(
      new PeerAccountSelfTestFailed({
        reason: 'the listener did not see its own test connection in time',
      }),
    );
  });

  it('refuses to start with an account check when its own test connection cannot complete the TLS handshake', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-self-test-'));
    try {
      const refused = await createTlsLocalIpcClientProtocolListener({
        ...listenerTestOptions(),
        socketPath: join(root, 'ipc', 'runtime.sock'),
        secureContext: createSecureContext({}),
        peerUidReader: loadPeerUidReader(),
      }).then(
        async (listener) => {
          await listener.close();
          return undefined;
        },
        (cause: unknown) => cause,
      );
      expect(refused).toBeInstanceOf(PeerAccountSelfTestFailed);
      expect(refused).toMatchObject({
        reason: 'the listener could not connect to itself',
        cause: matching.any(Error),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to load an addon file that is not the account check', () => {
    expect(() => loadPeerUidReader(join(tmpdir(), 'no-such-peer-uid.node'))).toThrow(
      PeerUidUnavailable,
    );
  });
});

describe('client protocol listener disconnect and close', () => {
  const preSessionCeremony = JSON.stringify({
    method: 'identity.authentication.begin',
    payload: {},
  });

  const unauthenticatedCeremony = (server: TlsLocalIpcTestListener): Promise<Response> =>
    server.fetch('/stendar/v1/ceremonies', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stendar-protocol-major': '1' },
      body: preSessionCeremony,
    });

  const signalled = () => {
    let signal = (): void => undefined;
    const happened = new Promise<void>((resolve) => {
      signal = resolve;
    });
    return { happened, signal: () => signal() };
  };

  const closeOutcomeWithin = async (
    listener: TlsLocalIpcTestListener,
    boundMs: number,
  ): Promise<'closed' | 'still open'> => {
    let bound: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        listener.close().then(() => 'closed' as const),
        new Promise<'still open'>((resolve) => {
          bound = setTimeout(resolve, boundMs, 'still open');
        }),
      ]);
    } finally {
      clearTimeout(bound);
    }
  };

  it('reports the failed check and releases every connection when a check fails while the listener is closing', async () => {
    const pipesBefore = await settledOpenPipes();
    const failedCheck = new Error('fixture check failed');
    let socketPath = '';
    await expect(
      withListener(
        listenerTestOptions({ requestTimeoutMs: 60_000, handlerDeadlineMs: 120_000 }),
        async (server) => {
          socketPath = server.socketPath;
          await once(server.connect(), 'secureConnect');
          void server.close();
          throw failedCheck;
        },
      ),
    ).rejects.toBe(failedCheck);
    await expect(lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect.poll(openPipes).toBe(pipesBefore);
  });

  it('leaves nothing open when a listener that a check expects to refuse starts instead', async () => {
    const pipesBefore = await settledOpenPipes();
    const listener = await startTlsLocalIpcTestListener(listenerTestOptions());
    await expect(closeOnceStarted(Promise.resolve(listener))).resolves.toBeUndefined();
    await expect(lstat(listener.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect.poll(openPipes).toBe(pipesBefore);
  });

  it('aborts the wait it is serving once the waiting client disconnects', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    const waitStarted = signalled();
    const signals: AbortSignal[] = [];
    await withListener(
      listenerTestOptions({
        invocationExecutionShape: dispatcher.invocationExecutionShape,
        invoke: dispatcher.invoke,
        wait: (request, _principal, signal) => {
          signals.push(signal);
          waitStarted.signal();
          return new Promise((resolve) => {
            addAbortListener(signal, () => {
              resolve({
                kind: 'record-unchanged',
                record: request.record,
                version: request.lastObservedVersion,
                continuationAfterMs: 0,
              });
            });
          });
        },
      }),
      async (server) => {
        const output = await acceptedRecord(server, {
          requestId: 'request-abort-1',
          idempotencyKey: 'intent-abort',
        });
        const controller = new AbortController();
        const waiting = server.fetch('/stendar/v1/waits', {
          method: 'POST',
          headers: {
            authorization: authorization('fixture-token'),
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: JSON.stringify({
            record: output.record,
            lastObservedVersion: output.version,
            durationMs: 1000,
            requestId: 'request-abort-2',
          }),
          signal: controller.signal,
        });
        await waitStarted.happened;
        expect(signals.map((signal) => signal.aborted)).toEqual([false]);
        controller.abort();
        await expect(waiting).rejects.toThrow();
        await expect.poll(() => signals.map((signal) => signal.aborted)).toEqual([true]);
      },
    );
  });

  it('writes nothing more and keeps the connection usable when a handler fails in the same turn as its deadline answer', async () => {
    const handlerDeadlineMs = 1100;
    const handlerStarted = signalled();
    await withListener(
      listenerTestOptions({
        requestTimeoutMs: 1000,
        maximumWaitMs: 50,
        handlerDeadlineMs,
        ceremony: async () => {
          const deadlinePassed = new Promise((resolve) => {
            setTimeout(resolve, handlerDeadlineMs);
          });
          handlerStarted.signal();
          await deadlinePassed;
          throw new Error('the handler failed as its deadline passed');
        },
      }),
      async (server) => {
        const exchange = rawHttpExchange(server);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          exchange.write(ceremonyRequest());
          await handlerStarted.happened;
          vi.advanceTimersByTime(handlerDeadlineMs);
        } finally {
          vi.useRealTimers();
        }
        await expect(exchange.statuses(1, 2000)).resolves.toEqual([503]);
        exchange.write(
          [
            'GET /stendar/v1/live HTTP/1.1',
            `Host: ${localIpcHost}`,
            'Stendar-Protocol-Major: 1',
            '',
            '',
          ].join('\r\n'),
        );
        await expect(exchange.statuses(2, 2000)).resolves.toEqual([503, 200]);
        expect(exchange.text()).toContain('"code":"REQUEST_TIMEOUT"');
        expect(exchange.text()).not.toContain('MALFORMED_RESPONSE');
      },
    );
  });

  const stalledHeaders = `GET /stendar/v1/live HTTP/1.1\r\nHost: ${localIpcHost}\r\nX-Fill: `;
  const stalledBody = [
    'POST /stendar/v1/capabilities HTTP/1.1',
    `Host: ${localIpcHost}`,
    `Authorization: ${authorization('fixture-token')}`,
    'Content-Type: application/json',
    'Stendar-Protocol-Major: 1',
    'Content-Length: 1000',
    '',
    '{',
  ].join('\r\n');

  it.each([
    [
      'headers stall past the request timeout as the first request on its connection',
      0,
      stalledHeaders,
      'a',
    ],
    [
      'headers stall past the request timeout after an answered request on the same connection',
      1,
      stalledHeaders,
      'a',
    ],
    [
      'body stalls past the request timeout while the listener waits to read it',
      0,
      stalledBody,
      ' ',
    ],
  ] as const)(
    'answers a request whose %s, with nothing in flight, with only a bare 408 and closes the connection',
    async (_stall, answeredBefore, stalledRequest, trickled) => {
      await withListener(
        listenerTestOptions({ requestTimeoutMs: 500, maximumWaitMs: 50, handlerDeadlineMs: 1000 }),
        async (server) => {
          const exchange = rawHttpExchange(server);
          exchange.write(
            `GET /stendar/v1/live HTTP/1.1\r\nHost: ${localIpcHost}\r\nStendar-Protocol-Major: 1\r\n\r\n`.repeat(
              answeredBefore,
            ),
          );
          await expect(exchange.statuses(answeredBefore, 2000)).resolves.toEqual(
            Array.from({ length: answeredBefore }, () => 200),
          );
          const answered = exchange.text();
          exchange.write(stalledRequest);
          const trickle = [50, 100, 150, 200, 250].map((afterMs) =>
            setTimeout(() => {
              exchange.write(trickled);
            }, afterMs),
          );
          try {
            await expect(exchange.closedWithin(2000)).resolves.toBeLessThan(2000);
            expect(exchange.text().slice(answered.length)).toBe(
              'HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n',
            );
          } finally {
            for (const pending of trickle) clearTimeout(pending);
            exchange.close();
          }
        },
      );
    },
  );

  it('closes a connection left idle after its last answer once the request timeout passes', async () => {
    await withListener(
      listenerTestOptions({ requestTimeoutMs: 500, maximumWaitMs: 50, handlerDeadlineMs: 1000 }),
      async (server) => {
        const exchange = rawHttpExchange(server);
        try {
          exchange.write(
            `GET /stendar/v1/live HTTP/1.1\r\nHost: ${localIpcHost}\r\nStendar-Protocol-Major: 1\r\n\r\n`,
          );
          await expect(exchange.statuses(1, 2000)).resolves.toEqual([200]);
          await expect(exchange.closedWithin(2500)).resolves.toBeLessThan(2500);
        } finally {
          exchange.close();
        }
      },
    );
  });

  it('closes a closing connection as soon as its last answer is delivered, without waiting for the closing deadline', async () => {
    const requestTimeoutMs = 1000;
    const handlerReleased = signalled();
    const { result: closedAfterClosingStartedMs } = await watchServerConnections(
      async ({ firstClosedAt }) =>
        withTlsClient(
          {
            requestTimeoutMs,
            maximumWaitMs: 50,
            handlerDeadlineMs: 60_000,
            ceremony: async (request) => {
              await handlerReleased.happened;
              return { kind: 'ceremony-result', method: request.method, payload: {} };
            },
          },
          async ({ socketPath }) => {
            const closing = watchClosingStarts();
            const exchange = rawTlsExchange(socketPath);
            try {
              const [[, stalledHeaders]] = stalledPipelinedRequests(localIpcHost);
              exchange.write(ceremonyRequestTo(localIpcHost, []) + stalledHeaders);
              await closing.started;
              const closedAt = await firstClosedAt;
              await expect(exchange.statuses(1, 0)).resolves.toEqual([503]);
              return closedAt - closing.startedAt();
            } finally {
              closing.stop();
              handlerReleased.signal();
              exchange.close();
            }
          },
        ),
    );
    expect(closedAfterClosingStartedMs).toBeLessThan(requestTimeoutMs / 2);
  });

  it('leaves no timer of its own pending once a closing connection has closed', async () => {
    const handlerReleased = signalled();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { result: pendingTimers } = await watchServerConnections(async ({ firstClosedAt }) =>
        withTlsClient(
          {
            requestTimeoutMs: 1000,
            maximumWaitMs: 50,
            handlerDeadlineMs: 60_000,
            ceremony: async (request) => {
              await handlerReleased.happened;
              return { kind: 'ceremony-result', method: request.method, payload: {} };
            },
          },
          async ({ socketPath }) => {
            const exchange = rawTlsExchange(socketPath);
            try {
              const [[, stalledHeaders]] = stalledPipelinedRequests(localIpcHost);
              const beforeExchange = vi.getTimerCount();
              exchange.write(ceremonyRequestTo(localIpcHost, []) + stalledHeaders);
              await firstClosedAt;
              return { beforeExchange, afterClose: vi.getTimerCount() };
            } finally {
              handlerReleased.signal();
              exchange.close();
            }
          },
        ),
      );
      expect(pendingTimers.afterClose).toBe(pendingTimers.beforeExchange);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a liveness request that arrives after its connection starts closing with a typed REQUEST_TIMEOUT instead of serving it', async () => {
    const { statuses, text } = await answersReadAfterCompletingAStalledRequest({
      pipelinedRequests: 40,
      stalledRequest: `GET /stendar/v1/live HTTP/1.1\r\nHost: ${localIpcHost}\r\n`,
      completion: 'Stendar-Protocol-Major: 1\r\n\r\n',
      withServer: withTlsRawServer,
    });
    expect(statuses).toEqual([...Array.from({ length: 40 }, () => 200), 503]);
    expect(text).toContain('"code":"REQUEST_TIMEOUT"');
    expect(text).toContain('a later request on this connection stalled');
  });

  it('spends no rate allowance on a request it turns away because its connection is closing', async () => {
    const maximumRequestsPerWindow = 40;
    const laterLiveness: number[] = [];
    const withServerThenLiveness: WithRawServer = async (overrides, operation) => {
      await withTlsClient(overrides, async ({ socketPath }) => {
        await operation(() => connectToLocalIpc(socketPath), ceremonyRequestTo(localIpcHost, []));
        for (let request = 0; request < maximumRequestsPerWindow; request += 1) {
          const response = await fetchOverLocalIpc(socketPath, '/stendar/v1/live', {
            headers: { 'stendar-protocol-major': '1' },
          });
          laterLiveness.push(response.status);
        }
      });
    };
    const { statuses } = await answersReadAfterCompletingAStalledRequest({
      pipelinedRequests: maximumRequestsPerWindow,
      stalledRequest: `GET /stendar/v1/live HTTP/1.1\r\nHost: ${localIpcHost}\r\n`,
      completion: 'Stendar-Protocol-Major: 1\r\n\r\n',
      withServer: withServerThenLiveness,
      overrides: { maximumRequestsPerWindow, rateLimitWindowMs: 60_000 },
    });
    expect(statuses).toEqual([...Array.from({ length: maximumRequestsPerWindow }, () => 200), 503]);
    expect(laterLiveness).toEqual(Array.from({ length: maximumRequestsPerWindow }, () => 200));
  });

  it('lets an answer that completes within the shutdown bound reach its client before the listener closes', async () => {
    const ceremonyStarted = signalled();
    const ceremonyFinished = signalled();
    await using listener = await startTlsLocalIpcTestListener(
      listenerTestOptions({
        shutdownBoundMs: 500,
        ceremony: async (request) => {
          ceremonyStarted.signal();
          await ceremonyFinished.happened;
          return { kind: 'ceremony-result', method: request.method, payload: { finished: true } };
        },
      }),
    );
    const answer = unauthenticatedCeremony(listener);
    await Promise.race([ceremonyStarted.happened, answer]);
    const closing = listener.close();
    ceremonyFinished.signal();
    const response = await answer;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      kind: 'ceremony-result',
      method: 'identity.authentication.begin',
      payload: { finished: true },
    });
    await expect(closing).resolves.toBeUndefined();
  });

  it('closes the connections still in use instead of waiting for their answers when the listener has no shutdown bound', async () => {
    const ceremonyStarted = signalled();
    await using listener = await startTlsLocalIpcTestListener(
      listenerTestOptions({
        ceremony: async (request) => {
          ceremonyStarted.signal();
          await new Promise<void>(() => undefined);
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
    );
    const answer = unauthenticatedCeremony(listener).then(
      () => 'answered',
      () => 'cut',
    );
    await expect(
      Promise.race([ceremonyStarted.happened.then(() => 'started'), answer]),
    ).resolves.toBe('started');
    await expect(closeOutcomeWithin(listener, 3000)).resolves.toBe('closed');
    await expect(answer).resolves.toBe('cut');
  });

  it('leaves no timer of its own pending once a listener with a shutdown bound has closed', async () => {
    await using listener = await startTlsLocalIpcTestListener(
      listenerTestOptions({ shutdownBoundMs: 60_000 }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await listener.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the connections still in use once the shutdown bound passes', async () => {
    const ceremonyStarted = signalled();
    await using listener = await startTlsLocalIpcTestListener(
      listenerTestOptions({
        shutdownBoundMs: 300,
        ceremony: async (request) => {
          ceremonyStarted.signal();
          await new Promise<void>(() => undefined);
          return { kind: 'ceremony-result', method: request.method, payload: {} };
        },
      }),
    );
    const answer = unauthenticatedCeremony(listener).then(
      () => 'answered',
      () => 'cut',
    );
    await expect(
      Promise.race([ceremonyStarted.happened.then(() => 'started'), answer]),
    ).resolves.toBe('started');
    await expect(closeOutcomeWithin(listener, 3000)).resolves.toBe('closed');
    await expect(answer).resolves.toBe('cut');
  });

  it.each([
    ['without a shutdown bound', {}],
    ['with a shutdown bound', { shutdownBoundMs: 100 }],
  ] as const)(
    'passes the failure the server reports from close on to the caller %s',
    async (_case, overrides) => {
      await using listener = await startTlsLocalIpcTestListener(listenerTestOptions(overrides));
      await listener.close();
      await expect(listener.close()).rejects.toMatchObject({ code: 'ERR_SERVER_NOT_RUNNING' });
    },
  );
});
