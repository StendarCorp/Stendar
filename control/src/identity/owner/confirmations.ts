import { randomBytes } from 'node:crypto';
import type { AuditRecordInput } from '../../audit/index.js';
import { sqlList } from '../../contracts/persistence-checks.js';
import type { TransactionContext } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import { CREDENTIAL_ASSOCIATION_TABLE, auditId } from './credential-associations.js';

export const OWNER_CONFIRMATION_FACT_ID = 'identity.owner-confirmations' as const;
export const OWNER_CONFIRMATION_TABLE = 'stendar_identity_owner_confirmations';
export const OWNER_CONFIRMATION_RECORD_TYPE = 'owner-confirmation' as const;
export const OWNER_CONFIRMATION_LIFETIME_MILLISECONDS = 10 * 60 * 1000;
export const OWNER_CONFIRMATION_STATES = [
  'pending',
  'confirmed',
  'declined',
  'expired',
  'withdrawn',
] as const;
export type OwnerConfirmationState = (typeof OWNER_CONFIRMATION_STATES)[number];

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
      `state TEXT NOT NULL CHECK (state IN (${sqlList(OWNER_CONFIRMATION_STATES)}))`,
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
  const state = OWNER_CONFIRMATION_STATES.find((candidate) => candidate === row.state);
  if (state === undefined) throw new TypeError('invalid owner confirmation state');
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
    createdAt: text(row.created_at, 'creation time'),
    expiresAt: text(row.expires_at, 'expiry'),
    state,
    resolvedAt: row.resolved_at === null ? null : text(row.resolved_at, 'resolution time'),
  };
};

const columns =
  'id, owner_id, association_id, credential_id, credential_revocation_version, agent_id, operation_id, input_json, input_digest, created_at, expires_at, state, resolved_at';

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

export const listPendingOwnerConfirmations = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly ownerId: string;
    readonly waitingAt: string;
    readonly after: OwnerConfirmationPosition | null;
    readonly limit: number;
  },
): readonly OwnerConfirmation[] =>
  input.access
    .queryRows(
      context,
      input.after === null
        ? `SELECT ${columns} FROM ${table} WHERE owner_id = ? AND state = 'pending' AND expires_at > ? ORDER BY created_at DESC, id DESC LIMIT ?`
        : `SELECT ${columns} FROM ${table} WHERE owner_id = ? AND state = 'pending' AND expires_at > ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
      input.after === null
        ? [input.ownerId, input.waitingAt, input.limit]
        : [
            input.ownerId,
            input.waitingAt,
            input.after.createdAt,
            input.after.createdAt,
            input.after.confirmationId,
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
    if (Date.parse(same.expiresAt) > input.now.milliseconds) return same;
    settleOwnerConfirmation(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      confirmation: same,
      state: 'expired',
      actorId: input.associationId,
      recordedAt: input.now.recordedAt,
    });
  }
  const id = `oco_${randomBytes(16).toString('hex')}`;
  input.access.execute(
    context,
    `INSERT INTO ${table} (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL)`,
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
  },
): OwnerConfirmation => {
  input.access.execute(
    context,
    `UPDATE ${table} SET state = ?, resolved_at = ? WHERE id = ? AND state = 'pending'`,
    [input.state, input.recordedAt, input.confirmation.id],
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
    },
  });
  return settled;
};
