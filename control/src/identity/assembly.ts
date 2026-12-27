import { RefusedValueError } from '../contracts/index.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  attemptRead,
  countIs,
  damaged,
  derivationProfileNamed,
  PASSPHRASE_SCRYPT_PROFILE_ID,
  passphraseDerivationProfiles,
  StorageTransactionError,
  StoredFactError,
  type StoredRow,
  type PassphraseDerivationResource,
  type PassphraseProfileId,
  type ProductDatabaseResource,
  type StoredColumns,
  type StoredRows,
  type TransactionContext,
  type TrustedClockResource,
} from '../resources/index.js';
import {
  DEFAULT_WORKSPACE_ID,
  PASSPHRASE_ENCODING_VERSION,
  encodePassphrase,
  type FirstHumanIdentity,
  type HumanId,
  type VerificationResult,
  type WorkspaceId,
  humanId,
  workspaceId,
} from './index.js';
import {
  AUTHENTICATION_THROTTLE_FACT_ID,
  AUTHENTICATION_THROTTLE_PERSISTENCE_DEFINITION,
  createAuthenticationThrottle,
  type AuthenticationAdmissionController,
} from './throttle/assembly.js';

export const IDENTITY_FACT_IDS = {
  humans: 'identity.humans',
  authenticators: 'identity.authenticators',
  authenticationThrottle: AUTHENTICATION_THROTTLE_FACT_ID,
  workspaces: 'identity.workspaces',
} as const;

export const IDENTITY_PERSISTENCE_DEFINITIONS = [
  {
    factId: IDENTITY_FACT_IDS.humans,
    tableName: 'stendar_identity_humans',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_identity_humans (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, authority_state TEXT NOT NULL CHECK (authority_state IN ('active', 'inactive')), authority_epoch INTEGER NOT NULL CHECK (authority_epoch > 0), created_at TEXT NOT NULL)",
  },
  {
    factId: IDENTITY_FACT_IDS.workspaces,
    tableName: 'stendar_identity_workspaces',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_identity_workspaces (id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state = 'open'))",
  },
  {
    factId: IDENTITY_FACT_IDS.workspaces,
    tableName: 'stendar_identity_memberships',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_identity_memberships (workspace_id TEXT NOT NULL REFERENCES stendar_identity_workspaces(id), human_id TEXT NOT NULL REFERENCES stendar_identity_humans(id), PRIMARY KEY (workspace_id, human_id))',
  },
  {
    factId: IDENTITY_FACT_IDS.authenticators,
    tableName: 'stendar_identity_passphrase_authenticators',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_identity_passphrase_authenticators (human_id TEXT PRIMARY KEY REFERENCES stendar_identity_humans(id), method TEXT NOT NULL CHECK (method = 'passphrase'), profile_id TEXT NOT NULL, encoding_version TEXT NOT NULL, salt BLOB NOT NULL, verifier BLOB NOT NULL, credential_version INTEGER NOT NULL CHECK (credential_version > 0), revocation_version INTEGER NOT NULL CHECK (revocation_version >= 0))",
  },
  AUTHENTICATION_THROTTLE_PERSISTENCE_DEFINITION,
] as const;

export interface IdentityPersistenceAccess {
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

const countOfRow = (row: StoredRow) => row.column('count', 'count', z.number().int().nonnegative());

const authorityStateOfRow = (row: StoredRow) =>
  row.decode('user', (row): 'active' | 'inactive' => {
    if (row.authority_state === 'active' || row.authority_state === 'inactive') {
      return row.authority_state;
    }
    throw new RefusedValueError('invalid human authority state');
  });

const humanAuthorityFromRow = (row: StoredRow) =>
  row.decode('user', (row): { readonly state: 'active' | 'inactive'; readonly epoch: number } => {
    if (
      (row.authority_state === 'active' || row.authority_state === 'inactive') &&
      Number.isSafeInteger(row.authority_epoch) &&
      Number(row.authority_epoch) > 0
    ) {
      return { state: row.authority_state, epoch: Number(row.authority_epoch) };
    }
    throw new StoredFactError({ message: 'invalid human authority record' });
  });

export const readRegisteredHuman = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  id: HumanId,
): 'active' | 'inactive' | 'missing' => {
  const row = access.queryRows(
    context,
    'SELECT authority_state FROM stendar_identity_humans WHERE id = ?',
    [id],
  ).first;
  return row === undefined ? 'missing' : authorityStateOfRow(row);
};

export const readHumanAuthority = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  id: HumanId,
):
  | { readonly state: 'active' | 'inactive'; readonly epoch: number }
  | { readonly state: 'missing' } => {
  const row = access.queryRows(
    context,
    'SELECT authority_state, authority_epoch FROM stendar_identity_humans WHERE id = ?',
    [id],
  ).first;
  return row === undefined ? { state: 'missing' } : humanAuthorityFromRow(row);
};

const PRINCIPAL_DISPLAY_NAME_MAXIMUM_LENGTH = 256;

export interface PrincipalReference {
  readonly kind: 'human' | 'agent' | 'automation';
  readonly id: string;
}

export interface PrincipalSummary extends PrincipalReference {
  readonly displayName: string | null;
}

const displayNameOfRow = (row: StoredRow) => row.column('user', 'display_name', z.string());

export const readPrincipalSummary = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  principal: PrincipalReference,
): PrincipalSummary => {
  const row =
    principal.kind === 'human'
      ? access.queryRows(context, 'SELECT display_name FROM stendar_identity_humans WHERE id = ?', [
          principal.id,
        ]).first
      : access.queryRows(
          context,
          'SELECT display_name FROM stendar_identity_non_human_principals WHERE id = ? AND kind = ?',
          [principal.id, principal.kind],
        ).first;
  const stored = row === undefined ? null : attemptRead(() => displayNameOfRow(row));
  const displayName = stored?.kind === 'read' ? stored.fact : null;
  return {
    kind: principal.kind,
    id: principal.id,
    displayName:
      displayName !== null &&
      displayName.trim().length > 0 &&
      displayName.length <= PRINCIPAL_DISPLAY_NAME_MAXIMUM_LENGTH
        ? displayName
        : null,
  };
};

export const countRegisteredHumans = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
): number =>
  countOfRow(
    access.queryRows(context, 'SELECT COUNT(*) AS count FROM stendar_identity_humans').only,
  );

export const commitEnrollmentHuman = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly human: {
      readonly id: HumanId;
      readonly displayName: string;
      readonly createdAt: string;
    };
  },
): void => {
  if (input.human.id.length === 0 || !input.human.displayName || !input.human.createdAt) {
    throw new TypeError('first human fields must be nonempty');
  }
  if (
    input.access.queryRows(context, 'SELECT id FROM stendar_identity_humans LIMIT 1').length !==
      0 ||
    input.access.queryRows(context, 'SELECT id FROM stendar_identity_workspaces LIMIT 1').length !==
      0
  ) {
    throw new TypeError('first human or workspace already exists');
  }
  input.access.execute(
    context,
    "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, ?, 'active', 1, ?)",
    [input.human.id, input.human.displayName, input.human.createdAt],
  );
  input.access.execute(
    context,
    "INSERT INTO stendar_identity_workspaces (id, state) VALUES (?, 'open')",
    [DEFAULT_WORKSPACE_ID],
  );
  input.access.execute(
    context,
    'INSERT INTO stendar_identity_memberships (workspace_id, human_id) VALUES (?, ?)',
    [DEFAULT_WORKSPACE_ID, input.human.id],
  );
};

export const commitEnrollmentAuthenticator = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly humanId: HumanId;
    readonly salt: Uint8Array;
    readonly verifier: Uint8Array;
  },
): void => {
  const profile = passphraseDerivationProfiles.get(PASSPHRASE_SCRYPT_PROFILE_ID);
  if (
    profile === undefined ||
    input.salt.byteLength !== profile.saltBytes ||
    input.verifier.byteLength !== profile.verifierBytes ||
    readRegisteredHuman(context, input.access, input.humanId) !== 'active'
  ) {
    throw new TypeError('invalid enrollment authenticator');
  }
  input.access.execute(
    context,
    "INSERT INTO stendar_identity_passphrase_authenticators (human_id, method, profile_id, encoding_version, salt, verifier, credential_version, revocation_version) VALUES (?, 'passphrase', ?, ?, ?, ?, 1, 0)",
    [
      input.humanId,
      PASSPHRASE_SCRYPT_PROFILE_ID,
      PASSPHRASE_ENCODING_VERSION,
      Buffer.from(input.salt),
      Buffer.from(input.verifier),
    ],
  );
};

export const recoverAuthenticator = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly humanId: HumanId;
    readonly expectedCredentialVersion: number;
    readonly expectedRevocationVersion: number;
    readonly profileId: PassphraseProfileId;
    readonly salt: Uint8Array;
    readonly verifier: Uint8Array;
  },
): void => {
  const profile = passphraseDerivationProfiles.get(input.profileId);
  if (
    profile === undefined ||
    input.salt.byteLength !== profile.saltBytes ||
    input.verifier.byteLength !== profile.verifierBytes
  ) {
    throw new TypeError('invalid replacement authenticator');
  }
  input.access.execute(
    context,
    'UPDATE stendar_identity_passphrase_authenticators SET profile_id = ?, encoding_version = ?, salt = ?, verifier = ?, credential_version = credential_version + 1, revocation_version = revocation_version + 1 WHERE human_id = ? AND credential_version = ? AND revocation_version = ?',
    [
      input.profileId,
      PASSPHRASE_ENCODING_VERSION,
      Buffer.from(input.salt),
      Buffer.from(input.verifier),
      input.humanId,
      input.expectedCredentialVersion,
      input.expectedRevocationVersion,
    ],
  );
  if (!countIs(input.access.queryRows(context, 'SELECT changes() AS count').only, 1)) {
    throw new TypeError('authenticator recovery versions are stale');
  }
};

interface PassphraseRecord {
  readonly profileId: PassphraseProfileId;
  readonly salt: Buffer;
  readonly verifier: Buffer;
  readonly credentialVersion: number;
  readonly revocationVersion: number;
}

const parseRecord = (
  row: StoredColumns,
  profiles: typeof passphraseDerivationProfiles,
): PassphraseRecord | VerificationResult => {
  if (row.method !== 'passphrase' || row.encoding_version !== PASSPHRASE_ENCODING_VERSION)
    return { kind: 'invalid-record', reason: 'invalid-encoding' };
  const profile =
    typeof row.profile_id === 'string'
      ? derivationProfileNamed(profiles, row.profile_id)
      : undefined;
  if (profile === undefined) return { kind: 'invalid-record', reason: 'unknown-profile' };
  if (!Buffer.isBuffer(row.salt) || row.salt.byteLength !== profile.saltBytes)
    return { kind: 'invalid-record', reason: 'invalid-salt' };
  if (!Buffer.isBuffer(row.verifier) || row.verifier.byteLength !== profile.verifierBytes)
    return { kind: 'invalid-record', reason: 'invalid-verifier' };
  if (
    !Number.isSafeInteger(row.credential_version) ||
    Number(row.credential_version) < 1 ||
    !Number.isSafeInteger(row.revocation_version) ||
    Number(row.revocation_version) < 0
  )
    return { kind: 'invalid-record', reason: 'invalid-encoding' };
  return {
    profileId: profile.id,
    salt: row.salt,
    verifier: row.verifier,
    credentialVersion: Number(row.credential_version),
    revocationVersion: Number(row.revocation_version),
  };
};

const currentAuthenticatorFromRow = (row: StoredRow) =>
  row.decode('credential', (row) =>
    z
      .object({
        credential_version: z.number().int(),
        revocation_version: z.number().int(),
        authority_state: z.enum(['active', 'inactive']),
      })
      .parse(row),
  );

const firstHumanFromRow = (row: StoredRow) =>
  row.decode('user', (row): Omit<FirstHumanIdentity, 'workspace'> => {
    if (
      typeof row.id !== 'string' ||
      typeof row.display_name !== 'string' ||
      (row.authority_state !== 'active' && row.authority_state !== 'inactive') ||
      typeof row.authority_epoch !== 'number' ||
      typeof row.created_at !== 'string'
    ) {
      throw new RefusedValueError('invalid first human record');
    }
    return {
      id: humanId(row.id),
      displayName: row.display_name,
      authorityState: row.authority_state,
      authorityEpoch: row.authority_epoch,
      createdAt: row.created_at,
    };
  });

const openWorkspaceIdOfRow = (row: StoredRow) =>
  row.decode('user', (row): WorkspaceId => {
    if (row.state !== 'open') throw new RefusedValueError('first human workspace missing');
    if (typeof row.id !== 'string') throw new RefusedValueError('invalid first human record');
    return workspaceId(row.id);
  });

const memberIdOfRow = (row: StoredRow) =>
  row.decode('user', (row): HumanId => {
    if (typeof row.human_id !== 'string') throw new RefusedValueError('invalid first human record');
    return humanId(row.human_id);
  });

export const createIdentityOwner = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess;
  readonly derivation: PassphraseDerivationResource;
  readonly clock: TrustedClockResource;
  readonly admission: AuthenticationAdmissionController;
  readonly profiles?: typeof passphraseDerivationProfiles;
  readonly runtimeEpoch?: string;
}) => {
  const profiles = input.profiles ?? passphraseDerivationProfiles;
  const throttle = createAuthenticationThrottle({
    resource: input.resource,
    access: input.access,
    clock: input.clock,
    admission: input.admission,
    ...(input.runtimeEpoch === undefined ? {} : { runtimeEpoch: input.runtimeEpoch }),
  });
  const passphraseRecordFromRow = (row: StoredRow) =>
    row.decode('credential', (row) => parseRecord(row, profiles));
  const readRecord = (id: HumanId) =>
    input.resource.read((context) =>
      Effect.sync(() => {
        const row = input.access.queryRows(
          context,
          'SELECT method, profile_id, encoding_version, salt, verifier, credential_version, revocation_version FROM stendar_identity_passphrase_authenticators WHERE human_id = ?',
          [id],
        ).first;
        if (row === undefined) return null;
        const record = passphraseRecordFromRow(row);
        if ('kind' in record && record.kind === 'invalid-record') {
          damaged(context, 'credential', new StoredFactError({ message: record.reason }));
        }
        return record;
      }),
    );
  return {
    readFirstHuman: (): Effect.Effect<FirstHumanIdentity | null, StorageTransactionError> =>
      input.resource.read((context) =>
        Effect.sync(() => {
          const row = input.access.queryRows(
            context,
            'SELECT id, display_name, authority_state, authority_epoch, created_at FROM stendar_identity_humans LIMIT 1',
          ).first;
          if (row === undefined) return null;
          const workspace = input.access.queryRows(
            context,
            "SELECT id, state FROM stendar_identity_workspaces WHERE id = 'default'",
          ).first;
          if (workspace === undefined) {
            throw damaged(context, 'user', new TypeError('first human workspace missing'));
          }
          const openWorkspaceId = openWorkspaceIdOfRow(workspace);
          const memberHumanIds = input.access
            .queryRows(
              context,
              'SELECT human_id FROM stendar_identity_memberships WHERE workspace_id = ?',
              [openWorkspaceId],
            )
            .map((row) => memberIdOfRow(row));
          return {
            ...firstHumanFromRow(row),
            workspace: { id: openWorkspaceId, state: 'open', memberIds: memberHumanIds },
          };
        }),
      ),
    verifyPassphrase: (request: {
      readonly humanId: HumanId;
      readonly secret: unknown;
    }): Effect.Effect<VerificationResult, StorageTransactionError> =>
      throttle.withCredentialAdmission(
        request.humanId,
        Effect.gen(function* () {
          const encoding = encodePassphrase(request.secret);
          if (encoding.kind !== 'encoded') return encoding;
          const record = yield* readRecord(request.humanId);
          if (record === null) return { kind: 'wrong-secret' };
          if ('kind' in record) return record;
          return yield* throttle.finishAdmission<
            VerificationResult,
            StorageTransactionError,
            never
          >(
            request.humanId,
            Effect.gen(function* () {
              const derived = yield* throttle.runDerivation(
                input.derivation.derive({
                  normalizedSecret: encoding.bytes,
                  salt: record.salt,
                  profileId: record.profileId,
                }),
              );
              if (derived.kind === 'admission-limited') {
                return { value: derived, completion: 'dependency-failure' } as const;
              }
              if (
                derived.kind !== 'derived' ||
                derived.verifier.byteLength !== record.verifier.byteLength
              ) {
                return {
                  value: { kind: 'dependency-failure' } as const,
                  completion: 'dependency-failure',
                } as const;
              }
              const matched = timingSafeEqual(Buffer.from(derived.verifier), record.verifier);
              if (matched && record.profileId !== PASSPHRASE_SCRYPT_PROFILE_ID) {
                const profile = passphraseDerivationProfiles.get(PASSPHRASE_SCRYPT_PROFILE_ID)!;
                const salt = randomBytes(profile.saltBytes);
                const upgraded = yield* throttle.runDerivation(
                  input.derivation.derive({
                    normalizedSecret: encoding.bytes,
                    salt,
                    profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
                  }),
                );
                if (upgraded.kind === 'admission-limited') {
                  return { value: upgraded, completion: 'dependency-failure' } as const;
                }
                if (
                  upgraded.kind !== 'derived' ||
                  upgraded.verifier.byteLength !== profile.verifierBytes
                ) {
                  return {
                    value: { kind: 'dependency-failure' } as const,
                    completion: 'dependency-failure',
                  } as const;
                }
                const result = yield* input.resource.write((context) =>
                  Effect.sync(() => {
                    const row = input.access.queryRows(
                      context,
                      'SELECT a.credential_version, a.revocation_version, h.authority_state FROM stendar_identity_passphrase_authenticators a JOIN stendar_identity_humans h ON h.id = a.human_id WHERE a.human_id = ?',
                      [request.humanId],
                    ).first;
                    const current = row === undefined ? null : currentAuthenticatorFromRow(row);
                    if (
                      current?.credential_version !== record.credentialVersion ||
                      current.revocation_version !== record.revocationVersion ||
                      current.authority_state !== 'active'
                    )
                      return { kind: 'credential-stale' } as const;
                    input.access.execute(
                      context,
                      'UPDATE stendar_identity_passphrase_authenticators SET profile_id = ?, salt = ?, verifier = ?, credential_version = credential_version + 1 WHERE human_id = ? AND credential_version = ? AND revocation_version = ?',
                      [
                        PASSPHRASE_SCRYPT_PROFILE_ID,
                        salt,
                        Buffer.from(upgraded.verifier),
                        request.humanId,
                        record.credentialVersion,
                        record.revocationVersion,
                      ],
                    );
                    return countIs(
                      input.access.queryRows(context, 'SELECT changes() AS count').only,
                      1,
                    )
                      ? ({ kind: 'verified', humanId: request.humanId } as const)
                      : ({ kind: 'credential-stale' } as const);
                  }),
                );
                return {
                  value: result,
                  completion: result.kind === 'verified' ? 'success' : 'credential-stale',
                } as const;
              }
              const result = yield* input.resource.read((context) =>
                Effect.sync(() => {
                  const row = input.access.queryRows(
                    context,
                    'SELECT a.credential_version, a.revocation_version, h.authority_state, h.authority_epoch FROM stendar_identity_passphrase_authenticators a JOIN stendar_identity_humans h ON h.id = a.human_id WHERE a.human_id = ?',
                    [request.humanId],
                  ).first;
                  const current = row === undefined ? null : currentAuthenticatorFromRow(row);
                  if (
                    current?.credential_version !== record.credentialVersion ||
                    current.revocation_version !== record.revocationVersion ||
                    current.authority_state !== 'active'
                  )
                    return { kind: 'credential-stale' } as const;
                  return matched
                    ? ({ kind: 'verified', humanId: request.humanId } as const)
                    : ({ kind: 'wrong-secret' } as const);
                }),
              );
              return {
                value: result,
                completion:
                  result.kind === 'verified'
                    ? 'success'
                    : result.kind === 'wrong-secret'
                      ? 'wrong-secret'
                      : 'credential-stale',
              } as const;
            }),
          );
        }),
      ),
  };
};
