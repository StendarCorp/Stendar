import {
  DecisionMaterialSchema,
  type DecisionMaterial,
} from '../../contracts/decision-material.js';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { z } from 'zod';
import { METHOD_CLASSES, SESSION_METHOD_CLASSES } from '../../contracts/domain-envelopes.js';
import {
  canonicalJsonBytes,
  canonicalJsonStringify,
  parseJsonAnySpelling,
} from '../../contracts/index.js';
import { signedCursors } from '../../contracts/signed-cursor.js';
import {
  canonicalTimestampCheck,
  generatedIdCheck,
  sqlList,
} from '../../contracts/persistence-checks.js';
import { readHumanAuthority } from '../../identity/assembly.js';
import { humanId, type HumanId } from '../../identity/index.js';
import {
  decisionChallengeMaterialCanonical,
  type HumanSessionService,
  type SessionProof,
} from '../../identity/sessions/assembly.js';
import {
  attemptRead,
  StorageTransactionError,
  StoredFactError,
  type StoredRow,
  type AttemptedRead,
  type ProductDatabaseResource,
  type StoredRows,
  type TransactionContext,
} from '../../resources/index.js';
import { readActiveRouteForSelector } from '../assembly.js';
import {
  MESSAGING_REFERENCE_CHANNEL_KINDS,
  MessagingChannelIdSchema,
  PairedPhoneNameSchema,
  MessagingReferenceIdSchema,
} from '../messaging/index.js';
import {
  decisionBeginRejection,
  decisionChallengeRejection,
  type DecisionBeginRejection,
  type DecisionChallengeRejection,
} from '../decisions/assembly.js';
import { interpretRouteSelector, type RouteFallback } from '../index.js';
import {
  decisionMaterialDigest,
  AGENT_APP_HOST_TEXT_LIMIT,
  AgentAppHostSchema,
  PROPOSAL_ASSIGNMENT_CAUSES,
  PROPOSAL_ASSIGNMENT_STATUSES,
  PROPOSAL_DECISION_DECIDE_OPERATION,
  PROPOSAL_DECISION_OUTCOMES,
  PROPOSAL_DECISION_PROOF_KINDS,
  ProposalAssignmentConflict,
  ProposalAssignmentSchema,
  ProposalAssignmentStale,
  type ApprovalClaims,
  type ProposalAssignment,
  type ProposalApproval,
  type ProposalAssignmentCause,
  type ProposalDecision,
  type ProposalDecisionProof,
  type ProposalRoute,
  type ProposalRouteResolution,
} from './index.js';

export const PROPOSAL_ASSIGNMENT_FACT_ID = 'authority.proposal-assignments' as const;

const assignmentsTable = 'stendar_authority_proposal_assignments';

const positiveIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;

const digestCheck = (column: string): string =>
  `(length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

const identifierCheck = (column: string): string => `(length(${column}) BETWEEN 1 AND 128)`;

const timestampCheck = (column: string): string =>
  `(length(${column}) = 24 AND ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')`;

export const PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS = [
  {
    factId: PROPOSAL_ASSIGNMENT_FACT_ID,
    tableName: assignmentsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${assignmentsTable} (${[
      `action_id TEXT NOT NULL CHECK ${generatedIdCheck('action_id', 'act')}`,
      `assignment_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('assignment_version')}`,
      `action_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('action_version')}`,
      `plan_digest TEXT NOT NULL CHECK ${digestCheck('plan_digest')}`,
      `material_digest TEXT NOT NULL CHECK ${digestCheck('material_digest')}`,
      'material_json TEXT NOT NULL CHECK (json_valid(material_json))',
      `decision_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('decision_epoch')}`,
      'selector_key TEXT NOT NULL CHECK (length(selector_key) > 0)',
      `route_revision INTEGER NOT NULL CHECK ${positiveIntegerCheck('route_revision')}`,
      `assigned_human_id TEXT NOT NULL CHECK ${identifierCheck('assigned_human_id')}`,
      `human_authority_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('human_authority_epoch')}`,
      `fallback_human_id TEXT CHECK (fallback_human_id IS NULL OR ${identifierCheck('fallback_human_id')})`,
      "fallback_delay_ms INTEGER CHECK (fallback_delay_ms IS NULL OR (typeof(fallback_delay_ms) = 'integer' AND fallback_delay_ms >= 0))",
      `cause TEXT NOT NULL CHECK (cause IN (${sqlList(PROPOSAL_ASSIGNMENT_CAUSES)}))`,
      `status TEXT NOT NULL CHECK (status IN (${sqlList(PROPOSAL_ASSIGNMENT_STATUSES)}))`,
      `runtime_instance_id TEXT NOT NULL CHECK ${identifierCheck('runtime_instance_id')}`,
      `assigned_at TEXT NOT NULL CHECK ${timestampCheck('assigned_at')}`,
      `resolved_at TEXT CHECK (resolved_at IS NULL OR ${timestampCheck('resolved_at')})`,
      'PRIMARY KEY (action_id, assignment_version)',
      'CHECK (decision_epoch = assignment_version)',
      'CHECK ((fallback_human_id IS NULL AND fallback_delay_ms IS NULL) OR (fallback_human_id IS NOT NULL AND fallback_delay_ms IS NOT NULL))',
      "CHECK ((status = 'active' AND resolved_at IS NULL) OR (status <> 'active' AND resolved_at IS NOT NULL))",
    ].join(', ')})`,
  },
  {
    factId: PROPOSAL_ASSIGNMENT_FACT_ID,
    tableName: `${assignmentsTable}_active`,
    createStatement: `CREATE UNIQUE INDEX IF NOT EXISTS ${assignmentsTable}_active ON ${assignmentsTable} (action_id) WHERE status = 'active'`,
  },
] as const;

export const PROPOSAL_DECISION_FACT_ID = 'authority.proposal-decisions' as const;

const decisionsTable = 'stendar_authority_proposal_decisions';

export const PROPOSAL_DECISION_PERSISTENCE_DEFINITIONS = [
  {
    factId: PROPOSAL_DECISION_FACT_ID,
    tableName: decisionsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${decisionsTable} (${[
      `action_id TEXT PRIMARY KEY NOT NULL CHECK ${generatedIdCheck('action_id', 'act')}`,
      `outcome TEXT NOT NULL CHECK (outcome IN (${sqlList(PROPOSAL_DECISION_OUTCOMES)}))`,
      `action_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('action_version')}`,
      `plan_digest TEXT NOT NULL CHECK ${digestCheck('plan_digest')}`,
      `material_digest TEXT NOT NULL CHECK ${digestCheck('material_digest')}`,
      `assignment_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('assignment_version')}`,
      `decision_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('decision_epoch')}`,
      `human_id TEXT NOT NULL CHECK ${identifierCheck('human_id')}`,
      `proof_kind TEXT NOT NULL CHECK (proof_kind IN (${sqlList(PROPOSAL_DECISION_PROOF_KINDS)}))`,
      `session_id TEXT CHECK (session_id IS NULL OR ${generatedIdCheck('session_id', 'hse')})`,
      `messaging_channel_id TEXT CHECK (messaging_channel_id IS NULL OR ${generatedIdCheck('messaging_channel_id', 'mch')})`,
      `channel_kind TEXT CHECK (channel_kind IS NULL OR channel_kind IN (${sqlList(MESSAGING_REFERENCE_CHANNEL_KINDS)}))`,
      `reference_id TEXT CHECK (reference_id IS NULL OR ${generatedIdCheck('reference_id', 'mrf')})`,
      'phone_name TEXT CHECK (phone_name IS NULL OR length(phone_name) BETWEEN 1 AND 64)',
      'passkey_credential_id TEXT CHECK (passkey_credential_id IS NULL OR length(passkey_credential_id) BETWEEN 2 AND 1366)',
      `method_class TEXT NOT NULL CHECK (method_class IN (${sqlList(METHOD_CLASSES)}))`,
      `pinned_policy_revision INTEGER CHECK (pinned_policy_revision IS NULL OR ${positiveIntegerCheck('pinned_policy_revision')})`,
      `approval_valid_until TEXT CHECK (approval_valid_until IS NULL OR ${timestampCheck('approval_valid_until')})`,
      "approval_no_expiry INTEGER NOT NULL CHECK (typeof(approval_no_expiry) = 'integer' AND approval_no_expiry IN (0, 1))",
      `recorded_at TEXT NOT NULL CHECK ${timestampCheck('recorded_at')}`,
      `CHECK ((proof_kind = 'session' AND session_id IS NOT NULL AND messaging_channel_id IS NULL AND channel_kind IS NULL AND reference_id IS NULL AND phone_name IS NULL AND passkey_credential_id IS NULL AND method_class IN (${sqlList(SESSION_METHOD_CLASSES)})) OR (proof_kind = 'messaging' AND session_id IS NULL AND messaging_channel_id IS NOT NULL AND channel_kind IS NOT NULL AND reference_id IS NOT NULL AND phone_name IS NULL AND passkey_credential_id IS NULL AND method_class = 'messaging-activation') OR (proof_kind = 'paired_device' AND session_id IS NULL AND messaging_channel_id IS NOT NULL AND channel_kind IS NULL AND reference_id IS NULL AND phone_name IS NOT NULL AND (passkey_credential_id IS NOT NULL OR outcome = 'rejected') AND method_class = 'paired-device'))`,
      "CHECK ((outcome = 'approved_once' AND ((approval_valid_until IS NOT NULL) + (approval_no_expiry = 1)) = 1) OR (outcome <> 'approved_once' AND approval_valid_until IS NULL AND pinned_policy_revision IS NULL AND approval_no_expiry = 0))",
    ].join(', ')})`,
  },
] as const;

export const PROPOSAL_CARD_DECISION_FACT_ID = 'authority.proposal-card-decisions' as const;

const cardDecisionsTable = 'stendar_authority_proposal_card_decisions';

const hostTextCheck = (column: string): string =>
  `(length(${column}) BETWEEN 1 AND ${String(AGENT_APP_HOST_TEXT_LIMIT)})`;

export const PROPOSAL_CARD_DECISION_PERSISTENCE_DEFINITIONS = [
  {
    factId: PROPOSAL_CARD_DECISION_FACT_ID,
    tableName: cardDecisionsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${cardDecisionsTable} (${[
      `action_id TEXT PRIMARY KEY NOT NULL CHECK ${generatedIdCheck('action_id', 'act')}`,
      "outcome TEXT NOT NULL CHECK (outcome IN ('approved_once', 'rejected'))",
      `action_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('action_version')}`,
      `plan_digest TEXT NOT NULL CHECK ${digestCheck('plan_digest')}`,
      `material_digest TEXT NOT NULL CHECK ${digestCheck('material_digest')}`,
      `assignment_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('assignment_version')}`,
      `decision_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('decision_epoch')}`,
      `human_id TEXT NOT NULL CHECK ${identifierCheck('human_id')}`,
      `credential_id TEXT NOT NULL CHECK ${identifierCheck('credential_id')}`,
      `host_name TEXT NOT NULL CHECK ${hostTextCheck('host_name')}`,
      `host_version TEXT NOT NULL CHECK ${hostTextCheck('host_version')}`,
      `approval_valid_until TEXT CHECK (approval_valid_until IS NULL OR ${timestampCheck('approval_valid_until')})`,
      "approval_no_expiry INTEGER NOT NULL CHECK (typeof(approval_no_expiry) = 'integer' AND approval_no_expiry IN (0, 1))",
      `recorded_at TEXT NOT NULL CHECK ${timestampCheck('recorded_at')}`,
      "CHECK ((outcome = 'approved_once' AND ((approval_valid_until IS NOT NULL) + (approval_no_expiry = 1)) = 1) OR (outcome = 'rejected' AND approval_valid_until IS NULL AND approval_no_expiry = 0))",
    ].join(', ')})`,
  },
] as const;

export const PROPOSAL_DECISION_TABLE_DEFINITIONS = [
  ...PROPOSAL_DECISION_PERSISTENCE_DEFINITIONS,
  ...PROPOSAL_CARD_DECISION_PERSISTENCE_DEFINITIONS,
] as const;

const realInstantTriggers = <FactId extends string>(
  factId: FactId,
  table: string,
  columns: readonly string[],
) => {
  const written = (column: string): string =>
    `(NEW.${column} IS NOT NULL AND NOT ${canonicalTimestampCheck(`NEW.${column}`)})`;
  const changed = (column: string): string =>
    `(NEW.${column} IS NOT OLD.${column} AND ${written(column)})`;
  const trigger = (event: 'insert' | 'update', refused: (column: string) => string) => {
    const tableName = `${table}_real_instants_${event}`;
    return {
      factId,
      tableName,
      createStatement: `CREATE TRIGGER IF NOT EXISTS ${tableName} BEFORE ${event.toUpperCase()} ON ${table} WHEN ${columns.map(refused).join(' OR ')} BEGIN SELECT RAISE(ABORT, 'a proposal timestamp is a real UTC instant'); END`,
    };
  };
  return [trigger('insert', written), trigger('update', changed)];
};

export const PROPOSAL_REAL_INSTANT_PERSISTENCE_DEFINITIONS = [
  ...realInstantTriggers(PROPOSAL_ASSIGNMENT_FACT_ID, assignmentsTable, [
    'assigned_at',
    'resolved_at',
  ]),
  ...realInstantTriggers(PROPOSAL_DECISION_FACT_ID, decisionsTable, [
    'approval_valid_until',
    'recorded_at',
  ]),
  ...realInstantTriggers(PROPOSAL_CARD_DECISION_FACT_ID, cardDecisionsTable, [
    'approval_valid_until',
    'recorded_at',
  ]),
];

export interface ProposalPersistenceAccess {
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

export type ProposalAssignmentRecord = ProposalAssignment & {
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly terms: AttemptedRead<DecisionMaterial>;
  readonly humanAuthorityEpoch: number;
  readonly fallback: RouteFallback;
  readonly runtimeInstanceId: string;
  readonly resolvedAt: string | null;
};

const recordColumns =
  'action_id, assignment_version, action_version, plan_digest, material_digest, material_json, decision_epoch, selector_key, route_revision, assigned_human_id, human_authority_epoch, fallback_human_id, fallback_delay_ms, cause, status, runtime_instance_id, assigned_at, resolved_at';

const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const StoredAssignmentSchema = z.object({
  action_id: z.string(),
  assignment_version: z.number(),
  action_version: z.number(),
  plan_digest: z.string().regex(/^[0-9a-f]{64}$/u),
  material_digest: z.string().regex(/^[0-9a-f]{64}$/u),
  decision_epoch: z.number(),
  selector_key: z.string(),
  route_revision: z.number(),
  assigned_human_id: z.string(),
  human_authority_epoch: positiveInteger,
  fallback_human_id: ProposalAssignmentSchema.shape.assignedHumanId.nullable(),
  fallback_delay_ms: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  cause: z.string(),
  status: z.string(),
  runtime_instance_id: z.string().min(1).max(128),
  assigned_at: z.string(),
  resolved_at: z.iso.datetime({ precision: 3 }).nullable(),
});

const invalidAssignment = () => new StoredFactError({ message: 'invalid proposal assignment' });

const parseFallback = (
  fallbackHumanId: string | null,
  fallbackDelayMilliseconds: number | null,
): RouteFallback => {
  if (fallbackHumanId === null && fallbackDelayMilliseconds === null) return { kind: 'none' };
  if (fallbackHumanId === null || fallbackDelayMilliseconds === null) throw invalidAssignment();
  return {
    kind: 'human',
    humanId: humanId(fallbackHumanId),
    delayMilliseconds: fallbackDelayMilliseconds,
  };
};

const termsFromRow = (row: StoredRow) =>
  row.decode('terms', (row): DecisionMaterial => {
    const terms = DecisionMaterialSchema.parse(
      parseJsonAnySpelling(z.string().parse(row.material_json)),
    );
    if (decisionMaterialDigest(terms) !== row.material_digest) throw invalidAssignment();
    return terms;
  });

const assignmentFromRow = (row: StoredRow) =>
  row.decode('proposal', (columns, row): ProposalAssignmentRecord => {
    const stored = StoredAssignmentSchema.safeParse(columns);
    if (!stored.success) throw invalidAssignment();
    const assignment = ProposalAssignmentSchema.safeParse({
      actionId: stored.data.action_id,
      assignmentVersion: stored.data.assignment_version,
      actionVersion: stored.data.action_version,
      decisionEpoch: stored.data.decision_epoch,
      selectorKey: stored.data.selector_key,
      routeRevision: stored.data.route_revision,
      assignedHumanId: stored.data.assigned_human_id,
      cause: stored.data.cause,
      status: stored.data.status,
      assignedAt: stored.data.assigned_at,
    });
    if (!assignment.success) throw invalidAssignment();
    return {
      ...assignment.data,
      planDigest: stored.data.plan_digest,
      materialDigest: stored.data.material_digest,
      terms: attemptRead(() => termsFromRow(row)),
      humanAuthorityEpoch: stored.data.human_authority_epoch,
      fallback: parseFallback(stored.data.fallback_human_id, stored.data.fallback_delay_ms),
      runtimeInstanceId: stored.data.runtime_instance_id,
      resolvedAt: stored.data.resolved_at,
    };
  });

export const shownTitle = ({ terms }: Pick<ProposalAssignmentRecord, 'terms'>): string =>
  terms.kind === 'read' ? terms.fact.title : 'Proposal';

const visibleAssignment = (record: ProposalAssignmentRecord): ProposalAssignment => ({
  actionId: record.actionId,
  assignmentVersion: record.assignmentVersion,
  actionVersion: record.actionVersion,
  decisionEpoch: record.decisionEpoch,
  selectorKey: record.selectorKey,
  routeRevision: record.routeRevision,
  assignedHumanId: record.assignedHumanId,
  cause: record.cause,
  status: record.status,
  assignedAt: record.assignedAt,
});

const countOfRow = (row: StoredRow) => row.column('count', 'count', z.number().int().nonnegative());

const changedRows = (context: TransactionContext, access: ProposalPersistenceAccess): number =>
  countOfRow(access.queryRows(context, 'SELECT changes() AS count').only);

const globalSelectorKey = (): string => {
  const selector = interpretRouteSelector({ kind: 'global' });
  if (selector.kind !== 'supported') throw new TypeError('invalid global route selector');
  return selector.selectorKey;
};

const considerProposalRoute = (
  context: TransactionContext,
  access: ProposalPersistenceAccess,
  selectorKey: string,
): ProposalRouteResolution => {
  const route = readActiveRouteForSelector(context, access, selectorKey);
  if (route === null) return { kind: 'unavailable' };
  const authority = readHumanAuthority(context, access, route.primaryHumanId);
  if (authority.state !== 'active') return { kind: 'unavailable' };
  return {
    kind: 'match',
    route: {
      selectorKey: route.selectorKey,
      revision: route.revision,
      humanId: route.primaryHumanId,
      epoch: authority.epoch,
      fallback: route.fallback,
    },
  };
};

export const resolveProposalRoute = (
  context: TransactionContext,
  input: { readonly access: ProposalPersistenceAccess; readonly claims: ApprovalClaims },
): ProposalRouteResolution => {
  const selectorKey = globalSelectorKey();
  const resolutions = input.claims.map(() =>
    considerProposalRoute(context, input.access, selectorKey),
  );
  const matched = resolutions.filter((resolution) => resolution.kind === 'match');
  const first = matched[0];
  return first !== undefined && matched.length === resolutions.length
    ? first
    : { kind: 'unavailable' };
};

const readAssignmentVersion = (
  context: TransactionContext,
  access: ProposalPersistenceAccess,
  actionId: string,
  assignmentVersion: number,
): ProposalAssignmentRecord =>
  assignmentFromRow(
    access.queryRows(
      context,
      `SELECT ${recordColumns} FROM ${assignmentsTable} WHERE action_id = ? AND assignment_version = ?`,
      [actionId, assignmentVersion],
    ).only,
  );

export const readActiveProposalAssignment = (
  context: TransactionContext,
  input: { readonly access: ProposalPersistenceAccess; readonly actionId: string },
): ProposalAssignmentRecord | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${recordColumns} FROM ${assignmentsTable} WHERE action_id = ? AND status = 'active'`,
    [input.actionId],
  ).first;
  return row === undefined ? null : assignmentFromRow(row);
};

export const readLatestProposalAssignment = (
  context: TransactionContext,
  input: { readonly access: ProposalPersistenceAccess; readonly actionId: string },
): ProposalAssignmentRecord | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${recordColumns} FROM ${assignmentsTable} WHERE action_id = ? ORDER BY assignment_version DESC LIMIT 1`,
    [input.actionId],
  ).first;
  return row === undefined ? null : assignmentFromRow(row);
};

const nextAssignmentVersion = (
  context: TransactionContext,
  access: ProposalPersistenceAccess,
  actionId: string,
): number =>
  countOfRow(
    access.queryRows(
      context,
      `SELECT COALESCE(MAX(assignment_version), 0) AS count FROM ${assignmentsTable} WHERE action_id = ?`,
      [actionId],
    ).only,
  ) + 1;

const ProposalMaterialSchema = z.json();

export const insertProposalAssignment = (
  context: TransactionContext,
  input: {
    readonly access: ProposalPersistenceAccess;
    readonly actionId: string;
    readonly actionVersion: number;
    readonly planDigest: string;
    readonly material: unknown;
    readonly materialDigest: string;
    readonly route: ProposalRoute;
    readonly cause: ProposalAssignmentCause;
    readonly runtimeInstanceId: string;
    readonly recordedAt: string;
  },
): ProposalAssignment => {
  if (readActiveProposalAssignment(context, input) !== null) {
    throw new ProposalAssignmentConflict({ actionId: input.actionId });
  }
  const assignmentVersion = nextAssignmentVersion(context, input.access, input.actionId);
  input.access.execute(
    context,
    `INSERT INTO ${assignmentsTable} (${recordColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
    [
      input.actionId,
      assignmentVersion,
      input.actionVersion,
      input.planDigest,
      input.materialDigest,
      canonicalJsonStringify(ProposalMaterialSchema.parse(input.material)),
      assignmentVersion,
      input.route.selectorKey,
      input.route.revision,
      input.route.humanId,
      input.route.epoch,
      input.route.fallback.kind === 'human' ? input.route.fallback.humanId : null,
      input.route.fallback.kind === 'human' ? input.route.fallback.delayMilliseconds : null,
      input.cause,
      input.runtimeInstanceId,
      input.recordedAt,
    ],
  );
  return visibleAssignment(
    readAssignmentVersion(context, input.access, input.actionId, assignmentVersion),
  );
};

export const invalidateProposalAssignments = (
  context: TransactionContext,
  input: {
    readonly access: ProposalPersistenceAccess;
    readonly actionId: string;
    readonly recordedAt: string;
  },
): number => {
  input.access.execute(
    context,
    `UPDATE ${assignmentsTable} SET status = 'invalidated', resolved_at = ? WHERE action_id = ? AND status = 'active'`,
    [input.recordedAt, input.actionId],
  );
  return changedRows(context, input.access);
};

export const consumeProposalAssignment = (
  context: TransactionContext,
  input: {
    readonly access: ProposalPersistenceAccess;
    readonly actionId: string;
    readonly assignmentVersion: number;
    readonly recordedAt: string;
  },
): void => {
  input.access.execute(
    context,
    `UPDATE ${assignmentsTable} SET status = 'consumed', resolved_at = ? WHERE action_id = ? AND assignment_version = ? AND status = 'active'`,
    [input.recordedAt, input.actionId, input.assignmentVersion],
  );
  if (changedRows(context, input.access) !== 1) {
    throw new ProposalAssignmentStale({
      actionId: input.actionId,
      assignmentVersion: input.assignmentVersion,
    });
  }
};

export const proposalAssignmentEverExisted = (
  context: TransactionContext,
  input: { readonly access: ProposalPersistenceAccess; readonly actionId: string },
): boolean =>
  input.access.queryRows(
    context,
    `SELECT action_id FROM ${assignmentsTable} WHERE action_id = ? LIMIT 1`,
    [input.actionId],
  ).length === 1;

const decisionColumns =
  'action_id, outcome, action_version, plan_digest, material_digest, assignment_version, decision_epoch, human_id, proof_kind, session_id, messaging_channel_id, channel_kind, reference_id, phone_name, passkey_credential_id, method_class, pinned_policy_revision, approval_valid_until, approval_no_expiry, recorded_at';

const StoredProofSchema = z.discriminatedUnion('proof_kind', [
  z.object({
    proof_kind: z.literal('session'),
    session_id: z.string().regex(/^hse_[0-9a-f]{32}$/u),
    messaging_channel_id: z.null(),
    channel_kind: z.null(),
    reference_id: z.null(),
    phone_name: z.null(),
    passkey_credential_id: z.null(),
    method_class: z.enum(SESSION_METHOD_CLASSES),
  }),
  z.object({
    proof_kind: z.literal('messaging'),
    session_id: z.null(),
    messaging_channel_id: MessagingChannelIdSchema,
    channel_kind: z.enum(MESSAGING_REFERENCE_CHANNEL_KINDS),
    reference_id: MessagingReferenceIdSchema,
    phone_name: z.null(),
    passkey_credential_id: z.null(),
    method_class: z.literal('messaging-activation'),
  }),
  z.object({
    proof_kind: z.literal('paired_device'),
    session_id: z.null(),
    messaging_channel_id: MessagingChannelIdSchema,
    channel_kind: z.null(),
    reference_id: z.null(),
    phone_name: PairedPhoneNameSchema,
    passkey_credential_id: z.string().min(2).max(1_366).nullable(),
    method_class: z.literal('paired-device'),
  }),
]);

const storedProof = (stored: z.infer<typeof StoredProofSchema>): ProposalDecisionProof => {
  switch (stored.proof_kind) {
    case 'session':
      return { kind: 'session', sessionId: stored.session_id, methodClass: stored.method_class };
    case 'messaging':
      return {
        kind: 'messaging',
        messagingChannelId: stored.messaging_channel_id,
        channelKind: stored.channel_kind,
        referenceId: stored.reference_id,
        methodClass: stored.method_class,
      };
    case 'paired_device':
      return {
        kind: 'paired_device',
        messagingChannelId: stored.messaging_channel_id,
        phoneName: stored.phone_name,
        passkeyCredentialId: stored.passkey_credential_id,
        methodClass: stored.method_class,
      };
  }
};

const StoredDecisionSchema = z
  .object({
    action_id: z.string().regex(/^act_[0-9a-f]{32}$/u),
    action_version: positiveInteger,
    plan_digest: z.string().regex(/^[0-9a-f]{64}$/u),
    material_digest: z.string().regex(/^[0-9a-f]{64}$/u),
    assignment_version: positiveInteger,
    decision_epoch: positiveInteger,
    human_id: ProposalAssignmentSchema.shape.assignedHumanId,
    recorded_at: z.iso.datetime({ precision: 3 }),
  })
  .and(StoredProofSchema)
  .and(
    z.discriminatedUnion('outcome', [
      z.object({
        outcome: z.literal('approved_once'),
        pinned_policy_revision: positiveInteger.nullable(),
        approval_valid_until: z.iso.datetime({ precision: 3 }).nullable(),
        approval_no_expiry: z.union([z.literal(0), z.literal(1)]),
      }),
      z.object({
        outcome: z.enum(['changes_requested', 'rejected']),
        pinned_policy_revision: z.null(),
        approval_valid_until: z.null(),
        approval_no_expiry: z.literal(0),
      }),
    ]),
  );

const parseDecision = (row: StoredRow) =>
  row.decode('decision', (row): ProposalDecision => {
    const stored = StoredDecisionSchema.safeParse(row);
    if (!stored.success) throw new StoredFactError({ message: 'invalid proposal decision' });
    const common = {
      actionId: stored.data.action_id,
      actionVersion: stored.data.action_version,
      planDigest: stored.data.plan_digest,
      materialDigest: stored.data.material_digest,
      assignmentVersion: stored.data.assignment_version,
      decisionEpoch: stored.data.decision_epoch,
      humanId: humanId(stored.data.human_id),
      proof: storedProof(stored.data),
      recordedAt: stored.data.recorded_at,
    };
    if (stored.data.outcome !== 'approved_once') {
      return { ...common, outcome: stored.data.outcome };
    }
    const approved = {
      ...common,
      outcome: 'approved_once' as const,
      pinnedPolicyRevision: stored.data.pinned_policy_revision,
    };
    const validUntil = stored.data.approval_valid_until;
    if (validUntil === null && stored.data.approval_no_expiry === 1) {
      return { ...approved, approvalValidUntil: null, approvalNoExpiry: true };
    }
    if (validUntil !== null && stored.data.approval_no_expiry === 0) {
      return { ...approved, approvalValidUntil: validUntil, approvalNoExpiry: false };
    }
    throw new StoredFactError({ message: 'invalid proposal decision' });
  });

const cardDecisionColumns =
  'action_id, outcome, action_version, plan_digest, material_digest, assignment_version, decision_epoch, human_id, credential_id, host_name, host_version, approval_valid_until, approval_no_expiry, recorded_at';

const StoredCardDecisionSchema = z
  .object({
    action_id: z.string().regex(/^act_[0-9a-f]{32}$/u),
    action_version: positiveInteger,
    plan_digest: z.string().regex(/^[0-9a-f]{64}$/u),
    material_digest: z.string().regex(/^[0-9a-f]{64}$/u),
    assignment_version: positiveInteger,
    decision_epoch: positiveInteger,
    human_id: ProposalAssignmentSchema.shape.assignedHumanId,
    credential_id: z.string().min(1).max(128),
    host_name: AgentAppHostSchema.shape.name,
    host_version: AgentAppHostSchema.shape.version,
    recorded_at: z.iso.datetime({ precision: 3 }),
  })
  .and(
    z.discriminatedUnion('outcome', [
      z.object({
        outcome: z.literal('approved_once'),
        approval_valid_until: z.iso.datetime({ precision: 3 }).nullable(),
        approval_no_expiry: z.union([z.literal(0), z.literal(1)]),
      }),
      z.object({
        outcome: z.literal('rejected'),
        approval_valid_until: z.null(),
        approval_no_expiry: z.literal(0),
      }),
    ]),
  );

const parseCardDecision = (row: StoredRow) =>
  row.decode('decision', (row): ProposalDecision => {
    const stored = StoredCardDecisionSchema.safeParse(row);
    if (!stored.success) throw new StoredFactError({ message: 'invalid proposal card decision' });
    const common = {
      actionId: stored.data.action_id,
      actionVersion: stored.data.action_version,
      planDigest: stored.data.plan_digest,
      materialDigest: stored.data.material_digest,
      assignmentVersion: stored.data.assignment_version,
      decisionEpoch: stored.data.decision_epoch,
      humanId: humanId(stored.data.human_id),
      proof: {
        kind: 'agent_app_card' as const,
        credentialId: stored.data.credential_id,
        host: { name: stored.data.host_name, version: stored.data.host_version },
        methodClass: 'agent-app-card' as const,
      },
      recordedAt: stored.data.recorded_at,
    };
    if (stored.data.outcome === 'rejected') return { ...common, outcome: 'rejected' };
    const approved = { ...common, outcome: 'approved_once' as const, pinnedPolicyRevision: null };
    const validUntil = stored.data.approval_valid_until;
    if (validUntil === null && stored.data.approval_no_expiry === 1) {
      return { ...approved, approvalValidUntil: null, approvalNoExpiry: true };
    }
    if (validUntil !== null && stored.data.approval_no_expiry === 0) {
      return { ...approved, approvalValidUntil: validUntil, approvalNoExpiry: false };
    }
    throw new StoredFactError({ message: 'invalid proposal card decision' });
  });

const recordCardDecision = (
  context: TransactionContext,
  access: ProposalPersistenceAccess,
  decision: ProposalDecision & {
    readonly proof: Extract<ProposalDecisionProof, { readonly kind: 'agent_app_card' }>;
  },
): void => {
  if (decision.outcome === 'changes_requested') {
    throw new TypeError('an approval card approves or rejects');
  }
  if (decision.outcome === 'approved_once' && decision.pinnedPolicyRevision !== null) {
    throw new TypeError('an approval card does not pin a policy revision');
  }
  const approval =
    decision.outcome === 'approved_once'
      ? { validUntil: decision.approvalValidUntil, noExpiry: decision.approvalNoExpiry ? 1 : 0 }
      : { validUntil: null, noExpiry: 0 };
  access.execute(
    context,
    `INSERT INTO ${cardDecisionsTable} (${cardDecisionColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      decision.actionId,
      decision.outcome,
      decision.actionVersion,
      decision.planDigest,
      decision.materialDigest,
      decision.assignmentVersion,
      decision.decisionEpoch,
      decision.humanId,
      decision.proof.credentialId,
      decision.proof.host.name,
      decision.proof.host.version,
      approval.validUntil,
      approval.noExpiry,
      decision.recordedAt,
    ],
  );
};

type StoredProofParameters = readonly [
  sessionId: string | null,
  messagingChannelId: string | null,
  channelKind: string | null,
  referenceId: string | null,
  phoneName: string | null,
  passkeyCredentialId: string | null,
];

const storedProofParameters = (
  proof: Exclude<ProposalDecisionProof, { readonly kind: 'agent_app_card' }>,
): StoredProofParameters => {
  switch (proof.kind) {
    case 'session':
      return [proof.sessionId, null, null, null, null, null];
    case 'messaging':
      return [null, proof.messagingChannelId, proof.channelKind, proof.referenceId, null, null];
    case 'paired_device':
      return [
        null,
        proof.messagingChannelId,
        null,
        null,
        proof.phoneName,
        proof.passkeyCredentialId,
      ];
  }
};

export const recordProposalDecision = (
  context: TransactionContext,
  input: { readonly access: ProposalPersistenceAccess; readonly decision: ProposalDecision },
): void => {
  const decision = input.decision;
  if (decision.proof.kind === 'agent_app_card') {
    recordCardDecision(context, input.access, { ...decision, proof: decision.proof });
    return;
  }
  const proof = storedProofParameters(decision.proof);
  const approval =
    decision.outcome === 'approved_once'
      ? {
          pinnedPolicyRevision: decision.pinnedPolicyRevision,
          validUntil: decision.approvalValidUntil,
          noExpiry: decision.approvalNoExpiry ? 1 : 0,
        }
      : { pinnedPolicyRevision: null, validUntil: null, noExpiry: 0 };
  input.access.execute(
    context,
    `INSERT INTO ${decisionsTable} (${decisionColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      decision.actionId,
      decision.outcome,
      decision.actionVersion,
      decision.planDigest,
      decision.materialDigest,
      decision.assignmentVersion,
      decision.decisionEpoch,
      decision.humanId,
      decision.proof.kind,
      ...proof,
      decision.proof.methodClass,
      approval.pinnedPolicyRevision,
      approval.validUntil,
      approval.noExpiry,
      decision.recordedAt,
    ],
  );
};

export const readProposalDecision = (
  context: TransactionContext,
  input: { readonly access: ProposalPersistenceAccess; readonly actionId: string },
): ProposalDecision | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${decisionColumns} FROM ${decisionsTable} WHERE action_id = ?`,
    [input.actionId],
  ).first;
  if (row !== undefined) return parseDecision(row);
  const card = input.access.queryRows(
    context,
    `SELECT ${cardDecisionColumns} FROM ${cardDecisionsTable} WHERE action_id = ?`,
    [input.actionId],
  ).first;
  return card === undefined ? null : parseCardDecision(card);
};

export const listRecentProposalDecisionsForHuman = (
  context: TransactionContext,
  input: {
    readonly access: ProposalPersistenceAccess;
    readonly humanId: HumanId;
    readonly limit: number;
  },
): readonly AttemptedRead<ProposalDecision>[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${decisionColumns} FROM ${decisionsTable} WHERE human_id = ? ORDER BY recorded_at DESC, action_id DESC LIMIT ?`,
      [input.humanId, input.limit],
    )
    .each((row) => parseDecision(row));

export type ProposalChallengeBeginResult =
  | {
      readonly kind: 'challenge';
      readonly challengeId: string;
      readonly challenge: Uint8Array;
      readonly expiresAt: string;
    }
  | { readonly kind: DecisionBeginRejection };

export const beginProposalChallenge = (input: {
  readonly sessions: HumanSessionService;
  readonly proof: SessionProof;
  readonly material: Readonly<Record<string, number>>;
}) =>
  Effect.gen(function* () {
    const begun = yield* input.sessions.beginChallenge({
      proof: input.proof,
      payload: canonicalJsonBytes({
        materialVersions: input.material,
        operation: PROPOSAL_DECISION_DECIDE_OPERATION,
      }),
      operation: PROPOSAL_DECISION_DECIDE_OPERATION,
      materialVersions: input.material,
    });
    if (begun.kind !== 'challenge') {
      return { kind: decisionBeginRejection(begun) } satisfies ProposalChallengeBeginResult;
    }
    return {
      kind: 'challenge',
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      expiresAt: begun.expiresAt,
    } satisfies ProposalChallengeBeginResult;
  });

export type ProposalChallengeSettlement =
  | { readonly kind: 'settled'; readonly materialCanonical: string }
  | { readonly kind: DecisionChallengeRejection };

export const settleProposalDecisionChallenge = (
  context: TransactionContext,
  input: {
    readonly sessions: Pick<HumanSessionService, 'spendDecisionChallenge'>;
    readonly challengeId: string;
    readonly challenge: Uint8Array;
    readonly signature: Uint8Array;
    readonly humanId: HumanId;
    readonly sessionId: string;
    readonly callerClock: 'trusted' | 'uncertain';
  },
): ProposalChallengeSettlement => {
  const spent = input.sessions.spendDecisionChallenge(context, {
    challengeId: input.challengeId,
    challenge: input.challenge,
    signature: input.signature,
    operation: PROPOSAL_DECISION_DECIDE_OPERATION,
    humanId: input.humanId,
    sessionId: input.sessionId,
    callerClock: input.callerClock,
  });
  return spent.kind === 'spent'
    ? { kind: 'settled', materialCanonical: spent.materialCanonical }
    : { kind: decisionChallengeRejection(spent.reason) };
};

export const proposalChallengeHeldMaterial = (
  settlement: Extract<ProposalChallengeSettlement, { readonly kind: 'settled' }>,
  material: Readonly<Record<string, number>>,
): boolean => settlement.materialCanonical === decisionChallengeMaterialCanonical(material);

export const PROPOSAL_ASSIGNMENT_LIST_MAXIMUM_LIMIT = 100;

const listCursorWindowMilliseconds = 600_000;

export interface ListedProposalAssignment {
  readonly actionId: string;
  readonly actionVersion: number;
  readonly assignmentVersion: number;
  readonly decisionEpoch: number;
  readonly humanAuthorityEpoch: number;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly material: DecisionMaterial | null;
  readonly assignedAt: string;
}

export interface UnreadableProposal {
  readonly actionId: string | null;
}

export type ProposalAssignmentPage<Listed = ListedProposalAssignment> =
  | {
      readonly kind: 'listed';
      readonly proposals: readonly Listed[];
      readonly unreadable: readonly UnreadableProposal[];
      readonly nextCursor: string | null;
    }
  | { readonly kind: 'invalid-request' };

export type OfferedProposalAssignment = ListedProposalAssignment & {
  readonly approval: ProposalApproval;
};

const humanBinding = (human: HumanId): string =>
  createHash('sha256').update(human, 'utf8').digest('hex');

const PositionSchema = z.object({
  actionId: z.string(),
  assignedAt: z.string(),
});

const sortKey = (column: string): string => `hex(CAST(${column} AS BLOB))`;

const positionFromRow = (row: StoredRow) =>
  row.decode('proposal', (row) =>
    PositionSchema.parse({ actionId: row.action_position, assignedAt: row.assigned_position }),
  );

const PositionCursorSchema = PositionSchema.extend({
  human: z.string().regex(/^[0-9a-f]{64}$/u),
}).strict();

type PositionCursor = z.infer<typeof PositionCursorSchema>;

const encodeOpaque = (claims: object): string =>
  Buffer.from(canonicalJsonStringify(claims), 'utf8').toString('base64url');

const invalidPosition = { kind: 'invalid' } as const;

const decodePosition = (
  token: string,
  human: HumanId,
): { readonly kind: 'position'; readonly position: PositionCursor } | typeof invalidPosition => {
  if (!/^[A-Za-z0-9_-]+$/u.test(token)) return invalidPosition;
  let decoded: unknown;
  try {
    decoded = parseJsonAnySpelling(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    return invalidPosition;
  }
  const parsed = PositionCursorSchema.safeParse(decoded);
  if (
    !parsed.success ||
    parsed.data.human !== humanBinding(human) ||
    encodeOpaque(parsed.data) !== token
  ) {
    return invalidPosition;
  }
  return { kind: 'position', position: parsed.data };
};

const listedAssignment = (record: ProposalAssignmentRecord): ListedProposalAssignment => ({
  actionId: record.actionId,
  actionVersion: record.actionVersion,
  assignmentVersion: record.assignmentVersion,
  decisionEpoch: record.decisionEpoch,
  humanAuthorityEpoch: record.humanAuthorityEpoch,
  planDigest: record.planDigest,
  materialDigest: record.materialDigest,
  material: record.terms.kind === 'read' ? record.terms.fact : null,
  assignedAt: record.assignedAt,
});

export const listActiveProposalAssignmentsForHuman = (
  context: TransactionContext,
  input: {
    readonly access: ProposalPersistenceAccess;
    readonly humanId: HumanId;
    readonly cursor: string | null;
    readonly limit: number;
  },
): ProposalAssignmentPage => {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > PROPOSAL_ASSIGNMENT_LIST_MAXIMUM_LIMIT
  ) {
    return { kind: 'invalid-request' };
  }
  let position: PositionCursor | null = null;
  if (input.cursor !== null) {
    const decoded = decodePosition(input.cursor, input.humanId);
    if (decoded.kind === 'invalid') return { kind: 'invalid-request' };
    position = decoded.position;
  }
  const rows = input.access.queryRows(
    context,
    `SELECT ${recordColumns}, ${sortKey('assigned_at')} AS assigned_position, ${sortKey('action_id')} AS action_position FROM ${assignmentsTable} WHERE assigned_human_id = ? AND status = 'active' AND (? IS NULL OR (assigned_position, action_position) < (?, ?)) ORDER BY assigned_position DESC, action_position DESC LIMIT ?`,
    [
      input.humanId,
      position?.assignedAt ?? null,
      position?.assignedAt ?? null,
      position?.actionId ?? null,
      input.limit + 1,
    ],
  );
  const page = rows.upTo(input.limit);
  const read = page.each((row) => assignmentFromRow(row));
  return {
    kind: 'listed',
    proposals: read.flatMap((record) =>
      record.kind === 'read' ? [listedAssignment(record.fact)] : [],
    ),
    unreadable: read.flatMap((record) =>
      record.kind === 'read' ? [] : [{ actionId: record.subject.actionId ?? null }],
    ),
    nextCursor:
      rows.length > input.limit && page.last !== undefined
        ? encodeOpaque({ ...positionFromRow(page.last), human: humanBinding(input.humanId) })
        : null,
  };
};

export const createProposalAssignmentReader = (input: {
  readonly resource: Pick<ProductDatabaseResource, 'read'>;
  readonly access: ProposalPersistenceAccess;
  readonly now: () => number;
  readonly approvalOf: (
    context: TransactionContext,
    humanId: HumanId,
  ) => (actionId: string) => ProposalApproval;
}) => {
  const cursors = signedCursors({
    claims: z
      .object({ cursor: z.string().min(1), binding: z.string(), expiresAt: z.number().int() })
      .strict(),
    windowMilliseconds: listCursorWindowMilliseconds,
  });
  return {
    list: (request: {
      readonly humanId: HumanId;
      readonly cursor: string | null;
      readonly limit: number;
    }): Effect.Effect<ProposalAssignmentPage<OfferedProposalAssignment>, StorageTransactionError> =>
      Effect.suspend(() => {
        const now = input.now();
        if (!Number.isSafeInteger(now)) {
          return Effect.succeed({
            kind: 'invalid-request',
          } satisfies ProposalAssignmentPage<OfferedProposalAssignment>);
        }
        let cursor: string | null = null;
        if (request.cursor !== null) {
          const opened = cursors.open(request.cursor, now);
          if (
            opened.kind === 'invalid' ||
            opened.claims.binding !== humanBinding(request.humanId)
          ) {
            return Effect.succeed({
              kind: 'invalid-request',
            } satisfies ProposalAssignmentPage<OfferedProposalAssignment>);
          }
          cursor = opened.claims.cursor;
        }
        return input.resource.read((context) =>
          Effect.try({
            try: (): ProposalAssignmentPage<OfferedProposalAssignment> => {
              const page = listActiveProposalAssignmentsForHuman(context, {
                access: input.access,
                humanId: request.humanId,
                cursor,
                limit: request.limit,
              });
              if (page.kind !== 'listed') return page;
              const { humanId } = request;
              const approvalOfAction = input.approvalOf(context, humanId);
              return {
                ...page,
                proposals: page.proposals.map((proposal) => ({
                  ...proposal,
                  approval: approvalOfAction(proposal.actionId),
                })),
                nextCursor:
                  page.nextCursor === null
                    ? null
                    : cursors.seal({
                        cursor: page.nextCursor,
                        binding: humanBinding(humanId),
                        expiresAt: now + listCursorWindowMilliseconds,
                      }),
              };
            },
            catch: (cause) =>
              cause instanceof StorageTransactionError
                ? cause
                : new StorageTransactionError({ kind: 'operation-failed', cause }),
          }),
        );
      }),
  };
};
