const traceCorrelation = {
  revision: 'trace-correlation.v1',
  kind: 'trace-correlation',
  traceId: 'trace-1',
  requestId: 'request-1',
};

export const runtimeRefusals = (operationId: string) =>
  [
    ['an unavailable operation', { kind: 'operation-unavailable', operationId }],
    [
      'a rejected invocation',
      {
        revision: 'invocation-rejected.v1',
        kind: 'invocation-rejected',
        code: 'INPUT_INVALID',
        retryable: false,
        fieldIssues: [],
        nextActions: [],
        trace: traceCorrelation,
      },
    ],
    [
      'a disclosure failure',
      {
        revision: 'disclosure-failure.v1',
        kind: 'disclosure-failure',
        code: 'DISCLOSURE_FAILED',
        diagnosticReference: 'diagnostic-1',
        trace: traceCorrelation,
      },
    ],
  ] as const;
