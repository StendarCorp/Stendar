import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  CREDENTIAL_ID_PATTERN,
  CREDENTIAL_SECRET_PREFIX,
  FORMATTED_CREDENTIAL_SECRET_PATTERN,
  OperationScopeSchema,
  parseJsonAnySpelling,
} from '../../contracts/index.js';
import { countIs, type StoredRow, type TransactionContext } from '../../resources/index.js';
import {
  DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS,
  DEFAULT_WORKSPACE_ID,
  OsAccountSchema,
  type HumanId,
  type ListedCredentialsOnly,
  type OsAccount,
  type WorkspaceId,
} from '../index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';

export { CREDENTIAL_SECRET_PREFIX };
export const NON_HUMAN_PRINCIPAL_FACT_ID = 'identity.non-human-principals' as const;
export const CREDENTIAL_FACT_ID = 'identity.credentials' as const;
const credentialExpiryDayMilliseconds = 86_400_000;
const maximumCredentialLifetimeDays = 365;
const maximumCredentialScopes = 128;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const principalIdPattern = /^nhp_[0-9a-f]{32}$/u;
const credentialIdPattern = CREDENTIAL_ID_PATTERN;
const formattedSecretPattern = FORMATTED_CREDENTIAL_SECRET_PATTERN;
const dummyVerifier = new Uint8Array(32);

declare const PrincipalIdTypeId: unique symbol;
declare const CredentialIdTypeId: unique symbol;
declare const DecisionReferenceTypeId: unique symbol;

export type PrincipalId = string & { readonly [PrincipalIdTypeId]: typeof PrincipalIdTypeId };
export type CredentialId = string & { readonly [CredentialIdTypeId]: typeof CredentialIdTypeId };
export type DecisionReference = string & {
  readonly [DecisionReferenceTypeId]: typeof DecisionReferenceTypeId;
};

const branded = <A extends string>(
  value: string,
  isId: (value: string) => value is A,
  name: string,
): A => {
  if (!isId(value)) {
    throw new TypeError(`${name} is not a generated identity value`);
  }
  return value;
};

const isPrincipalId = (value: string): value is PrincipalId => principalIdPattern.test(value);
export const principalId = (value: string): PrincipalId =>
  branded(value, isPrincipalId, 'principal ID');
const isCredentialId = (value: string): value is CredentialId => credentialIdPattern.test(value);
export const credentialId = (value: string): CredentialId =>
  branded(value, isCredentialId, 'credential ID');
const isDecisionReference = (value: string): value is DecisionReference =>
  value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value);

export const decisionReference = (value: string): DecisionReference => {
  if (!isDecisionReference(value)) {
    throw new TypeError(
      'decision reference must be a nonempty printable value of at most 128 characters',
    );
  }
  return value;
};

export const NON_HUMAN_PRINCIPAL_PERSISTENCE_DEFINITION = {
  factId: NON_HUMAN_PRINCIPAL_FACT_ID,
  tableName: 'stendar_identity_non_human_principals',
  createStatement:
    "CREATE TABLE IF NOT EXISTS stendar_identity_non_human_principals (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('agent', 'automation')), display_name TEXT NOT NULL, deciding_human_id TEXT NOT NULL REFERENCES stendar_identity_humans (id), decision_reference TEXT NOT NULL, created_at TEXT NOT NULL, revocation_version INTEGER NOT NULL CHECK (revocation_version > 0), workspace_id TEXT NOT NULL REFERENCES stendar_identity_workspaces (id))",
} as const;

export const CREDENTIAL_PERSISTENCE_DEFINITION = {
  factId: CREDENTIAL_FACT_ID,
  tableName: 'stendar_identity_credentials',
  createStatement:
    'CREATE TABLE IF NOT EXISTS stendar_identity_credentials (id TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES stendar_identity_non_human_principals (id), verifier BLOB NOT NULL CHECK (length(verifier) = 32), scopes_json TEXT NOT NULL, expires_at TEXT NOT NULL, issued_at TEXT NOT NULL, revocation_version INTEGER NOT NULL CHECK (revocation_version > 0), revoked_at TEXT, version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0))',
} as const;

export const CREDENTIAL_PRINCIPAL_INDEX_DEFINITION = {
  factId: CREDENTIAL_FACT_ID,
  tableName: 'stendar_identity_credentials_principal',
  createStatement:
    'CREATE INDEX IF NOT EXISTS stendar_identity_credentials_principal ON stendar_identity_credentials (principal_id)',
} as const;

export const CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITION = {
  factId: CREDENTIAL_FACT_ID,
  tableName: 'stendar_identity_credential_os_accounts',
  createStatement:
    'CREATE TABLE IF NOT EXISTS stendar_identity_credential_os_accounts (credential_id TEXT PRIMARY KEY REFERENCES stendar_identity_credentials (id), uid INTEGER NOT NULL CHECK (uid > 0), name TEXT NOT NULL)',
} as const;

export const CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS = [
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITION,
] as const;

export const CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION = {
  factId: CREDENTIAL_FACT_ID,
  tableName: 'stendar_identity_credentials',
  createStatement:
    'ALTER TABLE stendar_identity_credentials ADD COLUMN replaced_by TEXT REFERENCES stendar_identity_credentials (id) CHECK (replaced_by IS NULL OR (replaced_by <> id AND revoked_at IS NOT NULL))',
} as const;

export const NON_HUMAN_PRINCIPAL_NAME_INDEX_PERSISTENCE_DEFINITIONS = [
  {
    factId: NON_HUMAN_PRINCIPAL_FACT_ID,
    tableName: 'stendar_identity_non_human_principals_name',
    createStatement:
      'CREATE INDEX IF NOT EXISTS stendar_identity_non_human_principals_name ON stendar_identity_non_human_principals (display_name, kind, workspace_id)',
  },
] as const;

export const CREDENTIAL_PERSISTENCE_DEFINITIONS = [
  NON_HUMAN_PRINCIPAL_PERSISTENCE_DEFINITION,
  CREDENTIAL_PERSISTENCE_DEFINITION,
  CREDENTIAL_PRINCIPAL_INDEX_DEFINITION,
] as const;

const timestampSchema = z.string().regex(timestampPattern);
export const ListedPrincipalSchema = z
  .object({
    id: z.string().regex(principalIdPattern),
    kind: z.enum(['agent', 'automation']),
    displayName: z.string().min(1).max(256),
    decidingHumanId: z.string().min(1).max(128),
    decisionReference: z.string().min(1).max(128),
    createdAt: timestampSchema,
    revocationVersion: z.number().int().positive(),
  })
  .strict();
export const ListedPrincipalsSchema = z
  .object({
    kind: z.literal('principals'),
    principals: z.array(ListedPrincipalSchema),
  })
  .strict();
export const ListedCredentialSchema = z
  .object({
    id: z.string().regex(credentialIdPattern),
    principalId: z.string().regex(principalIdPattern),
    scopes: z.array(OperationScopeSchema).max(maximumCredentialScopes),
    expiresAt: timestampSchema,
    issuedAt: timestampSchema,
    revocationVersion: z.number().int().positive(),
    revoked: z.boolean(),
    replacedBy: z.string().regex(credentialIdPattern).nullable(),
    osAccount: OsAccountSchema.optional(),
  })
  .strict();
export const ListedCredentialsSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('credentials'),
      credentials: z.array(ListedCredentialSchema),
    })
    .strict(),
  z
    .object({
      kind: z.literal('credentials-under-name'),
      credentials: z.array(ListedCredentialSchema),
      revokedCredentialsExist: z.boolean(),
    })
    .strict(),
]);

export type ListedPrincipal = z.infer<typeof ListedPrincipalSchema>;
export type ListedCredential = z.infer<typeof ListedCredentialSchema>;
export type ListedPrincipals = z.infer<typeof ListedPrincipalsSchema>;
export type ListedCredentials = z.infer<typeof ListedCredentialsSchema>;

export interface RevealedCredentialSecret {
  readonly kind: 'single-reveal';
  reveal(): string;
}

export type CredentialIssueRejectionReason =
  | 'human'
  | 'display-name'
  | 'principal-kind'
  | 'scope'
  | 'expiry'
  | 'issued-at'
  | 'os-account';

export type CredentialIssueResult =
  | {
      readonly kind: 'issued';
      readonly principal: ListedPrincipal;
      readonly credential: ListedCredential;
      readonly secret: RevealedCredentialSecret;
    }
  | { readonly kind: 'rejected'; readonly reason: CredentialIssueRejectionReason };

export type CredentialScopeChangeResult =
  | { readonly kind: 'changed'; readonly credential: ListedCredential }
  | {
      readonly kind: 'rejected';
      readonly reason: 'scope' | 'missing' | 'revoked' | 'stale-version';
    };

export type CredentialRevokeResult =
  | {
      readonly kind: 'revoked' | 'already-revoked';
      readonly credentialId: CredentialId;
      readonly revocationVersion: number;
      readonly replacedBy: CredentialId | null;
    }
  | { readonly kind: 'rejected'; readonly reason: 'missing' | 'forbidden' };

export type CredentialVerification =
  | {
      readonly kind: 'verified';
      readonly principalId: PrincipalId;
      readonly principalKind: 'agent' | 'automation';
      readonly credentialId: CredentialId;
      readonly expiresAt: string;
      readonly revocationVersion: number;
      readonly workspaceId: WorkspaceId;
      readonly scopes: readonly string[];
      readonly osAccountUid?: number;
    }
  | { readonly kind: 'rejected' };

export type CredentialReader =
  | { readonly kind: 'human'; readonly humanId: HumanId }
  | {
      readonly kind: 'principal';
      readonly principalId: PrincipalId;
      readonly credentialId: CredentialId;
    };

export type CredentialRevoker =
  | { readonly kind: 'human'; readonly humanId: HumanId }
  | { readonly kind: 'principal'; readonly principalId: PrincipalId };

export type RevocationReason =
  | { readonly kind: 'cut-off' }
  | { readonly kind: 'replaced'; readonly by: CredentialId };

interface OperationScopeSource {
  readonly access: { readonly requiredScopes: readonly string[] };
}

export const closedCredentialScopes = (
  contracts: readonly OperationScopeSource[],
): readonly string[] => {
  const scopes = new Set<string>();
  for (const contract of contracts) {
    for (const scope of contract.access.requiredScopes) scopes.add(scope);
  }
  return Object.freeze([...scopes].sort());
};

const digestEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.byteLength === right.byteLength && timingSafeEqual(left, right);

const canonicalTime = (value: string): number | undefined => {
  if (!timestampPattern.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const scopeAllowed = (scope: string, closed: ReadonlySet<string>): boolean =>
  closed.has(scope) && OperationScopeSchema.safeParse(scope).success;

const canonicalScopes = (
  scopes: readonly string[],
  closed: ReadonlySet<string>,
): readonly string[] | undefined => {
  if (scopes.length > maximumCredentialScopes) return undefined;
  const seen = new Set<string>();
  for (const scope of scopes) {
    if (typeof scope !== 'string' || seen.has(scope) || !scopeAllowed(scope, closed))
      return undefined;
    seen.add(scope);
  }
  return Object.freeze([...seen].sort());
};

const scopesColumn = (scopes: readonly string[]): string => JSON.stringify(scopes.toSorted());

const displayNameAllowed = (value: string): boolean =>
  value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);

const singleReveal = (id: CredentialId, raw: Uint8Array): RevealedCredentialSecret => {
  let bytes: Uint8Array | undefined = new Uint8Array(raw);
  return {
    kind: 'single-reveal',
    reveal: () => {
      if (bytes === undefined) throw new TypeError('credential secret was already revealed');
      const secret = `${CREDENTIAL_SECRET_PREFIX}${id}_${Buffer.from(bytes).toString('base64url')}`;
      bytes.fill(0);
      bytes = undefined;
      return secret;
    },
  };
};

const parseSecret = (
  secret: string,
): { readonly credentialId: CredentialId; readonly raw: Uint8Array } | undefined => {
  const match = formattedSecretPattern.exec(secret);
  if (match === null) return undefined;
  const raw = Buffer.from(match[2] ?? '', 'base64url');
  if (raw.byteLength !== 32 || raw.toString('base64url') !== match[2]) return undefined;
  return { credentialId: credentialId(match[1] ?? ''), raw: new Uint8Array(raw) };
};

export const sealCredentialSecret = (secret: string): RevealedCredentialSecret | undefined => {
  const parsed = parseSecret(secret);
  if (parsed === undefined) return undefined;
  const sealed = singleReveal(parsed.credentialId, parsed.raw);
  parsed.raw.fill(0);
  return sealed;
};

const verifierBytes = (value: unknown): Uint8Array | undefined => {
  if (Buffer.isBuffer(value) && value.byteLength === 32) return new Uint8Array(value);
  if (value instanceof Uint8Array && value.byteLength === 32) return new Uint8Array(value);
  return undefined;
};

interface StoredCredential {
  readonly id: CredentialId;
  readonly principalId: PrincipalId;
  readonly kind: 'agent' | 'automation';
  readonly displayName: string;
  readonly verifier: Uint8Array | undefined;
  readonly scopes: readonly string[];
  readonly scopesLegal: boolean;
  readonly expiresAt: string;
  readonly issuedAt: string;
  readonly revocationVersion: number;
  readonly revoked: boolean;
  readonly replacedBy: CredentialId | null;
  readonly version: number;
  readonly workspaceId: WorkspaceId | undefined;
  readonly osAccount: OsAccount | undefined;
}

type StoredOsAccount =
  | { readonly kind: 'unbound' }
  | { readonly kind: 'bound'; readonly account: OsAccount }
  | { readonly kind: 'malformed' };

const storedOsAccount = (row: {
  readonly os_account_uid?: unknown;
  readonly os_account_name?: unknown;
}): StoredOsAccount => {
  if (
    (row.os_account_uid === null || row.os_account_uid === undefined) &&
    (row.os_account_name === null || row.os_account_name === undefined)
  ) {
    return { kind: 'unbound' };
  }
  const parsed = OsAccountSchema.safeParse({ uid: row.os_account_uid, name: row.os_account_name });
  return parsed.success ? { kind: 'bound', account: parsed.data } : { kind: 'malformed' };
};

const listedOsAccount = (row: {
  readonly os_account_uid?: unknown;
  readonly os_account_name?: unknown;
}): { readonly osAccount?: unknown } => {
  const stored = storedOsAccount(row);
  if (stored.kind === 'unbound') return {};
  return {
    osAccount:
      stored.kind === 'bound'
        ? stored.account
        : { uid: row.os_account_uid, name: row.os_account_name },
  };
};

const readScopes = (
  value: unknown,
  closed: ReadonlySet<string>,
): { readonly scopes: readonly string[]; readonly legal: boolean } => {
  if (typeof value !== 'string') return { scopes: [], legal: false };
  const parsed: unknown = parseJsonAnySpelling(value);
  if (!Array.isArray(parsed) || parsed.some((scope) => typeof scope !== 'string')) {
    return { scopes: [], legal: false };
  }
  const scopes = parsed.filter((scope): scope is string => typeof scope === 'string');
  const normalized = canonicalScopes(scopes, closed);
  return { scopes, legal: normalized !== undefined && normalized.length === scopes.length };
};

type CredentialQueryClause = { readonly sql: string; readonly parameters: readonly unknown[] };

type AgentNameOnly = Extract<ListedCredentialsOnly, { readonly kind: 'agent-name' }>;

const agentNameNarrowing = (only: AgentNameOnly): CredentialQueryClause => {
  const named = " AND p.kind = 'agent' AND p.display_name = ?";
  return only.osAccount === null
    ? { sql: `${named} AND a.credential_id IS NULL`, parameters: [only.displayName] }
    : {
        sql: `${named} AND a.uid = ? AND a.name = ?`,
        parameters: [only.displayName, only.osAccount.uid, only.osAccount.name],
      };
};

const credentialListNarrowing = (
  only: ListedCredentialsOnly | undefined,
): CredentialQueryClause => {
  if (only === undefined) return { sql: '', parameters: [] };
  if (only.kind === 'credential-ids') {
    return {
      sql: ` AND c.id IN (${only.credentialIds.map(() => '?').join(', ')})`,
      parameters: only.credentialIds,
    };
  }
  const named = agentNameNarrowing(only);
  return { sql: `${named.sql} AND c.revoked_at IS NULL`, parameters: named.parameters };
};

const listedPrincipalOfRow = (row: StoredRow) =>
  row.decode('principal', (row) => ({
    id: row.id,
    kind: row.kind,
    displayName: row.display_name,
    decidingHumanId: row.deciding_human_id,
    decisionReference: row.decision_reference,
    createdAt: row.created_at,
    revocationVersion: row.revocation_version,
  }));

export const createCredentialOwner = (input: {
  readonly access: IdentityPersistenceAccess;
  readonly scopes: readonly string[];
  readonly compareDigests?: (left: Uint8Array, right: Uint8Array) => boolean;
}) => {
  const unique = new Set(input.scopes);
  if (unique.size !== input.scopes.length) {
    throw new TypeError('assembled credential scopes must be unique');
  }
  for (const scope of unique) {
    if (!OperationScopeSchema.safeParse(scope).success) {
      throw new TypeError('assembled credential scope is outside the operation scope grammar');
    }
  }
  const closed = unique;
  const compare = input.compareDigests ?? digestEqual;
  const activeHuman = (context: TransactionContext, id: HumanId): boolean =>
    input.access.queryRows(
      context,
      "SELECT h.id FROM stendar_identity_humans h JOIN stendar_identity_memberships m ON m.human_id = h.id WHERE h.id = ? AND h.authority_state = 'active' AND m.workspace_id = ?",
      [id, DEFAULT_WORKSPACE_ID],
    ).length === 1;

  const storedCredentialOfRow = (row: StoredRow) =>
    row.decode('credential', (row): StoredCredential | undefined => {
      if (
        typeof row.id !== 'string' ||
        typeof row.principal_id !== 'string' ||
        (row.kind !== 'agent' && row.kind !== 'automation') ||
        typeof row.display_name !== 'string' ||
        typeof row.expires_at !== 'string' ||
        typeof row.issued_at !== 'string' ||
        typeof row.workspace_id !== 'string' ||
        !Number.isSafeInteger(row.revocation_version) ||
        Number(row.revocation_version) < 1 ||
        !Number.isSafeInteger(row.version) ||
        Number(row.version) < 1
      ) {
        return undefined;
      }
      const scopes = readScopes(row.scopes_json, closed);
      const osAccount = storedOsAccount(row);
      if (osAccount.kind === 'malformed') return undefined;
      return {
        id: credentialId(row.id),
        principalId: principalId(row.principal_id),
        kind: row.kind,
        displayName: row.display_name,
        verifier: verifierBytes(row.verifier),
        scopes: scopes.scopes,
        scopesLegal: scopes.legal,
        expiresAt: row.expires_at,
        issuedAt: row.issued_at,
        revocationVersion: Number(row.revocation_version),
        revoked: row.revoked_at !== null && row.revoked_at !== undefined,
        replacedBy:
          typeof row.replaced_by === 'string' && isCredentialId(row.replaced_by)
            ? row.replaced_by
            : null,
        version: Number(row.version),
        workspaceId: row.workspace_id === DEFAULT_WORKSPACE_ID ? DEFAULT_WORKSPACE_ID : undefined,
        osAccount: osAccount.kind === 'bound' ? osAccount.account : undefined,
      };
    });

  const loadCredential = (
    context: TransactionContext,
    id: CredentialId,
  ): StoredCredential | undefined => {
    const row = input.access.queryRows(
      context,
      `SELECT c.id, c.principal_id, c.verifier, c.scopes_json, c.expires_at, c.issued_at, c.revocation_version, c.revoked_at, c.replaced_by, c.version, a.uid AS os_account_uid, a.name AS os_account_name, p.kind, p.display_name, p.workspace_id
       FROM stendar_identity_credentials c
       JOIN stendar_identity_non_human_principals p ON p.id = c.principal_id
       LEFT JOIN stendar_identity_credential_os_accounts a ON a.credential_id = c.id
       WHERE c.id = ?`,
      [id],
    ).first;
    return row === undefined ? undefined : storedCredentialOfRow(row);
  };

  const mayRevoke = (
    context: TransactionContext,
    actor: CredentialRevoker,
    credential: StoredCredential,
  ): boolean =>
    actor.kind === 'human'
      ? activeHuman(context, actor.humanId)
      : credential.principalId === actor.principalId;

  const replacementOf = (
    context: TransactionContext,
    request: {
      readonly current: StoredCredential;
      readonly actor: CredentialRevoker;
      readonly reason: RevocationReason;
    },
  ): CredentialId | null => {
    const { current, reason } = request;
    if (reason.kind === 'cut-off' || reason.by === current.id) return null;
    const replacement = loadCredential(context, reason.by);
    return replacement !== undefined &&
      !replacement.revoked &&
      replacement.kind === current.kind &&
      replacement.displayName === current.displayName &&
      replacement.workspaceId === current.workspaceId &&
      replacement.osAccount?.uid === current.osAccount?.uid &&
      replacement.osAccount?.name === current.osAccount?.name &&
      mayRevoke(context, request.actor, replacement)
      ? replacement.id
      : null;
  };

  const listedCredential = (record: StoredCredential): ListedCredential =>
    ListedCredentialSchema.parse({
      id: record.id,
      principalId: record.principalId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
      issuedAt: record.issuedAt,
      revocationVersion: record.revocationVersion,
      revoked: record.revoked,
      replacedBy: record.replacedBy,
      ...(record.osAccount === undefined ? {} : { osAccount: record.osAccount }),
    });

  const listPrincipalRows = (context: TransactionContext, reader: CredentialReader) => {
    if (reader.kind === 'human') {
      return input.access.queryRows(
        context,
        `SELECT p.id, p.kind, p.display_name, p.deciding_human_id, p.decision_reference, p.created_at, p.revocation_version
         FROM stendar_identity_non_human_principals p
         JOIN stendar_identity_memberships m ON m.workspace_id = p.workspace_id
         JOIN stendar_identity_humans h ON h.id = m.human_id
         WHERE m.human_id = ? AND h.authority_state = 'active'
         ORDER BY p.created_at, p.id`,
        [reader.humanId],
      );
    }
    return input.access.queryRows(
      context,
      `SELECT p.id, p.kind, p.display_name, p.deciding_human_id, p.decision_reference, p.created_at, p.revocation_version
       FROM stendar_identity_non_human_principals p
       JOIN stendar_identity_credentials c ON c.principal_id = p.id
       WHERE p.id = ? AND c.id = ?
       ORDER BY p.created_at, p.id`,
      [reader.principalId, reader.credentialId],
    );
  };

  const listedCredentialOfRow = (row: StoredRow) =>
    row.decode('credential', (row) => {
      const scopes = readScopes(row.scopes_json, closed);
      return {
        id: row.id,
        principalId: row.principal_id,
        scopes: scopes.scopes,
        expiresAt: row.expires_at,
        issuedAt: row.issued_at,
        revocationVersion: row.revocation_version,
        revoked: row.revoked_at !== null && row.revoked_at !== undefined,
        replacedBy: row.replaced_by,
        ...listedOsAccount(row),
      };
    });

  const credentialReaderScope = (reader: CredentialReader): CredentialQueryClause =>
    reader.kind === 'human'
      ? {
          sql: `FROM stendar_identity_credentials c
         LEFT JOIN stendar_identity_credential_os_accounts a ON a.credential_id = c.id
         JOIN stendar_identity_non_human_principals p ON p.id = c.principal_id
         JOIN stendar_identity_memberships m ON m.workspace_id = p.workspace_id
         JOIN stendar_identity_humans h ON h.id = m.human_id
         WHERE m.human_id = ? AND h.authority_state = 'active'`,
          parameters: [reader.humanId],
        }
      : {
          sql: `FROM stendar_identity_credentials c
         LEFT JOIN stendar_identity_credential_os_accounts a ON a.credential_id = c.id
         JOIN stendar_identity_non_human_principals p ON p.id = c.principal_id
         WHERE c.principal_id = ? AND c.id = ?`,
          parameters: [reader.principalId, reader.credentialId],
        };

  const listCredentialRows = (
    context: TransactionContext,
    reader: CredentialReader,
    only: ListedCredentialsOnly | undefined,
  ) => {
    const scope = credentialReaderScope(reader);
    const narrowed = credentialListNarrowing(only);
    return input.access.queryRows(
      context,
      `SELECT c.id, c.principal_id, c.scopes_json, c.expires_at, c.issued_at, c.revocation_version, c.revoked_at, c.replaced_by, a.uid AS os_account_uid, a.name AS os_account_name
         ${scope.sql}${narrowed.sql}
         ORDER BY c.issued_at, c.id`,
      [...scope.parameters, ...narrowed.parameters],
    );
  };

  const revokedUnderNameExists = (
    context: TransactionContext,
    reader: CredentialReader,
    only: AgentNameOnly,
  ): boolean => {
    const scope = credentialReaderScope(reader);
    const named = agentNameNarrowing(only);
    return (
      input.access.queryRows(
        context,
        `SELECT c.id
         ${scope.sql}${named.sql} AND c.revoked_at IS NOT NULL
         LIMIT 1`,
        [...scope.parameters, ...named.parameters],
      ).length === 1
    );
  };

  return {
    issueCredential: (
      context: TransactionContext,
      request: {
        readonly kind: 'agent' | 'automation';
        readonly displayName: string;
        readonly decidingHumanId: HumanId;
        readonly decisionReference: DecisionReference;
        readonly scopes: readonly string[];
        readonly issuedAt: string;
        readonly expiresAt?: string;
        readonly osAccount?: OsAccount;
      },
    ): CredentialIssueResult => {
      if (request.kind !== 'agent' && request.kind !== 'automation') {
        return { kind: 'rejected', reason: 'principal-kind' };
      }
      if (typeof request.displayName !== 'string' || !displayNameAllowed(request.displayName)) {
        return { kind: 'rejected', reason: 'display-name' };
      }
      const issuedMs = canonicalTime(request.issuedAt);
      if (issuedMs === undefined) return { kind: 'rejected', reason: 'issued-at' };
      const expiresMs =
        request.expiresAt === undefined
          ? issuedMs + DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS
          : canonicalTime(request.expiresAt);
      if (
        expiresMs === undefined ||
        expiresMs <= issuedMs ||
        expiresMs > issuedMs + maximumCredentialLifetimeDays * credentialExpiryDayMilliseconds
      ) {
        return { kind: 'rejected', reason: 'expiry' };
      }
      const scopes = canonicalScopes(request.scopes, closed);
      if (scopes === undefined) return { kind: 'rejected', reason: 'scope' };
      if (!activeHuman(context, request.decidingHumanId)) {
        return { kind: 'rejected', reason: 'human' };
      }
      const osAccount =
        request.osAccount === undefined ? undefined : OsAccountSchema.safeParse(request.osAccount);
      if (osAccount !== undefined && !osAccount.success) {
        return { kind: 'rejected', reason: 'os-account' };
      }
      const issuedPrincipalId = principalId(`nhp_${randomBytes(16).toString('hex')}`);
      const issuedCredentialId = credentialId(`ncr_${randomBytes(16).toString('hex')}`);
      const raw = randomBytes(32);
      try {
        const verifier = createHash('sha256').update(raw).digest();
        const issuedAt = new Date(issuedMs).toISOString();
        const expiresAt = new Date(expiresMs).toISOString();
        input.access.execute(
          context,
          'INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
          [
            issuedPrincipalId,
            request.kind,
            request.displayName,
            request.decidingHumanId,
            request.decisionReference,
            issuedAt,
            DEFAULT_WORKSPACE_ID,
          ],
        );
        input.access.execute(
          context,
          'INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL)',
          [
            issuedCredentialId,
            issuedPrincipalId,
            verifier,
            scopesColumn(scopes),
            expiresAt,
            issuedAt,
          ],
        );
        if (osAccount !== undefined) {
          input.access.execute(
            context,
            'INSERT INTO stendar_identity_credential_os_accounts (credential_id, uid, name) VALUES (?, ?, ?)',
            [issuedCredentialId, osAccount.data.uid, osAccount.data.name],
          );
        }
        const principal = ListedPrincipalSchema.parse({
          id: issuedPrincipalId,
          kind: request.kind,
          displayName: request.displayName,
          decidingHumanId: request.decidingHumanId,
          decisionReference: request.decisionReference,
          createdAt: issuedAt,
          revocationVersion: 1,
        });
        const credential = ListedCredentialSchema.parse({
          id: issuedCredentialId,
          principalId: issuedPrincipalId,
          scopes,
          expiresAt,
          issuedAt,
          revocationVersion: 1,
          revoked: false,
          replacedBy: null,
          ...(osAccount === undefined ? {} : { osAccount: osAccount.data }),
        });
        return {
          kind: 'issued',
          principal,
          credential,
          secret: singleReveal(issuedCredentialId, raw),
        };
      } finally {
        raw.fill(0);
      }
    },
    changeCredentialScopes: (
      context: TransactionContext,
      request: {
        readonly credentialId: CredentialId;
        readonly scopes: readonly string[];
        readonly expectedVersion?: number;
      },
    ): CredentialScopeChangeResult => {
      const scopes = canonicalScopes(request.scopes, closed);
      if (scopes === undefined) return { kind: 'rejected', reason: 'scope' };
      const current = loadCredential(context, request.credentialId);
      if (current === undefined) return { kind: 'rejected', reason: 'missing' };
      if (current.revoked) return { kind: 'rejected', reason: 'revoked' };
      const expectedVersion = request.expectedVersion ?? current.version;
      if (
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1 ||
        current.version !== expectedVersion
      ) {
        return { kind: 'rejected', reason: 'stale-version' };
      }
      input.access.execute(
        context,
        'UPDATE stendar_identity_credentials SET scopes_json = ?, version = version + 1 WHERE id = ? AND revoked_at IS NULL AND version = ?',
        [scopesColumn(scopes), request.credentialId, expectedVersion],
      );
      if (!countIs(input.access.queryRows(context, 'SELECT changes() AS count').only, 1)) {
        return {
          kind: 'rejected',
          reason: request.expectedVersion === undefined ? 'revoked' : 'stale-version',
        };
      }
      const updated = loadCredential(context, request.credentialId);
      if (updated === undefined) return { kind: 'rejected', reason: 'missing' };
      return { kind: 'changed', credential: listedCredential(updated) };
    },
    revokeCredential: (
      context: TransactionContext,
      request: {
        readonly credentialId: CredentialId;
        readonly actor: CredentialRevoker;
        readonly reason: RevocationReason;
        readonly revokedAt: string;
      },
    ): CredentialRevokeResult => {
      const revokedAt = canonicalTime(request.revokedAt);
      if (revokedAt === undefined) return { kind: 'rejected', reason: 'forbidden' };
      const current = loadCredential(context, request.credentialId);
      if (current === undefined) {
        return {
          kind: 'rejected',
          reason: request.actor.kind === 'principal' ? 'forbidden' : 'missing',
        };
      }
      if (!mayRevoke(context, request.actor, current)) {
        return { kind: 'rejected', reason: 'forbidden' };
      }
      if (current.revoked && (current.replacedBy === null || request.reason.kind !== 'cut-off')) {
        return {
          kind: 'already-revoked',
          credentialId: current.id,
          revocationVersion: current.revocationVersion,
          replacedBy: current.replacedBy,
        };
      }
      const replacedBy = replacementOf(context, {
        current,
        actor: request.actor,
        reason: request.reason,
      });
      input.access.execute(
        context,
        'UPDATE stendar_identity_credentials SET revocation_version = revocation_version + 1, revoked_at = coalesce(revoked_at, ?), replaced_by = ? WHERE id = ? AND revocation_version = ?',
        [new Date(revokedAt).toISOString(), replacedBy, current.id, current.revocationVersion],
      );
      const changes = input.access.queryRows(context, 'SELECT changes() AS count');
      const updated = loadCredential(context, current.id);
      if (updated?.revoked !== true) return { kind: 'rejected', reason: 'missing' };
      return {
        kind: countIs(changes.only, 1) ? 'revoked' : 'already-revoked',
        credentialId: updated.id,
        revocationVersion: updated.revocationVersion,
        replacedBy: updated.replacedBy,
      };
    },
    verifyCredential: (
      context: TransactionContext,
      request: { readonly secret: string; readonly now: string },
    ): CredentialVerification => {
      const parsed = typeof request.secret === 'string' ? parseSecret(request.secret) : undefined;
      const digest = createHash('sha256')
        .update(parsed === undefined ? Buffer.from(String(request.secret)) : parsed.raw)
        .digest();
      const record =
        parsed === undefined ? undefined : loadCredential(context, parsed.credentialId);
      const verifier = record?.verifier ?? dummyVerifier;
      const matches = compare(new Uint8Array(digest), verifier);
      const now = canonicalTime(request.now);
      const issued = record === undefined ? undefined : canonicalTime(record.issuedAt);
      const expires = record === undefined ? undefined : canonicalTime(record.expiresAt);
      if (
        !matches ||
        record === undefined ||
        !record.scopesLegal ||
        record.revoked ||
        record.workspaceId !== DEFAULT_WORKSPACE_ID ||
        now === undefined ||
        issued === undefined ||
        expires === undefined ||
        now < issued ||
        now >= expires
      ) {
        return { kind: 'rejected' };
      }
      return {
        kind: 'verified',
        principalId: record.principalId,
        principalKind: record.kind,
        credentialId: record.id,
        expiresAt: record.expiresAt,
        revocationVersion: record.revocationVersion,
        workspaceId: record.workspaceId,
        scopes: record.scopes,
        ...(record.osAccount === undefined ? {} : { osAccountUid: record.osAccount.uid }),
      };
    },
    listPrincipals: (context: TransactionContext, reader: CredentialReader): ListedPrincipals =>
      ListedPrincipalsSchema.parse({
        kind: 'principals',
        principals: listPrincipalRows(context, reader).map((row) => listedPrincipalOfRow(row)),
      }),
    listCredentials: (
      context: TransactionContext,
      reader: CredentialReader,
      only?: ListedCredentialsOnly,
    ): ListedCredentials => {
      const credentials = listCredentialRows(context, reader, only).map((row) =>
        listedCredentialOfRow(row),
      );
      return ListedCredentialsSchema.parse(
        only?.kind === 'agent-name'
          ? {
              kind: 'credentials-under-name',
              credentials,
              revokedCredentialsExist: revokedUnderNameExists(context, reader, only),
            }
          : { kind: 'credentials', credentials },
      );
    },
  };
};

export type CredentialOwner = ReturnType<typeof createCredentialOwner>;

const credentialIdOfRow = (row: StoredRow) =>
  row.decode('credential', ({ id }): CredentialId => {
    if (typeof id !== 'string') throw new TypeError('stored credential has no ID');
    return credentialId(id);
  });

export const activeCredentialsWithTerms = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly principalKind: 'agent' | 'automation';
    readonly displayName: string;
    readonly scopes: readonly string[];
    readonly osAccount: OsAccount | null;
    readonly now: number;
    readonly limit: number;
  },
): readonly CredentialId[] => {
  const osAccount =
    input.osAccount === null
      ? { sql: 'a.credential_id IS NULL', parameters: [] }
      : {
          sql: 'a.uid = ? AND a.name = ?',
          parameters: [input.osAccount.uid, input.osAccount.name],
        };
  return input.access
    .queryRows(
      context,
      `SELECT c.id FROM stendar_identity_credentials c
       JOIN stendar_identity_non_human_principals p ON p.id = c.principal_id
       LEFT JOIN stendar_identity_credential_os_accounts a ON a.credential_id = c.id
       WHERE p.kind = ? AND p.display_name = ? AND p.workspace_id = ? AND c.scopes_json = ? AND c.revoked_at IS NULL AND c.expires_at > ? AND ${osAccount.sql}
       ORDER BY c.rowid LIMIT ?`,
      [
        input.principalKind,
        input.displayName,
        DEFAULT_WORKSPACE_ID,
        scopesColumn(input.scopes),
        new Date(input.now).toISOString(),
        ...osAccount.parameters,
        input.limit,
      ],
    )
    .map((row) => credentialIdOfRow(row));
};

type CredentialIssueRequest = Parameters<CredentialOwner['issueCredential']>[1];
type CredentialScopeRequest = Parameters<CredentialOwner['changeCredentialScopes']>[1];
type CredentialRevokeRequest = Parameters<CredentialOwner['revokeCredential']>[1];

export class CredentialChangeRejected extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`credential change rejected: ${reason}`);
    this.name = 'CredentialChangeRejected';
    this.reason = reason;
  }
}

export interface CredentialDisclosure {
  secret?: RevealedCredentialSecret;
  credentialId?: CredentialId;
  issued?: { readonly principalId: string; readonly osAccount: OsAccount | null };
}

export const applyAcceptedCredentialChange = (
  context: TransactionContext,
  input: {
    readonly owner: CredentialOwner;
    readonly disclosure: CredentialDisclosure;
    readonly change:
      | { readonly kind: 'issue'; readonly request: CredentialIssueRequest }
      | { readonly kind: 'change-scopes'; readonly request: CredentialScopeRequest };
  },
): void => {
  if (input.change.kind === 'issue') {
    const result = input.owner.issueCredential(context, input.change.request);
    if (result.kind === 'rejected') {
      throw new CredentialChangeRejected(result.reason);
    }
    input.disclosure.secret = result.secret;
    input.disclosure.credentialId = credentialId(result.credential.id);
    input.disclosure.issued = {
      principalId: result.principal.id,
      osAccount: result.credential.osAccount ?? null,
    };
    return;
  }
  const result = input.owner.changeCredentialScopes(context, input.change.request);
  if (result.kind === 'rejected') {
    throw new CredentialChangeRejected(result.reason);
  }
  input.disclosure.credentialId = credentialId(result.credential.id);
};

export const revokeCredential = (
  context: TransactionContext,
  input: { readonly owner: CredentialOwner; readonly request: CredentialRevokeRequest },
): void => {
  const result = input.owner.revokeCredential(context, input.request);
  if (result.kind === 'rejected') {
    throw new TypeError(`credential revocation rejected: ${result.reason}`);
  }
};
