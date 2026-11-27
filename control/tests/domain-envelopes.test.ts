import { describe, expect, it } from 'vitest';
import {
  BLOCKER_ENVELOPE_REVISION,
  CONTINUATION_ENVELOPE_REVISION,
  DISCLOSURE_FAILURE_ENVELOPE_REVISION,
  DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION,
  FIELD_ISSUE_ENVELOPE_REVISION,
  FRESHNESS_ENVELOPE_REVISION,
  INVOCATION_REJECTED_ENVELOPE_REVISION,
  MAX_FIELD_ISSUES,
  NORMALIZED_INVOCATION_RESULT_ENVELOPE_REVISION,
  OPERATION_REFERENCE_ENVELOPE_REVISION,
  PAGINATION_ENVELOPE_REVISION,
  RECORD_VERSION_ENVELOPE_REVISION,
  SAFE_NEXT_ACTION_ENVELOPE_REVISION,
  SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
  DECISION_PROMPT_ENVELOPE_REVISION,
  TRACE_CORRELATION_ENVELOPE_REVISION,
  BlockerSchema,
  DecisionPromptSchema,
  ContinuationSchema,
  DisclosureFailureSchema,
  DurableRecordReferenceSchema,
  FieldIssueSchema,
  FreshnessSchema,
  InvocationRejectedSchema,
  NormalizedInvocationResultSchema,
  OperationReferenceSchema,
  PaginationSchema,
  RecordVersionSchema,
  SafeNextActionSchema,
  SafePrincipalSummarySchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';

const digest = 'a'.repeat(64);
const operation = OperationReferenceSchema.parse({
  revision: OPERATION_REFERENCE_ENVELOPE_REVISION,
  kind: 'operation-reference',
  operationId: 'transfer.create',
  contractVersion: 1,
  inputDigest: digest,
  outputDigest: digest,
  contractDigest: digest,
});
const record = DurableRecordReferenceSchema.parse({
  revision: DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION,
  kind: 'durable-record-reference',
  recordType: 'action',
  recordId: 'action_01',
});
const version = RecordVersionSchema.parse({
  revision: RECORD_VERSION_ENVELOPE_REVISION,
  kind: 'record-version',
  value: 1,
});
const trace = TraceCorrelationSchema.parse({
  revision: TRACE_CORRELATION_ENVELOPE_REVISION,
  kind: 'trace-correlation',
  traceId: 'trace_01',
  requestId: 'request_01',
});

describe('common domain envelope schemas', () => {
  it('parse every documented envelope form', () => {
    const validCases = [
      [OperationReferenceSchema, operation],
      [DurableRecordReferenceSchema, record],
      [RecordVersionSchema, version],
      [
        FieldIssueSchema,
        {
          revision: FIELD_ISSUE_ENVELOPE_REVISION,
          kind: 'field-issue',
          path: ['amount'],
          code: 'INVALID_VALUE',
          message: 'Amount must be positive',
        },
      ],
      [
        SafeNextActionSchema,
        {
          revision: SAFE_NEXT_ACTION_ENVELOPE_REVISION,
          kind: 'refresh-contract',
          operation,
        },
      ],
      [
        InvocationRejectedSchema,
        {
          revision: INVOCATION_REJECTED_ENVELOPE_REVISION,
          kind: 'invocation-rejected',
          code: 'CONTRACT_MISMATCH',
          retryable: true,
          fieldIssues: [],
          currentContract: operation,
          nextActions: [
            {
              revision: SAFE_NEXT_ACTION_ENVELOPE_REVISION,
              kind: 'refresh-contract',
              operation,
            },
          ],
          trace,
        },
      ],
      [
        InvocationRejectedSchema,
        {
          revision: INVOCATION_REJECTED_ENVELOPE_REVISION,
          kind: 'invocation-rejected',
          code: 'TEMPORARY_FAILURE',
          retryable: true,
          fieldIssues: [],
          nextActions: [
            {
              revision: SAFE_NEXT_ACTION_ENVELOPE_REVISION,
              kind: 'retry',
            },
          ],
          trace,
        },
      ],
      [
        BlockerSchema,
        {
          revision: BLOCKER_ENVELOPE_REVISION,
          kind: 'blocker',
          code: 'DEPENDENCY_UNAVAILABLE',
          retryable: true,
          message: 'Required market data is unavailable',
        },
      ],
      [
        PaginationSchema,
        {
          revision: PAGINATION_ENVELOPE_REVISION,
          kind: 'pagination',
          nextCursor: 'cursor_01',
        },
      ],
      [
        FreshnessSchema,
        {
          revision: FRESHNESS_ENVELOPE_REVISION,
          kind: 'current',
          observedAt: '2026-09-14T12:00:00.000Z',
        },
      ],
      [
        FreshnessSchema,
        {
          revision: FRESHNESS_ENVELOPE_REVISION,
          kind: 'stale',
          observedAt: '2026-09-14T12:00:00.000Z',
          staleAfter: '2026-09-14T12:01:00.000Z',
        },
      ],
      [
        ContinuationSchema,
        {
          revision: CONTINUATION_ENVELOPE_REVISION,
          kind: 'continuation',
          token: 'continuation_01',
          expiresAt: '2026-09-14T12:05:00.000Z',
        },
      ],
      [
        DisclosureFailureSchema,
        {
          revision: DISCLOSURE_FAILURE_ENVELOPE_REVISION,
          kind: 'disclosure-failure',
          code: 'DISCLOSURE_FAILED',
          diagnosticReference: 'diagnostic_01',
          trace,
        },
      ],
      [
        SafePrincipalSummarySchema,
        {
          revision: SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
          kind: 'safe-principal-summary',
          principalId: 'principal_01',
          principalKind: 'agent',
          displayName: 'Treasury agent',
        },
      ],
      [TraceCorrelationSchema, trace],
      [
        VerifiedPrincipalContextSchema,
        {
          kind: 'human-session',
          humanId: 'human_01',
          authenticator: {
            methodClass: 'secret-knowledge',
            strength: 'single-factor',
          },
          runtimeInstanceId: 'runtime_01',
          sessionId: 'session_01',
          authenticatedAt: '2026-09-20T18:00:00.000Z',
          authorityEpoch: 1,
          workspaceId: 'workspace_01',
          scopes: ['operations:invoke'],
        },
      ],
      [
        VerifiedPrincipalContextSchema,
        {
          kind: 'non-human-credential',
          principalId: 'principal_01',
          principalKind: 'automation',
          credentialId: 'credential_01',
          expiresAt: '2026-09-20T20:00:00.000Z',
          revocationVersion: 1,
          workspaceId: 'workspace_01',
          scopes: ['operations:invoke'],
        },
      ],
      [
        NormalizedInvocationResultSchema,
        {
          revision: NORMALIZED_INVOCATION_RESULT_ENVELOPE_REVISION,
          kind: 'normalized-result',
          output: { accepted: true },
          trace,
        },
      ],
    ] as const;

    for (const [schema, value] of validCases) {
      expect(schema.parse(value)).toEqual(value);
    }
  });

  it('reject malformed forms with field issues', () => {
    const malformedCases = [
      [OperationReferenceSchema, { ...operation, operationId: '/transfer/create' }],
      [DurableRecordReferenceSchema, { ...record, recordId: '' }],
      [RecordVersionSchema, { ...version, value: 0 }],
      [
        FieldIssueSchema,
        {
          revision: FIELD_ISSUE_ENVELOPE_REVISION,
          kind: 'field-issue',
          path: [],
          code: 'invalid value',
          message: '',
        },
      ],
      [
        FieldIssueSchema,
        {
          revision: FIELD_ISSUE_ENVELOPE_REVISION,
          kind: 'field-issue',
          path: ['amount'],
          code: 'INVALID_VALUE',
          message: 'Amount must be positive',
          secret: 'not allowed',
        },
      ],
      [
        SafeNextActionSchema,
        {
          revision: SAFE_NEXT_ACTION_ENVELOPE_REVISION,
          kind: 'refresh-contract',
        },
      ],
      [
        InvocationRejectedSchema,
        {
          revision: INVOCATION_REJECTED_ENVELOPE_REVISION,
          kind: 'invocation-rejected',
          code: 'invalid input',
          retryable: false,
          fieldIssues: [],
          nextActions: [],
          trace,
        },
      ],
      [
        InvocationRejectedSchema,
        {
          revision: INVOCATION_REJECTED_ENVELOPE_REVISION,
          kind: 'invocation-rejected',
          code: 'INVALID_INPUT',
          retryable: false,
          fieldIssues: [],
          nextActions: [],
          trace,
          output: { rejectedRecord: 'not allowed' },
        },
      ],
      [
        InvocationRejectedSchema,
        {
          revision: INVOCATION_REJECTED_ENVELOPE_REVISION,
          kind: 'invocation-rejected',
          code: 'NOT_RETRYABLE',
          retryable: false,
          fieldIssues: [],
          nextActions: [
            {
              revision: SAFE_NEXT_ACTION_ENVELOPE_REVISION,
              kind: 'retry',
            },
          ],
          trace,
        },
      ],
      [
        BlockerSchema,
        {
          revision: BLOCKER_ENVELOPE_REVISION,
          kind: 'blocker',
          code: '',
          retryable: 'yes',
          message: '',
        },
      ],
      [
        PaginationSchema,
        {
          revision: PAGINATION_ENVELOPE_REVISION,
          kind: 'pagination',
          nextCursor: '',
        },
      ],
      [
        FreshnessSchema,
        {
          revision: FRESHNESS_ENVELOPE_REVISION,
          kind: 'current',
          observedAt: 'yesterday',
        },
      ],
      [
        ContinuationSchema,
        {
          revision: CONTINUATION_ENVELOPE_REVISION,
          kind: 'continuation',
          token: '',
          expiresAt: 'later',
        },
      ],
      [
        DisclosureFailureSchema,
        {
          revision: DISCLOSURE_FAILURE_ENVELOPE_REVISION,
          kind: 'disclosure-failure',
          code: 'INTERNAL_ERROR',
          diagnosticReference: 'diagnostic_01',
          trace,
        },
      ],
      [
        DisclosureFailureSchema,
        {
          revision: DISCLOSURE_FAILURE_ENVELOPE_REVISION,
          kind: 'disclosure-failure',
          code: 'DISCLOSURE_FAILED',
          diagnosticReference: 'diagnostic_01',
          trace,
          record: { secret: 'not allowed' },
        },
      ],
      [
        SafePrincipalSummarySchema,
        {
          revision: SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
          kind: 'safe-principal-summary',
          principalId: '',
          principalKind: 'root',
        },
      ],
      [
        SafePrincipalSummarySchema,
        {
          revision: SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
          kind: 'safe-principal-summary',
          principalId: 'principal_01',
          principalKind: 'agent',
          credential: 'not allowed',
        },
      ],
      [TraceCorrelationSchema, { ...trace, traceId: '' }],
      [TraceCorrelationSchema, { ...trace, traceId: 'trace\n01' }],
      [TraceCorrelationSchema, { ...trace, traceId: ' trace_01 ' }],
      [OperationReferenceSchema, { ...operation, inputDigest: 'A'.repeat(64) }],
      [OperationReferenceSchema, { ...operation, outputDigest: 'a'.repeat(63) }],
      [OperationReferenceSchema, { ...operation, contractDigest: 'g'.repeat(64) }],
      [
        VerifiedPrincipalContextSchema,
        {
          kind: 'non-human-credential',
          principalId: 'principal_01',
          principalKind: 'agent',
          credentialId: 'credential_01',
          expiresAt: '2026-09-20T20:00:00.000Z',
          revocationVersion: 1,
          workspaceId: ' workspace_01 ',
          scopes: ['operations:invoke'],
        },
      ],
      [
        NormalizedInvocationResultSchema,
        {
          revision: NORMALIZED_INVOCATION_RESULT_ENVELOPE_REVISION,
          kind: 'normalized-result',
          trace,
        },
      ],
    ] as const;

    for (const [schema, value] of malformedCases) {
      const result = schema.safeParse(value);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.length).toBeGreaterThan(0);
      }
    }
  });

  it('rejects more than one next action by construction', () => {
    const result = InvocationRejectedSchema.safeParse({
      revision: INVOCATION_REJECTED_ENVELOPE_REVISION,
      kind: 'invocation-rejected',
      code: 'CONTRACT_MISMATCH',
      retryable: true,
      fieldIssues: [],
      currentContract: operation,
      nextActions: [
        {
          revision: SAFE_NEXT_ACTION_ENVELOPE_REVISION,
          kind: 'retry',
        },
        {
          revision: SAFE_NEXT_ACTION_ENVELOPE_REVISION,
          kind: 'refresh-contract',
          operation,
        },
      ],
      trace,
    });

    expect(result.success).toBe(false);
  });

  it('rejects unbounded field issues', () => {
    const fieldIssue = {
      revision: FIELD_ISSUE_ENVELOPE_REVISION,
      kind: 'field-issue',
      path: ['amount'],
      code: 'INVALID_VALUE',
      message: 'Amount must be positive',
    } as const;
    const result = InvocationRejectedSchema.safeParse({
      revision: INVOCATION_REJECTED_ENVELOPE_REVISION,
      kind: 'invocation-rejected',
      code: 'INVALID_INPUT',
      retryable: false,
      fieldIssues: Array.from({ length: MAX_FIELD_ISSUES + 1 }, () => fieldIssue),
      nextActions: [],
      trace,
    });

    expect(result.success).toBe(false);
  });

  it('parses a decision prompt and rejects a missing digest or unknown decision', () => {
    const prompt = {
      revision: DECISION_PROMPT_ENVELOPE_REVISION,
      kind: 'decision-prompt' as const,
      requestId: 'ccr_0123456789abcdef0123456789abcdef',
      requestKind: 'issue_credential',
      requestVersion: 1,
      actor: { kind: 'agent' as const, id: 'agent-1' },
      route: {
        selectorKey: 'control_change_category:integration_access',
        routeRevision: 1,
        assignedHumanId: 'human-1',
        assignmentVersion: 1,
      },
      expiresAt: '2026-09-24T00:00:00.000Z',
      challengeExpiresAt: '2026-09-23T00:02:00.000Z',
      disclosureDigest: digest,
      revisionDigest: digest,
      consequences: 'Accepting creates one credential. Rejecting creates nothing.',
      authorityRequested: 'integration_access' as const,
      allowedDecisions: ['accepted', 'rejected'] as const,
      material: { kind: 'issue_credential' },
    };
    expect(DecisionPromptSchema.parse(prompt).requestVersion).toBe(1);
    expect(DecisionPromptSchema.safeParse({ ...prompt, disclosureDigest: undefined }).success).toBe(
      false,
    );
    expect(DecisionPromptSchema.safeParse({ ...prompt, revisionDigest: undefined }).success).toBe(
      false,
    );
    expect(
      DecisionPromptSchema.safeParse({ ...prompt, allowedDecisions: ['approved'] }).success,
    ).toBe(false);
  });

  it('distinguishes envelopes with different revisions', () => {
    const first = OperationReferenceSchema.parse(operation);
    const second = DurableRecordReferenceSchema.parse(record);

    expect(first.revision).not.toBe(second.revision);
  });
});
