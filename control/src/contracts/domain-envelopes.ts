import type { Effect } from 'effect';
import { z } from 'zod';

export const OPERATION_REFERENCE_ENVELOPE_REVISION = 'operation-reference.v1' as const;
export const DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION = 'durable-record-reference.v1' as const;
export const RECORD_VERSION_ENVELOPE_REVISION = 'record-version.v1' as const;
export const FIELD_ISSUE_ENVELOPE_REVISION = 'field-issue.v1' as const;
export const SAFE_NEXT_ACTION_ENVELOPE_REVISION = 'safe-next-action.v1' as const;
export const INVOCATION_REJECTED_ENVELOPE_REVISION = 'invocation-rejected.v1' as const;
export const BLOCKER_ENVELOPE_REVISION = 'blocker.v1' as const;
export const PAGINATION_ENVELOPE_REVISION = 'pagination.v1' as const;
export const FRESHNESS_ENVELOPE_REVISION = 'freshness.v1' as const;
export const CONTINUATION_ENVELOPE_REVISION = 'continuation.v1' as const;
export const DISCLOSURE_FAILURE_ENVELOPE_REVISION = 'disclosure-failure.v1' as const;
export const SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION = 'safe-principal-summary.v1' as const;
export const TRACE_CORRELATION_ENVELOPE_REVISION = 'trace-correlation.v1' as const;
export const NORMALIZED_INVOCATION_RESULT_ENVELOPE_REVISION =
  'normalized-invocation-result.v1' as const;
export const DECISION_PROMPT_ENVELOPE_REVISION = 'decision-prompt.v1' as const;
export const DECISION_PROMPT_V2_ENVELOPE_REVISION = 'decision-prompt.v2' as const;
export const MAX_FIELD_ISSUES = 32;
export const MAX_FIELD_ISSUE_PATH_SEGMENTS = 16;
export const MAX_FIELD_ISSUE_PATH_SEGMENT_LENGTH = 128;

const safeIdentifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/);
const stableCode = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/);
const timestamp = z.iso.datetime({ offset: true });
const digest = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .brand<'Sha256Digest'>();

export const DiagnosticReferenceSchema = safeIdentifier.brand<'DiagnosticReference'>();

export const OperationIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)*\.[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)*$/)
  .max(256)
  .brand<'OperationId'>();

export const OperationReferenceSchema = z
  .object({
    revision: z.literal(OPERATION_REFERENCE_ENVELOPE_REVISION),
    kind: z.literal('operation-reference'),
    operationId: OperationIdSchema,
    contractVersion: z.number().int().positive(),
    inputDigest: digest,
    outputDigest: digest,
    contractDigest: digest,
  })
  .strict();

export const DurableRecordReferenceWireSchema = z
  .object({
    revision: z.literal(DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION),
    kind: z.literal('durable-record-reference'),
    recordType: safeIdentifier,
    recordId: safeIdentifier,
  })
  .strict();

export const DurableRecordReferenceSchema = DurableRecordReferenceWireSchema.extend({
  recordType: safeIdentifier.brand<'DurableRecordType'>(),
  recordId: safeIdentifier.brand<'DurableRecordId'>(),
}).strict();

export const RecordVersionSchema = z
  .object({
    revision: z.literal(RECORD_VERSION_ENVELOPE_REVISION),
    kind: z.literal('record-version'),
    value: z.number().int().positive(),
  })
  .strict();

const fieldIssuePath = (segment: z.ZodString) =>
  z
    .array(
      z.union([
        segment.min(1).max(MAX_FIELD_ISSUE_PATH_SEGMENT_LENGTH),
        z.number().int().nonnegative(),
      ]),
    )
    .min(1)
    .max(MAX_FIELD_ISSUE_PATH_SEGMENTS);

export const FieldIssueWireSchema = z
  .object({
    revision: z.literal(FIELD_ISSUE_ENVELOPE_REVISION),
    kind: z.literal('field-issue'),
    path: fieldIssuePath(z.string()),
    code: stableCode,
    message: z.string().min(1).max(512),
  })
  .strict();

export const FieldIssueSchema = FieldIssueWireSchema.extend({
  path: fieldIssuePath(z.string().trim()),
  message: z.string().trim().min(1).max(512),
}).strict();

export const SafeNextActionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      revision: z.literal(SAFE_NEXT_ACTION_ENVELOPE_REVISION),
      kind: z.literal('retry'),
    })
    .strict(),
  z
    .object({
      revision: z.literal(SAFE_NEXT_ACTION_ENVELOPE_REVISION),
      kind: z.literal('refresh-contract'),
      operation: OperationReferenceSchema,
    })
    .strict(),
  z
    .object({
      revision: z.literal(SAFE_NEXT_ACTION_ENVELOPE_REVISION),
      kind: z.literal('inspect-record'),
      record: DurableRecordReferenceSchema,
    })
    .strict(),
]);

export const TraceCorrelationSchema = z
  .object({
    revision: z.literal(TRACE_CORRELATION_ENVELOPE_REVISION),
    kind: z.literal('trace-correlation'),
    traceId: safeIdentifier.brand<'TraceId'>(),
    requestId: safeIdentifier.brand<'RequestId'>(),
  })
  .strict();

export const InvocationRejectedSchema = z
  .object({
    revision: z.literal(INVOCATION_REJECTED_ENVELOPE_REVISION),
    kind: z.literal('invocation-rejected'),
    code: stableCode,
    retryable: z.boolean(),
    fieldIssues: z.array(FieldIssueSchema).max(MAX_FIELD_ISSUES),
    currentContract: OperationReferenceSchema.optional(),
    nextActions: z.array(SafeNextActionSchema).max(1),
    trace: TraceCorrelationSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (!value.retryable && value.nextActions.some((action) => action.kind === 'retry')) {
      context.addIssue({
        code: 'custom',
        path: ['nextActions'],
        message: 'retry action requires a retryable rejection',
      });
    }
  });

export const BlockerSchema = z
  .object({
    revision: z.literal(BLOCKER_ENVELOPE_REVISION),
    kind: z.literal('blocker'),
    code: stableCode,
    retryable: z.boolean(),
    message: z.string().trim().min(1).max(512),
  })
  .strict();

export const PaginationSchema = z
  .object({
    revision: z.literal(PAGINATION_ENVELOPE_REVISION),
    kind: z.literal('pagination'),
    nextCursor: safeIdentifier.brand<'PaginationCursor'>().nullable(),
  })
  .strict();

export const FreshnessSchema = z.discriminatedUnion('kind', [
  z
    .object({
      revision: z.literal(FRESHNESS_ENVELOPE_REVISION),
      kind: z.literal('current'),
      observedAt: timestamp,
    })
    .strict(),
  z
    .object({
      revision: z.literal(FRESHNESS_ENVELOPE_REVISION),
      kind: z.literal('stale'),
      observedAt: timestamp,
      staleAfter: timestamp,
    })
    .strict(),
]);

export const ContinuationSchema = z
  .object({
    revision: z.literal(CONTINUATION_ENVELOPE_REVISION),
    kind: z.literal('continuation'),
    token: safeIdentifier.brand<'ContinuationToken'>(),
    expiresAt: timestamp,
  })
  .strict();

export const DisclosureFailureSchema = z
  .object({
    revision: z.literal(DISCLOSURE_FAILURE_ENVELOPE_REVISION),
    kind: z.literal('disclosure-failure'),
    code: z.literal('DISCLOSURE_FAILED'),
    diagnosticReference: DiagnosticReferenceSchema,
    trace: TraceCorrelationSchema,
  })
  .strict();

export const DISCLOSURE_DIAGNOSTIC_REVISION = 'disclosure-diagnostic.v1' as const;

export const MAX_DIAGNOSTIC_ERROR_TYPE_LENGTH = 128;

const disclosureDiagnosticFields = {
  revision: z.literal(DISCLOSURE_DIAGNOSTIC_REVISION),
  diagnosticReference: DiagnosticReferenceSchema,
  operationId: OperationIdSchema,
  contractVersion: z.number().int().positive(),
  disclosureProfile: safeIdentifier,
  outputDigest: digest,
};

export const DisclosureDiagnosticSchema = z.discriminatedUnion('phase', [
  z
    .object({
      ...disclosureDiagnosticFields,
      phase: z.literal('handler'),
      fieldPaths: z.tuple([]),
      recordedAt: timestamp,
      errorType: z.string().min(1).max(MAX_DIAGNOSTIC_ERROR_TYPE_LENGTH).nullable(),
    })
    .strict(),
  z
    .object({
      ...disclosureDiagnosticFields,
      phase: z.enum(['disclosure-profile', 'secret-scan']),
      fieldPaths: z.array(fieldIssuePath(z.string())).max(MAX_FIELD_ISSUES),
    })
    .strict(),
]);

export const SafePrincipalSummaryWireSchema = z
  .object({
    revision: z.literal(SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION),
    kind: z.literal('safe-principal-summary'),
    principalId: safeIdentifier,
    principalKind: z.enum(['human', 'agent', 'automation', 'device', 'daemon']),
    displayName: z.string().min(1).max(256).optional(),
  })
  .strict();

export const SafePrincipalSummarySchema = SafePrincipalSummaryWireSchema.extend({
  principalId: safeIdentifier.brand<'PrincipalId'>(),
  displayName: z.string().trim().min(1).max(256).optional(),
}).strict();

export const SESSION_METHOD_CLASSES = [
  'secret-knowledge',
  'native-platform',
  'fido2',
  'paired-device',
] as const;

export const METHOD_CLASSES = [...SESSION_METHOD_CLASSES, 'messaging-activation'] as const;

export type MethodClass = (typeof METHOD_CLASSES)[number];

export const DECISION_METHOD_CLASSES = [...METHOD_CLASSES, 'agent-app-card'] as const;

export type DecisionMethodClass = (typeof DECISION_METHOD_CLASSES)[number];

export type SessionMethodClass = (typeof SESSION_METHOD_CLASSES)[number];

export const AUTHENTICATION_STRENGTHS = [
  'single-factor',
  'multi-factor',
  'hardware-backed',
] as const;

export type AuthenticationStrength = (typeof AUTHENTICATION_STRENGTHS)[number];

const PrincipalScopeSchema = safeIdentifier.brand<'PrincipalScope'>();
const WorkspaceIdSchema = safeIdentifier.brand<'WorkspaceId'>();

export const HumanSessionPrincipalContextSchema = z
  .object({
    kind: z.literal('human-session'),
    humanId: safeIdentifier.brand<'HumanId'>(),
    authenticator: z
      .object({
        methodClass: z.enum(SESSION_METHOD_CLASSES),
        strength: z.enum(AUTHENTICATION_STRENGTHS),
      })
      .strict(),
    runtimeInstanceId: safeIdentifier.brand<'RuntimeInstanceId'>(),
    sessionId: safeIdentifier.brand<'HumanSessionId'>(),
    authenticatedAt: timestamp,
    authorityEpoch: z.number().int().positive(),
    workspaceId: WorkspaceIdSchema,
    scopes: z.array(PrincipalScopeSchema).max(128),
  })
  .strict();

export const OsAccountUidSchema = z.number().int().min(1).max(4_294_967_294);

export const OwnerRepresentationSchema = z
  .object({
    kind: z.literal('owner-association'),
    associationId: safeIdentifier,
    ownerId: safeIdentifier,
    version: z.number().int().positive(),
  })
  .strict();

export const NonHumanCredentialPrincipalContextSchema = z
  .object({
    kind: z.literal('non-human-credential'),
    principalId: safeIdentifier.brand<'PrincipalId'>(),
    principalKind: z.enum(['agent', 'automation']),
    credentialId: safeIdentifier.brand<'CredentialId'>(),
    expiresAt: timestamp,
    revocationVersion: z.number().int().positive(),
    workspaceId: WorkspaceIdSchema,
    scopes: z.array(PrincipalScopeSchema).max(128),
    osAccountUid: OsAccountUidSchema.optional(),
    representing: OwnerRepresentationSchema.optional(),
  })
  .strict();

export const VerifiedPrincipalContextSchema = z.discriminatedUnion('kind', [
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
]);

export const NormalizedInvocationResultSchema = z
  .object({
    revision: z.literal(NORMALIZED_INVOCATION_RESULT_ENVELOPE_REVISION),
    kind: z.literal('normalized-result'),
    output: z.unknown(),
    trace: TraceCorrelationSchema,
  })
  .strict();

export type OperationReference = z.infer<typeof OperationReferenceSchema>;
export type DurableRecordReference = z.infer<typeof DurableRecordReferenceSchema>;
export type RecordVersion = z.infer<typeof RecordVersionSchema>;
export type FieldIssue = z.infer<typeof FieldIssueSchema>;
export type SafeNextAction = z.infer<typeof SafeNextActionSchema>;
export type InvocationRejected = z.infer<typeof InvocationRejectedSchema>;
export type Blocker = z.infer<typeof BlockerSchema>;
export type Pagination = z.infer<typeof PaginationSchema>;
export type Freshness = z.infer<typeof FreshnessSchema>;
export type Continuation = z.infer<typeof ContinuationSchema>;
export type DisclosureFailure = z.infer<typeof DisclosureFailureSchema>;
export type DisclosureDiagnostic = z.infer<typeof DisclosureDiagnosticSchema>;
export type DiagnosticReference = z.infer<typeof DiagnosticReferenceSchema>;
export type SafePrincipalSummary = z.infer<typeof SafePrincipalSummarySchema>;
export type TraceCorrelation = z.infer<typeof TraceCorrelationSchema>;
export type HumanSessionPrincipalContext = z.infer<typeof HumanSessionPrincipalContextSchema>;
export type NonHumanCredentialPrincipalContext = z.infer<
  typeof NonHumanCredentialPrincipalContextSchema
>;
export type VerifiedPrincipalContext = z.infer<typeof VerifiedPrincipalContextSchema>;
export type OwnerRepresentation = z.infer<typeof OwnerRepresentationSchema>;
export type NormalizedInvocationResult = z.infer<typeof NormalizedInvocationResultSchema>;

export const verifiedPrincipalId = (principal: VerifiedPrincipalContext): string =>
  principal.kind === 'human-session' ? principal.humanId : principal.principalId;

export interface InvocationDispatchRequest {
  readonly principal: VerifiedPrincipalContext;
  readonly operation: OperationReference;
  readonly input: unknown;
  readonly trace: TraceCorrelation;
}

export type InvocationDispatchResult =
  | NormalizedInvocationResult
  | InvocationRejected
  | DisclosureFailure;

const promptToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@_-]{0,255}$/u);
const decisionName = z.enum(['accepted', 'rejected', 'changes_requested']);
const allowedDecisionList = z.array(decisionName).min(1).max(3);

export const decisionPromptShape = {
  revision: z.literal(DECISION_PROMPT_ENVELOPE_REVISION),
  kind: z.literal('decision-prompt'),
  requestId: promptToken,
  requestKind: promptToken,
  requestVersion: z.number().int().positive(),
  actor: z
    .object({
      kind: z.enum(['human', 'agent', 'automation']),
      id: promptToken,
    })
    .strict(),
  route: z
    .object({
      selectorKey: promptToken,
      routeRevision: z.number().int().positive(),
      assignedHumanId: promptToken,
      assignmentVersion: z.number().int().positive(),
    })
    .strict(),
  expiresAt: timestamp,
  challengeExpiresAt: timestamp,
  disclosureDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  revisionDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  consequences: z.string().min(1).max(512),
  authorityRequested: z.enum([
    'financial_authority',
    'policy',
    'human_security',
    'integration_access',
    'execution_controls',
  ]),
  allowedDecisions: allowedDecisionList,
};

export const decisionPromptWireSchema = <Material extends z.ZodType>(material: Material) =>
  z
    .object({
      ...decisionPromptShape,
      material,
    })
    .strict();

const decisionPromptV2Shape = {
  ...decisionPromptShape,
  revision: z.literal(DECISION_PROMPT_V2_ENVELOPE_REVISION),
  challengeExpiresAt: timestamp.nullable(),
};

export const decisionPromptV2WireSchema = <Material extends z.ZodType>(material: Material) =>
  z
    .object({
      ...decisionPromptV2Shape,
      material,
    })
    .strict();

const distinctAllowedDecisions = allowedDecisionList.refine(
  (values) => new Set(values).size === values.length,
);

export const DecisionPromptSchema = z
  .object({
    ...decisionPromptShape,
    allowedDecisions: distinctAllowedDecisions,
    material: z.unknown(),
  })
  .strict();

export type DecisionPrompt = z.infer<typeof DecisionPromptSchema>;

export const DecisionPromptV2Schema = z
  .object({
    ...decisionPromptV2Shape,
    allowedDecisions: distinctAllowedDecisions,
    material: z.unknown(),
  })
  .strict();

export type DecisionPromptV2 = z.infer<typeof DecisionPromptV2Schema>;

export interface InvocationDispatcher {
  readonly dispatch: (
    request: InvocationDispatchRequest,
  ) => Effect.Effect<InvocationDispatchResult>;
}
