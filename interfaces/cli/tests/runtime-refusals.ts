import { InvocationResultSchema } from '@stendar/client-protocol';
import type { CuratedConnection } from '../src/integration/curated-support.js';

const traceCorrelation = {
  revision: 'trace-correlation.v1',
  kind: 'trace-correlation',
  traceId: 'trace-1',
  requestId: 'request-1',
};

export const invocationRejected = (code: string) => ({
  revision: 'invocation-rejected.v1',
  kind: 'invocation-rejected',
  code,
  retryable: false,
  fieldIssues: [],
  nextActions: [],
  trace: traceCorrelation,
});

export const disclosureFailure = {
  revision: 'disclosure-failure.v1',
  kind: 'disclosure-failure',
  code: 'DISCLOSURE_FAILED',
  diagnosticReference: 'diagnostic-1',
  trace: traceCorrelation,
};

export const runtimeRefusals = (operationId: string) =>
  [
    ['an unavailable operation', { kind: 'operation-unavailable', operationId }],
    ['a rejected invocation', invocationRejected('INPUT_INVALID')],
    ['a disclosure failure', disclosureFailure],
  ] as const;

export const normalizedResult = (output: unknown) => ({
  revision: 'normalized-invocation-result.v1',
  kind: 'normalized-result',
  output,
  trace: traceCorrelation,
});

export const withoutReplies: CuratedConnection['reply'] = async (operationId) => {
  throw new Error(`only an emergency stop reads a reply, not ${operationId}`);
};

export const repliesOf =
  (invoke: CuratedConnection['invoke']): CuratedConnection['reply'] =>
  async (...request) => {
    const answer = await invoke(...request);
    const refusal = runtimeRefusals(request[0]).some(
      ([, { kind }]) =>
        typeof answer === 'object' && answer !== null && 'kind' in answer && answer.kind === kind,
    );
    return refusal
      ? (answer as Awaited<ReturnType<CuratedConnection['reply']>>)
      : InvocationResultSchema.parse(normalizedResult(answer));
  };
