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
