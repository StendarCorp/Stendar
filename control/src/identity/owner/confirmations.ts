import { randomBytes } from 'node:crypto';
import type { AuditRecordInput } from '../../audit/index.js';
import { sqlList } from '../../contracts/persistence-checks.js';
import type { TransactionContext } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import {
  CREDENTIAL_ASSOCIATION_TABLE,
  auditId,
  readAssociatedCredential,
  readCredentialAssociation,
} from './credential-associations.js';
import { openAt, openAtSql } from './standing.js';

export const OWNER_CONFIRMATION_FACT_ID = 'identity.owner-confirmations' as const;
export const OWNER_CONFIRMATION_TABLE = 'stendar_identity_owner_confirmations';
export const OWNER_CONFIRMATION_RECORD_TYPE = 'owner-confirmation' as const;
export const OWNER_CONFIRMATION_LIFETIME_MILLISECONDS = 10 * 60 * 1000;
const STORED_OWNER_CONFIRMATION_STATES = [
  'pending',
  'confirmed',
  'declined',
  'expired',
  'withdrawn',
] as const;
export const OWNER_CONFIRMATION_STATES = [...STORED_OWNER_CONFIRMATION_STATES, 'outdated'] as const;
export type OwnerConfirmationState = (typeof OWNER_CONFIRMATION_STATES)[number];
const OUTDATED_BECAUSE = 'state-changed';

export const OWNER_CONFIRMATION_EVENTS = {
  requested: 'identity.owner.confirmation.requested',
  confirmed: 'identity.owner.confirmation.confirmed',
  ended: 'identity.owner.confirmation.ended',
} as const;

const table = OWNER_CONFIRMATION_TABLE;
const humansTable = 'stendar_identity_humans';
const canonicalTimestamp = (column: string) =>
  `(length(${column}) = 24 AND ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z' AND substr(${column}, 12, 2) <= '23' AND strftime('%Y-%m-%dT%H:%M:%fZ', ${column}) IS ${column})`;
const digest = (column: string) => `(length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

const definition = (tableName: string, createStatement: string) =>
  ({ factId: OWNER_CONFIRMATION_FACT_ID, tableName, createStatement }) as const;

export const OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS = [
  definition(
    table,
    `CREATE TABLE IF NOT EXISTS ${table} (${[
      "id TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB 'oco_*' AND substr(id, 5) NOT GLOB '*[^0-9a-f]*')",
      `owner_id TEXT NOT NULL REFERENCES ${humansTable} (id)`,
      `association_id TEXT NOT NULL REFERENCES ${CREDENTIAL_ASSOCIATION_TABLE} (id)`,
      'credential_id TEXT NOT NULL CHECK (length(credential_id) BETWEEN 1 AND 256)',
      'credential_revocation_version INTEGER NOT NULL CHECK (credential_revocation_version >= 0)',
      'agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 256)',
      'operation_id TEXT NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 256)',
      "input_json TEXT NOT NULL CHECK (json_valid(input_json) AND json_type(input_json) = 'object' AND length(input_json) <= 16384)",
      `input_digest TEXT NOT NULL CHECK ${digest('input_digest')}`,
      `created_at TEXT NOT NULL CHECK ${canonicalTimestamp('created_at')}`,
      `expires_at TEXT NOT NULL CHECK ${canonicalTimestamp('expires_at')}`,
      `state TEXT NOT NULL CHECK (state IN (${sqlList(STORED_OWNER_CONFIRMATION_STATES)}))`,
      `resolved_at TEXT CHECK (resolved_at IS NULL OR ${canonicalTimestamp('resolved_at')})`,
      'CHECK (expires_at > created_at)',
      "CHECK ((state = 'pending') = (resolved_at IS NULL))",
    ].join(', ')})`,
  ),
  definition(
    `${table}_pending_insert`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_pending_insert BEFORE INSERT ON ${table} WHEN NEW.state <> 'pending' BEGIN SELECT RAISE(ABORT, 'an owner confirmation starts pending'); END`,
  ),
  definition(
    `${table}_settles_once`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_settles_once BEFORE UPDATE ON ${table} WHEN ${[
      "OLD.state <> 'pending'",
      "NEW.state = 'pending'",
      ...[
        'id',
        'owner_id',
        'association_id',
        'credential_id',
        'credential_revocation_version',
        'agent_id',
        'operation_id',
        'input_json',
        'input_digest',
        'created_at',
        'expires_at',
      ].map((column) => `NEW.${column} IS NOT OLD.${column}`),
      'NEW.resolved_at < NEW.created_at',
    ].join(
      ' OR ',
    )} BEGIN SELECT RAISE(ABORT, 'an owner confirmation settles once and keeps what it asks'); END`,
  ),
  definition(
    `${table}_kept`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_kept BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'owner confirmations are kept'); END`,
  ),
  definition(
    `${table}_owner_order`,
    `CREATE INDEX IF NOT EXISTS ${table}_owner_order ON ${table} (owner_id, state, created_at, id)`,
  ),
  definition(
    `${table}_one_waiting`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${table}_one_waiting ON ${table} (association_id, operation_id, input_digest) WHERE state = 'pending'`,
  ),
] as const;

export const OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS = [
  definition(
    table,
    `ALTER TABLE ${table} ADD COLUMN judged_fact_json TEXT CHECK (judged_fact_json IS NULL OR (json_valid(judged_fact_json) AND length(judged_fact_json) <= 16384))`,
  ),
  definition(
    table,
    `ALTER TABLE ${table} ADD COLUMN ended_because TEXT CHECK (ended_because IS NULL OR ended_because = '${OUTDATED_BECAUSE}')`,
  ),
  definition(
    `${table}_judged_on_insert`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_judged_on_insert BEFORE INSERT ON ${table} WHEN NEW.judged_fact_json IS NULL OR NEW.ended_because IS NOT NULL BEGIN SELECT RAISE(ABORT, 'an owner confirmation records the state it was judged on'); END`,
  ),
  definition(
    `${table}_judged_fact_kept`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_judged_fact_kept BEFORE UPDATE ON ${table} WHEN NEW.judged_fact_json IS NOT OLD.judged_fact_json OR (NEW.ended_because IS NOT OLD.ended_because AND NOT (OLD.state = 'pending' AND NEW.state = 'withdrawn' AND NEW.ended_because = '${OUTDATED_BECAUSE}')) BEGIN SELECT RAISE(ABORT, 'an owner confirmation keeps the state it was judged on'); END`,
  ),
] as const;

export interface OwnerConfirmation {
  readonly id: string;
  readonly ownerId: string;
  readonly associationId: string;
  readonly credentialId: string;
  readonly credentialRevocationVersion: number;
  readonly agentId: string;
  readonly operationId: string;
  readonly inputJson: string;
  readonly inputDigest: string;
  readonly judgedFactJson: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly state: OwnerConfirmationState;
  readonly resolvedAt: string | null;
}

const text = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new TypeError(`invalid owner confirmation ${field}`);
  return value;
};

const wholeNumber = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('invalid owner confirmation credential version');
  }
  return value;
};

const confirmationOf = (row: Readonly<Record<string, unknown>>): OwnerConfirmation => {
  const stored = STORED_OWNER_CONFIRMATION_STATES.find((candidate) => candidate === row.state);
  if (stored === undefined) throw new TypeError('invalid owner confirmation state');
  if (row.ended_because !== null && row.ended_because !== OUTDATED_BECAUSE) {
    throw new TypeError('invalid owner confirmation ending');
  }
  const judgedFactJson =
    row.judged_fact_json === null ? null : text(row.judged_fact_json, 'judged fact');
  const state =
    (stored === 'withdrawn' && row.ended_because === OUTDATED_BECAUSE) ||
    (stored === 'pending' && judgedFactJson === null)
      ? 'outdated'
      : stored;
  return {
    id: text(row.id, 'id'),
    ownerId: text(row.owner_id, 'owner'),
    associationId: text(row.association_id, 'association'),
    credentialId: text(row.credential_id, 'credential'),
    credentialRevocationVersion: wholeNumber(row.credential_revocation_version),
    agentId: text(row.agent_id, 'agent'),
    operationId: text(row.operation_id, 'operation'),
    inputJson: text(row.input_json, 'input'),
    inputDigest: text(row.input_digest, 'input digest'),
    judgedFactJson,
    createdAt: text(row.created_at, 'creation time'),
    expiresAt: text(row.expires_at, 'expiry'),
    state,
    resolvedAt: row.resolved_at === null ? null : text(row.resolved_at, 'resolution time'),
  };
};

const columns =
  'id, owner_id, association_id, credential_id, credential_revocation_version, agent_id, operation_id, input_json, input_digest, judged_fact_json, created_at, expires_at, state, resolved_at, ended_because';

export const readOwnerConfirmation = (
  context: TransactionContext,
  input: { readonly access: IdentityPersistenceAccess; readonly confirmationId: string },
): OwnerConfirmation | null => {
  const row = input.access.queryRows(context, `SELECT ${columns} FROM ${table} WHERE id = ?`, [
    input.confirmationId,
  ])[0];
  return row === undefined ? null : confirmationOf(row);
};

export interface OwnerConfirmationPosition {
  readonly createdAt: string;
  readonly confirmationId: string;
}

const askColumns = columns
  .split(', ')
  .map((column) => `ask.${column}`)
  .join(', ');

const standingAskSql = [
  "ask.state = 'pending'",
  'ask.judged_fact_json IS NOT NULL',
  openAtSql('ask.expires_at'),
  'link.revoked_at IS NULL',
  "link.access = 'unrestricted'",
  'link.principal_id = ask.owner_id',
  'link.credential_ref = ask.credential_id',
  openAtSql('link.expires_at'),
  'credential.revoked_at IS NULL',
  'credential.revocation_version = ask.credential_revocation_version',
  openAtSql('credential.expires_at'),
].join(' AND ');

export const askStandingAt = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly confirmation: OwnerConfirmation;
    readonly nowMilliseconds: number;
  },
): OwnerConfirmationState => {
  const { confirmation, nowMilliseconds } = input;
  if (confirmation.state !== 'pending') return confirmation.state;
  if (!openAt(confirmation.expiresAt, nowMilliseconds)) return 'expired';
  const link = readCredentialAssociation(context, {
    access: input.access,
    associationId: confirmation.associationId,
  });
  const credential = readAssociatedCredential(context, input.access, confirmation.credentialId);
  return link !== null &&
    link.revokedAt === null &&
    link.access === 'unrestricted' &&
    link.principalId === confirmation.ownerId &&
    link.credentialRef === confirmation.credentialId &&
    openAt(link.expiresAt, nowMilliseconds) &&
    credential !== null &&
    !credential.revoked &&
    credential.revocationVersion === confirmation.credentialRevocationVersion &&
    openAt(credential.expiresAt, nowMilliseconds)
    ? 'pending'
    : 'withdrawn';
};

export const listStandingOwnerConfirmations = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly ownerId: string;
    readonly nowMilliseconds: number;
    readonly after: OwnerConfirmationPosition | null;
    readonly limit: number;
  },
): readonly OwnerConfirmation[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${askColumns} FROM ${table} AS ask JOIN ${CREDENTIAL_ASSOCIATION_TABLE} AS link ON link.id = ask.association_id JOIN stendar_identity_credentials AS credential ON credential.id = ask.credential_id WHERE ask.owner_id = ? AND ${standingAskSql}${
        input.after === null
          ? ''
          : ' AND (ask.created_at < ? OR (ask.created_at = ? AND ask.id < ?))'
      } ORDER BY ask.created_at DESC, ask.id DESC LIMIT ?`,
      [
        input.ownerId,
        input.nowMilliseconds,
        input.nowMilliseconds,
        input.nowMilliseconds,
        ...(input.after === null
          ? []
          : [input.after.createdAt, input.after.createdAt, input.after.confirmationId]),
        input.limit,
      ],
    )
    .map(confirmationOf);

type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

export const requestOwnerConfirmation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly appendAudit: AppendAudit;
    readonly ownerId: string;
    readonly associationId: string;
    readonly credentialId: string;
    readonly credentialRevocationVersion: number;
    readonly agentId: string;
    readonly operationId: string;
    readonly inputJson: string;
    readonly inputDigest: string;
    readonly judgedFactJson: string;
    readonly now: { readonly milliseconds: number; readonly recordedAt: string };
  },
): OwnerConfirmation => {
  const waiting = input.access.queryRows(
    context,
    `SELECT ${columns} FROM ${table} WHERE association_id = ? AND operation_id = ? AND input_digest = ? AND state = 'pending'`,
    [input.associationId, input.operationId, input.inputDigest],
  )[0];
  if (waiting !== undefined) {
    const same = confirmationOf(waiting);
    const standing = askStandingAt(context, {
      access: input.access,
      confirmation: same,
      nowMilliseconds: input.now.milliseconds,
    });
    if (standing === 'pending' && same.judgedFactJson === input.judgedFactJson) return same;
    settleOwnerConfirmation(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      confirmation: same,
      state: standing === 'pending' ? 'outdated' : standing,
      actorId: input.associationId,
      recordedAt: input.now.recordedAt,
    });
  }
  const id = `oco_${randomBytes(16).toString('hex')}`;
  input.access.execute(
    context,
    `INSERT INTO ${table} (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL)`,
    [
      id,
      input.ownerId,
      input.associationId,
      input.credentialId,
      input.credentialRevocationVersion,
      input.agentId,
      input.operationId,
      input.inputJson,
      input.inputDigest,
      input.judgedFactJson,
      input.now.recordedAt,
      new Date(input.now.milliseconds + OWNER_CONFIRMATION_LIFETIME_MILLISECONDS).toISOString(),
    ],
  );
  const created = readOwnerConfirmation(context, { access: input.access, confirmationId: id });
  if (created === null) throw new TypeError('owner confirmation was not recorded');
  input.appendAudit(context, {
    id: auditId(),
    recordedAt: input.now.recordedAt,
    scope: 'default',
    eventType: OWNER_CONFIRMATION_EVENTS.requested,
    actorId: input.associationId,
    subjectCredentialIds: [input.credentialId],
    evidence: {
      fact: OWNER_CONFIRMATION_FACT_ID,
      confirmationId: id,
      agentId: input.agentId,
      operationId: input.operationId,
      inputDigest: input.inputDigest,
      expiresAt: created.expiresAt,
    },
  });
  return created;
};

export const settleOwnerConfirmation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly appendAudit: AppendAudit;
    readonly confirmation: OwnerConfirmation;
    readonly state: Exclude<OwnerConfirmationState, 'pending'>;
    readonly actorId: string;
    readonly recordedAt: string;
    readonly outcome?: string;
  },
): OwnerConfirmation => {
  const outdated = input.state === 'outdated';
  input.access.execute(
    context,
    `UPDATE ${table} SET state = ?, resolved_at = ?, ended_because = ? WHERE id = ? AND state = 'pending'`,
    [
      outdated ? 'withdrawn' : input.state,
      input.recordedAt,
      outdated ? OUTDATED_BECAUSE : null,
      input.confirmation.id,
    ],
  );
  const settled = readOwnerConfirmation(context, {
    access: input.access,
    confirmationId: input.confirmation.id,
  });
  if (settled?.state !== input.state) {
    throw new TypeError('owner confirmation changed while it settled');
  }
  input.appendAudit(context, {
    id: auditId(),
    recordedAt: input.recordedAt,
    scope: 'default',
    eventType:
      input.state === 'confirmed'
        ? OWNER_CONFIRMATION_EVENTS.confirmed
        : OWNER_CONFIRMATION_EVENTS.ended,
    actorId: input.actorId,
    subjectCredentialIds: [settled.credentialId],
    evidence: {
      fact: OWNER_CONFIRMATION_FACT_ID,
      confirmationId: settled.id,
      operationId: settled.operationId,
      inputDigest: settled.inputDigest,
      state: settled.state,
      ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
    },
  });
  return settled;
};
