import { CeremonyMethodSchema, ClientProtocolError } from '@stendar/client-protocol';
import {
  DurableRecordReferenceSchema,
  OperationReferenceSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { describe, expect, it } from 'vitest';
import { createClientProtocolClient, type ClientProtocolTransport } from '../src/index.js';

const operation = OperationReferenceSchema.parse({
  revision: 'operation-reference.v1',
  kind: 'operation-reference',
  operationId: 'fixture.account.read',
  contractVersion: 1,
  inputDigest: '1'.repeat(64),
  outputDigest: '2'.repeat(64),
  contractDigest: '3'.repeat(64),
});

const transport: ClientProtocolTransport = {
  request: async (request) => {
    if (request.kind === 'liveness') {
      return {
        status: 200,
        body: {
          kind: 'live',
        },
      };
    }
    if (request.kind === 'capabilities') {
      return {
        status: 200,
        body: {
          kind: 'capabilities',
          selectedMajor: 1,
          runtimeInstanceId: 'instance_6f50a84ad30a',
          catalogRevision: 'catalog_2026_09_19',
          limits: {
            requestBytes: 1024,
            responseBytes: 2048,
            maximumWaitMs: 5000,
          },
          facilities: ['describe', 'invoke', 'query', 'recover', 'wait'],
          ceremonyMethods: CeremonyMethodSchema.options,
        },
      };
    }
    return {
      status: 200,
      body: {
        kind: 'operation-described',
        contract: operation,
        artifact: {
          operationId: operation.operationId,
          contractVersion: operation.contractVersion,
        },
      },
    };
  },
};

describe('the raw client', () => {
  it('returns the complete liveness envelope without exposing transport framing', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport,
    });

    await expect(client.liveness()).resolves.toEqual({
      kind: 'live',
    });
  });

  it('returns the negotiated capability envelope as a normalized result', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport,
    });

    await expect(client.capabilities()).resolves.toEqual({
      kind: 'capabilities',
      selectedMajor: 1,
      runtimeInstanceId: 'instance_6f50a84ad30a',
      catalogRevision: 'catalog_2026_09_19',
      limits: {
        requestBytes: 1024,
        responseBytes: 2048,
        maximumWaitMs: 5000,
      },
      facilities: ['describe', 'invoke', 'query', 'recover', 'wait'],
      ceremonyMethods: CeremonyMethodSchema.options,
      operations: [],
    });
  });

  it('returns a visible operation contract artifact through describe', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport,
    });

    await expect(client.describe(operation.operationId)).resolves.toEqual({
      kind: 'operation-described',
      contract: operation,
      artifact: {
        operationId: operation.operationId,
        contractVersion: operation.contractVersion,
      },
      availability: 'available',
      restoringUnit: null,
      blocker: null,
    });
  });

  it('returns a normalized invocation envelope', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: {
        request: async (request) => ({
          status: 200,
          body: {
            revision: 'normalized-invocation-result.v1',
            kind: 'normalized-result',
            output: request.kind,
            trace: {
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: 'trace-1',
              requestId: request.kind === 'invoke' ? request.invocation.requestId : 'unexpected',
            },
          },
        }),
      },
    });

    await expect(
      client.invoke({
        operation,
        input: {},
        requestId: 'request-1',
        idempotencyKey: 'intent-1',
      }),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: 'invoke',
    });
  });

  it('returns a normalized query envelope', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: {
        request: async (request) => ({
          status: 200,
          body: {
            revision: 'normalized-invocation-result.v1',
            kind: 'normalized-result',
            output: request.kind,
            trace: {
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: 'trace-2',
              requestId: request.kind === 'query' ? request.query.requestId : 'unexpected',
            },
          },
        }),
      },
    });

    await expect(
      client.query({
        queryKind: operation.operationId,
        contractVersion: operation.contractVersion,
        contractDigest: operation.contractDigest,
        arguments: {},
        requestId: 'request-2',
      }),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: 'query',
    });
  });

  it('returns the disclosure failure with its diagnostic reference from both invoke and query', async () => {
    const disclosureFailure = {
      revision: 'disclosure-failure.v1',
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
      diagnosticReference: 'diagnostic_0123456789abcdef',
      trace: {
        revision: 'trace-correlation.v1',
        kind: 'trace-correlation',
        traceId: 'trace-3',
        requestId: 'request-3',
      },
    };
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: { request: async () => ({ status: 200, body: disclosureFailure }) },
    });

    await expect(
      client.invoke({ operation, input: {}, requestId: 'request-3' }),
    ).resolves.toStrictEqual(disclosureFailure);
    await expect(
      client.query({
        queryKind: operation.operationId,
        contractVersion: operation.contractVersion,
        contractDigest: operation.contractDigest,
        arguments: {},
        requestId: 'request-3',
      }),
    ).resolves.toStrictEqual(disclosureFailure);
  });

  it('rejects a disclosure failure that carries record details as a malformed response', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: {
        request: async () => ({
          status: 200,
          body: {
            revision: 'disclosure-failure.v1',
            kind: 'disclosure-failure',
            code: 'DISCLOSURE_FAILED',
            diagnosticReference: 'diagnostic_0123456789abcdef',
            output: { secret: 'stendar_agent_fixture' },
            trace: {
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: 'trace-4',
              requestId: 'request-4',
            },
          },
        }),
      },
    });

    await expect(
      client.invoke({ operation, input: {}, requestId: 'request-4' }),
    ).rejects.toMatchObject({ name: 'ClientProtocolError', code: 'MALFORMED_RESPONSE' });
  });

  it('returns a normalized recovery envelope', async () => {
    const record = {
      revision: 'durable-record-reference.v1',
      kind: 'durable-record-reference',
      recordType: 'fixture-action',
      recordId: 'record-1',
    } as const;
    const version = {
      revision: 'record-version.v1',
      kind: 'record-version',
      value: 1,
    } as const;
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: {
        request: async () => ({
          status: 200,
          body: {
            kind: 'record-recovered',
            record,
            version,
          },
        }),
      },
    });

    await expect(
      client.recover({
        operationId: operation.operationId,
        idempotencyKey: 'intent-1',
        requestId: 'request-3',
      }),
    ).resolves.toEqual({
      kind: 'record-recovered',
      record,
      version,
    });
  });

  it('returns a normalized unchanged wait envelope', async () => {
    const record = DurableRecordReferenceSchema.parse({
      revision: 'durable-record-reference.v1',
      kind: 'durable-record-reference',
      recordType: 'fixture-action',
      recordId: 'record-1',
    });
    const version = {
      revision: 'record-version.v1',
      kind: 'record-version',
      value: 1,
    } as const;
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: {
        request: async () => ({
          status: 200,
          body: {
            kind: 'record-unchanged',
            record,
            version,
            continuationAfterMs: 25,
          },
        }),
      },
    });

    await expect(
      client.wait({
        record,
        lastObservedVersion: version,
        durationMs: 25,
        requestId: 'request-4',
      }),
    ).resolves.toEqual({
      kind: 'record-unchanged',
      record,
      version,
      continuationAfterMs: 25,
    });
  });

  it('normalizes protocol failures without returning an invocation rejection', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 2,
      transport: {
        request: async () => ({
          status: 426,
          body: {
            kind: 'protocol-error',
            code: 'UNSUPPORTED_PROTOCOL_MAJOR',
            message: 'protocol major is not supported',
          },
        }),
      },
    });

    await expect(client.capabilities()).rejects.toEqual(
      new ClientProtocolError({
        status: 426,
        code: 'UNSUPPORTED_PROTOCOL_MAJOR',
        message: 'protocol major is not supported',
        origin: 'daemon',
      }),
    );
  });

  it('marks a failure that arrives as the daemon protocol-error envelope as answered by the daemon', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: {
        request: async () => ({
          status: 500,
          body: {
            kind: 'protocol-error',
            code: 'MALFORMED_RESPONSE',
            message: 'protocol listener failed to produce a response',
          },
        }),
      },
    });

    await expect(client.capabilities()).rejects.toMatchObject({
      name: 'ClientProtocolError',
      status: 500,
      code: 'MALFORMED_RESPONSE',
      origin: 'daemon',
    });
  });

  it.each([
    {
      answer: 'a success body that does not match the expected envelope',
      transport: (): ClientProtocolTransport => ({
        request: async () => ({ status: 200, body: { kind: 'live', hostname: 'local-machine' } }),
      }),
    },
    {
      answer: 'an error body that is not a protocol-error envelope',
      transport: (): ClientProtocolTransport => ({
        request: async () => ({
          status: 500,
          body: { kind: 'protocol-error', code: 'NOT_A_CODE', message: 'x' },
        }),
      }),
    },
  ])(
    'marks the MALFORMED_RESPONSE the client infers from $answer as its own, not the daemon answer',
    async ({ transport }) => {
      const client = createClientProtocolClient({ protocolMajor: 1, transport: transport() });

      await expect(client.capabilities()).rejects.toMatchObject({
        name: 'ClientProtocolError',
        code: 'MALFORMED_RESPONSE',
        origin: 'client',
      });
    },
  );

  it('rejects a response body that does not match the expected normalized envelope', async () => {
    const client = createClientProtocolClient({
      protocolMajor: 1,
      transport: {
        request: async () => ({
          status: 200,
          body: {
            kind: 'live',
            hostname: 'local-machine',
          },
        }),
      },
    });

    await expect(client.liveness()).rejects.toMatchObject({
      name: 'ClientProtocolError',
      code: 'MALFORMED_RESPONSE',
    });
  });
});
