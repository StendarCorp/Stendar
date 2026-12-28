import { Data, type Effect } from 'effect';
import { z } from 'zod';
import {
  DecimalSchema,
  EffectFactsSchema,
  ExecutionPostureSchema,
  canonicalJsonSha256,
  type Decimal,
} from '../contracts/index.js';
import type { ExchangeConsequences, ObservationBatch } from '../books/index.js';
import type { StorageTransactionError } from '../resources/index.js';

declare const PlanIdTypeId: unique symbol;
declare const ActionIdTypeId: unique symbol;
declare const AttemptIdTypeId: unique symbol;
declare const CancellationRequestIdTypeId: unique symbol;

export type PlanId = string & { readonly [PlanIdTypeId]: typeof PlanIdTypeId };
export type ActionId = string & { readonly [ActionIdTypeId]: typeof ActionIdTypeId };
export type AttemptId = string & { readonly [AttemptIdTypeId]: typeof AttemptIdTypeId };
export type CancellationRequestId = string & {
  readonly [CancellationRequestIdTypeId]: typeof CancellationRequestIdTypeId;
};

const planIdPattern = /^pln_[0-9a-f]{32}$/u;
const actionIdPattern = /^act_[0-9a-f]{32}$/u;
const attemptIdPattern = /^att_[0-9a-f]{32}$/u;
const cancellationRequestIdPattern = /^acr_[0-9a-f]{32}$/u;

const generatedId = <A extends string>(
  value: string,
  isId: (value: string) => value is A,
  name: string,
): A => {
  if (!isId(value)) {
    throw new TypeError(`${name} must match the generated identifier`);
  }
  return value;
};

const isPlanId = (value: string): value is PlanId => planIdPattern.test(value);
export const planId = (value: string): PlanId => generatedId(value, isPlanId, 'plan ID');
const isActionId = (value: string): value is ActionId => actionIdPattern.test(value);
export const actionId = (value: string): ActionId => generatedId(value, isActionId, 'action ID');
const isAttemptId = (value: string): value is AttemptId => attemptIdPattern.test(value);
export const attemptId = (value: string): AttemptId =>
  generatedId(value, isAttemptId, 'attempt ID');
const isCancellationRequestId = (value: string): value is CancellationRequestId =>
  cancellationRequestIdPattern.test(value);
export const cancellationRequestId = (value: string): CancellationRequestId =>
  generatedId(value, isCancellationRequestId, 'cancellation request ID');

export const ACTION_RECORD_TYPE = 'action' as const;
export const ACTION_PROPOSE_OPERATION = 'action.propose' as const;
export const ACTION_CANCEL_OPERATION = 'action.cancel' as const;
export const ACTION_WITHDRAW_OPERATION = 'action.withdraw' as const;

export const ACTION_LIST_DEFAULT_LIMIT = 50;
export const ACTION_LIST_MAXIMUM_LIMIT = 100;

export const PLAN_VALIDITY_MINIMUM_MILLISECONDS = 60_000;
export const PLAN_VALIDITY_MAXIMUM_MILLISECONDS = 86_400_000;

export const ACTION_STATES = [
  'awaiting_approval',
  'scheduled',
  'executing',
  'succeeded',
  'partially_succeeded',
  'failed',
  'denied',
  'cancelled',
  'reconciliation_required',
  'plan_stale',
] as const;

export const RECONCILING_ACTION_STATES = [
  'executing',
  'reconciliation_required',
] as const satisfies readonly ActionState[];

export const TERMINAL_ACTION_STATES = [
  'succeeded',
  'partially_succeeded',
  'failed',
  'denied',
  'cancelled',
  'plan_stale',
] as const satisfies readonly ActionState[];

export const INITIAL_ACTION_STATES = [
  'awaiting_approval',
  'scheduled',
  'denied',
] as const satisfies readonly ActionState[];

export const ACTION_TERMINAL_CAUSES = [
  'policy_denied',
  'emergency_stop',
  'rejected',
  'changes_requested',
  'approval_expired',
  'requester_withdrawn',
  'cancellation_requested',
  'plan_expired',
  'plan_out_of_envelope',
  'provider_rejected',
] as const;

export const ACTION_PENDING_REASONS = [
  'approval_route_conflict',
  'approval_destination_unavailable',
] as const;

export const ACTION_COVERAGE_KINDS = [
  'pending_selection',
  'policy_allow',
  'standing_authorization',
  'human_approval',
] as const;

export const PROVIDER_EVIDENCE_KINDS = [
  'submission_accepted',
  'submission_rejected',
  'fill',
  'order_status',
  'cancellation_rejected',
  'cancellation_pending',
  'cancellation_confirmed',
  'cancellation_irreversible',
  'lookup_not_found',
  'uncertain',
] as const;

export const CANCELLATION_REQUEST_STATES = [
  'stopped_before_attempt',
  'awaiting_attempt',
  'attempt_recorded',
  'rejected',
  'pending',
  'confirmed',
  'too_late',
  'ambiguous',
] as const;

export const CANCELLATION_REQUEST_OUTCOMES = [
  'rejected',
  'pending',
  'confirmed',
  'too_late',
  'ambiguous',
] as const satisfies readonly CancellationRequestState[];

export const ACTION_PRINCIPAL_KINDS = ['human', 'agent', 'automation'] as const;
export const ACTION_ATTEMPT_KINDS = ['submission', 'cancellation'] as const;
export const ACTION_ATTEMPT_STATUSES = ['open', 'resolved'] as const;

export type ActionState = (typeof ACTION_STATES)[number];
export type TerminalActionState = (typeof TERMINAL_ACTION_STATES)[number];
export type InitialActionState = (typeof INITIAL_ACTION_STATES)[number];
export type ActionTerminalCause = (typeof ACTION_TERMINAL_CAUSES)[number];
export type ActionPendingReason = (typeof ACTION_PENDING_REASONS)[number];
export type ActionCoverageKind = (typeof ACTION_COVERAGE_KINDS)[number];
export type ProviderEvidenceKind = (typeof PROVIDER_EVIDENCE_KINDS)[number];
export type CancellationRequestState = (typeof CANCELLATION_REQUEST_STATES)[number];
export type CancellationRequestOutcome = (typeof CANCELLATION_REQUEST_OUTCOMES)[number];
export type ActionPrincipalKind = (typeof ACTION_PRINCIPAL_KINDS)[number];
export type ActionAttemptKind = (typeof ACTION_ATTEMPT_KINDS)[number];
export type ActionAttemptStatus = (typeof ACTION_ATTEMPT_STATUSES)[number];

export const ACTION_TERMINAL_CAUSES_BY_STATE = {
  awaiting_approval: [],
  scheduled: [],
  executing: [],
  succeeded: [],
  partially_succeeded: [],
  failed: ['provider_rejected'],
  denied: ['policy_denied', 'emergency_stop', 'rejected', 'changes_requested'],
  cancelled: [
    'emergency_stop',
    'approval_expired',
    'requester_withdrawn',
    'cancellation_requested',
  ],
  reconciliation_required: [],
  plan_stale: ['plan_expired', 'plan_out_of_envelope'],
} as const satisfies { readonly [S in ActionState]: readonly ActionTerminalCause[] };

interface ActionStateMoves {
  readonly afterStopCheck: readonly ActionState[];
  readonly free: readonly ActionState[];
}

const noMoves: ActionStateMoves = { afterStopCheck: [], free: [] };

const ACTION_STATE_MOVES: { readonly [S in ActionState]: ActionStateMoves } = {
  awaiting_approval: { afterStopCheck: ['scheduled'], free: ['denied', 'cancelled', 'plan_stale'] },
  scheduled: {
    afterStopCheck: ['executing'],
    free: ['awaiting_approval', 'denied', 'cancelled', 'plan_stale'],
  },
  executing: {
    afterStopCheck: [],
    free: ['succeeded', 'partially_succeeded', 'failed', 'cancelled', 'reconciliation_required'],
  },
  reconciliation_required: {
    afterStopCheck: [],
    free: ['executing', 'succeeded', 'partially_succeeded', 'failed', 'cancelled'],
  },
  succeeded: noMoves,
  partially_succeeded: noMoves,
  failed: noMoves,
  denied: noMoves,
  cancelled: noMoves,
  plan_stale: noMoves,
};

export const isTerminalActionState = (state: ActionState): state is TerminalActionState =>
  (TERMINAL_ACTION_STATES as readonly ActionState[]).includes(state);

export const moveNeedsStopCheck = (from: ActionState, to: ActionState): boolean =>
  ACTION_STATE_MOVES[from].afterStopCheck.includes(to);

export const isAllowedActionMove = (from: ActionState, to: ActionState): boolean => {
  if (isTerminalActionState(from)) return false;
  if (from === to) return true;
  return moveNeedsStopCheck(from, to) || ACTION_STATE_MOVES[from].free.includes(to);
};

export const isAllowedCause = (state: ActionState, cause: ActionTerminalCause | null): boolean => {
  const allowed: readonly ActionTerminalCause[] = ACTION_TERMINAL_CAUSES_BY_STATE[state];
  return cause === null ? allowed.length === 0 : allowed.includes(cause);
};

export const isAllowedPendingReason = (
  state: ActionState,
  pendingReason: ActionPendingReason | null,
): boolean => pendingReason === null || state === 'awaiting_approval';

const safeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const timestamp = z.iso.datetime({ offset: true });
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonnegativeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const effectType = z.string().regex(/^[a-z][a-z0-9_-]*$/u);
const jsonObject = z.record(z.string(), z.json());

const identifierSchema = <A extends string>(pattern: RegExp, construct: (value: string) => A) =>
  z
    .string()
    .regex(pattern)
    .transform((value) => construct(value));

const planIdSchema = identifierSchema(planIdPattern, planId);
const actionIdSchema = identifierSchema(actionIdPattern, actionId);
export const ActionIdSchema = actionIdSchema;
const attemptIdSchema = identifierSchema(attemptIdPattern, attemptId);
const cancellationRequestIdSchema = identifierSchema(
  cancellationRequestIdPattern,
  cancellationRequestId,
);
export const CancellationRequestIdSchema = cancellationRequestIdSchema;
const standingAuthorizationIdSchema = z.string().regex(/^sta_[0-9a-f]{32}$/u);

export const StoredPlanSchema = z
  .object({
    id: planIdSchema,
    principalKind: z.enum(ACTION_PRINCIPAL_KINDS),
    principalId: safeToken,
    workspaceId: safeToken,
    effectType,
    envelope: jsonObject,
    digest,
    effectFacts: EffectFactsSchema,
    preview: z.json(),
    executionPosture: ExecutionPostureSchema,
    validUntil: timestamp,
    createdAt: timestamp,
  })
  .strict()
  .refine(
    (plan) =>
      plan.effectFacts.effectType === plan.effectType &&
      plan.effectFacts.workspaceId === plan.workspaceId &&
      plan.effectFacts.executionPosture === plan.executionPosture,
  );

export type StoredPlan = z.infer<typeof StoredPlanSchema>;

export const ActionPrincipalSchema = z
  .object({ kind: z.enum(ACTION_PRINCIPAL_KINDS), id: safeToken })
  .strict();

export type ActionPrincipal = z.infer<typeof ActionPrincipalSchema>;

export type PlanDraft = Pick<
  StoredPlan,
  | 'effectType'
  | 'envelope'
  | 'digest'
  | 'effectFacts'
  | 'preview'
  | 'executionPosture'
  | 'validUntil'
>;

export interface PlanBlocker {
  readonly code: string;
  readonly message: string;
}

export type PlanBuildResult =
  | { readonly kind: 'plan'; readonly draft: PlanDraft }
  | { readonly kind: 'blocked'; readonly blocker: PlanBlocker };

export type PlanBuild = (nowMilliseconds: number) => PlanBuildResult;

export interface PolicyExpectation {
  readonly revision: number;
  readonly decision: 'allow' | 'approval_required' | 'deny';
  readonly ruleName: string | null;
  readonly control: 'policy_rule' | 'default_decision' | 'raise_limit' | 'standing_authorization';
}

export type PlanStorageResult =
  | {
      readonly kind: 'stored';
      readonly plan: StoredPlan;
      readonly policyExpectation: PolicyExpectation;
    }
  | { readonly kind: 'blocked'; readonly blocker: PlanBlocker }
  | { readonly kind: 'rejected'; readonly reason: string }
  | {
      readonly kind: 'clock_uncertain';
      readonly clock: {
        readonly state: 'stabilizing' | 'behind-last-trusted';
        readonly retryAfterMilliseconds: number;
      };
    };

export type StorePlan = (
  principal: unknown,
  build: PlanBuild,
) => Effect.Effect<PlanStorageResult, StorageTransactionError>;

export type PlanRejectionReason =
  | 'invalid_plan'
  | 'invalid_recorded_at'
  | 'digest_mismatch'
  | 'invalid_effect_facts'
  | 'execution_posture_mismatch'
  | 'workspace_mismatch'
  | 'effect_type_mismatch'
  | 'validity_out_of_bounds';

export class PlanRejected extends Data.TaggedError('PlanRejected')<{
  readonly reason: PlanRejectionReason;
}> {}

export const IdempotencyTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('action'), id: actionIdSchema }).strict(),
  z.object({ kind: z.literal('cancellation_request'), id: cancellationRequestIdSchema }).strict(),
]);

export type IdempotencyTarget = z.infer<typeof IdempotencyTargetSchema>;

export const IdempotencyBindingSchema = z
  .object({
    principal: ActionPrincipalSchema,
    workspaceId: safeToken,
    operationId: safeToken,
    operationContractDigest: digest,
    idempotencyKey: safeToken,
    intentDigest: digest,
    target: IdempotencyTargetSchema,
    callerRequestId: safeToken,
    createdAt: timestamp,
  })
  .strict();

export type IdempotencyBinding = z.infer<typeof IdempotencyBindingSchema>;

export type IdempotencyClassification =
  | { readonly kind: 'new' }
  | { readonly kind: 'replay'; readonly target: IdempotencyTarget }
  | { readonly kind: 'conflict' };

export const ActionCoverageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pending_selection') }).strict(),
  z.object({ kind: z.literal('policy_allow') }).strict(),
  z
    .object({
      kind: z.literal('standing_authorization'),
      standingAuthorizationId: standingAuthorizationIdSchema,
      standingAuthorizationVersion: positiveInteger,
    })
    .strict(),
  z.object({ kind: z.literal('human_approval') }).strict(),
]);

export type ActionCoverage = z.infer<typeof ActionCoverageSchema>;

export const ActionFinancialResultSchema = z
  .object({
    filledQuantity: DecimalSchema,
    unfilledQuantity: DecimalSchema,
    incurredFees: DecimalSchema,
  })
  .strict();

export type ActionFinancialResult = z.infer<typeof ActionFinancialResultSchema>;

export const ActionRecordSchema = z
  .object({
    id: actionIdSchema,
    version: positiveInteger,
    planId: planIdSchema,
    planDigest: digest,
    state: z.enum(ACTION_STATES),
    terminalCause: z.enum(ACTION_TERMINAL_CAUSES).nullable(),
    pendingReason: z.enum(ACTION_PENDING_REASONS).nullable(),
    coverage: ActionCoverageSchema,
    financialResult: ActionFinancialResultSchema.nullable(),
    objectiveMet: z.boolean().nullable(),
  })
  .strict()
  .refine((record) => isAllowedCause(record.state, record.terminalCause))
  .refine((record) => isAllowedPendingReason(record.state, record.pendingReason));

export type ActionRecord = z.infer<typeof ActionRecordSchema>;

const attemptFields = {
  id: attemptIdSchema,
  actionId: actionIdSchema,
  correlationId: safeToken,
  admissionEpoch: positiveInteger,
  executionGeneration: positiveInteger,
  executionPosture: ExecutionPostureSchema,
  status: z.enum(ACTION_ATTEMPT_STATUSES),
  createdAt: timestamp,
};

export const ActionAttemptSchema = z.discriminatedUnion('kind', [
  z.object({ ...attemptFields, kind: z.literal('submission'), ordinal: z.literal(0) }).strict(),
  z
    .object({ ...attemptFields, kind: z.literal('cancellation'), ordinal: positiveInteger })
    .strict(),
]);

export type ActionAttempt = z.infer<typeof ActionAttemptSchema>;

export const ActionClaimSchema = z
  .object({
    actionId: actionIdSchema,
    admissionEpoch: positiveInteger,
    executionGeneration: positiveInteger,
    instanceId: z.string().min(1),
    claimedAt: timestamp,
  })
  .strict();

export type ActionClaim = z.infer<typeof ActionClaimSchema>;

export const ProviderEvidenceSchema = z
  .object({
    kind: z.enum(PROVIDER_EVIDENCE_KINDS),
    payload: z.json(),
    digest,
    executionPosture: ExecutionPostureSchema,
    sourceSequence: nonnegativeInteger.nullable(),
    observedAt: timestamp,
  })
  .strict();

export type ProviderEvidence = z.infer<typeof ProviderEvidenceSchema>;

export const providerEvidenceIdentity = {
  kind: 'fact',
  payload: 'fact',
  sourceSequence: 'fact',
  observedAt:
    'Copies of one fact keep their earliest and latest observation, and evidence without a source sequence adds the observation to its digest.',
  executionPosture:
    'The binding sets one posture for everything it records, so copies of one fact share it.',
  digest: 'It is the identity itself.',
} as const satisfies Readonly<Record<keyof ProviderEvidence, string>>;

type ProviderEvidenceFact = Pick<
  ProviderEvidence,
  {
    [Field in keyof ProviderEvidence]: (typeof providerEvidenceIdentity)[Field] extends 'fact'
      ? Field
      : never;
  }[keyof ProviderEvidence]
>;

export const providerEvidenceFactDigest = ({
  kind,
  payload,
  sourceSequence,
}: ProviderEvidenceFact): string => canonicalJsonSha256({ kind, payload, sourceSequence });

export const providerEvidenceDigest = (
  evidence: ProviderEvidenceFact & Pick<ProviderEvidence, 'observedAt'>,
): string =>
  evidence.sourceSequence === null
    ? canonicalJsonSha256({
        kind: evidence.kind,
        payload: evidence.payload,
        sourceSequence: evidence.sourceSequence,
        observedAt: evidence.observedAt,
      })
    : providerEvidenceFactDigest(evidence);

export const RecordedOutcomeEvidenceSchema = z
  .object({
    attemptId: attemptIdSchema,
    attemptKind: z.enum(ACTION_ATTEMPT_KINDS),
    attemptOrdinal: nonnegativeInteger,
    sequence: positiveInteger,
    evidence: ProviderEvidenceSchema,
    recordedAt: timestamp,
  })
  .strict();

export type RecordedOutcomeEvidence = z.infer<typeof RecordedOutcomeEvidenceSchema>;

const cancellationAttemptPresenceMatches = (
  state: CancellationRequestState,
  attemptId: string | null,
): boolean => {
  if (state === 'stopped_before_attempt' || state === 'awaiting_attempt') return attemptId === null;
  if (state === 'attempt_recorded') return attemptId !== null;
  return true;
};

export const CancellationRequestSchema = z
  .object({
    id: cancellationRequestIdSchema,
    actionId: actionIdSchema,
    requesterKind: z.enum(ACTION_PRINCIPAL_KINDS),
    requesterId: safeToken,
    callerRequestId: safeToken,
    state: z.enum(CANCELLATION_REQUEST_STATES),
    attemptId: attemptIdSchema.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict()
  .refine((request) => cancellationAttemptPresenceMatches(request.state, request.attemptId));

export type CancellationRequest = z.infer<typeof CancellationRequestSchema>;

export const RestartHoldSchema = z
  .object({ held: z.boolean(), version: nonnegativeInteger })
  .strict();

export type RestartHold = z.infer<typeof RestartHoldSchema>;

declare class ActionScopedAccessBrand {
  private readonly actionScopedAccess: true;
}

export interface ActionScopedAccess extends ActionScopedAccessBrand {
  readonly actionId: ActionId;
  readonly bindingId: string;
  readonly correlationId: string;
}

declare class ReadOnlyAccessBrand {
  private readonly readOnlyAccess: true;
}

export interface ReadOnlyAccess extends ReadOnlyAccessBrand {
  readonly bindingId: string;
}

export type PreparationResult =
  | { readonly kind: 'ready' }
  | { readonly kind: 'stale'; readonly cause: 'plan_out_of_envelope' }
  | { readonly kind: 'unavailable' };

export type LookupResult =
  | { readonly kind: 'found'; readonly evidence: readonly ProviderEvidence[] }
  | { readonly kind: 'not_found'; readonly acceptanceClosed: boolean }
  | { readonly kind: 'unavailable' };

export const LOOKUP_REFERENCE_SOURCES = ['recorded_evidence'] as const;

export interface LookupRequest {
  readonly correlationId: string;
  readonly providerOrderRef: string | null;
  readonly attemptRecordedAt: string;
  readonly referenceSource: (typeof LOOKUP_REFERENCE_SOURCES)[number];
}

export type LookupMismatchField = 'client_order_id' | 'product' | 'side' | 'size';

export type LookupResultV2 =
  | LookupResult
  | { readonly kind: 'mismatch'; readonly field: LookupMismatchField };

export type OutcomeStatus =
  | 'working'
  | 'succeeded'
  | 'partially_succeeded'
  | 'failed_before_acceptance'
  | 'cancelled_before_fill'
  | 'uncertain';

export type OutcomeExposure =
  | { readonly kind: 'open' }
  | { readonly kind: 'resolved'; readonly actualNotional: Decimal; readonly actualCount: number };

export type OutcomeCancellation = 'none' | 'rejected' | 'pending' | 'confirmed' | 'irreversible';

export interface OutcomeInterpretation {
  readonly status: OutcomeStatus;
  readonly financialResult: ActionFinancialResult | null;
  readonly objectiveMet: boolean | null;
  readonly exposure: OutcomeExposure;
  readonly cancellation: OutcomeCancellation;
  readonly books: ExchangeConsequences | null;
  readonly observations: ObservationBatch | null;
}

export class ExecutionUncertain extends Data.TaggedError('ExecutionUncertain')<{
  readonly reason: string;
}> {}

export interface EffectExecutionPort {
  readonly effectType: string;
  readonly bindingId: string;
  readonly prepare: (plan: StoredPlan, access: ReadOnlyAccess) => Effect.Effect<PreparationResult>;
  readonly submit: (
    plan: StoredPlan,
    access: ActionScopedAccess,
  ) => Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
  readonly cancel: (
    plan: StoredPlan,
    access: ActionScopedAccess,
  ) => Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
  readonly lookup: (
    plan: StoredPlan,
    access: ReadOnlyAccess,
    correlationId: string,
  ) => Effect.Effect<LookupResult>;
  readonly lookupWithRequest?: (
    plan: StoredPlan,
    access: ReadOnlyAccess,
    request: LookupRequest,
  ) => Effect.Effect<LookupResultV2>;
  readonly cancelWithRequest?: (
    plan: StoredPlan,
    access: ActionScopedAccess,
    request: { readonly providerOrderRef: string | null; readonly attemptRecordedAt: string },
  ) => Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
  readonly observe: (access: ReadOnlyAccess) => Effect.Effect<ObservationBatch | null>;
  readonly interpret: (
    plan: StoredPlan,
    evidence: readonly ProviderEvidence[],
  ) => OutcomeInterpretation;
}

export const EXECUTION_PORT_BLOCKERS = [
  'BINDING_UNAVAILABLE',
  'BINDING_DISCONNECTED',
  'CONNECTOR_REVISION_UNAVAILABLE',
] as const;

export type ExecutionPortBlocker = (typeof EXECUTION_PORT_BLOCKERS)[number];

export type ExecutionPortStage = 'before_attempt' | 'after_attempt';

export type ExecutionPortResolution =
  | { readonly kind: 'port'; readonly port: EffectExecutionPort }
  | { readonly kind: 'unavailable'; readonly blocker: ExecutionPortBlocker };

export interface ExecutionPortCatalog {
  readonly refresh: () => Effect.Effect<void>;
  readonly portFor: (plan: StoredPlan, stage: ExecutionPortStage) => ExecutionPortResolution;
}

export class ActionsReadInputError extends Data.TaggedError('ActionsReadInputError')<{
  readonly field: 'planId' | 'actionId';
}> {}

export class ActionsStoredFactError extends Data.TaggedError('ActionsStoredFactError')<{
  readonly fact:
    | 'plan'
    | 'action'
    | 'idempotency_binding'
    | 'claim'
    | 'attempt'
    | 'outcome_evidence'
    | 'cancellation_request'
    | 'restart_hold';
  readonly id: string;
}> {}

export class OutcomeEvidenceRejected extends Data.TaggedError('OutcomeEvidenceRejected')<{
  readonly attemptId: AttemptId;
  readonly reason: 'unknown_attempt' | 'invalid_evidence' | 'posture_mismatch';
}> {}

export class ActionVersionConflict extends Data.TaggedError('ActionVersionConflict')<{
  readonly actionId: ActionId;
  readonly expectedVersion: number;
  readonly actualVersion: number | null;
}> {}

export class ActionMoveRejected extends Data.TaggedError('ActionMoveRejected')<{
  readonly from: ActionState | null;
  readonly to: ActionState;
  readonly reason: 'state_move' | 'terminal_cause' | 'pending_reason';
}> {}

export class ActionPlanCallerRejected extends Data.TaggedError('ActionPlanCallerRejected')<{
  readonly planId: PlanId;
}> {}

export interface ActionListCursor {
  readonly principalKind: ActionPrincipalKind;
  readonly principalId: string;
  readonly workspaceId: string;
  readonly states: readonly ActionState[] | null;
  readonly createdAt: string;
  readonly id: ActionId;
}

export const ActionRecoveryInputSchema = z
  .object({ operationId: safeToken, idempotencyKey: safeToken })
  .strict();

export type ActionRecoveryResult =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'recovered'; readonly actionId: ActionId; readonly version: number };
