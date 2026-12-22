import { randomBytes } from 'node:crypto';
import { parseJsonAnySpelling } from '../../contracts/canonical-json.js';
import { canonicalTimestampCheck, sqlList } from '../../contracts/persistence-checks.js';
import type { TransactionContext } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import type { HumanId } from '../index.js';

export const CREDENTIAL_ASSOCIATION_FACT_ID = 'identity.credential-associations' as const;
export const CREDENTIAL_ASSOCIATION_TABLE = 'stendar_identity_credential_associations';
export const CREDENTIAL_ASSOCIATION_ACCESS = ['limited', 'unrestricted'] as const;
export type CredentialAssociationAccess = (typeof CREDENTIAL_ASSOCIATION_ACCESS)[number];
export const AGENT_CREDENTIAL_KIND = 'agent-credential' as const;
export const CREDENTIAL_ASSOCIATION_SCOPES_MAXIMUM = 128;

export const auditId = () => `aud_${randomBytes(16).toString('hex')}`;

export const CREDENTIAL_ASSOCIATION_EVENTS = {
  created: 'identity.owner.association.created',
  restricted: 'identity.owner.association.restricted',
  revoked: 'identity.owner.association.revoked',
  used: 'identity.owner.association.used',
} as const;

const table = CREDENTIAL_ASSOCIATION_TABLE;
const humansTable = 'stendar_identity_humans';
const credentialsTable = 'stendar_identity_credentials';
const scopeArray = (column: string) =>
  `(json_valid(${column}) AND json_type(${column}) = 'array' AND json_array_length(${column}) BETWEEN 1 AND ${String(CREDENTIAL_ASSOCIATION_SCOPES_MAXIMUM)})`;
const widensScopes = `EXISTS (SELECT 1 FROM json_each(NEW.scopes_json) n WHERE n.value NOT IN (SELECT o.value FROM json_each(OLD.scopes_json) o))`;
const shrinksScopes = `(OLD.scopes_json IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(OLD.scopes_json) o WHERE o.value NOT IN (SELECT n.value FROM json_each(NEW.scopes_json) n)))`;
const expiresEarlier =
  '(NEW.expires_at IS NOT NULL AND (OLD.expires_at IS NULL OR NEW.expires_at < OLD.expires_at))';

const definition = (tableName: string, createStatement: string) =>
  ({ factId: CREDENTIAL_ASSOCIATION_FACT_ID, tableName, createStatement }) as const;

export const CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS = [
  definition(
    table,
    `CREATE TABLE IF NOT EXISTS ${table} (${[
      "id TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB 'cra_*' AND substr(id, 5) NOT GLOB '*[^0-9a-f]*')",
      `principal_id TEXT NOT NULL REFERENCES ${humansTable} (id)`,
      "credential_kind TEXT NOT NULL CHECK (length(credential_kind) BETWEEN 1 AND 64 AND credential_kind GLOB '[a-z]*' AND credential_kind NOT GLOB '*[^a-z-]*')",
      'credential_ref TEXT NOT NULL CHECK (length(credential_ref) BETWEEN 1 AND 256)',
      `access TEXT NOT NULL CHECK (access IN (${sqlList(CREDENTIAL_ASSOCIATION_ACCESS)}))`,
      `scopes_json TEXT CHECK (scopes_json IS NULL OR ${scopeArray('scopes_json')})`,
      `expires_at TEXT CHECK (expires_at IS NULL OR ${canonicalTimestampCheck('expires_at')})`,
      `created_at TEXT NOT NULL CHECK ${canonicalTimestampCheck('created_at')}`,
      'decision_operation_id TEXT NOT NULL CHECK (length(decision_operation_id) BETWEEN 1 AND 256)',
      "decision_input_digest TEXT NOT NULL CHECK (length(decision_input_digest) = 64 AND decision_input_digest NOT GLOB '*[^0-9a-f]*')",
      'version INTEGER NOT NULL CHECK (version > 0)',
      `updated_at TEXT NOT NULL CHECK ${canonicalTimestampCheck('updated_at')}`,
      `revoked_at TEXT CHECK (revoked_at IS NULL OR ${canonicalTimestampCheck('revoked_at')})`,
      "CHECK ((access = 'limited') = (scopes_json IS NOT NULL))",
      "CHECK (access <> 'limited' OR expires_at IS NOT NULL)",
    ].join(', ')})`,
  ),
  definition(
    `${table}_live_credential`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${table}_live_credential ON ${table} (credential_kind, credential_ref) WHERE revoked_at IS NULL`,
  ),
  definition(
    `${table}_agent_credential`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_agent_credential BEFORE INSERT ON ${table} WHEN NEW.credential_kind = '${AGENT_CREDENTIAL_KIND}' AND NOT EXISTS (SELECT 1 FROM ${credentialsTable} c WHERE c.id = NEW.credential_ref) BEGIN SELECT RAISE(ABORT, 'an agent credential association names an existing credential'); END`,
  ),
  definition(
    `${table}_narrow_only`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_narrow_only BEFORE UPDATE ON ${table} WHEN ${[
      'OLD.revoked_at IS NOT NULL',
      'NEW.id IS NOT OLD.id',
      'NEW.principal_id IS NOT OLD.principal_id',
      'NEW.credential_kind IS NOT OLD.credential_kind',
      'NEW.credential_ref IS NOT OLD.credential_ref',
      'NEW.access IS NOT OLD.access',
      'NEW.created_at IS NOT OLD.created_at',
      'NEW.decision_operation_id IS NOT OLD.decision_operation_id',
      'NEW.decision_input_digest IS NOT OLD.decision_input_digest',
      'NEW.version IS NOT OLD.version + 1',
      '(OLD.scopes_json IS NULL) <> (NEW.scopes_json IS NULL)',
      `(NEW.scopes_json IS NOT NULL AND ${widensScopes})`,
      '(OLD.expires_at IS NOT NULL AND (NEW.expires_at IS NULL OR NEW.expires_at > OLD.expires_at))',
      `(NEW.revoked_at IS NULL AND NOT (${shrinksScopes} OR ${expiresEarlier}))`,
    ].join(
      ' OR ',
    )} BEGIN SELECT RAISE(ABORT, 'a credential association can only narrow, and a revocation is final'); END`,
  ),
  definition(
    `${table}_kept`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_kept BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'credential associations are kept'); END`,
  ),
  definition(
    `${table}_principal_order`,
    `CREATE INDEX IF NOT EXISTS ${table}_principal_order ON ${table} (principal_id, created_at, id)`,
  ),
] as const;

export interface CredentialAssociation {
  readonly id: string;
  readonly principalId: string;
  readonly credentialKind: string;
  readonly credentialRef: string;
  readonly access: CredentialAssociationAccess;
  readonly scopes: readonly string[] | null;
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly version: number;
  readonly updatedAt: string;
  readonly revokedAt: string | null;
}

const isAccess = (value: unknown): value is CredentialAssociationAccess =>
  CREDENTIAL_ASSOCIATION_ACCESS.some((candidate) => candidate === value);

const textOrNull = (value: unknown, field: string): string | null => {
  if (value === null) return null;
  if (typeof value !== 'string') throw new TypeError(`invalid credential association ${field}`);
  return value;
};

const text = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new TypeError(`invalid credential association ${field}`);
  return value;
};

const scopesOf = (value: unknown): readonly string[] | null => {
  const json = textOrNull(value, 'scopes');
  if (json === null) return null;
  const parsed: unknown = parseJsonAnySpelling(json);
  if (!Array.isArray(parsed) || !parsed.every((scope) => typeof scope === 'string')) {
    throw new TypeError('invalid credential association scopes');
  }
  return Object.freeze([...parsed]);
};

const associationOf = (row: Readonly<Record<string, unknown>>): CredentialAssociation => {
  if (!isAccess(row.access)) throw new TypeError('invalid credential association access');
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError('invalid credential association version');
  }
  return {
    id: text(row.id, 'id'),
    principalId: text(row.principal_id, 'principal'),
    credentialKind: text(row.credential_kind, 'credential kind'),
    credentialRef: text(row.credential_ref, 'credential'),
    access: row.access,
    scopes: scopesOf(row.scopes_json),
    expiresAt: textOrNull(row.expires_at, 'expiry'),
    createdAt: text(row.created_at, 'creation time'),
    version,
    updatedAt: text(row.updated_at, 'update time'),
    revokedAt: textOrNull(row.revoked_at, 'revocation time'),
  };
};

const columns =
  'id, principal_id, credential_kind, credential_ref, access, scopes_json, expires_at, created_at, version, updated_at, revoked_at';

export const readCredentialAssociation = (
  context: TransactionContext,
  input: { readonly access: IdentityPersistenceAccess; readonly associationId: string },
): CredentialAssociation | null => {
  const row = input.access.queryRows(context, `SELECT ${columns} FROM ${table} WHERE id = ?`, [
    input.associationId,
  ])[0];
  return row === undefined ? null : associationOf(row);
};

export const readLiveCredentialAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly credentialKind: string;
    readonly credentialRef: string;
  },
): CredentialAssociation | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${columns} FROM ${table} WHERE credential_kind = ? AND credential_ref = ? AND revoked_at IS NULL`,
    [input.credentialKind, input.credentialRef],
  )[0];
  return row === undefined ? null : associationOf(row);
};

export interface CredentialAssociationPosition {
  readonly createdAt: string;
  readonly id: string;
}

export const listCredentialAssociations = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly principalId: HumanId;
    readonly associationId?: string;
    readonly after?: CredentialAssociationPosition;
    readonly limit: number;
  },
): readonly CredentialAssociation[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${columns} FROM ${table} WHERE principal_id = ?${
        input.associationId === undefined ? '' : ' AND id = ?'
      }${
        input.after === undefined ? '' : ' AND (created_at > ? OR (created_at = ? AND id > ?))'
      } ORDER BY created_at, id LIMIT ?`,
      [
        input.principalId,
        ...(input.associationId === undefined ? [] : [input.associationId]),
        ...(input.after === undefined
          ? []
          : [input.after.createdAt, input.after.createdAt, input.after.id]),
        input.limit,
      ],
    )
    .map(associationOf);

export const insertCredentialAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly principalId: HumanId;
    readonly credentialKind: string;
    readonly credentialRef: string;
    readonly associationAccess: CredentialAssociationAccess;
    readonly scopes: readonly string[] | null;
    readonly expiresAt: string | null;
    readonly createdAt: string;
    readonly decisionOperationId: string;
    readonly decisionInputDigest: string;
  },
): CredentialAssociation => {
  const id = `cra_${randomBytes(16).toString('hex')}`;
  input.access.execute(
    context,
    `INSERT INTO ${table} (id, principal_id, credential_kind, credential_ref, access, scopes_json, expires_at, created_at, decision_operation_id, decision_input_digest, version, updated_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL)`,
    [
      id,
      input.principalId,
      input.credentialKind,
      input.credentialRef,
      input.associationAccess,
      input.scopes === null ? null : JSON.stringify(input.scopes),
      input.expiresAt,
      input.createdAt,
      input.decisionOperationId,
      input.decisionInputDigest,
      input.createdAt,
    ],
  );
  const created = readCredentialAssociation(context, { access: input.access, associationId: id });
  if (created === null) throw new TypeError('credential association was not recorded');
  return created;
};

export const narrowCredentialAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly association: CredentialAssociation;
    readonly scopes: readonly string[] | null;
    readonly expiresAt: string | null;
    readonly updatedAt: string;
  },
): CredentialAssociation => {
  input.access.execute(
    context,
    `UPDATE ${table} SET scopes_json = ?, expires_at = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
    [
      input.scopes === null ? null : JSON.stringify(input.scopes),
      input.expiresAt,
      input.updatedAt,
      input.association.id,
      input.association.version,
    ],
  );
  const narrowed = readCredentialAssociation(context, {
    access: input.access,
    associationId: input.association.id,
  });
  if (narrowed?.version !== input.association.version + 1) {
    throw new TypeError('credential association changed while it was narrowed');
  }
  return narrowed;
};

export const revokeCredentialAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly association: CredentialAssociation;
    readonly revokedAt: string;
  },
): CredentialAssociation => {
  input.access.execute(
    context,
    `UPDATE ${table} SET revoked_at = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND revoked_at IS NULL`,
    [input.revokedAt, input.revokedAt, input.association.id, input.association.version],
  );
  const revoked = readCredentialAssociation(context, {
    access: input.access,
    associationId: input.association.id,
  });
  if (revoked?.revokedAt === null || revoked?.version !== input.association.version + 1) {
    throw new TypeError('credential association changed while it was revoked');
  }
  return revoked;
};

export interface AssociatedCredential {
  readonly id: string;
  readonly principalId: string;
  readonly principalKind: 'agent' | 'automation';
  readonly scopes: readonly string[];
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly revocationVersion: number;
}

export const readAssociatedCredential = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  credentialId: string,
): AssociatedCredential | null => {
  const row = access.queryRows(
    context,
    'SELECT c.id, c.principal_id, p.kind, c.scopes_json, c.expires_at, c.revoked_at, c.revocation_version FROM stendar_identity_credentials c JOIN stendar_identity_non_human_principals p ON p.id = c.principal_id WHERE c.id = ?',
    [credentialId],
  )[0];
  if (row === undefined) return null;
  const scopes: unknown =
    typeof row.scopes_json === 'string' ? parseJsonAnySpelling(row.scopes_json) : null;
  if (
    typeof row.id !== 'string' ||
    typeof row.principal_id !== 'string' ||
    (row.kind !== 'agent' && row.kind !== 'automation') ||
    !Array.isArray(scopes) ||
    !scopes.every((scope) => typeof scope === 'string') ||
    typeof row.expires_at !== 'string'
  ) {
    throw new TypeError('invalid credential record');
  }
  return {
    id: row.id,
    principalId: row.principal_id,
    principalKind: row.kind,
    scopes,
    expiresAt: row.expires_at,
    revoked: row.revoked_at !== null,
    revocationVersion: Number(row.revocation_version),
  };
};

export const principalHoldsOwnerLink = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  principalId: string,
): boolean =>
  access.queryRows(
    context,
    `SELECT 1 AS linked FROM ${table} a JOIN stendar_identity_credentials c ON c.id = a.credential_ref WHERE a.credential_kind = ? AND a.revoked_at IS NULL AND c.principal_id = ? LIMIT 1`,
    [AGENT_CREDENTIAL_KIND, principalId],
  ).length > 0;

export const credentialPrincipalHoldsOwnerLink = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  credentialId: string,
): boolean =>
  access.queryRows(
    context,
    `SELECT 1 AS linked FROM ${table} a JOIN stendar_identity_credentials c ON c.id = a.credential_ref JOIN stendar_identity_credentials target ON target.principal_id = c.principal_id WHERE a.credential_kind = ? AND a.revoked_at IS NULL AND target.id = ? LIMIT 1`,
    [AGENT_CREDENTIAL_KIND, credentialId],
  ).length > 0;
