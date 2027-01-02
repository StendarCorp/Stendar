import type { ClientProtocolRequest } from '@stendar/client-protocol';
import { createClientProtocolClient } from '@stendar/client-wire';
import { publishedOperationReference } from '@stendar/control/contracts/assembly';
import { createOperationClient, type OperationClient } from '@stendar/operation-client';
import { clientOperations } from '@stendar/operation-client/operations';

type Body = Readonly<Record<string, unknown>>;

export interface DaemonIdentity {
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
}

export interface FakeDaemon {
  readonly answer: (
    operationId: string,
    input: Body,
    identity: DaemonIdentity | undefined,
    requestId: string,
  ) => unknown;
  readonly describe?: (described: Body) => Body;
  readonly capabilities?: () => Body;
}

export const offering = (facilities: readonly string[]): Body => ({
  kind: 'capabilities',
  selectedMajor: 1,
  runtimeInstanceId: 'runtime-1',
  catalogRevision: 'catalog-1',
  limits: { requestBytes: 1, responseBytes: 1, maximumWaitMs: 1 },
  facilities,
  ceremonyMethods: [],
  operations: [],
});

const everyFacility = ['describe', 'invoke', 'query', 'recover', 'wait'];

const isBody = (value: unknown): value is Body =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const contractOf = (operationId: string) => {
  const operation = clientOperations.find(({ contract }) => contract.operationId === operationId);
  if (operation === undefined) throw new Error(`unexpected operation ${operationId}`);
  return operation.contract;
};

export const describedOperation = (
  operationId: string,
  change: { readonly contractVersion?: number; readonly contractDigest?: string } = {},
): Body => {
  const { stateEffect, lifecycle } = contractOf(operationId);
  return {
    kind: 'operation-described',
    contract: { ...publishedOperationReference(contractOf(operationId)), ...change },
    artifact: { stateEffect, lifecycle },
  };
};

const turnedAwayKinds: readonly unknown[] = ['invocation-rejected', 'disclosure-failure'];

const sentAnswer = (requestId: string, output: unknown): unknown => {
  const trace = {
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: 'trace-1',
    requestId,
  };
  return isBody(output) && turnedAwayKinds.includes(output.kind)
    ? { ...output, trace }
    : {
        revision: 'normalized-invocation-result.v1',
        kind: 'normalized-result',
        output,
        trace,
      };
};

const identityIn = ({ idempotencyKey, callerRequestId }: Body): DaemonIdentity | undefined =>
  typeof idempotencyKey === 'string' && typeof callerRequestId === 'string'
    ? { idempotencyKey, callerRequestId }
    : undefined;

const answerTo = async (
  {
    answer,
    describe = (described) => described,
    capabilities = () => offering(everyFacility),
  }: FakeDaemon,
  request: ClientProtocolRequest,
): Promise<unknown> => {
  if (request.kind === 'describe') return describe(describedOperation(request.operationId));
  if (request.kind === 'capabilities') return capabilities();
  if (request.kind !== 'invoke') throw new Error(`unexpected ${request.kind} request`);
  const { operation, input, requestId } = request.invocation;
  if (requestId === undefined) throw new Error('the invocation carries no request ID');
  const values = isBody(input) ? input : {};
  return sentAnswer(
    requestId,
    await answer(operation.operationId, values, identityIn(values), requestId),
  );
};

export interface CheckedClient {
  readonly client: OperationClient;
  readonly lastRequestId: () => string | undefined;
}

export const checkedClient = (daemon: FakeDaemon): CheckedClient => {
  let lastRequestId: string | undefined;
  return {
    client: createOperationClient({
      wireFor: ({ requestId }) => {
        lastRequestId = requestId;
        return createClientProtocolClient({
          protocolMajor: 1,
          transport: {
            request: async (request) => ({ status: 200, body: await answerTo(daemon, request) }),
          },
        });
      },
    }),
    lastRequestId: () => lastRequestId,
  };
};

export const unusedClient: OperationClient = createOperationClient({
  wireFor: () => {
    throw new Error('this command never asks through the checked client');
  },
});
