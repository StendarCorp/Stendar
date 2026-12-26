import {
  generatedIdCheck,
  safeTokenCheck,
  sqlList,
} from '@stendar/control/contracts/persistence-checks';
import {
  damaged,
  SECRET_EFFECT_KINDS,
  SECRET_EFFECT_STATES,
  type StoredRow,
  type StoredRows,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  CONNECTION_BLOCKING_REASONS,
  CONNECTION_CREDENTIAL_ALGORITHM,
  CONNECTION_KEY_NAME_MAXIMUM_CHARACTERS,
  CONNECTION_RAILS,
  CONNECTION_STATES,
  CONNECTION_WARNINGS,
  CONNECTIONS_ID_PREFIXES,
  ConnectionsStoredFactError,
  ENROLLMENT_CLAIM_STATES,
  ENROLLMENT_REQUEST_KINDS,
  ENROLLMENT_REQUEST_LABEL_MAXIMUM_CHARACTERS,
  ENROLLMENT_REQUEST_STATES,
  FULFILLMENT_FAILURES,
  OBSERVATION_FAILURES,
  OBSERVATION_HEALTH,
  PRINCIPAL_KINDS,
  SETTLEMENT_ASSETS,
  type ConnectionsIdempotencyTarget,
} from './index.js';

export const CONNECTIONS_FACT_IDS = {
  enrollmentRequests: 'connections.enrollment-requests',
  enrollmentClaims: 'connections.enrollment-claims',
  idempotencyBindings: 'connections.idempotency-bindings',
  records: 'connections.records',
  secretEffects: 'connections.secret-effects',
  observationStatus: 'connections.observation-status',
} as const;

type ConnectionsFactId = (typeof CONNECTIONS_FACT_IDS)[keyof typeof CONNECTIONS_FACT_IDS];

export interface ConnectionsPersistenceDefinition {
  readonly factId: ConnectionsFactId;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface ConnectionsPersistenceAccess {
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

export const CONNECTIONS_TABLES = {
  enrollmentRequests: 'stendar_connections_enrollment_requests',
  enrollmentClaims: 'stendar_connections_enrollment_claims',
  idempotencyBindings: 'stendar_connections_idempotency_bindings',
  records: 'stendar_connections_records',
  secretEffects: 'stendar_connections_secret_effects',
  observationStatus: 'stendar_connections_observation_status',
} as const;

export const singleRow = (
  context: TransactionContext,
  rows: StoredRows,
  fact: ConnectionsStoredFactError['fact'],
  id: string,
): StoredRow | null => {
  const row = rows.first;
  if (row === undefined) return null;
  if (rows.length !== 1) {
    throw damaged(context, 'connection', new ConnectionsStoredFactError({ fact, id }));
  }
  return row;
};

export const parseStored = <A>(
  fact: ConnectionsStoredFactError['fact'],
  id: unknown,
  schema: {
    readonly safeParse: (value: unknown) => { success: true; data: A } | { success: false };
  },
  value: unknown,
): A => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ConnectionsStoredFactError({ fact, id: typeof id === 'string' ? id : 'unknown' });
  }
  return parsed.data;
};

const nullable = (column: string, check: string): string => `(${column} IS NULL OR ${check})`;

const inList = (column: string, values: readonly string[]): string =>
  `(${column} IN (${sqlList(values)}))`;

const timestampCheck = (column: string): string => `(length(${column}) > 0)`;

const positiveIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;

const nonnegativeIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} >= 0)`;

const digestCheck = (column: string): string =>
  `(length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

const connectorIdCheck = (column: string): string =>
  `(length(${column}) BETWEEN 3 AND 64 AND ${column} NOT GLOB '*[^a-z0-9-]*' AND ${column} NOT GLOB '-*' AND ${column} NOT GLOB '*-' AND ${column} NOT GLOB '*--*')`;

const labelCheck = (column: string): string =>
  nullable(
    column,
    `length(${column}) BETWEEN 1 AND ${String(ENROLLMENT_REQUEST_LABEL_MAXIMUM_CHARACTERS)}`,
  );

const flagCheck = (column: string): string => `(${column} IN (0, 1))`;

const orderedDistinctSequences = (values: readonly string[]): readonly (readonly string[])[] => [
  [],
  ...values.flatMap((value, index) =>
    orderedDistinctSequences([...values.slice(0, index), ...values.slice(index + 1)]).map(
      (rest) => [value, ...rest],
    ),
  ),
];

const warningsJsonCheck = (column: string): string =>
  inList(
    column,
    orderedDistinctSequences(CONNECTION_WARNINGS).map((warnings) => JSON.stringify(warnings)),
  );

const blockedState = 'blocked' satisfies (typeof CONNECTION_STATES)[number];
const disconnectedState = 'disconnected' satisfies (typeof CONNECTION_STATES)[number];

const blockedReasonColumns = [
  `state TEXT NOT NULL CHECK ${inList('state', CONNECTION_STATES)}`,
  `blocked_reason TEXT CHECK ${nullable('blocked_reason', inList('blocked_reason', CONNECTION_BLOCKING_REASONS))}`,
];

const blockedReasonPresence = `CHECK ((state = '${blockedState}' AND blocked_reason IS NOT NULL) OR (state <> '${blockedState}' AND blocked_reason IS NULL))`;

const replacementKind =
  'credential_replacement' satisfies (typeof ENROLLMENT_REQUEST_KINDS)[number];
const newConnectionKind = 'new_connection' satisfies (typeof ENROLLMENT_REQUEST_KINDS)[number];
const pendingState = 'pending' satisfies (typeof ENROLLMENT_REQUEST_STATES)[number];
const fulfilledState = 'fulfilled' satisfies (typeof ENROLLMENT_REQUEST_STATES)[number];
const activeClaimState = 'active' satisfies (typeof ENROLLMENT_CLAIM_STATES)[number];

const idempotencyTargetPrefixes = [
  ['enrollment_request', CONNECTIONS_ID_PREFIXES.enrollmentRequest],
  ['claim', CONNECTIONS_ID_PREFIXES.enrollmentClaim],
  ['connection', CONNECTIONS_ID_PREFIXES.connection],
] as const satisfies readonly (readonly [ConnectionsIdempotencyTarget['kind'], string])[];
const idempotencyTargetKinds = idempotencyTargetPrefixes.map(([kind]) => kind);

const table = (
  factId: ConnectionsFactId,
  tableName: string,
  columns: readonly string[],
): ConnectionsPersistenceDefinition => ({
  factId,
  tableName,
  createStatement: `CREATE TABLE IF NOT EXISTS ${tableName} (${columns.join(', ')})`,
});

const uniqueIndex = (
  factId: ConnectionsFactId,
  indexName: string,
  target: string,
  condition: string,
): ConnectionsPersistenceDefinition => ({
  factId,
  tableName: indexName,
  createStatement: `CREATE UNIQUE INDEX IF NOT EXISTS ${indexName} ON ${target} WHERE ${condition}`,
});

export const CONNECTIONS_PERSISTENCE_DEFINITIONS: readonly ConnectionsPersistenceDefinition[] = [
  table(CONNECTIONS_FACT_IDS.enrollmentRequests, CONNECTIONS_TABLES.enrollmentRequests, [
    `request_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('request_id', CONNECTIONS_ID_PREFIXES.enrollmentRequest)}`,
    `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
    `kind TEXT NOT NULL CHECK ${inList('kind', ENROLLMENT_REQUEST_KINDS)}`,
    `connector_id TEXT NOT NULL CHECK ${connectorIdCheck('connector_id')}`,
    `rail TEXT NOT NULL CHECK ${inList('rail', CONNECTION_RAILS)}`,
    `label TEXT CHECK ${labelCheck('label')}`,
    `target_connection_id TEXT CHECK ${nullable('target_connection_id', generatedIdCheck('target_connection_id', CONNECTIONS_ID_PREFIXES.connection))}`,
    `requester_kind TEXT NOT NULL CHECK ${inList('requester_kind', PRINCIPAL_KINDS)}`,
    `requester_id TEXT NOT NULL CHECK ${safeTokenCheck('requester_id')}`,
    `state TEXT NOT NULL CHECK ${inList('state', ENROLLMENT_REQUEST_STATES)}`,
    `active_claim_id TEXT CHECK ${nullable('active_claim_id', generatedIdCheck('active_claim_id', CONNECTIONS_ID_PREFIXES.enrollmentClaim))}`,
    `last_failure_reason TEXT CHECK ${nullable('last_failure_reason', inList('last_failure_reason', FULFILLMENT_FAILURES))}`,
    `fulfilled_connection_id TEXT CHECK ${nullable('fulfilled_connection_id', generatedIdCheck('fulfilled_connection_id', CONNECTIONS_ID_PREFIXES.connection))}`,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    `expires_at TEXT NOT NULL CHECK ${timestampCheck('expires_at')}`,
    `expires_at_milliseconds INTEGER NOT NULL CHECK ${nonnegativeIntegerCheck('expires_at_milliseconds')}`,
    `updated_at TEXT NOT NULL CHECK ${timestampCheck('updated_at')}`,
    `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
    `CHECK ((kind = '${replacementKind}' AND target_connection_id IS NOT NULL) OR (kind = '${newConnectionKind}' AND target_connection_id IS NULL))`,
    `CHECK (active_claim_id IS NULL OR state = '${pendingState}')`,
    `CHECK ((state = '${fulfilledState}' AND fulfilled_connection_id IS NOT NULL) OR (state <> '${fulfilledState}' AND fulfilled_connection_id IS NULL))`,
  ]),
  table(CONNECTIONS_FACT_IDS.enrollmentClaims, CONNECTIONS_TABLES.enrollmentClaims, [
    `claim_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('claim_id', CONNECTIONS_ID_PREFIXES.enrollmentClaim)}`,
    `request_id TEXT NOT NULL CHECK ${generatedIdCheck('request_id', CONNECTIONS_ID_PREFIXES.enrollmentRequest)}`,
    `human_id TEXT NOT NULL CHECK ${safeTokenCheck('human_id')}`,
    `session_id TEXT NOT NULL CHECK ${safeTokenCheck('session_id')}`,
    `admission_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('admission_epoch')}`,
    `state TEXT NOT NULL CHECK ${inList('state', ENROLLMENT_CLAIM_STATES)}`,
    `claimed_at TEXT NOT NULL CHECK ${timestampCheck('claimed_at')}`,
    `expires_at_milliseconds INTEGER NOT NULL CHECK ${nonnegativeIntegerCheck('expires_at_milliseconds')}`,
    `ended_at TEXT CHECK ${nullable('ended_at', timestampCheck('ended_at'))}`,
    `CHECK ((state = '${activeClaimState}' AND ended_at IS NULL) OR (state <> '${activeClaimState}' AND ended_at IS NOT NULL))`,
  ]),
  uniqueIndex(
    CONNECTIONS_FACT_IDS.enrollmentClaims,
    'stendar_connections_enrollment_claims_one_active',
    `${CONNECTIONS_TABLES.enrollmentClaims} (request_id)`,
    `state = '${activeClaimState}'`,
  ),
  table(CONNECTIONS_FACT_IDS.idempotencyBindings, CONNECTIONS_TABLES.idempotencyBindings, [
    `principal_kind TEXT NOT NULL CHECK ${inList('principal_kind', PRINCIPAL_KINDS)}`,
    `principal_id TEXT NOT NULL CHECK ${safeTokenCheck('principal_id')}`,
    `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
    `operation_id TEXT NOT NULL CHECK ${safeTokenCheck('operation_id')}`,
    `operation_contract_digest TEXT NOT NULL CHECK ${digestCheck('operation_contract_digest')}`,
    `idempotency_key TEXT NOT NULL CHECK ${safeTokenCheck('idempotency_key')}`,
    `intent_digest TEXT NOT NULL CHECK ${digestCheck('intent_digest')}`,
    `target_kind TEXT NOT NULL CHECK ${inList('target_kind', idempotencyTargetKinds)}`,
    'target_id TEXT NOT NULL',
    `caller_request_id TEXT NOT NULL CHECK ${safeTokenCheck('caller_request_id')}`,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    'PRIMARY KEY (principal_kind, principal_id, workspace_id, operation_id, idempotency_key)',
    `CHECK (${idempotencyTargetPrefixes.map(([kind, prefix]) => `(target_kind = '${kind}' AND ${generatedIdCheck('target_id', prefix)})`).join(' OR ')})`,
  ]),
  table(CONNECTIONS_FACT_IDS.records, CONNECTIONS_TABLES.records, [
    `connection_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('connection_id', CONNECTIONS_ID_PREFIXES.connection)}`,
    `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
    `connector_id TEXT NOT NULL CHECK ${connectorIdCheck('connector_id')}`,
    `connector_revision INTEGER NOT NULL CHECK ${positiveIntegerCheck('connector_revision')}`,
    `rail TEXT NOT NULL CHECK ${inList('rail', CONNECTION_RAILS)}`,
    `label TEXT CHECK ${labelCheck('label')}`,
    `provider_account_ref TEXT NOT NULL CHECK ${safeTokenCheck('provider_account_ref')}`,
    `account_kind TEXT NOT NULL CHECK ${safeTokenCheck('account_kind')}`,
    `books_account_id TEXT NOT NULL CHECK ${safeTokenCheck('books_account_id')}`,
    `settlement_asset TEXT NOT NULL CHECK ${inList('settlement_asset', SETTLEMENT_ASSETS)}`,
    `credential_handle TEXT NOT NULL CHECK ${generatedIdCheck('credential_handle', CONNECTIONS_ID_PREFIXES.credentialHandle)}`,
    `credential_key_name TEXT NOT NULL CHECK (length(credential_key_name) BETWEEN 1 AND ${String(CONNECTION_KEY_NAME_MAXIMUM_CHARACTERS)})`,
    `credential_fingerprint TEXT NOT NULL CHECK ${digestCheck('credential_fingerprint')}`,
    `credential_algorithm TEXT NOT NULL CHECK (credential_algorithm = '${CONNECTION_CREDENTIAL_ALGORITHM}')`,
    `can_view INTEGER NOT NULL CHECK ${flagCheck('can_view')}`,
    `can_trade INTEGER NOT NULL CHECK ${flagCheck('can_trade')}`,
    `can_transfer INTEGER CHECK ${nullable('can_transfer', flagCheck('can_transfer'))}`,
    `permissions_observed_at TEXT NOT NULL CHECK ${timestampCheck('permissions_observed_at')}`,
    `warnings_json TEXT NOT NULL CHECK ${warningsJsonCheck('warnings_json')}`,
    `transfer_override INTEGER NOT NULL CHECK ${flagCheck('transfer_override')}`,
    ...blockedReasonColumns,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    `updated_at TEXT NOT NULL CHECK ${timestampCheck('updated_at')}`,
    `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
    blockedReasonPresence,
  ]),
  uniqueIndex(
    CONNECTIONS_FACT_IDS.records,
    'stendar_connections_records_one_live_binding',
    `${CONNECTIONS_TABLES.records} (connector_id, rail, provider_account_ref)`,
    `state <> '${disconnectedState}'`,
  ),
  table(CONNECTIONS_FACT_IDS.secretEffects, CONNECTIONS_TABLES.secretEffects, [
    `secret_effect_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('secret_effect_id', CONNECTIONS_ID_PREFIXES.secretEffect)}`,
    `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
    `kind TEXT NOT NULL CHECK ${inList('kind', SECRET_EFFECT_KINDS)}`,
    `state TEXT NOT NULL CHECK ${inList('state', SECRET_EFFECT_STATES)}`,
    `credential_handle TEXT NOT NULL CHECK ${generatedIdCheck('credential_handle', CONNECTIONS_ID_PREFIXES.credentialHandle)}`,
    `request_id TEXT CHECK ${nullable('request_id', generatedIdCheck('request_id', CONNECTIONS_ID_PREFIXES.enrollmentRequest))}`,
    `connection_id TEXT CHECK ${nullable('connection_id', generatedIdCheck('connection_id', CONNECTIONS_ID_PREFIXES.connection))}`,
    `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
    `updated_at TEXT NOT NULL CHECK ${timestampCheck('updated_at')}`,
    `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
  ]),
  table(CONNECTIONS_FACT_IDS.observationStatus, CONNECTIONS_TABLES.observationStatus, [
    `connection_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('connection_id', CONNECTIONS_ID_PREFIXES.connection)}`,
    `health TEXT NOT NULL CHECK ${inList('health', OBSERVATION_HEALTH)}`,
    `last_attempt_at TEXT CHECK ${nullable('last_attempt_at', timestampCheck('last_attempt_at'))}`,
    `last_success_at TEXT CHECK ${nullable('last_success_at', timestampCheck('last_success_at'))}`,
    `last_failure_at TEXT CHECK ${nullable('last_failure_at', timestampCheck('last_failure_at'))}`,
    `last_failure_reason TEXT CHECK ${nullable('last_failure_reason', inList('last_failure_reason', OBSERVATION_FAILURES))}`,
    `consecutive_failures INTEGER NOT NULL CHECK ${nonnegativeIntegerCheck('consecutive_failures')}`,
    `next_run_at_milliseconds INTEGER CHECK ${nullable('next_run_at_milliseconds', nonnegativeIntegerCheck('next_run_at_milliseconds'))}`,
    `refresh_requested_at_milliseconds INTEGER CHECK ${nullable('refresh_requested_at_milliseconds', nonnegativeIntegerCheck('refresh_requested_at_milliseconds'))}`,
    `updated_at TEXT NOT NULL CHECK ${timestampCheck('updated_at')}`,
  ]),
];
