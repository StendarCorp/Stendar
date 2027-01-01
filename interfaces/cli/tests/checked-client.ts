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
  ) => unknown;
  readonly describe?: (described: Body) => Body;
}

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
  { answer, describe = (described) => described }: FakeDaemon,
  request: ClientProtocolRequest,
): Promise<unknown> => {
  if (request.kind === 'describe') return describe(describedOperation(request.operationId));
  if (request.kind !== 'invoke') throw new Error(`unexpected ${request.kind} request`);
  const { operation, input, requestId } = request.invocation;
  if (requestId === undefined) throw new Error('the invocation carries no request ID');
  const values = isBody(input) ? input : {};
  return sentAnswer(requestId, await answer(operation.operationId, values, identityIn(values)));
};

export const checkedClient = (daemon: FakeDaemon): OperationClient =>
  createOperationClient({
    wireFor: () =>
      createClientProtocolClient({
        protocolMajor: 1,
        transport: {
          request: async (request) => ({ status: 200, body: await answerTo(daemon, request) }),
        },
      }),
  });

export const unusedClient: OperationClient = createOperationClient({
  wireFor: () => {
    throw new Error('this command never asks through the checked client');
  },
});
