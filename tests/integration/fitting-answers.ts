import { clientOperations } from '../../harness/operation-client/src/operations/index.ts';

const operationOf = new Map(
  clientOperations.map((operation) => [String(operation.contract.operationId), operation]),
);

export const fitting = <Result extends { readonly kind: string }>(
  operationId: string,
  input: unknown,
  result: Result,
): Result => {
  const operation = operationOf.get(operationId);
  if (operation === undefined || !('output' in result)) return result;
  const fits = operation.acceptInput(input, result.output);
  if (fits.kind !== 'accepted') {
    throw new Error(`the daemon's answer to ${operationId} ${fits.kind}`);
  }
  return result;
};
