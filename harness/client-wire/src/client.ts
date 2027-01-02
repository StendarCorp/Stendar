import {
  CapabilitiesSchema,
  CeremonyResultSchema,
  ClientProtocolError,
  DescribeResultSchema,
  InvocationResultSchema,
  LivenessSchema,
  ProtocolErrorSchema,
  RecoveryResultSchema,
  WaitResultSchema,
  type Capabilities,
  type CeremonyRequest,
  type CeremonyResult,
  type ClientProtocolRequest,
  type DescribeResult,
  type InvocationRequest,
  type InvocationResult,
  type Liveness,
  type QueryRequest,
  type QueryResult,
  type RecoveryRequest,
  type RecoveryResult,
  type WaitRequest,
  type WaitResult,
} from '@stendar/client-protocol';
import type { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import type { z } from 'zod';

export interface ClientProtocolTransportResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface ClientProtocolTransport {
  readonly request: (request: ClientProtocolRequest) => Promise<ClientProtocolTransportResponse>;
}

const parseProtocolError = (response: ClientProtocolTransportResponse): ClientProtocolError => {
  const parsed = ProtocolErrorSchema.safeParse(response.body);
  if (parsed.success) {
    return new ClientProtocolError({
      status: response.status,
      code: parsed.data.code,
      message: parsed.data.message,
      origin: 'daemon',
    });
  }
  return new ClientProtocolError({
    status: response.status,
    code: 'MALFORMED_RESPONSE',
    message: 'protocol response did not match the expected error envelope',
  });
};

const parseResponse = <T>(response: ClientProtocolTransportResponse, schema: z.ZodType<T>): T => {
  if (response.status < 200 || response.status >= 300) {
    throw parseProtocolError(response);
  }
  const parsed = schema.safeParse(response.body);
  if (!parsed.success) {
    throw new ClientProtocolError({
      status: response.status,
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response did not match the expected success envelope',
    });
  }
  return parsed.data;
};

export interface ClientProtocolClient {
  readonly liveness: () => Promise<Liveness>;
  readonly capabilities: () => Promise<Capabilities>;
  readonly describe: (operationId: z.infer<typeof OperationIdSchema>) => Promise<DescribeResult>;
  readonly invoke: (request: InvocationRequest) => Promise<InvocationResult>;
  readonly query: (request: QueryRequest) => Promise<QueryResult>;
  readonly recover: (request: RecoveryRequest) => Promise<RecoveryResult>;
  readonly wait: (request: WaitRequest) => Promise<WaitResult>;
  readonly ceremony: (request: CeremonyRequest) => Promise<CeremonyResult>;
}

export const createClientProtocolClient = (input: {
  readonly protocolMajor: number;
  readonly transport: ClientProtocolTransport;
}): ClientProtocolClient => ({
  liveness: async () =>
    parseResponse(
      await input.transport.request({
        kind: 'liveness',
        protocolMajor: input.protocolMajor,
      }),
      LivenessSchema,
    ),
  capabilities: async () =>
    parseResponse(
      await input.transport.request({
        kind: 'capabilities',
        protocolMajor: input.protocolMajor,
      }),
      CapabilitiesSchema,
    ),
  describe: async (operationId) =>
    parseResponse(
      await input.transport.request({
        kind: 'describe',
        protocolMajor: input.protocolMajor,
        operationId,
      }),
      DescribeResultSchema,
    ),
  invoke: async (invocation) =>
    parseResponse(
      await input.transport.request({
        kind: 'invoke',
        protocolMajor: input.protocolMajor,
        invocation,
      }),
      InvocationResultSchema,
    ),
  query: async (query) =>
    parseResponse(
      await input.transport.request({
        kind: 'query',
        protocolMajor: input.protocolMajor,
        query,
      }),
      InvocationResultSchema,
    ),
  recover: async (recovery) =>
    parseResponse(
      await input.transport.request({
        kind: 'recover',
        protocolMajor: input.protocolMajor,
        recovery,
      }),
      RecoveryResultSchema,
    ),
  wait: async (wait) =>
    parseResponse(
      await input.transport.request({
        kind: 'wait',
        protocolMajor: input.protocolMajor,
        wait,
      }),
      WaitResultSchema,
    ),
  ceremony: async (ceremony) =>
    parseResponse(
      await input.transport.request({
        kind: 'ceremony',
        protocolMajor: input.protocolMajor,
        ceremony,
      }),
      CeremonyResultSchema,
    ),
});
