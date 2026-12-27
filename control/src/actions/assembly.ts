import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  CREDENTIAL_ID_PATTERN,
  EXECUTION_POSTURES,
  EffectFactsSchema,
  ExecutionPostureSchema,
  canonicalJsonSha256,
  canonicalJsonStringify,
  compareObservationInstants,
  parseJsonAnySpelling,
} from '../contracts/index.js';
import {
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  generatedIdCheck,
  nullableDecimalCheck,
  safeTokenCheck,
  sqlList,
} from '../contracts/persistence-checks.js';
import {
  attemptRead,
  damaged,
  type AttemptedRead,
  type LogSubject,
  type ProductDatabaseResource,
  type StorageTransactionError,
  type StoredColumns,
  type StoredRecordKind,
  type StoredRow,
  type StoredRows,
  type TransactionContext,
} from '../resources/index.js';
import {
  readCurrentExecutionGeneration,
  readEnrollmentBinding,
  type LifecyclePersistenceAccess,
} from '../lifecycle/assembly.js';
import type { AuditRecordInput } from '../audit/index.js';
import { DEFAULT_WORKSPACE_ID } from '../identity/index.js';
import { spendSubmissionAuthorization, type SubmissionAuthorization } from './submission-proofs.js';

export {
  mintSubmissionAuthorization,
  proveAbsence,
  provenAbsenceHolds,
  type ProvenAbsence,
  type SubmissionAuthorization,
} from './submission-proofs.js';
import {
  ACTION_ATTEMPT_KINDS,
  ACTION_ATTEMPT_STATUSES,
  ACTION_COVERAGE_KINDS,
  ACTION_LIST_DEFAULT_LIMIT,
  ACTION_LIST_MAXIMUM_LIMIT,
  ACTION_PENDING_REASONS,
  ACTION_CANCEL_OPERATION,
  ACTION_PRINCIPAL_KINDS,
  ACTION_PROPOSE_OPERATION,
  ACTION_STATES,
  ACTION_TERMINAL_CAUSES_BY_STATE,
  ACTION_WITHDRAW_OPERATION,
  ActionAttemptSchema,
  ActionClaimSchema,
  ActionMoveRejected,
  ActionPlanCallerRejected,
  ActionPrincipalSchema,
  ActionRecordSchema,
  ActionRecoveryInputSchema,
  ActionVersionConflict,
  ActionsReadInputError,
  ActionsStoredFactError,
  CANCELLATION_REQUEST_STATES,
  CancellationRequestSchema,
  IdempotencyBindingSchema,
  OutcomeEvidenceRejected,
  PLAN_VALIDITY_MAXIMUM_MILLISECONDS,
  PLAN_VALIDITY_MINIMUM_MILLISECONDS,
  PROVIDER_EVIDENCE_KINDS,
  PlanRejected,
  ProviderEvidenceSchema,
  providerEvidenceFactDigest,
  RecordedOutcomeEvidenceSchema,
  RestartHoldSchema,
  StoredPlanSchema,
  RECONCILING_ACTION_STATES,
  TERMINAL_ACTION_STATES,
  actionId,
  cancellationRequestId,
  isAllowedActionMove,
  isAllowedCause,
  isAllowedPendingReason,
  isTerminalActionState,
  planId,
  attemptId,
  type ActionAttempt,
  type ActionClaim,
  type ActionFinancialResult,
  type ActionId,
  type ActionListCursor,
  type ActionScopedAccess,
  type AttemptId,
  type ReadOnlyAccess,
  type ActionPendingReason,
  type ActionPrincipal,
  type ActionRecord,
  type ActionRecoveryResult,
  type ActionState,
  type ActionTerminalCause,
  type CancellationRequest,
  type CancellationRequestId,
  type CancellationRequestOutcome,
  type IdempotencyBinding,
  type IdempotencyClassification,
  type InitialActionState,
  type OutcomeInterpretation,
  type OutcomeStatus,
  type ProviderEvidence,
  type RecordedOutcomeEvidence,
  type RestartHold,
  type StoredPlan,
} from './index.js';

export const ACTIONS_FACT_IDS = {
  plans: 'actions.plans',
  idempotencyBindings: 'actions.idempotency-bindings',
  records: 'actions.records',
  attempts: 'actions.attempts',
  outcomeEvidence: 'actions.outcome-evidence',
  cancellationRequests: 'actions.cancellation-requests',
  claims: 'actions.claims',
  restartHold: 'actions.restart-hold',
} as const;

type ActionsFactId = (typeof ACTIONS_FACT_IDS)[keyof typeof ACTIONS_FACT_IDS];

export interface ActionsPersistenceDefinition {
  readonly factId: ActionsFactId;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface ActionsPersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => StoredRows;
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

const plansTable = 'stendar_actions_plans';
const recordsTable = 'stendar_actions_records';
const idempotencyBindingsTable = 'stendar_actions_idempotency_bindings';
const attemptsTable = 'stendar_actions_attempts';
const outcomeEvidenceTable = 'stendar_actions_outcome_evidence';
const cancellationRequestsTable = 'stendar_actions_cancellation_requests';
const claimsTable = 'stendar_actions_claims';
const restartHoldTable = 'stendar_actions_restart_hold';

const openCancellationStates = ['awaiting_attempt', 'attempt_recorded', 'pending'] as const;
const cancellationStatesWithoutAttempt = [
  'stopped_before_attempt',
  'awaiting_attempt',
] as const satisfies readonly (typeof CANCELLATION_REQUEST_STATES)[number][];
const cancellationStateWithAttempt =
  'attempt_recorded' satisfies (typeof CANCELLATION_REQUEST_STATES)[number];
const cancellationStatesWithAttemptPresence = [
  ...cancellationStatesWithoutAttempt,
  cancellationStateWithAttempt,
] as const;
const cancellationAttemptPresenceCheck = `CHECK ((state IN (${sqlList(cancellationStatesWithoutAttempt)}) AND attempt_id IS NULL) OR (state = '${cancellationStateWithAttempt}' AND attempt_id IS NOT NULL) OR state NOT IN (${sqlList(cancellationStatesWithAttemptPresence)}))`;

const digestCheck = (column: string): string =>
  `(length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

const positiveIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;

const nonnegativeIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} >= 0)`;

const nullable = (column: string, check: string): string => `(${column} IS NULL OR ${check})`;

const flagCheck = (column: string): string => `(${column} IN (0, 1))`;

const effectTypeCheck = (column: string): string =>
  `(length(${column}) >= 1 AND ${column} GLOB '[a-z]*' AND ${column} NOT GLOB '*[^a-z0-9_-]*')`;

const jsonObjectCheck = (column: string): string =>
  `(json_valid(${column}) AND json_type(${column}) = 'object')`;

const jsonValueCheck = (column: string): string => `(json_valid(${column}))`;

const timestampCheck = (column: string): string => `(length(${column}) > 0)`;

const principalKindCheck = (column: string): string =>
  `(${column} IN (${sqlList(ACTION_PRINCIPAL_KINDS)}))`;

const postureColumn = `execution_posture TEXT NOT NULL CHECK (execution_posture IN (${sqlList(EXECUTION_POSTURES)}))`;

const causeByStateCheck = `CHECK (${ACTION_STATES.map((state) => {
  const causes: readonly string[] = ACTION_TERMINAL_CAUSES_BY_STATE[state];
  return causes.length === 0
    ? `(state = '${state}' AND terminal_cause IS NULL)`
    : `(state = '${state}' AND terminal_cause IS NOT NULL AND terminal_cause IN (${sqlList(causes)}))`;
}).join(' OR ')})`;

const pendingReasonCheck = `CHECK (pending_reason IS NULL OR (state = 'awaiting_approval' AND pending_reason IN (${sqlList(ACTION_PENDING_REASONS)})))`;

const approvalValidityCheck =
  'CHECK ((approval_no_expiry = 0 AND approval_valid_until IS NULL) OR (approval_no_expiry = 0 AND approval_valid_until IS NOT NULL) OR (approval_no_expiry = 1 AND approval_valid_until IS NULL))';

const financialResultCheck =
  'CHECK ((filled_quantity IS NULL AND unfilled_quantity IS NULL AND incurred_fees IS NULL) OR (filled_quantity IS NOT NULL AND unfilled_quantity IS NOT NULL AND incurred_fees IS NOT NULL))';

const effectFactsFieldEquals = (field: string, column: string): string =>
  `(json_extract(effect_facts_json, '$.${field}') = ${column}) IS 1`;

const effectFactsColumnCheck = `CHECK (${[
  effectFactsFieldEquals('effectType', 'effect_type'),
  effectFactsFieldEquals('workspaceId', 'workspace_id'),
  effectFactsFieldEquals('executionPosture', 'execution_posture'),
].join(' AND ')})`;

const lifecycleColumns = [
  `state TEXT NOT NULL CHECK (state IN (${sqlList(ACTION_STATES)}))`,
  'terminal_cause TEXT',
  'pending_reason TEXT',
];

const coverageKindColumn = `coverage_kind TEXT NOT NULL CHECK (coverage_kind IN (${sqlList(ACTION_COVERAGE_KINDS)}))`;

const createTable = (tableName: string, columns: readonly string[]): string =>
  `CREATE TABLE IF NOT EXISTS ${tableName} (${columns.join(', ')})`;

const table = (
  factId: ActionsFactId,
  tableName: string,
  columns: readonly string[],
): ActionsPersistenceDefinition => ({
  factId,
  tableName,
  createStatement: createTable(tableName, columns),
});

const index = (
  factId: ActionsFactId,
  indexName: string,
  statement: string,
): ActionsPersistenceDefinition => ({
  factId,
  tableName: indexName,
  createStatement: statement,
});

export const ACTIONS_PERSISTENCE_DEFINITIONS: readonly ActionsPersistenceDefinition[] = [
  table(ACTIONS_FACT_IDS.plans, plansTable, [
    `id TEXT PRIMARY KEY CHECK ${generatedIdCheck('id', 'pln')}`,
    `principal_kind TEXT NOT NULL CHECK ${principalKindCheck('principal_kind')}`,
    `principal_id TEXT NOT NULL CHECK ${safeTokenCheck('principal_id')}`,
    `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
    `effect_type TEXT NOT NULL CHECK ${effectTypeCheck('effect_type')}`,
    `envelope_json TEXT NOT NULL CHECK ${jsonObjectCheck('envelope_json')}`,
    `digest TEXT NOT NULL CHECK ${digestCheck('digest')}`,
    `effect_facts_json TEXT NOT NULL CHECK ${jsonObjectCheck('effect_facts_json')}`,
    `preview_json TEXT NOT NULL CHECK ${jsonValueCheck('preview_json')}`,
    postureColumn,
    `valid_until TEXT NOT NULL CHECK ${timestampCheck('valid_until')}`,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    effectFactsColumnCheck,
    'UNIQUE (id, principal_kind, principal_id, workspace_id, effect_type, digest, execution_posture)',
  ]),
  table(ACTIONS_FACT_IDS.records, recordsTable, [
    `id TEXT PRIMARY KEY CHECK ${generatedIdCheck('id', 'act')}`,
    `plan_id TEXT NOT NULL REFERENCES ${plansTable} (id) CHECK ${generatedIdCheck('plan_id', 'pln')}`,
    `plan_digest TEXT NOT NULL CHECK ${digestCheck('plan_digest')}`,
    `principal_kind TEXT NOT NULL CHECK ${principalKindCheck('principal_kind')}`,
    `principal_id TEXT NOT NULL CHECK ${safeTokenCheck('principal_id')}`,
    `proposer_credential_id TEXT CHECK ${nullable('proposer_credential_id', generatedIdCheck('proposer_credential_id', 'ncr'))}`,
    `proposer_revocation_version INTEGER CHECK ${nullable('proposer_revocation_version', positiveIntegerCheck('proposer_revocation_version'))}`,
    `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
    `effect_type TEXT NOT NULL CHECK ${effectTypeCheck('effect_type')}`,
    postureColumn,
    ...lifecycleColumns,
    `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
    coverageKindColumn,
    `standing_authorization_id TEXT CHECK ${nullable('standing_authorization_id', generatedIdCheck('standing_authorization_id', 'sta'))}`,
    `standing_authorization_version INTEGER CHECK ${nullable('standing_authorization_version', positiveIntegerCheck('standing_authorization_version'))}`,
    `coverage_cutoff INTEGER NOT NULL CHECK ${nonnegativeIntegerCheck('coverage_cutoff')}`,
    `approval_valid_until TEXT CHECK ${nullable('approval_valid_until', timestampCheck('approval_valid_until'))}`,
    `approval_no_expiry INTEGER NOT NULL DEFAULT 0 CHECK ${flagCheck('approval_no_expiry')}`,
    `pinned_policy_revision INTEGER CHECK ${nullable('pinned_policy_revision', positiveIntegerCheck('pinned_policy_revision'))}`,
    `accepted_policy_revision INTEGER NOT NULL CHECK ${positiveIntegerCheck('accepted_policy_revision')}`,
    `filled_quantity TEXT CHECK ${nullableDecimalCheck('filled_quantity')}`,
    `unfilled_quantity TEXT CHECK ${nullableDecimalCheck('unfilled_quantity')}`,
    `incurred_fees TEXT CHECK ${nullableDecimalCheck('incurred_fees')}`,
    `objective_met INTEGER CHECK ${nullable('objective_met', flagCheck('objective_met'))}`,
    `blocker_json TEXT CHECK ${nullable('blocker_json', jsonValueCheck('blocker_json'))}`,
    `explanation_json TEXT CHECK ${nullable('explanation_json', jsonValueCheck('explanation_json'))}`,
    `caller_request_id TEXT NOT NULL CHECK ${safeTokenCheck('caller_request_id')}`,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    `updated_at TEXT NOT NULL CHECK ${timestampCheck('updated_at')}`,
    "CHECK ((principal_kind = 'human' AND proposer_credential_id IS NULL AND proposer_revocation_version IS NULL) OR (principal_kind IN ('agent', 'automation') AND proposer_credential_id IS NOT NULL AND proposer_revocation_version IS NOT NULL))",
    causeByStateCheck,
    pendingReasonCheck,
    "CHECK ((coverage_kind = 'standing_authorization' AND standing_authorization_id IS NOT NULL AND standing_authorization_version IS NOT NULL) OR (coverage_kind <> 'standing_authorization' AND standing_authorization_id IS NULL AND standing_authorization_version IS NULL))",
    approvalValidityCheck,
    financialResultCheck,
    `FOREIGN KEY (plan_id, principal_kind, principal_id, workspace_id, effect_type, plan_digest, execution_posture) REFERENCES ${plansTable} (id, principal_kind, principal_id, workspace_id, effect_type, digest, execution_posture)`,
    'UNIQUE (id, execution_posture)',
    'UNIQUE (plan_id)',
  ]),
  index(
    ACTIONS_FACT_IDS.records,
    'stendar_actions_records_principal',
    `CREATE INDEX IF NOT EXISTS stendar_actions_records_principal ON ${recordsTable} (principal_kind, principal_id, created_at, id)`,
  ),
  index(
    ACTIONS_FACT_IDS.records,
    'stendar_actions_records_state',
    `CREATE INDEX IF NOT EXISTS stendar_actions_records_state ON ${recordsTable} (state)`,
  ),
  table(ACTIONS_FACT_IDS.idempotencyBindings, idempotencyBindingsTable, [
    `principal_kind TEXT NOT NULL CHECK ${principalKindCheck('principal_kind')}`,
    `principal_id TEXT NOT NULL CHECK ${safeTokenCheck('principal_id')}`,
    `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
    `operation_id TEXT NOT NULL CHECK ${safeTokenCheck('operation_id')}`,
    `operation_contract_digest TEXT NOT NULL CHECK ${digestCheck('operation_contract_digest')}`,
    `idempotency_key TEXT NOT NULL CHECK ${safeTokenCheck('idempotency_key')}`,
    `intent_digest TEXT NOT NULL CHECK ${digestCheck('intent_digest')}`,
    "target_kind TEXT NOT NULL CHECK (target_kind IN ('action', 'cancellation_request'))",
    'target_id TEXT NOT NULL',
    `caller_request_id TEXT NOT NULL CHECK ${safeTokenCheck('caller_request_id')}`,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    'PRIMARY KEY (principal_kind, principal_id, workspace_id, operation_id, idempotency_key)',
    `CHECK ((target_kind = 'action' AND ${generatedIdCheck('target_id', 'act')}) OR (target_kind = 'cancellation_request' AND ${generatedIdCheck('target_id', 'acr')}))`,
  ]),
  table(ACTIONS_FACT_IDS.attempts, attemptsTable, [
    `id TEXT PRIMARY KEY CHECK ${generatedIdCheck('id', 'att')}`,
    `action_id TEXT NOT NULL REFERENCES ${recordsTable} (id) CHECK ${generatedIdCheck('action_id', 'act')}`,
    `kind TEXT NOT NULL CHECK (kind IN (${sqlList(ACTION_ATTEMPT_KINDS)}))`,
    `ordinal INTEGER NOT NULL CHECK ${nonnegativeIntegerCheck('ordinal')}`,
    `correlation_id TEXT NOT NULL UNIQUE CHECK ${safeTokenCheck('correlation_id')}`,
    `admission_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('admission_epoch')}`,
    `execution_generation INTEGER NOT NULL CHECK ${positiveIntegerCheck('execution_generation')}`,
    postureColumn,
    `submission_count INTEGER NOT NULL DEFAULT 1 CHECK ${positiveIntegerCheck('submission_count')}`,
    `status TEXT NOT NULL CHECK (status IN (${sqlList(ACTION_ATTEMPT_STATUSES)}))`,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    'UNIQUE (action_id, kind, ordinal)',
    "CHECK ((kind = 'submission' AND ordinal = 0) OR (kind = 'cancellation' AND ordinal >= 1))",
    'UNIQUE (id, action_id)',
    `FOREIGN KEY (action_id, execution_posture) REFERENCES ${recordsTable} (id, execution_posture)`,
  ]),
  table(ACTIONS_FACT_IDS.outcomeEvidence, outcomeEvidenceTable, [
    `attempt_id TEXT NOT NULL REFERENCES ${attemptsTable} (id) CHECK ${generatedIdCheck('attempt_id', 'att')}`,
    `sequence INTEGER NOT NULL CHECK ${positiveIntegerCheck('sequence')}`,
    `evidence_kind TEXT NOT NULL CHECK (evidence_kind IN (${sqlList(PROVIDER_EVIDENCE_KINDS)}))`,
    `evidence_json TEXT NOT NULL CHECK ${jsonValueCheck('evidence_json')}`,
    `evidence_digest TEXT NOT NULL CHECK ${digestCheck('evidence_digest')}`,
    postureColumn,
    `source_sequence INTEGER CHECK ${nullable('source_sequence', nonnegativeIntegerCheck('source_sequence'))}`,
    `observed_at TEXT NOT NULL CHECK ${timestampCheck('observed_at')}`,
    `recorded_at TEXT NOT NULL CHECK ${timestampCheck('recorded_at')}`,
    'PRIMARY KEY (attempt_id, sequence)',
    'UNIQUE (attempt_id, evidence_digest)',
  ]),
  table(ACTIONS_FACT_IDS.cancellationRequests, cancellationRequestsTable, [
    `id TEXT PRIMARY KEY CHECK ${generatedIdCheck('id', 'acr')}`,
    `action_id TEXT NOT NULL REFERENCES ${recordsTable} (id) CHECK ${generatedIdCheck('action_id', 'act')}`,
    `requester_kind TEXT NOT NULL CHECK ${principalKindCheck('requester_kind')}`,
    `requester_id TEXT NOT NULL CHECK ${safeTokenCheck('requester_id')}`,
    `caller_request_id TEXT NOT NULL CHECK ${safeTokenCheck('caller_request_id')}`,
    `state TEXT NOT NULL CHECK (state IN (${sqlList(CANCELLATION_REQUEST_STATES)}))`,
    `attempt_id TEXT REFERENCES ${attemptsTable} (id) CHECK ${nullable('attempt_id', generatedIdCheck('attempt_id', 'att'))}`,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    `updated_at TEXT NOT NULL CHECK ${timestampCheck('updated_at')}`,
    `FOREIGN KEY (attempt_id, action_id) REFERENCES ${attemptsTable} (id, action_id)`,
    cancellationAttemptPresenceCheck,
  ]),
  index(
    ACTIONS_FACT_IDS.cancellationRequests,
    'stendar_actions_cancellation_requests_open',
    `CREATE UNIQUE INDEX IF NOT EXISTS stendar_actions_cancellation_requests_open ON ${cancellationRequestsTable} (action_id) WHERE state IN (${sqlList(openCancellationStates)})`,
  ),
  table(ACTIONS_FACT_IDS.claims, claimsTable, [
    `action_id TEXT PRIMARY KEY REFERENCES ${recordsTable} (id) CHECK ${generatedIdCheck('action_id', 'act')}`,
    `admission_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('admission_epoch')}`,
    `execution_generation INTEGER NOT NULL CHECK ${positiveIntegerCheck('execution_generation')}`,
    'instance_id TEXT NOT NULL CHECK (length(instance_id) > 0)',
    "status TEXT NOT NULL CHECK (status IN ('active', 'released'))",
    `claimed_at TEXT NOT NULL CHECK ${timestampCheck('claimed_at')}`,
    `released_at TEXT CHECK ${nullable('released_at', timestampCheck('released_at'))}`,
    "CHECK ((status = 'active' AND released_at IS NULL) OR (status = 'released' AND released_at IS NOT NULL))",
  ]),
  table(ACTIONS_FACT_IDS.restartHold, restartHoldTable, [
    'singleton INTEGER PRIMARY KEY CHECK (singleton = 1)',
    `held INTEGER NOT NULL CHECK ${flagCheck('held')}`,
    `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
    `set_by_human_id TEXT NOT NULL CHECK ${safeTokenCheck('set_by_human_id')}`,
    `recorded_at TEXT NOT NULL CHECK ${timestampCheck('recorded_at')}`,
  ]),
];

const safeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
const timestamp = z.iso.datetime({ offset: true });
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonnegativeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const effectType = z.string().regex(/^[a-z][a-z0-9_-]*$/u);

export const ActionRowSchema = z
  .object({
    record: ActionRecordSchema,
    principalKind: z.enum(ACTION_PRINCIPAL_KINDS),
    principalId: safeToken,
    proposerCredential: z
      .object({
        credentialId: z.string().regex(CREDENTIAL_ID_PATTERN),
        revocationVersion: positiveInteger,
      })
      .strict()
      .nullable(),
    workspaceId: safeToken,
    effectType,
    executionPosture: ExecutionPostureSchema,
    coverageCutoff: nonnegativeInteger,
    approvalValidity: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('none') }).strict(),
      z.object({ kind: z.literal('expires'), validUntil: timestamp }).strict(),
      z.object({ kind: z.literal('no_expiry') }).strict(),
    ]),
    pinnedPolicyRevision: positiveInteger.nullable(),
    acceptedPolicyRevision: positiveInteger,
    blocker: z.json().nullable(),
    explanation: z.json().nullable(),
    callerRequestId: safeToken,
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict()
  .refine((row) => (row.principalKind === 'human') === (row.proposerCredential === null));

export type ActionRow = z.infer<typeof ActionRowSchema>;

const planColumns =
  'id, principal_kind, principal_id, workspace_id, effect_type, envelope_json, digest, effect_facts_json, preview_json, execution_posture, valid_until, created_at';

const actionColumns =
  'id, plan_id, plan_digest, principal_kind, principal_id, proposer_credential_id, proposer_revocation_version, workspace_id, effect_type, execution_posture, state, terminal_cause, pending_reason, version, coverage_kind, standing_authorization_id, standing_authorization_version, coverage_cutoff, approval_valid_until, approval_no_expiry, pinned_policy_revision, accepted_policy_revision, filled_quantity, unfilled_quantity, incurred_fees, objective_met, blocker_json, explanation_json, caller_request_id, created_at, updated_at';

const storedFactError = (fact: ActionsStoredFactError['fact'], id: string) =>
  new ActionsStoredFactError({ fact, id });

const recordKinds = {
  plan: 'plan',
  action: 'action',
  idempotency_binding: 'action',
  claim: 'action start',
  attempt: 'attempt',
  outcome_evidence: 'evidence',
  cancellation_request: 'cancellation',
  restart_hold: 'runtime',
} as const satisfies Readonly<Record<ActionsStoredFactError['fact'], StoredRecordKind>>;

const damagedFact = (
  context: TransactionContext,
  fact: ActionsStoredFactError['fact'],
  id: string,
  subject: LogSubject = {},
): ActionsStoredFactError =>
  damaged(context, recordKinds[fact], storedFactError(fact, id), subject);

const storedText = (value: unknown): string => (typeof value === 'string' ? value : '');

const jsonColumn = (value: unknown, fact: ActionsStoredFactError['fact'], id: string): unknown => {
  if (typeof value !== 'string') throw storedFactError(fact, id);
  try {
    return parseJsonAnySpelling(value);
  } catch {
    throw storedFactError(fact, id);
  }
};

const nullableJsonColumn = (
  value: unknown,
  fact: ActionsStoredFactError['fact'],
  id: string,
): unknown => (value === null ? null : jsonColumn(value, fact, id));

const flag = (value: unknown): unknown => (value === 0 ? false : value === 1 ? true : value);

const singleRow = (
  context: TransactionContext,
  rows: StoredRows,
  fact: ActionsStoredFactError['fact'],
  id: string,
): StoredRow | null => {
  const row = rows.first;
  if (row === undefined) return null;
  if (rows.length !== 1) throw damagedFact(context, fact, id);
  return row;
};

const parseStored = <A>(
  fact: ActionsStoredFactError['fact'],
  id: string,
  schema: {
    readonly safeParse: (value: unknown) => { success: true; data: A } | { success: false };
  },
  value: unknown,
): A => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw storedFactError(fact, id);
  return parsed.data;
};

const requireIdentifier = <A>(
  value: unknown,
  field: ActionsReadInputError['field'],
  construct: (value: string) => A,
): A => {
  if (typeof value !== 'string') throw new ActionsReadInputError({ field });
  try {
    return construct(value);
  } catch (cause) {
    if (cause instanceof TypeError) throw new ActionsReadInputError({ field });
    throw cause;
  }
};

const planFromRow = (row: StoredRow) =>
  row.decode('plan', (row): StoredPlan => {
    const id = storedText(row.id);
    return parseStored('plan', id, StoredPlanSchema, {
      id: row.id,
      principalKind: row.principal_kind,
      principalId: row.principal_id,
      workspaceId: row.workspace_id,
      effectType: row.effect_type,
      envelope: jsonColumn(row.envelope_json, 'plan', id),
      digest: row.digest,
      effectFacts: jsonColumn(row.effect_facts_json, 'plan', id),
      preview: jsonColumn(row.preview_json, 'plan', id),
      executionPosture: row.execution_posture,
      validUntil: row.valid_until,
      createdAt: row.created_at,
    });
  });

const coverageFromRow = (row: StoredColumns): unknown =>
  row.coverage_kind === 'standing_authorization'
    ? {
        kind: row.coverage_kind,
        standingAuthorizationId: row.standing_authorization_id,
        standingAuthorizationVersion: row.standing_authorization_version,
      }
    : { kind: row.coverage_kind };

const financialResultFromRow = (row: StoredColumns): unknown =>
  row.filled_quantity === null && row.unfilled_quantity === null && row.incurred_fees === null
    ? null
    : {
        filledQuantity: row.filled_quantity,
        unfilledQuantity: row.unfilled_quantity,
        incurredFees: row.incurred_fees,
      };

const approvalValidityFromRow = (row: StoredColumns, id: string): unknown => {
  if (row.approval_no_expiry === 1 && row.approval_valid_until === null) {
    return { kind: 'no_expiry' };
  }
  if (row.approval_no_expiry !== 0) throw storedFactError('action', id);
  return row.approval_valid_until === null
    ? { kind: 'none' }
    : { kind: 'expires', validUntil: row.approval_valid_until };
};

const actionFactsFromRow = (row: StoredColumns, id: string): unknown => ({
  record: {
    id: row.id,
    version: row.version,
    planId: row.plan_id,
    planDigest: row.plan_digest,
    state: row.state,
    terminalCause: row.terminal_cause,
    pendingReason: row.pending_reason,
    coverage: coverageFromRow(row),
    financialResult: financialResultFromRow(row),
    objectiveMet: row.objective_met === null ? null : flag(row.objective_met),
  },
  principalKind: row.principal_kind,
  principalId: row.principal_id,
  proposerCredential:
    row.proposer_credential_id === null && row.proposer_revocation_version === null
      ? null
      : {
          credentialId: row.proposer_credential_id,
          revocationVersion: row.proposer_revocation_version,
        },
  workspaceId: row.workspace_id,
  effectType: row.effect_type,
  executionPosture: row.execution_posture,
  coverageCutoff: row.coverage_cutoff,
  approvalValidity: approvalValidityFromRow(row, id),
  pinnedPolicyRevision: row.pinned_policy_revision,
  acceptedPolicyRevision: row.accepted_policy_revision,
  blocker: nullableJsonColumn(row.blocker_json, 'action', id),
  explanation: nullableJsonColumn(row.explanation_json, 'action', id),
  callerRequestId: row.caller_request_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const queryPlan = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  planIdValue: unknown,
  owner: { readonly principal: ActionPrincipal; readonly workspaceId: string } | null,
): StoredPlan | null => {
  const parsedPlanId = requireIdentifier(planIdValue, 'planId', planId);
  const rows =
    owner === null
      ? access.queryRows(context, `SELECT ${planColumns} FROM ${plansTable} WHERE id = ?`, [
          parsedPlanId,
        ])
      : access.queryRows(
          context,
          `SELECT ${planColumns} FROM ${plansTable} WHERE id = ? AND principal_kind = ? AND principal_id = ? AND workspace_id = ?`,
          [parsedPlanId, owner.principal.kind, owner.principal.id, owner.workspaceId],
        );
  const row = singleRow(context, rows, 'plan', parsedPlanId);
  return row === null ? null : planFromRow(row);
};

export const readStoredPlan = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  planIdValue: unknown,
): StoredPlan | null => queryPlan(context, access, planIdValue, null);

export const readPlanOfAction = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  action: ActionRow,
): StoredPlan => {
  const { record } = action;
  const plan = readStoredPlan(context, access, record.planId);
  if (
    plan === null ||
    plan.principalKind !== action.principalKind ||
    plan.principalId !== action.principalId ||
    plan.workspaceId !== action.workspaceId ||
    plan.effectType !== action.effectType ||
    plan.digest !== record.planDigest ||
    plan.executionPosture !== action.executionPosture
  ) {
    throw damaged(
      context,
      'plan',
      new ActionsStoredFactError({ fact: 'plan', id: record.planId }),
      { actionId: record.id },
    );
  }
  return plan;
};

export const readStoredPlanForPrincipal = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly planId: unknown;
    readonly principal: ActionPrincipal;
    readonly workspaceId: string;
  },
): StoredPlan | null =>
  queryPlan(context, input.access, input.planId, {
    principal: input.principal,
    workspaceId: input.workspaceId,
  });

const storedPlanFields = StoredPlanSchema.shape;

const PlanInputSchema = z
  .object({
    principal: ActionPrincipalSchema,
    workspaceId: storedPlanFields.workspaceId,
    effectType: storedPlanFields.effectType,
    envelope: storedPlanFields.envelope,
    digest: z.string(),
    effectFacts: z.unknown(),
    preview: storedPlanFields.preview,
    executionPosture: storedPlanFields.executionPosture,
    validUntil: storedPlanFields.validUntil,
  })
  .strict();

export interface StorePlanInput {
  readonly access: ActionsPersistenceAccess;
  readonly plan: unknown;
  readonly recordedAt: string;
}

const planRejected = (reason: PlanRejected['reason']): PlanRejected => new PlanRejected({ reason });

const validityWithinBounds = (createdAt: string, validUntil: string): boolean => {
  const validity = Date.parse(validUntil) - Date.parse(createdAt);
  return (
    validity >= PLAN_VALIDITY_MINIMUM_MILLISECONDS && validity <= PLAN_VALIDITY_MAXIMUM_MILLISECONDS
  );
};

export const storePlan = (context: TransactionContext, input: StorePlanInput): StoredPlan => {
  const createdAt = storedPlanFields.createdAt.safeParse(input.recordedAt);
  if (!createdAt.success) throw planRejected('invalid_recorded_at');
  const parsed = PlanInputSchema.safeParse(input.plan);
  if (!parsed.success) throw planRejected('invalid_plan');
  const plan = parsed.data;
  if (plan.digest !== canonicalJsonSha256(plan.envelope)) throw planRejected('digest_mismatch');
  const effectFacts = EffectFactsSchema.safeParse(plan.effectFacts);
  if (!effectFacts.success) throw planRejected('invalid_effect_facts');
  if (effectFacts.data.executionPosture !== plan.executionPosture) {
    throw planRejected('execution_posture_mismatch');
  }
  if (effectFacts.data.workspaceId !== plan.workspaceId) throw planRejected('workspace_mismatch');
  if (effectFacts.data.effectType !== plan.effectType) throw planRejected('effect_type_mismatch');
  if (!validityWithinBounds(createdAt.data, plan.validUntil)) {
    throw planRejected('validity_out_of_bounds');
  }
  const stored: StoredPlan = {
    id: planId(`pln_${randomBytes(16).toString('hex')}`),
    principalKind: plan.principal.kind,
    principalId: plan.principal.id,
    workspaceId: plan.workspaceId,
    effectType: plan.effectType,
    envelope: plan.envelope,
    digest: plan.digest,
    effectFacts: effectFacts.data,
    preview: plan.preview,
    executionPosture: plan.executionPosture,
    validUntil: plan.validUntil,
    createdAt: createdAt.data,
  };
  input.access.execute(
    context,
    `INSERT INTO ${plansTable} (${planColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      stored.id,
      stored.principalKind,
      stored.principalId,
      stored.workspaceId,
      stored.effectType,
      JSON.stringify(stored.envelope),
      stored.digest,
      JSON.stringify(stored.effectFacts),
      JSON.stringify(stored.preview),
      stored.executionPosture,
      stored.validUntil,
      stored.createdAt,
    ],
  );
  return stored;
};

const idempotencyBindingColumns =
  'principal_kind, principal_id, workspace_id, operation_id, operation_contract_digest, idempotency_key, intent_digest, target_kind, target_id, caller_request_id, created_at';

const idempotencyBindingFromRow = (row: StoredRow) =>
  row.decode(
    recordKinds.idempotency_binding,
    (row): IdempotencyBinding =>
      parseStored(
        'idempotency_binding',
        storedText(row.idempotency_key),
        IdempotencyBindingSchema,
        {
          principal: { kind: row.principal_kind, id: row.principal_id },
          workspaceId: row.workspace_id,
          operationId: row.operation_id,
          operationContractDigest: row.operation_contract_digest,
          idempotencyKey: row.idempotency_key,
          intentDigest: row.intent_digest,
          target: { kind: row.target_kind, id: row.target_id },
          callerRequestId: row.caller_request_id,
          createdAt: row.created_at,
        },
      ),
  );

export const lookupIdempotencyBinding = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly principal: ActionPrincipal;
    readonly workspaceId: string;
    readonly operationId: string;
    readonly idempotencyKey: string;
  },
): IdempotencyBinding | null => {
  const row = singleRow(
    context,
    input.access.queryRows(
      context,
      `SELECT ${idempotencyBindingColumns} FROM ${idempotencyBindingsTable} WHERE principal_kind = ? AND principal_id = ? AND workspace_id = ? AND operation_id = ? AND idempotency_key = ?`,
      [
        input.principal.kind,
        input.principal.id,
        input.workspaceId,
        input.operationId,
        input.idempotencyKey,
      ],
    ),
    'idempotency_binding',
    input.idempotencyKey,
  );
  return row === null ? null : idempotencyBindingFromRow(row);
};

export const classifyIdempotency = (
  binding: IdempotencyBinding | null,
  expected: Pick<IdempotencyBinding, 'operationContractDigest' | 'intentDigest'>,
): IdempotencyClassification => {
  if (binding === null) return { kind: 'new' };
  if (
    binding.operationContractDigest !== expected.operationContractDigest ||
    binding.intentDigest !== expected.intentDigest
  ) {
    return { kind: 'conflict' };
  }
  return { kind: 'replay', target: binding.target };
};

export const insertIdempotencyBinding = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly binding: IdempotencyBinding },
): void => {
  const binding = input.binding;
  input.access.execute(
    context,
    `INSERT INTO ${idempotencyBindingsTable} (${idempotencyBindingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      binding.principal.kind,
      binding.principal.id,
      binding.workspaceId,
      binding.operationId,
      binding.operationContractDigest,
      binding.idempotencyKey,
      binding.intentDigest,
      binding.target.kind,
      binding.target.id,
      binding.callerRequestId,
      binding.createdAt,
    ],
  );
};

export const readActionRow = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  actionIdValue: unknown,
): ActionRow | null => {
  const parsedActionId = requireIdentifier(actionIdValue, 'actionId', actionId);
  const row = singleRow(
    context,
    access.queryRows(context, `SELECT ${actionColumns} FROM ${recordsTable} WHERE id = ?`, [
      parsedActionId,
    ]),
    'action',
    parsedActionId,
  );
  return row === null ? null : actionFromRow(row);
};

const actionFromRow = (row: StoredRow) =>
  row.decode('action', (row): ActionRow => {
    const id = storedText(row.id);
    return parseStored('action', id, ActionRowSchema, actionFactsFromRow(row, id));
  });

type ActionLifecycleFields = Pick<ActionRecord, 'state' | 'terminalCause' | 'pendingReason'>;

type ActionMutableFields = ActionLifecycleFields &
  Pick<ActionRecord, 'coverage' | 'financialResult' | 'objectiveMet'> &
  Pick<ActionRow, 'approvalValidity' | 'pinnedPolicyRevision' | 'blocker'>;

const mutableActionColumns = [
  'state',
  'terminal_cause',
  'pending_reason',
  'coverage_kind',
  'standing_authorization_id',
  'standing_authorization_version',
  'approval_valid_until',
  'approval_no_expiry',
  'pinned_policy_revision',
  'filled_quantity',
  'unfilled_quantity',
  'incurred_fees',
  'objective_met',
  'blocker_json',
] as const;

const mutableColumnValues = (fields: ActionMutableFields): readonly unknown[] => [
  fields.state,
  fields.terminalCause,
  fields.pendingReason,
  fields.coverage.kind,
  fields.coverage.kind === 'standing_authorization'
    ? fields.coverage.standingAuthorizationId
    : null,
  fields.coverage.kind === 'standing_authorization'
    ? fields.coverage.standingAuthorizationVersion
    : null,
  fields.approvalValidity.kind === 'expires' ? fields.approvalValidity.validUntil : null,
  fields.approvalValidity.kind === 'no_expiry' ? 1 : 0,
  fields.pinnedPolicyRevision,
  fields.financialResult?.filledQuantity ?? null,
  fields.financialResult?.unfilledQuantity ?? null,
  fields.financialResult?.incurredFees ?? null,
  fields.objectiveMet === null ? null : fields.objectiveMet ? 1 : 0,
  fields.blocker === null ? null : JSON.stringify(fields.blocker),
];

const actionInsertColumns = [
  'id',
  'plan_id',
  'plan_digest',
  'principal_kind',
  'principal_id',
  'proposer_credential_id',
  'proposer_revocation_version',
  'workspace_id',
  'effect_type',
  'execution_posture',
  'version',
  'coverage_cutoff',
  'accepted_policy_revision',
  'explanation_json',
  'caller_request_id',
  'created_at',
  'updated_at',
  ...mutableActionColumns,
];

const insertActionSql = `INSERT INTO ${recordsTable} (${actionInsertColumns.join(', ')}) VALUES (${actionInsertColumns.map(() => '?').join(', ')})`;

const actionUpdateAssignments = mutableActionColumns.map((column) => `${column} = ?`).join(', ');

const requireRecordedAt = (recordedAt: string): string => {
  const parsed = Date.parse(recordedAt);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== recordedAt) {
    throw new TypeError('action recordedAt must be a canonical UTC timestamp');
  }
  return recordedAt;
};

const requireMove = (
  from: ActionState | null,
  to: ActionState,
  terminalCause: ActionTerminalCause | null,
  pendingReason: ActionPendingReason | null,
): void => {
  if (from !== null && !isAllowedActionMove(from, to)) {
    throw new ActionMoveRejected({ from, to, reason: 'state_move' });
  }
  if (!isAllowedCause(to, terminalCause)) {
    throw new ActionMoveRejected({ from, to, reason: 'terminal_cause' });
  }
  if (!isAllowedPendingReason(to, pendingReason)) {
    throw new ActionMoveRejected({ from, to, reason: 'pending_reason' });
  }
};

const requireStoredAction = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: ActionId,
): ActionRow => {
  const stored = readActionRow(context, access, id);
  if (stored === null) throw damagedFact(context, 'action', id, { actionId: id });
  return stored;
};

interface ActionCaller {
  readonly principal: ActionPrincipal;
  readonly workspaceId: string;
  readonly proposerCredential: ActionRow['proposerCredential'];
  readonly seesWorkspace: boolean;
}

const actionCaller = (principal: VerifiedPrincipalContext): ActionCaller =>
  principal.kind === 'human-session'
    ? {
        principal: { kind: 'human', id: principal.humanId },
        workspaceId: principal.workspaceId,
        proposerCredential: null,
        seesWorkspace: true,
      }
    : {
        principal: { kind: principal.principalKind, id: principal.principalId },
        workspaceId: principal.workspaceId,
        proposerCredential: {
          credentialId: principal.credentialId,
          revocationVersion: principal.revocationVersion,
        },
        seesWorkspace: principal.representing !== undefined,
      };

const visibleActionsClause =
  'workspace_id = ? AND (? = 1 OR (principal_kind = ? AND principal_id = ?))';

const visibleActionsParameters = (caller: ActionCaller): readonly unknown[] => [
  caller.workspaceId,
  caller.seesWorkspace ? 1 : 0,
  caller.principal.kind,
  caller.principal.id,
];

export type ActionInitialState = Omit<ActionLifecycleFields, 'state'> &
  Pick<ActionMutableFields, 'coverage'> &
  Partial<Pick<ActionMutableFields, 'blocker'>> & { readonly state: InitialActionState };

export interface CreateActionRecordInput {
  readonly access: ActionsPersistenceAccess;
  readonly plan: StoredPlan;
  readonly principal: VerifiedPrincipalContext;
  readonly callerRequestId: string;
  readonly coverageCutoff: number;
  readonly acceptedPolicyRevision: number;
  readonly explanation: ActionRow['explanation'];
  readonly initial: ActionInitialState;
  readonly recordedAt: string;
}

export const createActionRecord = (
  context: TransactionContext,
  input: CreateActionRecordInput,
): ActionRow => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const initial = input.initial;
  requireMove(null, initial.state, initial.terminalCause, initial.pendingReason);
  const caller = actionCaller(input.principal);
  if (
    input.plan.principalKind !== caller.principal.kind ||
    input.plan.principalId !== caller.principal.id ||
    input.plan.workspaceId !== caller.workspaceId
  ) {
    throw new ActionPlanCallerRejected({ planId: input.plan.id });
  }
  const id = actionId(`act_${randomBytes(16).toString('hex')}`);
  const fields: ActionMutableFields = {
    state: initial.state,
    terminalCause: initial.terminalCause,
    pendingReason: initial.pendingReason,
    coverage: initial.coverage,
    approvalValidity: { kind: 'none' },
    pinnedPolicyRevision: null,
    financialResult: null,
    objectiveMet: null,
    blocker: initial.blocker ?? null,
  };
  input.access.execute(context, insertActionSql, [
    id,
    input.plan.id,
    input.plan.digest,
    caller.principal.kind,
    caller.principal.id,
    caller.proposerCredential?.credentialId ?? null,
    caller.proposerCredential?.revocationVersion ?? null,
    input.plan.workspaceId,
    input.plan.effectType,
    input.plan.executionPosture,
    1,
    input.coverageCutoff,
    input.acceptedPolicyRevision,
    input.explanation === null ? null : JSON.stringify(input.explanation),
    input.callerRequestId,
    recordedAt,
    recordedAt,
    ...mutableColumnValues(fields),
  ]);
  return requireStoredAction(context, input.access, id);
};

export type ActionTransition = ActionLifecycleFields &
  Partial<Omit<ActionMutableFields, keyof ActionLifecycleFields>>;

export interface TransitionActionInput {
  readonly access: ActionsPersistenceAccess;
  readonly actionId: ActionId;
  readonly expectedVersion: number;
  readonly next: ActionTransition;
  readonly recordedAt: string;
}

export const transitionAction = (
  context: TransactionContext,
  input: TransitionActionInput,
): ActionRow => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const stored = readActionRow(context, input.access, input.actionId);
  const conflict = (actualVersion: number | null) =>
    new ActionVersionConflict({
      actionId: input.actionId,
      expectedVersion: input.expectedVersion,
      actualVersion,
    });
  if (stored === null) throw conflict(null);
  if (stored.record.version !== input.expectedVersion) throw conflict(stored.record.version);
  const next = input.next;
  requireMove(stored.record.state, next.state, next.terminalCause, next.pendingReason);
  const fields: ActionMutableFields = {
    state: next.state,
    terminalCause: next.terminalCause,
    pendingReason: next.pendingReason,
    coverage: next.coverage ?? stored.record.coverage,
    approvalValidity: next.approvalValidity ?? stored.approvalValidity,
    pinnedPolicyRevision:
      next.pinnedPolicyRevision === undefined
        ? stored.pinnedPolicyRevision
        : next.pinnedPolicyRevision,
    financialResult:
      next.financialResult === undefined ? stored.record.financialResult : next.financialResult,
    objectiveMet: next.objectiveMet === undefined ? stored.record.objectiveMet : next.objectiveMet,
    blocker: next.blocker === undefined ? stored.blocker : next.blocker,
  };
  const version = stored.record.version + 1;
  input.access.execute(
    context,
    `UPDATE ${recordsTable} SET ${actionUpdateAssignments}, version = ?, updated_at = ? WHERE id = ? AND version = ?`,
    [...mutableColumnValues(fields), version, recordedAt, input.actionId, input.expectedVersion],
  );
  const changed = input.access
    .queryRows(context, 'SELECT changes() AS count')
    .only.column('count', 'count', nonnegativeInteger);
  if (changed !== 1) throw conflict(readActionVersion(context, input));
  return requireStoredAction(context, input.access, input.actionId);
};

export const recordActionBlocker = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly actionId: ActionId;
    readonly blocker: ActionRow['blocker'];
    readonly recordedAt: string;
  },
): ActionRow => {
  const stored = requireStoredAction(context, input.access, input.actionId);
  if (canonicalJsonStringify(stored.blocker) === canonicalJsonStringify(input.blocker)) {
    return stored;
  }
  return transitionAction(context, {
    access: input.access,
    actionId: input.actionId,
    expectedVersion: stored.record.version,
    next: {
      state: stored.record.state,
      terminalCause: stored.record.terminalCause,
      pendingReason: stored.record.pendingReason,
      blocker: input.blocker,
    },
    recordedAt: input.recordedAt,
  });
};

export type ActionReadResult =
  | { readonly kind: 'visible'; readonly action: ActionRow }
  | { readonly kind: 'unknown' };

export const readActionForPlan = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly principal: VerifiedPrincipalContext;
    readonly planId: StoredPlan['id'];
  },
): ActionRow | null => {
  const row = singleRow(
    context,
    input.access.queryRows(
      context,
      `SELECT ${actionColumns} FROM ${recordsTable} WHERE plan_id = ? AND ${visibleActionsClause}`,
      [input.planId, ...visibleActionsParameters(actionCaller(input.principal))],
    ),
    'action',
    input.planId,
  );
  return row === null ? null : actionFromRow(row);
};

export const readActionForPrincipal = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly principal: VerifiedPrincipalContext;
    readonly actionId: unknown;
  },
): ActionReadResult => {
  const parsed = ActionRecordSchema.shape.id.safeParse(input.actionId);
  if (!parsed.success) return { kind: 'unknown' };
  const id = parsed.data;
  const caller = actionCaller(input.principal);
  const row = singleRow(
    context,
    input.access.queryRows(
      context,
      `SELECT ${actionColumns} FROM ${recordsTable} WHERE id = ? AND ${visibleActionsClause}`,
      [id, ...visibleActionsParameters(caller)],
    ),
    'action',
    id,
  );
  return row === null ? { kind: 'unknown' } : { kind: 'visible', action: actionFromRow(row) };
};

export type ActionListPage =
  | { readonly kind: 'invalid-request' }
  | {
      readonly kind: 'listed';
      readonly actions: readonly ActionRow[];
      readonly nextCursor: ActionListCursor | null;
    };

const StateFilterSchema = z.array(z.enum(ACTION_STATES)).min(1).max(ACTION_STATES.length);

const listStateFilter = (
  states: readonly unknown[] | undefined,
):
  | { readonly kind: 'filter'; readonly states: readonly ActionState[] | null }
  | { readonly kind: 'invalid' } => {
  if (states === undefined) return { kind: 'filter', states: null };
  const parsed = StateFilterSchema.safeParse(states);
  if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) {
    return { kind: 'invalid' };
  }
  return { kind: 'filter', states: ACTION_STATES.filter((state) => parsed.data.includes(state)) };
};

const sameStateFilter = (
  left: readonly ActionState[] | null,
  right: readonly ActionState[] | null,
): boolean =>
  left === null || right === null
    ? left === right
    : left.length === right.length && left.every((state, index) => state === right[index]);

const cursorBelongsTo = (
  cursor: ActionListCursor,
  caller: ActionCaller,
  states: readonly ActionState[] | null,
): boolean =>
  cursor.principalKind === caller.principal.kind &&
  cursor.principalId === caller.principal.id &&
  cursor.workspaceId === caller.workspaceId &&
  sameStateFilter(cursor.states, states);

export const listActionsForPrincipal = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly principal: VerifiedPrincipalContext;
    readonly cursor: ActionListCursor | null;
    readonly limit?: number;
    readonly states?: readonly ActionState[];
  },
): ActionListPage => {
  const limit = input.limit ?? ACTION_LIST_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > ACTION_LIST_MAXIMUM_LIMIT) {
    return { kind: 'invalid-request' };
  }
  const filter = listStateFilter(input.states);
  if (filter.kind === 'invalid') return { kind: 'invalid-request' };
  const { states } = filter;
  const caller = actionCaller(input.principal);
  const cursor = input.cursor;
  if (cursor !== null && !cursorBelongsTo(cursor, caller, states)) {
    return { kind: 'invalid-request' };
  }
  const after = cursor === null ? null : cursor.createdAt;
  const stateClause = states === null ? '' : ` AND state IN (${states.map(() => '?').join(', ')})`;
  const rows = input.access.queryRows(
    context,
    `SELECT ${actionColumns} FROM ${recordsTable} WHERE ${visibleActionsClause}${stateClause} AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
    [
      ...visibleActionsParameters(caller),
      ...(states ?? []),
      after,
      after,
      after,
      cursor?.id ?? null,
      limit + 1,
    ],
  );
  const actions = rows
    .map((row) => row)
    .slice(0, limit)
    .map(actionFromRow);
  const last = actions[actions.length - 1];
  return {
    kind: 'listed',
    actions,
    nextCursor:
      rows.length > limit && last !== undefined
        ? {
            principalKind: caller.principal.kind,
            principalId: caller.principal.id,
            workspaceId: caller.workspaceId,
            states,
            createdAt: last.createdAt,
            id: last.record.id,
          }
        : null,
  };
};

const actionVersionFromRow = (row: StoredRow) =>
  row.decode('action', (row): number =>
    parseStored('action', storedText(row.id), positiveInteger, row.version),
  );

export const readActionVersion = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly actionId: ActionId },
): number | null => {
  const id = input.actionId;
  const row = singleRow(
    context,
    input.access.queryRows(context, `SELECT id, version FROM ${recordsTable} WHERE id = ?`, [id]),
    'action',
    id,
  );
  return row === null ? null : actionVersionFromRow(row);
};

export const listNonTerminalActions = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess },
): readonly AttemptedRead<ActionRow>[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${actionColumns} FROM ${recordsTable} WHERE state NOT IN (${sqlList(TERMINAL_ACTION_STATES)}) ORDER BY created_at ASC, id ASC`,
    )
    .each((row) => actionFromRow(row));

export const listActionsInStates = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly states: readonly [ActionState, ...ActionState[]];
  },
): readonly AttemptedRead<ActionRow>[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${actionColumns} FROM ${recordsTable} WHERE state IN (${input.states.map(() => '?').join(', ')}) ORDER BY created_at ASC, id ASC`,
      input.states,
    )
    .each((row) => actionFromRow(row));

export const EXPIRING_ACTION_STATES = ['awaiting_approval', 'scheduled'] as const;

const expiringStates: ReadonlySet<ActionState> = new Set(EXPIRING_ACTION_STATES);

export const isExpiringState = (
  state: ActionState,
): state is (typeof EXPIRING_ACTION_STATES)[number] => expiringStates.has(state);

const WaitingActionSchema = z
  .object({
    id: ActionRecordSchema.shape.id,
    workspace_id: ActionRowSchema.shape.workspaceId,
    principal_kind: ActionRowSchema.shape.principalKind,
    principal_id: ActionRowSchema.shape.principalId,
    binding_id: z.string().nullable(),
  })
  .transform((row) => ({
    id: row.id,
    workspaceId: row.workspace_id,
    principalKind: row.principal_kind,
    principalId: row.principal_id,
    bindingId: row.binding_id,
  }));

export type WaitingAction = z.infer<typeof WaitingActionSchema>;

export interface WaitingPosition {
  readonly position: number;
  readonly action: WaitingAction | 'unreadable';
}

const waitingActionFromRow = (row: StoredRow) =>
  row.decode('action', (row): WaitingAction => WaitingActionSchema.parse(row));

const waitingPositionFromRow = (row: StoredRow) =>
  row.decode('action', (columns, row): WaitingPosition => {
    const waiting = attemptRead(() => waitingActionFromRow(row));
    return {
      position: z.number().parse(columns.position),
      action: waiting.kind === 'read' ? waiting.fact : waiting.kind,
    };
  });

export const waitingActionsBefore = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly position: number;
    readonly limit: number;
  },
): readonly WaitingPosition[] => {
  const newest = EXPIRING_ACTION_STATES.map(
    (state) =>
      `SELECT * FROM (SELECT rowid AS position FROM ${recordsTable} WHERE state = '${state}' AND rowid < ? ORDER BY rowid DESC LIMIT ?)`,
  ).join(' UNION ALL ');
  return input.access
    .queryRows(
      context,
      `WITH waiting AS (${newest} ORDER BY position DESC LIMIT ?) SELECT waiting.position, action.id, action.workspace_id, action.principal_kind, action.principal_id, CASE WHEN json_valid(plan.effect_facts_json) AND json_type(plan.effect_facts_json, '$.bindingId') = 'text' THEN json_extract(plan.effect_facts_json, '$.bindingId') END AS binding_id FROM waiting JOIN ${recordsTable} AS action ON action.rowid = waiting.position LEFT JOIN ${plansTable} AS plan ON plan.id = action.plan_id ORDER BY waiting.position DESC`,
      [...EXPIRING_ACTION_STATES.flatMap(() => [input.position, input.limit]), input.limit],
    )
    .map((row) => waitingPositionFromRow(row));
};

const ExpiryCandidateSchema = z
  .object({
    id: ActionRecordSchema.shape.id,
    version: ActionRecordSchema.shape.version,
    state: z.enum(EXPIRING_ACTION_STATES),
    coverageKind: z.enum(ACTION_COVERAGE_KINDS),
    approvalValidity: ActionRowSchema.shape.approvalValidity,
  })
  .strict();

export type ExpiryCandidate = z.infer<typeof ExpiryCandidateSchema> & {
  readonly planValidUntil: StoredPlan['validUntil'];
};

const expiryCandidateFromRow = (row: StoredRow) =>
  row.decode('expiry', (row): ExpiryCandidate => {
    const id = storedText(row.id);
    const candidate = parseStored('action', id, ExpiryCandidateSchema, {
      id: row.id,
      version: row.version,
      state: row.state,
      coverageKind: row.coverage_kind,
      approvalValidity: approvalValidityFromRow(row, id),
    });
    return {
      ...candidate,
      planValidUntil: parseStored(
        'plan',
        storedText(row.plan_id),
        StoredPlanSchema.shape.validUntil,
        row.plan_valid_until,
      ),
    };
  });

const sqliteTimeRoundingMarginMilliseconds = 1_000;

const possiblyDueHorizonSeconds = (nowMilliseconds: number): number =>
  (nowMilliseconds + sqliteTimeRoundingMarginMilliseconds) / 1_000;

const possiblyDueBy = (column: string): string =>
  `COALESCE(unixepoch(${column}, 'subsec') <= ?, 1)`;

export const listExpiryCandidates = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly nowMilliseconds: number },
): readonly AttemptedRead<ExpiryCandidate>[] =>
  input.access
    .queryRows(
      context,
      `SELECT r.id AS id, r.plan_id AS plan_id, r.version AS version, r.state AS state, r.coverage_kind AS coverage_kind, r.approval_valid_until AS approval_valid_until, r.approval_no_expiry AS approval_no_expiry, p.valid_until AS plan_valid_until FROM ${recordsTable} AS r LEFT JOIN ${plansTable} AS p ON p.id = r.plan_id WHERE r.state IN (${sqlList(EXPIRING_ACTION_STATES)}) AND (${possiblyDueBy('p.valid_until')} OR (r.approval_valid_until IS NOT NULL AND ${possiblyDueBy('r.approval_valid_until')})) ORDER BY r.created_at ASC, r.id ASC`,
      [
        possiblyDueHorizonSeconds(input.nowMilliseconds),
        possiblyDueHorizonSeconds(input.nowMilliseconds),
      ],
    )
    .each((row) => expiryCandidateFromRow(row));

export const listOpenActionsForBinding = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly bindingId: string },
): ReadonlyArray<{ readonly actionId: ActionId; readonly state: ActionState }> =>
  input.access
    .queryRows(
      context,
      `SELECT ${actionColumns} FROM ${recordsTable} WHERE plan_id IN (SELECT id FROM ${plansTable} WHERE json_extract(effect_facts_json, '$.bindingId') = ?) AND state NOT IN (${sqlList(TERMINAL_ACTION_STATES)}) ORDER BY created_at ASC, id ASC`,
      [input.bindingId],
    )
    .map((row) => actionFromRow(row))
    .map((action) => ({ actionId: action.record.id, state: action.record.state }));

export const recoverActionByBinding = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly principal: ActionPrincipal;
    readonly workspaceId: string;
    readonly operationId: string;
    readonly idempotencyKey: string;
  },
): ActionRecoveryResult => {
  const binding = lookupIdempotencyBinding(context, input);
  if (binding === null) return { kind: 'unknown' };
  const recovered = (id: ActionId): ActionRecoveryResult => {
    const version = readActionVersion(context, { access: input.access, actionId: id });
    if (version === null) {
      throw damagedFact(context, 'idempotency_binding', input.idempotencyKey, { actionId: id });
    }
    return { kind: 'recovered', actionId: id, version };
  };
  const target = binding.target;
  switch (input.operationId) {
    case ACTION_PROPOSE_OPERATION:
    case ACTION_WITHDRAW_OPERATION:
      if (target.kind !== 'action') {
        throw damagedFact(context, 'idempotency_binding', input.idempotencyKey);
      }
      return recovered(target.id);
    case ACTION_CANCEL_OPERATION: {
      if (target.kind !== 'cancellation_request') {
        throw damagedFact(context, 'idempotency_binding', input.idempotencyKey);
      }
      const request = readCancellationRequest(context, input.access, target.id);
      if (request === null) {
        throw damagedFact(context, 'idempotency_binding', input.idempotencyKey);
      }
      return recovered(request.actionId);
    }
    default:
      return { kind: 'unknown' };
  }
};

interface AdvancementFence {
  readonly admissionEpoch: number | null;
  readonly executionGeneration: number | null;
}

const generationReads = (
  access: ActionsPersistenceAccess,
): Pick<LifecyclePersistenceAccess, 'queryValue'> => ({
  queryValue: (context, sql, parameters) => access.queryRows(context, sql, parameters).only,
});

const readCurrentGeneration = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
): number | null => readCurrentExecutionGeneration(context, { access: generationReads(access) });

const readAdvancementFence = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
): AdvancementFence => ({
  admissionEpoch: readEnrollmentBinding(context, access).admissionEpoch,
  executionGeneration: readCurrentGeneration(context, access),
});

const sameFence = (left: AdvancementFence, right: AdvancementFence): boolean =>
  left.admissionEpoch === right.admissionEpoch &&
  left.executionGeneration === right.executionGeneration;

const sameClaim = (stored: ActionClaim, presented: ActionClaim): boolean =>
  stored.actionId === presented.actionId &&
  stored.admissionEpoch === presented.admissionEpoch &&
  stored.executionGeneration === presented.executionGeneration &&
  stored.instanceId === presented.instanceId &&
  stored.claimedAt === presented.claimedAt;

const claimColumns = 'action_id, admission_epoch, execution_generation, instance_id, claimed_at';

const claimFromRow = (row: StoredRow) =>
  row.decode(
    'action start',
    (row): ActionClaim =>
      parseStored('claim', storedText(row.action_id), ActionClaimSchema, {
        actionId: row.action_id,
        admissionEpoch: row.admission_epoch,
        executionGeneration: row.execution_generation,
        instanceId: row.instance_id,
        claimedAt: row.claimed_at,
      }),
  );

export const readActiveClaim = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly actionId: ActionId },
): ActionClaim | null => {
  const row = singleRow(
    context,
    input.access.queryRows(
      context,
      `SELECT ${claimColumns} FROM ${claimsTable} WHERE action_id = ? AND status = 'active'`,
      [input.actionId],
    ),
    'claim',
    input.actionId,
  );
  return row === null ? null : claimFromRow(row);
};

export const readFencedClaim = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly actionId: ActionId;
    readonly claim: ActionClaim;
  },
): ActionClaim | null => {
  const stored = readActiveClaim(context, { access: input.access, actionId: input.actionId });
  return stored !== null &&
    sameClaim(stored, input.claim) &&
    sameFence(input.claim, readAdvancementFence(context, input.access))
    ? stored
    : null;
};

export type ClaimActionResult =
  | { readonly kind: 'claimed'; readonly claim: ActionClaim }
  | { readonly kind: 'already_claimed' }
  | { readonly kind: 'not_claimable' };

export interface ClaimActionInput {
  readonly access: ActionsPersistenceAccess;
  readonly actionId: ActionId;
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
  readonly instanceId: string;
  readonly recordedAt: string;
}

export type ClaimEligibility = 'claimable' | Exclude<ClaimActionResult['kind'], 'claimed'>;

export const readClaimEligibility = (
  context: TransactionContext,
  input: Pick<ClaimActionInput, 'access' | 'actionId' | 'admissionEpoch' | 'executionGeneration'>,
): ClaimEligibility => {
  if (!sameFence(input, readAdvancementFence(context, input.access))) return 'not_claimable';
  const action = readActionRow(context, input.access, input.actionId);
  if (action === null || action.record.state !== 'scheduled') return 'not_claimable';
  const stored = readActiveClaim(context, { access: input.access, actionId: input.actionId });
  return stored !== null && sameFence(stored, input) ? 'already_claimed' : 'claimable';
};

export const claimAction = (
  context: TransactionContext,
  input: ClaimActionInput,
): ClaimActionResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const eligibility = readClaimEligibility(context, input);
  if (eligibility !== 'claimable') return { kind: eligibility };
  const claim: ActionClaim = {
    actionId: input.actionId,
    admissionEpoch: input.admissionEpoch,
    executionGeneration: input.executionGeneration,
    instanceId: input.instanceId,
    claimedAt: recordedAt,
  };
  input.access.execute(
    context,
    `INSERT INTO ${claimsTable} (${claimColumns}, status, released_at) VALUES (?, ?, ?, ?, ?, 'active', NULL) ON CONFLICT (action_id) DO UPDATE SET admission_epoch = excluded.admission_epoch, execution_generation = excluded.execution_generation, instance_id = excluded.instance_id, claimed_at = excluded.claimed_at, status = 'active', released_at = NULL`,
    [
      claim.actionId,
      claim.admissionEpoch,
      claim.executionGeneration,
      claim.instanceId,
      claim.claimedAt,
    ],
  );
  return { kind: 'claimed', claim };
};

export const releaseClaim = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly claim: ActionClaim;
    readonly recordedAt: string;
  },
): void => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const { claim } = input;
  input.access.execute(
    context,
    `UPDATE ${claimsTable} SET status = 'released', released_at = ? WHERE action_id = ? AND admission_epoch = ? AND execution_generation = ? AND instance_id = ? AND claimed_at = ? AND status = 'active'`,
    [
      recordedAt,
      claim.actionId,
      claim.admissionEpoch,
      claim.executionGeneration,
      claim.instanceId,
      claim.claimedAt,
    ],
  );
};

const attemptColumns =
  'id, action_id, kind, ordinal, correlation_id, admission_epoch, execution_generation, execution_posture, status, created_at';

const attemptFromRow = (row: StoredRow) =>
  row.decode(
    'attempt',
    (row): ActionAttempt =>
      parseStored('attempt', storedText(row.id), ActionAttemptSchema, {
        id: row.id,
        actionId: row.action_id,
        kind: row.kind,
        ordinal: row.ordinal,
        correlationId: row.correlation_id,
        admissionEpoch: row.admission_epoch,
        executionGeneration: row.execution_generation,
        executionPosture: row.execution_posture,
        status: row.status,
        createdAt: row.created_at,
      }),
  );

const readAttempt = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: AttemptId,
): ActionAttempt | null => {
  const row = singleRow(
    context,
    access.queryRows(context, `SELECT ${attemptColumns} FROM ${attemptsTable} WHERE id = ?`, [id]),
    'attempt',
    id,
  );
  return row === null ? null : attemptFromRow(row);
};

export const readActionAttempts = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly actionIds: readonly ActionId[] },
): ReadonlyMap<ActionId, readonly ActionAttempt[]> => {
  const attempts = new Map<ActionId, ActionAttempt[]>(input.actionIds.map((id) => [id, []]));
  if (input.actionIds.length === 0) return attempts;
  const rows = input.access.queryRows(
    context,
    `SELECT ${attemptColumns} FROM ${attemptsTable} WHERE action_id IN (${input.actionIds.map(() => '?').join(', ')}) ORDER BY ordinal ASC, created_at ASC, id ASC`,
    input.actionIds,
  );
  for (const attempt of rows.map((row) => attemptFromRow(row))) {
    attempts.get(attempt.actionId)?.push(attempt);
  }
  return attempts;
};

export const listAttemptsForAction = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly actionId: ActionId },
): readonly ActionAttempt[] => {
  const id = requireIdentifier(input.actionId, 'actionId', actionId);
  return readActionAttempts(context, { access: input.access, actionIds: [id] }).get(id) ?? [];
};

const submissionAttemptExists = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: ActionId,
): boolean =>
  access.queryRows(
    context,
    `SELECT id FROM ${attemptsTable} WHERE action_id = ? AND kind = 'submission'`,
    [id],
  ).length > 0;

const insertAttempt = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  input: Pick<
    ActionAttempt,
    | 'actionId'
    | 'kind'
    | 'ordinal'
    | 'correlationId'
    | 'admissionEpoch'
    | 'executionGeneration'
    | 'executionPosture'
    | 'createdAt'
  >,
): ActionAttempt => {
  const id = attemptId(`att_${randomBytes(16).toString('hex')}`);
  access.execute(
    context,
    `INSERT INTO ${attemptsTable} (${attemptColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    [
      id,
      input.actionId,
      input.kind,
      input.ordinal,
      input.correlationId,
      input.admissionEpoch,
      input.executionGeneration,
      input.executionPosture,
      input.createdAt,
    ],
  );
  const attempt = readAttempt(context, access, id);
  if (attempt === null) {
    throw damagedFact(context, 'attempt', id, { actionId: input.actionId });
  }
  return attempt;
};

export type SubmissionAttemptResult =
  | { readonly kind: 'recorded'; readonly attempt: ActionAttempt }
  | { readonly kind: 'stale_claim' }
  | { readonly kind: 'not_eligible' };

export const recordSubmissionAttempt = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly actionId: ActionId;
    readonly claim: ActionClaim;
    readonly authorization: SubmissionAuthorization;
    readonly recordedAt: string;
  },
): SubmissionAttemptResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  spendSubmissionAuthorization(context, input.authorization, input.actionId);
  const claim = readFencedClaim(context, input);
  if (claim === null) return { kind: 'stale_claim' };
  const action = readActionRow(context, input.access, input.actionId);
  if (
    action === null ||
    action.record.state !== 'scheduled' ||
    submissionAttemptExists(context, input.access, input.actionId)
  ) {
    return { kind: 'not_eligible' };
  }
  const attempt = insertAttempt(context, input.access, {
    actionId: input.actionId,
    kind: 'submission',
    ordinal: 0,
    correlationId: input.actionId,
    admissionEpoch: claim.admissionEpoch,
    executionGeneration: claim.executionGeneration,
    executionPosture: action.executionPosture,
    createdAt: recordedAt,
  });
  return { kind: 'recorded', attempt };
};

export type CancellationAttemptResult =
  | { readonly kind: 'recorded'; readonly attempt: ActionAttempt }
  | { readonly kind: 'stale_generation' }
  | { readonly kind: 'not_eligible' };

const nextCancellationOrdinal = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: ActionId,
): number =>
  access
    .queryRows(
      context,
      `SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM ${attemptsTable} WHERE action_id = ? AND kind = 'cancellation'`,
      [id],
    )
    .only.column('count', 'ordinal', nonnegativeInteger) + 1;

export const recordCancellationAttempt = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly actionId: ActionId;
    readonly executionGeneration: number;
    readonly recordedAt: string;
  },
): CancellationAttemptResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const fence = readAdvancementFence(context, input.access);
  if (fence.executionGeneration !== input.executionGeneration) {
    return { kind: 'stale_generation' };
  }
  if (fence.admissionEpoch === null) {
    throw damaged(
      context,
      'runtime',
      new TypeError('an execution generation requires an admission epoch'),
      { actionId: input.actionId },
    );
  }
  const action = readActionRow(context, input.access, input.actionId);
  if (action === null || !submissionAttemptExists(context, input.access, input.actionId)) {
    return { kind: 'not_eligible' };
  }
  const ordinal = nextCancellationOrdinal(context, input.access, input.actionId);
  const attempt = insertAttempt(context, input.access, {
    actionId: input.actionId,
    kind: 'cancellation',
    ordinal,
    correlationId: `${input.actionId}:${ordinal}`,
    admissionEpoch: fence.admissionEpoch,
    executionGeneration: input.executionGeneration,
    executionPosture: action.executionPosture,
    createdAt: recordedAt,
  });
  return { kind: 'recorded', attempt };
};

const cancellationRequestColumns =
  'id, action_id, requester_kind, requester_id, caller_request_id, state, attempt_id, created_at, updated_at';

const listedCancellationStates = ['awaiting_attempt', 'pending'] as const;
const resolvableCancellationStates = [
  'awaiting_attempt',
  'attempt_recorded',
  'pending',
  'ambiguous',
] as const;

const cancellationRequestFromRow = (row: StoredRow) =>
  row.decode(
    'cancellation',
    (row): CancellationRequest =>
      parseStored('cancellation_request', storedText(row.id), CancellationRequestSchema, {
        id: row.id,
        actionId: row.action_id,
        requesterKind: row.requester_kind,
        requesterId: row.requester_id,
        callerRequestId: row.caller_request_id,
        state: row.state,
        attemptId: row.attempt_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
  );

export const readCancellationRequest = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: CancellationRequestId,
): CancellationRequest | null => {
  const row = singleRow(
    context,
    access.queryRows(
      context,
      `SELECT ${cancellationRequestColumns} FROM ${cancellationRequestsTable} WHERE id = ?`,
      [id],
    ),
    'cancellation_request',
    id,
  );
  return row === null ? null : cancellationRequestFromRow(row);
};

const readOpenCancellationRequest = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: ActionId,
): CancellationRequest | null => {
  const row = singleRow(
    context,
    access.queryRows(
      context,
      `SELECT ${cancellationRequestColumns} FROM ${cancellationRequestsTable} WHERE action_id = ? AND state IN (${sqlList(openCancellationStates)})`,
      [id],
    ),
    'cancellation_request',
    id,
  );
  return row === null ? null : cancellationRequestFromRow(row);
};

const requireCancellationRequest = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: CancellationRequestId,
): CancellationRequest => {
  const stored = readCancellationRequest(context, access, id);
  if (stored === null) throw damagedFact(context, 'cancellation_request', id);
  return stored;
};

export type CancellationRequestResult =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'terminal'; readonly action: ActionRow }
  | { readonly kind: 'already_open'; readonly request: CancellationRequest }
  | { readonly kind: 'before_attempt'; readonly request: CancellationRequest }
  | { readonly kind: 'after_attempt'; readonly request: CancellationRequest };

export interface RecordCancellationRequestInput {
  readonly access: ActionsPersistenceAccess;
  readonly actionId: unknown;
  readonly requester: VerifiedPrincipalContext;
  readonly callerRequestId: string;
  readonly recordedAt: string;
}

export const recordCancellationRequest = (
  context: TransactionContext,
  input: RecordCancellationRequestInput,
): CancellationRequestResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const visible = readActionForPrincipal(context, {
    access: input.access,
    principal: input.requester,
    actionId: input.actionId,
  });
  if (visible.kind === 'unknown') return { kind: 'unknown' };
  const action = visible.action;
  if (isTerminalActionState(action.record.state)) return { kind: 'terminal', action };
  const open = readOpenCancellationRequest(context, input.access, action.record.id);
  if (open !== null) return { kind: 'already_open', request: open };
  const beforeAttempt = !submissionAttemptExists(context, input.access, action.record.id);
  const requester = actionCaller(input.requester).principal;
  const id = cancellationRequestId(`acr_${randomBytes(16).toString('hex')}`);
  input.access.execute(
    context,
    `INSERT INTO ${cancellationRequestsTable} (${cancellationRequestColumns}) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    [
      id,
      action.record.id,
      requester.kind,
      requester.id,
      input.callerRequestId,
      beforeAttempt ? 'stopped_before_attempt' : 'awaiting_attempt',
      recordedAt,
      recordedAt,
    ],
  );
  const request = requireCancellationRequest(context, input.access, id);
  return beforeAttempt ? { kind: 'before_attempt', request } : { kind: 'after_attempt', request };
};

export type CancellationAttemptMarkResult =
  | { readonly kind: 'recorded'; readonly request: CancellationRequest }
  | { readonly kind: 'not_eligible' };

export const markCancellationAttemptRecorded = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly requestId: CancellationRequestId;
    readonly attemptId: AttemptId;
    readonly recordedAt: string;
  },
): CancellationAttemptMarkResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const request = readCancellationRequest(context, input.access, input.requestId);
  const attempt = readAttempt(context, input.access, input.attemptId);
  if (
    request === null ||
    request.state !== 'awaiting_attempt' ||
    attempt === null ||
    attempt.kind !== 'cancellation' ||
    attempt.actionId !== request.actionId
  ) {
    return { kind: 'not_eligible' };
  }
  input.access.execute(
    context,
    `UPDATE ${cancellationRequestsTable} SET state = 'attempt_recorded', attempt_id = ?, updated_at = ? WHERE id = ? AND state = 'awaiting_attempt'`,
    [attempt.id, recordedAt, request.id],
  );
  return {
    kind: 'recorded',
    request: requireCancellationRequest(context, input.access, request.id),
  };
};

export type CancellationResolutionResult =
  | { readonly kind: 'resolved'; readonly request: CancellationRequest }
  | { readonly kind: 'not_eligible' };

export const resolveCancellationRequest = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly requestId: CancellationRequestId;
    readonly outcome: CancellationRequestOutcome;
    readonly recordedAt: string;
  },
): CancellationResolutionResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const request = readCancellationRequest(context, input.access, input.requestId);
  if (
    request === null ||
    !(resolvableCancellationStates as readonly string[]).includes(request.state)
  ) {
    return { kind: 'not_eligible' };
  }
  input.access.execute(
    context,
    `UPDATE ${cancellationRequestsTable} SET state = ?, updated_at = ? WHERE id = ? AND state IN (${sqlList(resolvableCancellationStates)})`,
    [input.outcome, recordedAt, request.id],
  );
  return {
    kind: 'resolved',
    request: requireCancellationRequest(context, input.access, request.id),
  };
};

export const readUnresolvedCancellationRequest = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly actionId: ActionId },
): CancellationRequest | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${cancellationRequestColumns} FROM ${cancellationRequestsTable} WHERE action_id = ? AND state IN (${sqlList(resolvableCancellationStates)}) ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    [input.actionId],
  ).first;
  return row === undefined ? null : cancellationRequestFromRow(row);
};

export const readLatestCancellationRequest = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly actionId: ActionId },
): CancellationRequest | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${cancellationRequestColumns} FROM ${cancellationRequestsTable} WHERE action_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    [input.actionId],
  ).first;
  return row === undefined ? null : cancellationRequestFromRow(row);
};

export const listOpenCancellationRequests = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess },
): readonly AttemptedRead<CancellationRequest>[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${cancellationRequestColumns} FROM ${cancellationRequestsTable} WHERE state IN (${sqlList(listedCancellationStates)}) ORDER BY created_at ASC, id ASC`,
    )
    .each((row) => cancellationRequestFromRow(row));

export type WithdrawalCheckResult =
  | { readonly kind: 'allowed'; readonly action: ActionRow }
  | { readonly kind: 'not_withdrawable'; readonly action: ActionRow }
  | { readonly kind: 'unknown' };

export const checkWithdrawal = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly principal: VerifiedPrincipalContext;
    readonly actionId: unknown;
  },
): WithdrawalCheckResult => {
  const visible = readActionForPrincipal(context, input);
  if (visible.kind === 'unknown') return { kind: 'unknown' };
  const action = visible.action;
  const caller = actionCaller(input.principal).principal;
  if (action.principalKind !== caller.kind || action.principalId !== caller.id) {
    return { kind: 'unknown' };
  }
  const state = action.record.state;
  const withdrawable =
    state === 'awaiting_approval' ||
    (state === 'scheduled' && !submissionAttemptExists(context, input.access, action.record.id));
  return withdrawable ? { kind: 'allowed', action } : { kind: 'not_withdrawable', action };
};

const RESTART_HOLD_SET_EVENT = 'action.restart-hold.set';
const RESTART_HOLD_ABSENT: RestartHold = { held: false, version: 0 };

const restartHoldFromRow = (row: StoredRow) =>
  row.decode(
    'runtime',
    (row): RestartHold =>
      parseStored('restart_hold', 'singleton', RestartHoldSchema, {
        held: flag(row.held),
        version: row.version,
      }),
  );

export const readRestartHold = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess },
): RestartHold => {
  const row = singleRow(
    context,
    input.access.queryRows(context, `SELECT held, version FROM ${restartHoldTable}`),
    'restart_hold',
    'singleton',
  );
  return row === null ? RESTART_HOLD_ABSENT : restartHoldFromRow(row);
};

export type RestartHoldSetting = RestartHold & {
  readonly setByHumanId: string | null;
  readonly recordedAt: string | null;
};

const restartHoldSettingFromRow = (row: StoredRow) =>
  row.decode(
    'runtime',
    (row): RestartHoldSetting =>
      parseStored(
        'restart_hold',
        'singleton',
        RestartHoldSchema.extend({ setByHumanId: safeToken, recordedAt: timestamp }),
        {
          held: flag(row.held),
          version: row.version,
          setByHumanId: row.set_by_human_id,
          recordedAt: row.recorded_at,
        },
      ),
  );

export const readRestartHoldSetting = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess },
): RestartHoldSetting => {
  const row = singleRow(
    context,
    input.access.queryRows(
      context,
      `SELECT held, version, set_by_human_id, recorded_at FROM ${restartHoldTable}`,
    ),
    'restart_hold',
    'singleton',
  );
  return row === null
    ? { ...RESTART_HOLD_ABSENT, setByHumanId: null, recordedAt: null }
    : restartHoldSettingFromRow(row);
};

export type RestartHoldSetResult =
  | { readonly kind: 'set'; readonly hold: RestartHold }
  | { readonly kind: 'version_conflict'; readonly hold: RestartHold };

export interface SetRestartHoldInput {
  readonly access: ActionsPersistenceAccess;
  readonly held: boolean;
  readonly expectedVersion: number;
  readonly humanId: string;
  readonly recordedAt: string;
  readonly appendAudit: (context: TransactionContext, record: AuditRecordInput) => void;
}

export const setRestartHold = (
  context: TransactionContext,
  input: SetRestartHoldInput,
): RestartHoldSetResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  if (!safeToken.safeParse(input.humanId).success) {
    throw new TypeError('restart hold humanId must be a safe token');
  }
  const current = readRestartHold(context, { access: input.access });
  if (current.version !== input.expectedVersion) {
    return { kind: 'version_conflict', hold: current };
  }
  const hold: RestartHold = { held: input.held, version: current.version + 1 };
  input.access.execute(
    context,
    `INSERT INTO ${restartHoldTable} (singleton, held, version, set_by_human_id, recorded_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET held = excluded.held, version = excluded.version, set_by_human_id = excluded.set_by_human_id, recorded_at = excluded.recorded_at`,
    [hold.held ? 1 : 0, hold.version, input.humanId, recordedAt],
  );
  input.appendAudit(context, {
    id: `actions-restart-hold-${hold.version}`,
    recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: RESTART_HOLD_SET_EVENT,
    actorId: input.humanId,
    evidence: { held: hold.held, version: hold.version },
  });
  return { kind: 'set', hold };
};

const outcomeEvidenceColumns =
  'attempt_id, sequence, evidence_kind, evidence_json, evidence_digest, execution_posture, source_sequence, observed_at, recorded_at';

const evidenceDigestRecorded = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: AttemptId,
  evidenceDigest: string,
): boolean =>
  access.queryRows(
    context,
    `SELECT sequence FROM ${outcomeEvidenceTable} WHERE attempt_id = ? AND evidence_digest = ?`,
    [id, evidenceDigest],
  ).length > 0;

const nextEvidenceSequence = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: AttemptId,
): number =>
  access
    .queryRows(
      context,
      `SELECT COALESCE(MAX(sequence), 0) AS sequence FROM ${outcomeEvidenceTable} WHERE attempt_id = ?`,
      [id],
    )
    .only.column('count', 'sequence', nonnegativeInteger) + 1;

interface Observation {
  readonly attemptId: AttemptId;
  readonly fact: string;
  readonly observedAt: string;
}

interface ObservedRange {
  readonly earliest: string;
  readonly latest: string;
}

type ObservationDisposition = 'append' | 'later_repeat' | 'duplicate';

const observationOf = (attemptId: AttemptId, item: ProviderEvidence): Observation => ({
  attemptId,
  fact: providerEvidenceFactDigest(item),
  observedAt: item.observedAt,
});

const observedRanges = (
  observations: readonly Observation[],
): ReadonlyMap<string, ObservedRange> => {
  const ranges = new Map<string, ObservedRange>();
  for (const { fact, observedAt } of observations) {
    const known = ranges.get(fact);
    ranges.set(
      fact,
      known === undefined
        ? { earliest: observedAt, latest: observedAt }
        : {
            earliest:
              compareObservationInstants(observedAt, known.earliest) === -1
                ? observedAt
                : known.earliest,
            latest:
              compareObservationInstants(observedAt, known.latest) === 1
                ? observedAt
                : known.latest,
          },
    );
  }
  return ranges;
};

const latestOrder = (
  ranges: ReadonlyMap<string, ObservedRange>,
  pair: { readonly fact: string; readonly other: string },
): -1 | 0 | 1 | null => {
  const left = ranges.get(pair.fact);
  const right = ranges.get(pair.other);
  return left === undefined || right === undefined
    ? null
    : compareObservationInstants(left.latest, right.latest);
};

const sameLatestOrder = (
  withoutRepeats: ReadonlyMap<string, ObservedRange>,
  withRepeats: ReadonlyMap<string, ObservedRange>,
): boolean => {
  const facts = [...withRepeats.keys()];
  return facts.every((fact, index) =>
    facts
      .slice(index + 1)
      .every(
        (other) =>
          latestOrder(withoutRepeats, { fact, other }) ===
          latestOrder(withRepeats, { fact, other }),
      ),
  );
};

const observationDisposition = (input: {
  readonly recorded: readonly Observation[];
  readonly item: ProviderEvidence;
  readonly observation: Observation;
}): ObservationDisposition => {
  const { recorded, item, observation } = input;
  if (item.sourceSequence !== null) return 'append';
  const copies = observedRanges(
    recorded.filter(
      (candidate) =>
        candidate.attemptId === observation.attemptId && candidate.fact === observation.fact,
    ),
  ).get(observation.fact);
  if (copies === undefined) return 'append';
  if (compareObservationInstants(item.observedAt, copies.earliest) === -1) return 'append';
  return compareObservationInstants(item.observedAt, copies.latest) === 1
    ? 'later_repeat'
    : 'duplicate';
};

const observationsToAppend = (input: {
  readonly recorded: readonly Observation[];
  readonly incoming: readonly ProviderEvidence[];
  readonly attemptId: AttemptId;
}): ReadonlySet<ProviderEvidence> => {
  const classified = input.incoming.map((item) => {
    const observation = observationOf(input.attemptId, item);
    return {
      item,
      observation,
      disposition: observationDisposition({ recorded: input.recorded, item, observation }),
    };
  });
  const appended = classified.filter(({ disposition }) => disposition === 'append');
  const repeats = classified.filter(({ disposition }) => disposition === 'later_repeat');
  const withoutRepeats = [...input.recorded, ...appended.map(({ observation }) => observation)];
  const repeatsReorder = !sameLatestOrder(
    observedRanges(withoutRepeats),
    observedRanges([...withoutRepeats, ...repeats.map(({ observation }) => observation)]),
  );
  return new Set([...appended, ...(repeatsReorder ? repeats : [])].map(({ item }) => item));
};

export interface OutcomeEvidenceAppendResult {
  readonly appended: number;
  readonly duplicates: number;
}

export const appendOutcomeEvidence = (
  context: TransactionContext,
  input: {
    readonly access: ActionsPersistenceAccess;
    readonly attemptId: AttemptId;
    readonly evidence: readonly ProviderEvidence[];
    readonly recordedAt: string;
  },
): OutcomeEvidenceAppendResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  const rejected = (reason: OutcomeEvidenceRejected['reason']) =>
    new OutcomeEvidenceRejected({ attemptId: input.attemptId, reason });
  const attempt = readAttempt(context, input.access, input.attemptId);
  if (attempt === null) throw rejected('unknown_attempt');
  const evidence = input.evidence.map((item) => {
    const parsed = ProviderEvidenceSchema.safeParse(item);
    if (!parsed.success) throw rejected('invalid_evidence');
    if (parsed.data.executionPosture !== attempt.executionPosture) {
      throw rejected('posture_mismatch');
    }
    return parsed.data;
  });
  const kept = observationsToAppend({
    recorded: readEvidenceForAction(context, {
      access: input.access,
      actionId: attempt.actionId,
    }).map((recorded) => observationOf(recorded.attemptId, recorded.evidence)),
    incoming: evidence,
    attemptId: attempt.id,
  });
  let appended = 0;
  for (const item of evidence) {
    if (!kept.has(item)) continue;
    if (evidenceDigestRecorded(context, input.access, attempt.id, item.digest)) continue;
    input.access.execute(
      context,
      `INSERT INTO ${outcomeEvidenceTable} (${outcomeEvidenceColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        attempt.id,
        nextEvidenceSequence(context, input.access, attempt.id),
        item.kind,
        JSON.stringify(item.payload),
        item.digest,
        item.executionPosture,
        item.sourceSequence,
        item.observedAt,
        recordedAt,
      ],
    );
    appended += 1;
  }
  return { appended, duplicates: evidence.length - appended };
};

const attemptKindOrder = `CASE a.kind ${ACTION_ATTEMPT_KINDS.map(
  (kind, position) => `WHEN '${kind}' THEN ${position}`,
).join(' ')} END`;

const recordedEvidenceFromRow = (row: StoredRow) =>
  row.decode('evidence', (row): RecordedOutcomeEvidence => {
    const id = storedText(row.attempt_id);
    return parseStored('outcome_evidence', id, RecordedOutcomeEvidenceSchema, {
      attemptId: row.attempt_id,
      attemptKind: row.attempt_kind,
      attemptOrdinal: row.attempt_ordinal,
      sequence: row.sequence,
      evidence: {
        kind: row.evidence_kind,
        payload: jsonColumn(row.evidence_json, 'outcome_evidence', id),
        digest: row.evidence_digest,
        executionPosture: row.execution_posture,
        sourceSequence: row.source_sequence,
        observedAt: row.observed_at,
      },
      recordedAt: row.recorded_at,
    });
  });

export const readEvidenceForAction = (
  context: TransactionContext,
  input: { readonly access: ActionsPersistenceAccess; readonly actionId: ActionId },
): readonly RecordedOutcomeEvidence[] =>
  input.access
    .queryRows(
      context,
      `SELECT e.attempt_id, a.action_id, a.kind AS attempt_kind, a.ordinal AS attempt_ordinal, e.sequence, e.evidence_kind, e.evidence_json, e.evidence_digest, e.execution_posture, e.source_sequence, e.observed_at, e.recorded_at FROM ${outcomeEvidenceTable} e JOIN ${attemptsTable} a ON a.id = e.attempt_id WHERE a.action_id = ? ORDER BY ${attemptKindOrder}, a.ordinal, e.sequence`,
      [input.actionId],
    )
    .map((row) => recordedEvidenceFromRow(row));

const OUTCOME_TARGETS = {
  working: { state: 'executing', terminalCause: null },
  succeeded: { state: 'succeeded', terminalCause: null },
  partially_succeeded: { state: 'partially_succeeded', terminalCause: null },
  failed_before_acceptance: { state: 'failed', terminalCause: 'provider_rejected' },
  cancelled_before_fill: { state: 'cancelled', terminalCause: 'cancellation_requested' },
  uncertain: { state: 'reconciliation_required', terminalCause: null },
} as const satisfies {
  readonly [Status in OutcomeStatus]: {
    readonly state: ActionState;
    readonly terminalCause: ActionTerminalCause | null;
  };
};

const sameFinancialResult = (
  left: ActionFinancialResult | null,
  right: ActionFinancialResult | null,
): boolean =>
  left === null || right === null
    ? left === right
    : left.filledQuantity === right.filledQuantity &&
      left.unfilledQuantity === right.unfilledQuantity &&
      left.incurredFees === right.incurredFees;

const resolveOpenAttempts = (
  context: TransactionContext,
  access: ActionsPersistenceAccess,
  id: ActionId,
): void => {
  access.execute(
    context,
    `UPDATE ${attemptsTable} SET status = 'resolved' WHERE action_id = ? AND status = 'open'`,
    [id],
  );
};

export type ActionOutcomeResult =
  | { readonly kind: 'stale_generation' }
  | { readonly kind: 'unchanged'; readonly action: ActionRow }
  | { readonly kind: 'recorded'; readonly action: ActionRow; readonly previousState: ActionState };

export interface RecordActionOutcomeInput {
  readonly access: ActionsPersistenceAccess;
  readonly actionId: ActionId;
  readonly expectedVersion: number;
  readonly executionGeneration: number;
  readonly interpretation: OutcomeInterpretation;
  readonly recordedAt: string;
}

export const recordActionOutcome = (
  context: TransactionContext,
  input: RecordActionOutcomeInput,
): ActionOutcomeResult => {
  const recordedAt = requireRecordedAt(input.recordedAt);
  if (readCurrentGeneration(context, input.access) !== input.executionGeneration) {
    return { kind: 'stale_generation' };
  }
  const stored = readActionRow(context, input.access, input.actionId);
  if (stored === null) {
    throw new ActionVersionConflict({
      actionId: input.actionId,
      expectedVersion: input.expectedVersion,
      actualVersion: null,
    });
  }
  const target = OUTCOME_TARGETS[input.interpretation.status];
  const { financialResult, objectiveMet } = input.interpretation;
  if (
    stored.record.state === target.state &&
    sameFinancialResult(stored.record.financialResult, financialResult) &&
    stored.record.objectiveMet === objectiveMet
  ) {
    return { kind: 'unchanged', action: stored };
  }
  const action = transitionAction(context, {
    access: input.access,
    actionId: input.actionId,
    expectedVersion: input.expectedVersion,
    next: {
      state: target.state,
      terminalCause: target.terminalCause,
      pendingReason: null,
      financialResult,
      objectiveMet,
    },
    recordedAt,
  });
  if (isTerminalActionState(target.state)) {
    resolveOpenAttempts(context, input.access, input.actionId);
  }
  return { kind: 'recorded', action, previousState: stored.record.state };
};

export const uncertainInterpretation = (action: ActionRow): OutcomeInterpretation => ({
  status: 'uncertain',
  financialResult: action.record.financialResult,
  objectiveMet: action.record.objectiveMet,
  exposure: { kind: 'open' },
  cancellation: 'none',
  books: null,
  observations: null,
});

const grantedActionScopedAccess = new WeakSet<object>();
const grantedReadOnlyAccess = new WeakSet<object>();

const isGrantedActionScopedAccess = (access: object): access is ActionScopedAccess =>
  grantedActionScopedAccess.has(access);

const isGrantedReadOnlyAccess = (access: object): access is ReadOnlyAccess =>
  grantedReadOnlyAccess.has(access);

export const grantActionScopedAccess = (
  attempt: ActionAttempt,
  bindingId: string,
): ActionScopedAccess => {
  const access = Object.freeze({
    actionId: attempt.actionId,
    bindingId,
    correlationId: attempt.correlationId,
  });
  grantedActionScopedAccess.add(access);
  if (!isGrantedActionScopedAccess(access)) {
    throw new TypeError('action-scoped access was not recorded as granted');
  }
  return access;
};

export const grantReadOnlyAccess = (bindingId: string): ReadOnlyAccess => {
  const access = Object.freeze({ bindingId });
  grantedReadOnlyAccess.add(access);
  if (!isGrantedReadOnlyAccess(access)) {
    throw new TypeError('read-only access was not recorded as granted');
  }
  return access;
};

export const toActionRecordOutput = (action: ActionRow, attempts: readonly ActionAttempt[]) => {
  const record = action.record;
  return {
    id: record.id,
    version: record.version,
    planId: record.planId,
    planDigest: record.planDigest,
    state: record.state,
    terminalCause: record.terminalCause,
    pendingReason: record.pendingReason,
    coverage: {
      kind: record.coverage.kind,
      standingAuthorizationId:
        record.coverage.kind === 'standing_authorization'
          ? record.coverage.standingAuthorizationId
          : null,
    },
    approvalValidity: action.approvalValidity,
    financialResult: record.financialResult,
    objectiveMet: record.objectiveMet,
    blocker: action.blocker,
    attempts: attempts.map((attempt) => ({
      kind: attempt.kind,
      ordinal: attempt.ordinal,
      status: attempt.status,
      createdAt: attempt.createdAt,
    })),
  };
};

export type ActionRecordOutput = ReturnType<typeof toActionRecordOutput>;

export type ActionSnapshot =
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'visible';
      readonly action: ActionRow;
      readonly attempts: readonly ActionAttempt[];
    };

export type ActionListSnapshot =
  | { readonly kind: 'invalid-request' }
  | {
      readonly kind: 'listed';
      readonly actions: readonly ActionRow[];
      readonly attempts: ReadonlyMap<ActionId, readonly ActionAttempt[]>;
      readonly nextCursor: ActionListCursor | null;
    };

export const createActionsOwner = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: ActionsPersistenceAccess;
}) => {
  const readOnce = <A>(operation: (context: TransactionContext) => A) =>
    input.resource.read((context) => Effect.sync(() => operation(context)));
  const readSnapshot = (
    principal: unknown,
    actionIdValue: unknown,
  ): Effect.Effect<ActionSnapshot, StorageTransactionError> => {
    const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
    if (!parsedPrincipal.success) return Effect.succeed<ActionSnapshot>({ kind: 'unknown' });
    return readOnce((context) => {
      const visible = readActionForPrincipal(context, {
        access: input.access,
        principal: parsedPrincipal.data,
        actionId: actionIdValue,
      });
      if (visible.kind !== 'visible') return { kind: 'unknown' as const };
      const attempts =
        readActionAttempts(context, {
          access: input.access,
          actionIds: [visible.action.record.id],
        }).get(visible.action.record.id) ?? [];
      return { kind: 'visible' as const, action: visible.action, attempts };
    });
  };
  const listSnapshot = (
    principal: unknown,
    page: {
      readonly cursor: ActionListCursor | null;
      readonly limit?: number;
      readonly states?: readonly ActionState[];
    },
  ): Effect.Effect<ActionListSnapshot, StorageTransactionError> => {
    const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
    if (!parsedPrincipal.success) {
      return Effect.succeed<ActionListSnapshot>({ kind: 'invalid-request' });
    }
    return readOnce((context) => {
      const listed = listActionsForPrincipal(context, {
        access: input.access,
        principal: parsedPrincipal.data,
        cursor: page.cursor,
        ...(page.limit === undefined ? {} : { limit: page.limit }),
        ...(page.states === undefined ? {} : { states: page.states }),
      });
      if (listed.kind !== 'listed') return listed;
      return {
        kind: 'listed' as const,
        actions: listed.actions,
        attempts: readActionAttempts(context, {
          access: input.access,
          actionIds: listed.actions.map((action) => action.record.id),
        }),
        nextCursor: listed.nextCursor,
      };
    });
  };
  return {
    read: (
      principal: unknown,
      actionIdValue: unknown,
    ): Effect.Effect<ActionReadResult, StorageTransactionError> =>
      Effect.map(readSnapshot(principal, actionIdValue), (snapshot) =>
        snapshot.kind === 'visible'
          ? { kind: 'visible', action: snapshot.action }
          : { kind: 'unknown' },
      ),
    countAwaitingReconciliation: (principal: VerifiedPrincipalContext) =>
      readOnce((context) =>
        input.access
          .queryRows(
            context,
            `SELECT COUNT(*) AS count FROM ${recordsTable} WHERE ${visibleActionsClause} AND state IN (${sqlList(RECONCILING_ACTION_STATES)})`,
            visibleActionsParameters(actionCaller(principal)),
          )
          .only.column('count', 'count', nonnegativeInteger),
      ),
    readSnapshot,
    list: (
      principal: unknown,
      page: {
        readonly cursor: ActionListCursor | null;
        readonly limit?: number;
        readonly states?: readonly ActionState[];
      },
    ): Effect.Effect<ActionListPage, StorageTransactionError> =>
      Effect.map(listSnapshot(principal, page), (snapshot) =>
        snapshot.kind === 'listed'
          ? { kind: 'listed', actions: snapshot.actions, nextCursor: snapshot.nextCursor }
          : snapshot,
      ),
    listSnapshot,
    observeRecordVersion: (
      recordId: string,
    ): Effect.Effect<number, ActionsReadInputError | StorageTransactionError> =>
      input.resource.read((context) =>
        Effect.suspend(() => {
          const id = ActionRecordSchema.shape.id.safeParse(recordId);
          if (!id.success) return Effect.fail(new ActionsReadInputError({ field: 'actionId' }));
          const version = readActionVersion(context, { access: input.access, actionId: id.data });
          return version === null
            ? Effect.fail(new ActionsReadInputError({ field: 'actionId' }))
            : Effect.succeed(version);
        }),
      ),
    recover: (request: {
      readonly principal: unknown;
      readonly body: unknown;
    }): Effect.Effect<ActionRecoveryResult, StorageTransactionError> => {
      const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(request.principal);
      const parsedBody = ActionRecoveryInputSchema.safeParse(request.body);
      if (!parsedPrincipal.success || !parsedBody.success) {
        return Effect.succeed<ActionRecoveryResult>({ kind: 'unknown' });
      }
      const caller = actionCaller(parsedPrincipal.data);
      return readOnce((context) =>
        recoverActionByBinding(context, {
          access: input.access,
          principal: caller.principal,
          workspaceId: caller.workspaceId,
          operationId: parsedBody.data.operationId,
          idempotencyKey: parsedBody.data.idempotencyKey,
        }),
      );
    },
  };
};
