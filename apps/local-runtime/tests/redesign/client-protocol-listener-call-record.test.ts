import { addAbortListener } from 'node:events';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  createClientProtocolAuthorizationHeader,
  createClientProtocolClient,
} from '@stendar/client-protocol';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  DisclosureFailureSchema,
  DurableRecordReferenceSchema,
  OperationIdSchema,
  RecordVersionSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type {
  ClientProtocolListenerOptions,
  ListenerCall,
} from '../../src/adapters/client-protocol-listener.js';
import { durableRecordFacilities } from '../../src/composition/daemon.js';
import {
  createFixtureProtocolDispatcher,
  FixtureDurableAcceptanceSchema,
  fixtureDurableOperation,
  fixtureOperation,
  fixturePrincipal,
} from '../fixtures/redesign/client-protocol-fixture.js';
import {
  listenerTestOptions,
  watchServerConnections,
} from '../fixtures/redesign/client-protocol-listener.js';
import {
  startTlsLocalIpcTestListener,
  type TlsLocalIpcTestListener,
} from '../fixtures/redesign/tls-local-ipc-listener.js';
import { matching } from '../../../../tests/matchers.js';

const fixtureAgent = { kind: 'agent', id: 'fixture-principal' } as const;
const anyDuration = matching.any(Number);

const recordingListener = async <T>(
  overrides: Partial<ClientProtocolListenerOptions>,
  operation: (server: TlsLocalIpcTestListener, calls: readonly ListenerCall[]) => Promise<T>,
): Promise<{ readonly calls: readonly ListenerCall[]; readonly value: T }> => {
  const calls: ListenerCall[] = [];
  const server = await startTlsLocalIpcTestListener(
    listenerTestOptions({
      ...overrides,
      recordCall: (call) => {
        calls.push(call);
      },
    }),
  );
  try {
    return { calls, value: await operation(server, calls) };
  } finally {
    await server.close();
  }
};

const dispatcherOptions = (dispatcher: ReturnType<typeof createFixtureProtocolDispatcher>) => ({
  invocationExecutionShape: dispatcher.invocationExecutionShape,
  invoke: dispatcher.invoke,
  query: dispatcher.query,
  recover: dispatcher.recover,
  wait: dispatcher.wait,
});

const clientFor = (server: TlsLocalIpcTestListener, secret = 'fixture-token') =>
  createClientProtocolClient({
    protocolMajor: 1,
    transport: server.transport({ kind: 'non-human-credential', secret }),
  });

const credentialHeaders = (secret = 'fixture-token') => ({
  authorization: createClientProtocolAuthorizationHeader({ kind: 'non-human-credential', secret }),
  'content-type': 'application/json',
  'stendar-protocol-major': '1',
});

const post = (
  server: TlsLocalIpcTestListener,
  path: string,
  body: string,
  init: { readonly secret?: string; readonly signal?: AbortSignal } = {},
) =>
  server.fetch(path, {
    method: 'POST',
    headers: credentialHeaders(init.secret),
    body,
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });

const acceptedRecord = async (server: TlsLocalIpcTestListener, idempotencyKey: string) => {
  const result = await clientFor(server).invoke({
    operation: fixtureDurableOperation,
    input: { amount: 1 },
    requestId: `request-${idempotencyKey}`,
    idempotencyKey,
  });
  if (result.kind !== 'normalized-result') throw new Error('the durable invocation was refused');
  return { traceId: result.trace.traceId, ...FixtureDurableAcceptanceSchema.parse(result.output) };
};

const normalizedTraceId = (result: { readonly kind: string; readonly trace?: unknown }) => {
  const trace = result.trace;
  if (typeof trace !== 'object' || trace === null || !('traceId' in trace)) {
    throw new Error(`expected a traced result, got ${JSON.stringify(result)}`);
  }
  return trace.traceId;
};

const fixtureRecord = DurableRecordReferenceSchema.parse({
  revision: 'durable-record-reference.v1',
  kind: 'durable-record-reference',
  recordType: 'fixture-action',
  recordId: 'record-1',
});

const firstVersion = RecordVersionSchema.parse({
  revision: 'record-version.v1',
  kind: 'record-version',
  value: 1,
});

const signalled = () => {
  let signal = (): void => undefined;
  const happened = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { happened, signal: () => signal() };
};

const productionWait = (record: {
  readonly poll: (recordType: string) => void;
  readonly cleanUp: (recordType: string) => void;
}): ClientProtocolListenerOptions['wait'] => {
  const registry = makeOperationRegistry([]);
  const dispatcher = makeOperationDispatcher({ registry, disclosureProfiles: {} });
  const unchangedRecord = {
    recover: () => Effect.succeed({ kind: 'unknown' as const }),
    wait: (
      _principal: unknown,
      { recordType }: { readonly recordType: string },
      _lastObservedVersion: unknown,
      durationMs: number,
    ) =>
      dispatcher
        .waitForRecordVersion({
          record: DurableRecordReferenceSchema.parse({ ...fixtureRecord, recordType }),
          lastObservedVersion: firstVersion,
          durationMs,
          observe: Effect.sync(() => {
            record.poll(recordType);
            return firstVersion;
          }),
        })
        .pipe(Effect.ensuring(Effect.sync(() => record.cleanUp(recordType)))),
  };
  return durableRecordFacilities({
    registry,
    dispatcher,
    actions: unchangedRecord,
    connections: unchangedRecord,
    authority: unchangedRecord,
  }).wait;
};

describe('the client protocol listener call record', () => {
  it('records each answered facility result under its outcome name with its operation or record, its principal, its duration and its trace', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    const { calls, value } = await recordingListener(
      { ...dispatcherOptions(dispatcher), maximumWaitMs: 25 },
      async (server) => {
        const client = clientFor(server);
        await client.describe(fixtureOperation.operationId);
        const read = await client.invoke({
          operation: fixtureOperation,
          input: {},
          requestId: 'request-read',
        });
        const accepted = await acceptedRecord(server, 'intent-1');
        const queried = await client.query({
          queryKind: fixtureOperation.operationId,
          contractVersion: fixtureOperation.contractVersion,
          contractDigest: fixtureOperation.contractDigest,
          arguments: {},
          requestId: 'request-query',
        });
        await client.recover({
          operationId: fixtureDurableOperation.operationId,
          idempotencyKey: 'intent-1',
          requestId: 'request-recover',
        });
        await client.recover({
          operationId: fixtureDurableOperation.operationId,
          idempotencyKey: 'intent-unknown',
          requestId: 'request-recover-unknown',
        });
        await client.wait({
          record: accepted.record,
          lastObservedVersion: accepted.version,
          durationMs: 25,
          requestId: 'request-wait',
        });
        dispatcher.advance(accepted.record, { state: 'advanced' });
        await client.wait({
          record: accepted.record,
          lastObservedVersion: accepted.version,
          durationMs: 25,
          requestId: 'request-changed',
        });
        return {
          read: normalizedTraceId(read),
          accepted: accepted.traceId,
          query: normalizedTraceId(queried),
          recordId: accepted.record.recordId,
        };
      },
    );

    const waited = { recordType: 'fixture-action', recordId: value.recordId };
    expect(calls).toEqual([
      {
        facility: 'describe',
        operation: fixtureOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'described' },
        durationMs: anyDuration,
        requestId: null,
        traceId: null,
        clientReceived: null,
      },
      {
        facility: 'invoke',
        operation: fixtureOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'ok' },
        durationMs: anyDuration,
        requestId: 'request-read',
        traceId: value.read,
        clientReceived: null,
      },
      {
        facility: 'invoke',
        operation: fixtureDurableOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'accepted' },
        durationMs: anyDuration,
        requestId: 'request-intent-1',
        traceId: value.accepted,
        clientReceived: null,
      },
      {
        facility: 'query',
        operation: fixtureOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'ok' },
        durationMs: anyDuration,
        requestId: 'request-query',
        traceId: value.query,
        clientReceived: null,
      },
      {
        facility: 'recover',
        operation: fixtureDurableOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'recovered' },
        durationMs: anyDuration,
        requestId: 'request-recover',
        traceId: null,
        clientReceived: null,
      },
      {
        facility: 'recover',
        operation: fixtureDurableOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'record-unknown' },
        durationMs: anyDuration,
        requestId: 'request-recover-unknown',
        traceId: null,
        clientReceived: null,
      },
      {
        facility: 'wait',
        record: waited,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'wait-ended' },
        durationMs: anyDuration,
        requestId: 'request-wait',
        traceId: null,
        clientReceived: null,
      },
      {
        facility: 'wait',
        record: waited,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'changed' },
        durationMs: anyDuration,
        requestId: 'request-changed',
        traceId: null,
        clientReceived: null,
      },
    ]);
    expect(calls.map((call) => Number.isInteger(call.durationMs))).not.toContain(false);
    expect(calls[6]?.durationMs).toBeGreaterThanOrEqual(25);
  });

  it('records the stable code of each refusal: the facility rejection, a disclosure failure, a wait rejection and an operation the describe route does not know', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    const { calls, value } = await recordingListener(
      {
        ...dispatcherOptions(dispatcher),
        invoke: async (request) =>
          DisclosureFailureSchema.parse({
            revision: 'disclosure-failure.v1',
            kind: 'disclosure-failure',
            code: 'DISCLOSURE_FAILED',
            diagnosticReference: 'diagnostic_01',
            trace: {
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: 'trace-disclosed',
              requestId: request.requestId ?? 'missing',
            },
          }),
      },
      async (server) => {
        const client = clientFor(server);
        await client.describe(OperationIdSchema.parse('fixture.unknown.read'));
        const durable = await client.invoke({
          operation: fixtureDurableOperation,
          input: { amount: 1 },
          requestId: 'request-durable',
        });
        await client.invoke({
          operation: fixtureOperation,
          input: {},
          requestId: 'request-disclosed',
        });
        const unknownQuery = await client.query({
          queryKind: OperationIdSchema.parse('fixture.unknown.read'),
          contractVersion: 1,
          contractDigest: fixtureOperation.contractDigest,
          arguments: {},
          requestId: 'request-query',
        });
        const unknownWait = await client.wait({
          record: fixtureRecord,
          lastObservedVersion: firstVersion,
          durationMs: 25,
          requestId: 'request-wait',
        });
        return {
          durable: normalizedTraceId(durable),
          query: normalizedTraceId(unknownQuery),
          wait: normalizedTraceId(unknownWait),
        };
      },
    );

    expect(
      calls.map(({ facility, outcome, requestId, traceId }) => ({
        facility,
        outcome,
        requestId,
        traceId,
      })),
    ).toEqual([
      {
        facility: 'describe',
        outcome: { kind: 'refused', code: 'OPERATION_UNAVAILABLE' },
        requestId: null,
        traceId: null,
      },
      {
        facility: 'invoke',
        outcome: { kind: 'refused', code: 'DURABLE_IDENTITY_REQUIRED' },
        requestId: 'request-durable',
        traceId: value.durable,
      },
      {
        facility: 'invoke',
        outcome: { kind: 'refused', code: 'DISCLOSURE_FAILED' },
        requestId: 'request-disclosed',
        traceId: 'trace-disclosed',
      },
      {
        facility: 'query',
        outcome: { kind: 'refused', code: 'QUERY_KIND_UNKNOWN' },
        requestId: 'request-query',
        traceId: value.query,
      },
      {
        facility: 'wait',
        outcome: { kind: 'refused', code: 'RECORD_UNKNOWN' },
        requestId: 'request-wait',
        traceId: value.wait,
      },
    ]);
    expect(calls[0]).toMatchObject({ operation: 'fixture.unknown.read' });
  });

  it('records an operation refusal under its own code for invoke and query, and as refused when the code is one of the call record outcome words', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    const codes = ['EXECUTION_BINDING_UNKNOWN', 'unknown', 'ok', 'failed', 'client-closed'];
    const { calls } = await recordingListener(
      {
        ...dispatcherOptions(dispatcher),
        invocationOutcome: () => ({ kind: 'refused', code: codes.shift() ?? 'unexpected' }),
      },
      async (server) => {
        const client = clientFor(server);
        for (const requestId of ['request-a', 'request-b', 'request-c']) {
          await client.invoke({ operation: fixtureOperation, input: {}, requestId });
        }
        for (const requestId of ['request-d', 'request-e']) {
          await client.query({
            queryKind: fixtureOperation.operationId,
            contractVersion: fixtureOperation.contractVersion,
            contractDigest: fixtureOperation.contractDigest,
            arguments: {},
            requestId,
          });
        }
      },
    );

    expect(calls.map(({ facility, outcome }) => ({ facility, outcome }))).toEqual([
      { facility: 'invoke', outcome: { kind: 'refused', code: 'EXECUTION_BINDING_UNKNOWN' } },
      { facility: 'invoke', outcome: { kind: 'refused', code: 'unknown' } },
      { facility: 'invoke', outcome: { kind: 'refused', code: 'refused' } },
      { facility: 'query', outcome: { kind: 'refused', code: 'refused' } },
      { facility: 'query', outcome: { kind: 'refused', code: 'refused' } },
    ]);
  });

  it('records a wait whose client went away as client-closed', async () => {
    const waitStarted = signalled();
    const { calls } = await recordingListener(
      {
        wait: (request, _principal, signal) => {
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
      },
      async (server, recorded) => {
        const controller = new AbortController();
        const waiting = post(
          server,
          '/stendar/v1/waits',
          JSON.stringify({
            record: fixtureRecord,
            lastObservedVersion: firstVersion,
            durationMs: 1000,
            requestId: 'request-closed',
          }),
          { signal: controller.signal },
        );
        await waitStarted.happened;
        controller.abort();
        await expect(waiting).rejects.toThrow();
        await expect.poll(() => recorded.length).toBe(1);
      },
    );

    expect(calls).toEqual([
      {
        facility: 'wait',
        record: { recordType: 'fixture-action', recordId: 'record-1' },
        principal: fixtureAgent,
        outcome: { kind: 'client-closed' },
        durationMs: anyDuration,
        requestId: 'request-closed',
        traceId: null,
        clientReceived: null,
      },
    ]);
  });

  it('stops polling the record of a production wait on any record type once its client goes away', async () => {
    const recordTypes = ['action', 'connection', 'authority.control-change-request'];
    const polled = new Set<string>();
    const stopped = new Set<string>();
    const wait = productionWait({
      poll: (recordType) => {
        polled.add(recordType);
      },
      cleanUp: (recordType) => {
        stopped.add(recordType);
      },
    });

    const { calls } = await recordingListener({ wait }, async (server, recorded) => {
      const controller = new AbortController();
      const waiting = Promise.allSettled(
        recordTypes.map((recordType) =>
          post(
            server,
            '/stendar/v1/waits',
            JSON.stringify({
              record: { ...fixtureRecord, recordType },
              lastObservedVersion: firstVersion,
              durationMs: 5000,
              requestId: `request-${recordType}`,
            }),
            { signal: controller.signal },
          ),
        ),
      );
      await expect.poll(() => polled).toEqual(new Set(recordTypes));
      expect(stopped).toEqual(new Set());
      controller.abort();
      await waiting;
      await vi.waitFor(() => {
        expect(stopped).toEqual(new Set(recordTypes));
      });
      await expect.poll(() => recorded.length).toBe(recordTypes.length);
    });

    expect(calls.map(({ outcome }) => outcome)).toEqual(
      recordTypes.map(() => ({ kind: 'client-closed' })),
    );
  });

  it('never polls the record of a wait whose client went away while it was still signing in', async () => {
    const signingIn = signalled();
    const signedIn = signalled();
    let polls = 0;
    const { result } = await watchServerConnections((watched) =>
      recordingListener(
        {
          authenticate: async () => {
            signingIn.signal();
            await signedIn.happened;
            return fixturePrincipal;
          },
          wait: productionWait({
            poll: () => {
              polls += 1;
            },
            cleanUp: () => undefined,
          }),
        },
        async (server, recorded) => {
          const controller = new AbortController();
          const waiting = post(
            server,
            '/stendar/v1/waits',
            JSON.stringify({
              record: fixtureRecord,
              lastObservedVersion: firstVersion,
              durationMs: 25,
              requestId: 'request-left-early',
            }),
            { signal: controller.signal },
          );
          await signingIn.happened;
          controller.abort();
          await expect(waiting).rejects.toThrow();
          await watched.firstClosedAt;
          signedIn.signal();
          await vi.waitFor(() => {
            expect(recorded).toHaveLength(1);
          });
        },
      ),
    );

    expect(polls).toBe(0);
    expect(result.calls).toEqual([
      {
        facility: 'wait',
        record: { recordType: 'fixture-action', recordId: 'record-1' },
        principal: fixtureAgent,
        outcome: { kind: 'client-closed' },
        durationMs: anyDuration,
        requestId: 'request-left-early',
        traceId: null,
        clientReceived: null,
      },
    ]);
  });

  it('records an authenticated request with a malformed frame as MALFORMED_FRAME and keeps none of its unparsed text', async () => {
    const unparsed = 'unparsed-request-text';
    const body = JSON.stringify({ requestId: unparsed, operation: unparsed });
    const { calls } = await recordingListener({}, async (server) => {
      for (const path of [
        `/stendar/v1/operations/${unparsed}%E0%A4%A`,
        '/stendar/v1/invocations',
        '/stendar/v1/queries',
        '/stendar/v1/recoveries',
        '/stendar/v1/waits',
      ]) {
        expect((await post(server, path, body)).status).toBe(400);
      }
    });

    const refused = {
      principal: fixtureAgent,
      outcome: { kind: 'refused', code: 'MALFORMED_FRAME' },
      durationMs: anyDuration,
      requestId: null,
      traceId: null,
      clientReceived: null,
    };
    expect(calls).toEqual([
      ...(['describe', 'invoke', 'query', 'recover'] as const).map((facility) => ({
        facility,
        operation: null,
        ...refused,
      })),
      { facility: 'wait', record: null, ...refused },
    ]);
    expect(JSON.stringify(calls)).not.toContain(unparsed);
  });

  it('records the outcome the facility reached and marks that the client received MALFORMED_RESPONSE when the answer exceeds the negotiated limit', async () => {
    const { calls } = await recordingListener(
      {
        responseBytes: 128,
        describe: () => ({ contract: fixtureOperation, artifact: { content: 'x'.repeat(1024) } }),
      },
      async (server) => {
        const response = await post(
          server,
          `/stendar/v1/operations/${fixtureOperation.operationId}`,
          '{}',
        );
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ code: 'MALFORMED_RESPONSE' });
      },
    );

    expect(calls).toEqual([
      {
        facility: 'describe',
        operation: fixtureOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'described' },
        durationMs: anyDuration,
        requestId: null,
        traceId: null,
        clientReceived: 'MALFORMED_RESPONSE',
      },
    ]);
  });

  it('records failed and marks that the client received MALFORMED_RESPONSE when the facility throws', async () => {
    const { calls } = await recordingListener(
      {
        invoke: async () => {
          throw new Error('the facility failed');
        },
      },
      async (server, recorded) => {
        await expect(
          clientFor(server).invoke({
            operation: fixtureOperation,
            input: {},
            requestId: 'request-failed',
          }),
        ).rejects.toMatchObject({ name: 'ClientProtocolError', code: 'MALFORMED_RESPONSE' });
        await expect.poll(() => recorded.length).toBe(1);
      },
    );

    expect(calls).toEqual([
      {
        facility: 'invoke',
        operation: fixtureOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'failed' },
        durationMs: anyDuration,
        requestId: 'request-failed',
        traceId: null,
        clientReceived: 'MALFORMED_RESPONSE',
      },
    ]);
  });

  it('records failed without a protocol error when the facility throws after its client went away', async () => {
    const waitStarted = signalled();
    const { calls } = await recordingListener(
      {
        wait: (_request, _principal, signal) => {
          waitStarted.signal();
          return new Promise((_resolve, reject) => {
            addAbortListener(signal, () => {
              reject(new Error('the facility failed'));
            });
          });
        },
      },
      async (server, recorded) => {
        const controller = new AbortController();
        const waiting = post(
          server,
          '/stendar/v1/waits',
          JSON.stringify({
            record: fixtureRecord,
            lastObservedVersion: firstVersion,
            durationMs: 1000,
            requestId: 'request-gone',
          }),
          { signal: controller.signal },
        );
        await waitStarted.happened;
        controller.abort();
        await expect(waiting).rejects.toThrow();
        await expect.poll(() => recorded.length).toBe(1);
      },
    );

    expect(calls).toEqual([
      {
        facility: 'wait',
        record: { recordType: 'fixture-action', recordId: 'record-1' },
        principal: fixtureAgent,
        outcome: { kind: 'failed' },
        durationMs: anyDuration,
        requestId: 'request-gone',
        traceId: null,
        clientReceived: null,
      },
    ]);
  });

  it('records a production wait as failed when its own cleanup fails after its client went away', async () => {
    const polling = signalled();
    const { calls } = await recordingListener(
      {
        wait: productionWait({
          poll: polling.signal,
          cleanUp: () => {
            throw new Error('the cleanup failed');
          },
        }),
      },
      async (server, recorded) => {
        const controller = new AbortController();
        const waiting = post(
          server,
          '/stendar/v1/waits',
          JSON.stringify({
            record: fixtureRecord,
            lastObservedVersion: firstVersion,
            durationMs: 5000,
            requestId: 'request-cleanup',
          }),
          { signal: controller.signal },
        );
        await polling.happened;
        controller.abort();
        await expect(waiting).rejects.toThrow();
        await vi.waitFor(() => {
          expect(recorded).toHaveLength(1);
        });
      },
    );

    expect(calls).toEqual([
      {
        facility: 'wait',
        record: { recordType: 'fixture-action', recordId: 'record-1' },
        principal: fixtureAgent,
        outcome: { kind: 'failed' },
        durationMs: anyDuration,
        requestId: 'request-cleanup',
        traceId: null,
        clientReceived: null,
      },
    ]);
  });

  it('records the outcome the facility reached and marks that the client received REQUEST_TIMEOUT when the handler deadline answered the client first', async () => {
    const dispatcher = createFixtureProtocolDispatcher();
    const deadlineAnswered = signalled();
    const { calls } = await recordingListener(
      {
        maximumWaitMs: 25,
        requestTimeoutMs: 50,
        handlerDeadlineMs: 100,
        invoke: async (request, principal) => {
          await deadlineAnswered.happened;
          return dispatcher.invoke(request, principal);
        },
      },
      async (server, recorded) => {
        const response = await post(
          server,
          '/stendar/v1/invocations',
          JSON.stringify({ operation: fixtureOperation, input: {}, requestId: 'request-slow' }),
        );
        expect(response.status).toBe(503);
        deadlineAnswered.signal();
        await expect.poll(() => recorded.length).toBe(1);
      },
    );

    expect(calls).toEqual([
      {
        facility: 'invoke',
        operation: fixtureOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'answered', answer: 'ok' },
        durationMs: anyDuration,
        requestId: 'request-slow',
        traceId: matching.stringMatching(/^trace_/u),
        clientReceived: 'REQUEST_TIMEOUT',
      },
    ]);
  });

  it('keeps the REQUEST_TIMEOUT record of a wait whose client left after the handler deadline answered it during sign-in', async () => {
    const signedIn = signalled();
    const { result } = await watchServerConnections((watched) =>
      recordingListener(
        {
          maximumWaitMs: 25,
          requestTimeoutMs: 50,
          handlerDeadlineMs: 100,
          authenticate: async () => {
            await signedIn.happened;
            return fixturePrincipal;
          },
          wait: productionWait({ poll: () => undefined, cleanUp: () => undefined }),
        },
        async (server, recorded) => {
          const response = await post(
            server,
            '/stendar/v1/waits',
            JSON.stringify({
              record: fixtureRecord,
              lastObservedVersion: firstVersion,
              durationMs: 25,
              requestId: 'request-late-sign-in',
            }),
          );
          expect(response.status).toBe(503);
          await watched.firstClosedAt;
          signedIn.signal();
          await vi.waitFor(() => {
            expect(recorded).toHaveLength(1);
          });
        },
      ),
    );

    expect(result.calls).toMatchObject([
      { outcome: { kind: 'answered', answer: 'wait-ended' }, clientReceived: 'REQUEST_TIMEOUT' },
    ]);
  });

  it('marks that the client of a failed call received REQUEST_TIMEOUT when the facility throws after the handler deadline answered it', async () => {
    const deadlineAnswered = signalled();
    const { calls } = await recordingListener(
      {
        maximumWaitMs: 25,
        requestTimeoutMs: 50,
        handlerDeadlineMs: 100,
        invoke: async () => {
          await deadlineAnswered.happened;
          throw new Error('the facility failed');
        },
      },
      async (server, recorded) => {
        const response = await post(
          server,
          '/stendar/v1/invocations',
          JSON.stringify({ operation: fixtureOperation, input: {}, requestId: 'request-late' }),
        );
        expect(response.status).toBe(503);
        deadlineAnswered.signal();
        await expect.poll(() => recorded.length).toBe(1);
      },
    );

    expect(calls).toEqual([
      {
        facility: 'invoke',
        operation: fixtureOperation.operationId,
        principal: fixtureAgent,
        outcome: { kind: 'failed' },
        durationMs: anyDuration,
        requestId: 'request-late',
        traceId: null,
        clientReceived: 'REQUEST_TIMEOUT',
      },
    ]);
  });

  it('records nothing for liveness, capabilities, ceremonies, unknown routes or refusals before authentication', async () => {
    const { calls } = await recordingListener({}, async (server) => {
      const live = await server.fetch('/stendar/v1/live', {
        headers: { 'stendar-protocol-major': '1' },
      });
      expect(live.status).toBe(200);
      await clientFor(server).capabilities();
      const ceremony = await post(
        server,
        '/stendar/v1/ceremonies',
        JSON.stringify({ method: 'identity.authentication.complete', payload: {} }),
      );
      expect(ceremony.status).toBe(200);
      expect((await post(server, '/stendar/v1/unknown', '{}')).status).toBe(400);
      const unauthenticated = await server.fetch(
        `/stendar/v1/operations/${fixtureOperation.operationId}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stendar-protocol-major': '1' },
          body: '{}',
        },
      );
      expect(unauthenticated.status).toBe(401);
      const rejected = await post(
        server,
        `/stendar/v1/operations/${fixtureOperation.operationId}`,
        '{}',
        { secret: 'unknown-token' },
      );
      expect(rejected.status).toBe(401);
    });

    expect(calls).toEqual([]);
  });

  it('records no RATE_LIMITED answer, so a flood of them cannot push answered calls out of the record', async () => {
    const { calls, value } = await recordingListener(
      { maximumRequestsPerWindow: 3, rateLimitWindowMs: 60_000 },
      async (server) => {
        const statuses: number[] = [];
        for (let index = 0; index < 6; index += 1) {
          const response = await post(
            server,
            `/stendar/v1/operations/${fixtureOperation.operationId}`,
            '{}',
          );
          statuses.push(response.status);
        }
        return statuses;
      },
    );

    expect(value).toContain(429);
    expect(calls).toHaveLength(value.filter((status) => status === 200).length);
    expect(calls.map((call) => call.outcome)).toEqual(
      calls.map(() => ({ kind: 'answered', answer: 'described' })),
    );
  });
});
