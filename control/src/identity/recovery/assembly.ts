import type { OperationGrantEvidence } from '../../contracts/operation-contract.js';
import { confirmGrantInTransaction } from '../owner/assembly.js';
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { RECOVERY_CODE_ALPHABET } from '@stendar/core/secret-forms';
import { Effect } from 'effect';
import {
  canonicalJsonBytes,
  canonicalJsonStringify,
  parseJsonAnySpelling,
} from '../../contracts/index.js';
import {
  PASSPHRASE_SCRYPT_PROFILE_ID,
  passphraseDerivationProfiles,
  StorageTransactionError,
  type StoredRow,
  type PassphraseDerivationResource,
  type PassphraseProfileId,
  type TransactionContext,
  type TrustedClockResource,
  derivationProfileNamed,
} from '../../resources/index.js';
import { recoverAuthenticator, type IdentityPersistenceAccess } from '../assembly.js';
import {
  AUTHENTICATOR_RECOVERY_OPERATION,
  DEFAULT_WORKSPACE_ID,
  encodePassphrase,
  humanId,
  type HumanId,
  type PassphraseEncodingResult,
} from '../index.js';
import {
  boundChallengeSigningBytes,
  type HumanSessionService,
  type SessionTransitionReason,
} from '../sessions/assembly.js';
import type { AuthenticationAdmissionController } from '../throttle/assembly.js';

export const RECOVERY_CODE_SET_FACT_ID = 'identity.recovery-code-sets' as const;
export const RECOVERY_CODE_SET_REPLACE_OPERATION = 'identity.recovery-code-set.replace' as const;
export const RECOVERY_CODE_SET_INVALIDATE_OPERATION =
  'identity.recovery-code-set.invalidate' as const;

export const recoveryCodeSetInvalidationMaterial = (input: {
  readonly setId: string;
  readonly version: number;
}): Readonly<Record<string, number>> => {
  const digest = createHash('sha256')
    .update(canonicalJsonBytes({ setId: input.setId, version: input.version }))
    .digest();
  return Object.fromEntries(
    Array.from({ length: 8 }, (_value, index) => [
      `digest${index}`,
      digest.readUInt32BE(index * 4),
    ]),
  );
};
export const AUTHENTICATOR_RECOVERY_DOMAIN_PREFIX = 'stendar:authenticator-recovery:v1' as const;
export const RECOVERY_RECEIPT_DOMAIN_PREFIX = 'stendar:recovery-receipt:v1' as const;
export const recoveryCodeCount = 8;
export const recoveryCodeLength = 20;
export const recoveryCodeSaltBytes = 16;
export const recoveryAdmissionLimit = 10;
export const recoveryAdmissionWindowMilliseconds = 3_600_000;

const setIdPattern = /^rcs_[0-9a-f]{32}$/u;
const attemptIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const ed25519Prefix = Buffer.from('302a300506032b6570032100', 'hex');
const maximumClockMilliseconds = 8_640_000_000_000_000;
const dummyVerifier = new Uint8Array(32);

export const RECOVERY_CODE_PERSISTENCE_DEFINITIONS = [
  {
    factId: RECOVERY_CODE_SET_FACT_ID,
    tableName: 'stendar_identity_recovery_code_sets',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_identity_recovery_code_sets (id TEXT PRIMARY KEY, human_id TEXT NOT NULL REFERENCES stendar_identity_humans (id), version INTEGER NOT NULL CHECK (version > 0), created_at TEXT NOT NULL, invalidated INTEGER NOT NULL CHECK (invalidated IN (0, 1)), UNIQUE (human_id, version))',
  },
  {
    factId: RECOVERY_CODE_SET_FACT_ID,
    tableName: 'stendar_identity_recovery_code_sets_active',
    createStatement:
      'CREATE UNIQUE INDEX IF NOT EXISTS stendar_identity_recovery_code_sets_active ON stendar_identity_recovery_code_sets (human_id) WHERE invalidated = 0',
  },
  {
    factId: RECOVERY_CODE_SET_FACT_ID,
    tableName: 'stendar_identity_recovery_codes',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_identity_recovery_codes (set_id TEXT NOT NULL REFERENCES stendar_identity_recovery_code_sets (id), ordinal INTEGER NOT NULL CHECK (ordinal >= 0 AND ordinal < 8), salt BLOB NOT NULL CHECK (length(salt) = 16), verifier BLOB NOT NULL CHECK (length(verifier) = 32), consumed INTEGER NOT NULL CHECK (consumed IN (0, 1)), PRIMARY KEY (set_id, ordinal))',
  },
  {
    factId: RECOVERY_CODE_SET_FACT_ID,
    tableName: 'stendar_identity_recovery_admission',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_identity_recovery_admission (attempt_row INTEGER PRIMARY KEY, human_id TEXT NOT NULL REFERENCES stendar_identity_humans (id), attempted_at INTEGER NOT NULL CHECK (attempted_at >= 0))',
  },
  {
    factId: RECOVERY_CODE_SET_FACT_ID,
    tableName: 'stendar_identity_recovery_admission_human',
    createStatement:
      'CREATE INDEX IF NOT EXISTS stendar_identity_recovery_admission_human ON stendar_identity_recovery_admission (human_id, attempted_at)',
  },
  {
    factId: RECOVERY_CODE_SET_FACT_ID,
    tableName: 'stendar_identity_recovery_receipts',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_identity_recovery_receipts (attempt_id TEXT PRIMARY KEY, human_id TEXT NOT NULL REFERENCES stendar_identity_humans (id), client_public_key BLOB NOT NULL CHECK (length(client_public_key) = 32), set_id TEXT NOT NULL, set_version INTEGER NOT NULL CHECK (set_version > 0), remaining_code_count INTEGER NOT NULL CHECK (remaining_code_count >= 0), named_authenticator_id TEXT NOT NULL, revoked_authenticator_ids_json TEXT NOT NULL, credential_version INTEGER NOT NULL CHECK (credential_version > 0), revocation_version INTEGER NOT NULL CHECK (revocation_version >= 0), recorded_at TEXT NOT NULL, consumed_ordinal INTEGER NOT NULL CHECK (consumed_ordinal >= 0 AND consumed_ordinal < 8), replacement_profile_id TEXT NOT NULL, replacement_salt BLOB NOT NULL, replacement_verifier BLOB NOT NULL, bound_credential_version INTEGER NOT NULL CHECK (bound_credential_version > 0), bound_revocation_version INTEGER NOT NULL CHECK (bound_revocation_version >= 0))',
  },
] as const;

declare const RecoveryCodeSetIdTypeId: unique symbol;

export type RecoveryCodeSetId = string & {
  readonly [RecoveryCodeSetIdTypeId]: typeof RecoveryCodeSetIdTypeId;
};

export const isRecoveryCodeSetId = (value: string): value is RecoveryCodeSetId =>
  setIdPattern.test(value);

export const recoveryCodeSetId = (value: string): RecoveryCodeSetId => {
  if (!isRecoveryCodeSetId(value))
    throw new TypeError('recovery-code set ID is not a generated set ID');
  return value;
};

export interface RecoveryCodeRecord {
  readonly salt: Uint8Array;
  readonly verifier: Uint8Array;
}

export interface RecoveryCodeMaterial {
  readonly codes: readonly string[];
  readonly records: readonly RecoveryCodeRecord[];
}

export interface RevealedRecoveryCode {
  readonly kind: 'single-reveal';
  reveal(): string;
}

export type RecoveryRejectionReason =
  | SessionTransitionReason
  | 'malformed'
  | 'wrong-code'
  | 'credential-stale'
  | 'inactive-human'
  | 'authenticator'
  | 'revocation-set'
  | 'invalid-signature'
  | 'client-key'
  | 'attempt-binding'
  | 'stale-version'
  | 'challenge-limit'
  | 'challenge-capacity'
  | 'missing'
  | 'dependency-failure';

export interface RecoveryCodeSetRecord {
  readonly setId: RecoveryCodeSetId;
  readonly version: number;
  readonly createdAt: string;
  readonly remainingCodeCount: number;
}

export interface AuthenticatorRecoveryReceipt {
  readonly attemptId: string;
  readonly humanId: HumanId;
  readonly setId: RecoveryCodeSetId;
  readonly setVersion: number;
  readonly remainingCodeCount: number;
  readonly namedAuthenticatorId: string;
  readonly revokedAuthenticatorIds: readonly string[];
  readonly credentialVersion: number;
  readonly revocationVersion: number;
  readonly recordedAt: string;
}

export interface AuthenticatorRecoveryProposal {
  readonly humanId: HumanId;
  readonly replacementPassphrase: unknown;
  readonly namedAuthenticatorId: string;
  readonly revokedAuthenticatorIds?: readonly string[] | undefined;
  readonly attemptId: string;
  readonly clientPublicKey: Uint8Array;
}

export type RecoveryCodeSetChange =
  | {
      readonly kind: 'replaced';
      readonly set: RecoveryCodeSetRecord;
      readonly codes: readonly RevealedRecoveryCode[];
    }
  | { readonly kind: 'invalidated'; readonly setId: RecoveryCodeSetId; readonly version: number }
  | { readonly kind: 'active'; readonly set: RecoveryCodeSetRecord | null }
  | { readonly kind: 'remaining'; readonly count: number }
  | { readonly kind: 'rejected'; readonly reason: RecoveryRejectionReason };

export type AuthenticatorRecoveryResult =
  | ({ readonly kind: 'recovered' } & AuthenticatorRecoveryReceipt)
  | { readonly kind: 'admission-limited' }
  | Extract<PassphraseEncodingResult, { readonly kind: 'invalid-secret' }>
  | { readonly kind: 'dependency-failure' }
  | { readonly kind: 'rejected'; readonly reason: RecoveryRejectionReason };

export type RecoveryReceiptRead =
  | ({ readonly kind: 'receipt' } & AuthenticatorRecoveryReceipt)
  | { readonly kind: 'rejected'; readonly reason: 'malformed' | 'client-key' };

export class RecoveryWriteRejected extends Error {
  readonly rejection:
    | { readonly kind: 'rejected'; readonly reason: RecoveryRejectionReason }
    | { readonly kind: 'admission-limited' };

  constructor(
    rejection:
      | { readonly kind: 'rejected'; readonly reason: RecoveryRejectionReason }
      | { readonly kind: 'admission-limited' },
  ) {
    super(rejection.kind === 'admission-limited' ? rejection.kind : rejection.reason);
    this.name = 'RecoveryWriteRejected';
    this.rejection = rejection;
  }
}

export interface RecoveryCodeSetReplacement {
  readonly access: IdentityPersistenceAccess;
  readonly humanId: HumanId;
  readonly expectedVersion: number;
  readonly setId: RecoveryCodeSetId;
  readonly createdAt: string;
  readonly codes: readonly { readonly salt: Uint8Array; readonly verifier: Uint8Array }[];
}

export interface RecoveryCodeSetInvalidation {
  readonly access: IdentityPersistenceAccess;
  readonly humanId: HumanId;
  readonly setId: RecoveryCodeSetId;
  readonly version: number;
}

export interface RecoveryCodeConsumption {
  readonly access: IdentityPersistenceAccess;
  readonly humanId: HumanId;
  readonly setId: RecoveryCodeSetId;
  readonly ordinal: number;
  readonly attemptId: string;
  readonly clientPublicKey: Uint8Array;
  readonly namedAuthenticatorId: string;
  readonly revokedAuthenticatorIds: readonly string[];
  readonly recordedAt: string;
  readonly now: number;
  readonly admissionRecorded: boolean;
  readonly replacementProfileId: PassphraseProfileId;
  readonly replacementSalt: Uint8Array;
  readonly replacementVerifier: Uint8Array;
  readonly boundCredentialVersion: number;
  readonly boundRevocationVersion: number;
}

const prefixed = (prefix: string, value: unknown): Uint8Array =>
  Buffer.concat([Buffer.from(`${prefix}\n`, 'utf8'), canonicalJsonBytes(value)]);

export const authenticatorRecoveryCommitment = (value: Uint8Array | string): string =>
  createHash('sha256').update(value).digest('hex');

export const authenticatorRecoverySigningBytes = (input: {
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly attemptId: string;
  readonly humanId: string;
  readonly namedAuthenticatorId: string;
  readonly expectedCredentialVersion: number;
  readonly expectedRevocationVersion: number;
  readonly revokedAuthenticatorIds: readonly string[];
  readonly recoveryCodeDigest: string;
  readonly replacementPassphraseDigest: string;
}): Uint8Array =>
  boundChallengeSigningBytes({
    challengeId: input.challengeId,
    challenge: input.challenge,
    operation: AUTHENTICATOR_RECOVERY_OPERATION,
    materialVersions: {
      credentialVersion: input.expectedCredentialVersion,
      revocationVersion: input.expectedRevocationVersion,
    },
    humanId: input.humanId,
    bindingDigest: authenticatorRecoveryBindingDigest(input),
  });

export const authenticatorRecoveryCompletionSigningBytes = (input: {
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly attemptId: string;
  readonly humanId: string;
  readonly namedAuthenticatorId: string;
  readonly expectedCredentialVersion: number;
  readonly expectedRevocationVersion: number;
  readonly revokedAuthenticatorIds: readonly string[];
  readonly recoveryCodeDigest: string;
  readonly replacementPassphraseDigest: string;
}): Uint8Array =>
  prefixed(AUTHENTICATOR_RECOVERY_DOMAIN_PREFIX, {
    challengeId: input.challengeId,
    challengeHex: Buffer.from(input.challenge).toString('hex'),
    proposalDigest: authenticatorRecoveryBindingDigest(input),
    recoveryCodeDigest: input.recoveryCodeDigest,
  });

export const authenticatorRecoveryBindingDigest = (input: {
  readonly attemptId: string;
  readonly humanId: string;
  readonly namedAuthenticatorId: string;
  readonly revokedAuthenticatorIds: readonly string[];
  readonly replacementPassphraseDigest: string;
}): string =>
  createHash('sha256')
    .update(
      canonicalJsonBytes({
        attemptId: input.attemptId,
        humanId: input.humanId,
        namedAuthenticatorId: input.namedAuthenticatorId,
        revokedAuthenticatorIds: input.revokedAuthenticatorIds,
        replacementPassphraseDigest: input.replacementPassphraseDigest,
      }),
    )
    .digest('hex');

export const recoveryReceiptSigningBytes = (input: {
  readonly attemptId: string;
  readonly humanId: string;
}): Uint8Array =>
  prefixed(RECOVERY_RECEIPT_DOMAIN_PREFIX, {
    version: 'recovery-receipt.v1',
    attemptId: input.attemptId,
    humanId: input.humanId,
  });

const verifyEd25519 = (
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean => {
  if (signature.byteLength !== 64 || publicKey.byteLength !== 32) return false;
  try {
    return verify(
      null,
      Buffer.from(message),
      createPublicKey({
        key: Buffer.concat([ed25519Prefix, Buffer.from(publicKey)]),
        format: 'der',
        type: 'spki',
      }),
      Buffer.from(signature),
    );
  } catch {
    return false;
  }
};

const bufferBytes = (value: unknown): Uint8Array | undefined => {
  if (Buffer.isBuffer(value) && value.byteLength > 0) return new Uint8Array(value);
  if (value instanceof Uint8Array && value.byteLength > 0) return new Uint8Array(value);
  return undefined;
};

const blob = (value: unknown, length: number): Uint8Array | undefined => {
  if (Buffer.isBuffer(value) && value.byteLength === length) return new Uint8Array(value);
  if (value instanceof Uint8Array && value.byteLength === length) return new Uint8Array(value);
  return undefined;
};

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.byteLength === right.byteLength && timingSafeEqual(left, right);

const countOfRow = (row: StoredRow) => row.decode('count', ({ count }) => Number(count));

const changesCount = (context: TransactionContext, access: IdentityPersistenceAccess): number => {
  const count = countOfRow(access.queryRows(context, 'SELECT changes() AS count').only);
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('invalid changes count');
  return count;
};

const integerColumn = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;

export const recoveryCodeVerifier = (salt: Uint8Array, compactCode: string): Uint8Array =>
  new Uint8Array(createHash('sha256').update(salt).update(compactCode, 'utf8').digest());

export const canonicalRecoveryCode = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const compact = value
    .normalize('NFKC')
    .replace(/[ \t-]/gu, '')
    .toUpperCase();
  if (compact.length !== recoveryCodeLength) return undefined;
  if ([...compact].some((character) => !RECOVERY_CODE_ALPHABET.includes(character)))
    return undefined;
  return compact;
};

const groupedRecoveryCode = (compact: string): string =>
  [0, 1, 2, 3, 4].map((index) => compact.slice(index * 4, index * 4 + 4)).join('-');

const singleReveal = (compact: Uint8Array): RevealedRecoveryCode => {
  let bytes: Uint8Array | undefined = new Uint8Array(compact);
  return {
    kind: 'single-reveal',
    reveal: () => {
      if (bytes === undefined) throw new TypeError('recovery code was already revealed');
      const compactCode = Buffer.from(bytes).toString('utf8');
      bytes.fill(0);
      bytes = undefined;
      return groupedRecoveryCode(compactCode);
    },
  };
};

const wipeCodes = (codes: readonly Uint8Array[]): void => {
  for (const code of codes) code.fill(0);
};

const crockfordCode = (): string => {
  const entropy = randomBytes(13);
  let bits = 0n;
  for (const byte of entropy) bits = (bits << 8n) | BigInt(byte);
  bits >>= 4n;
  let code = '';
  for (let index = 0; index < recoveryCodeLength; index += 1) {
    const shift = BigInt((recoveryCodeLength - 1 - index) * 5);
    const character = RECOVERY_CODE_ALPHABET[Number((bits >> shift) & 31n)];
    if (character === undefined) throw new TypeError('recovery code alphabet index is invalid');
    code += character;
  }
  return code;
};

const generateRecoveryCodes = (): {
  readonly reveals: readonly RevealedRecoveryCode[];
  readonly stored: readonly { readonly salt: Uint8Array; readonly verifier: Uint8Array }[];
  readonly secrets: readonly Uint8Array[];
} => {
  const seen = new Set<string>();
  const secrets: Uint8Array[] = [];
  const stored: { salt: Uint8Array; verifier: Uint8Array }[] = [];
  while (stored.length < recoveryCodeCount) {
    const compact = crockfordCode();
    if (seen.has(compact)) continue;
    seen.add(compact);
    const secret = new Uint8Array(Buffer.from(compact, 'utf8'));
    const salt = new Uint8Array(randomBytes(recoveryCodeSaltBytes));
    secrets.push(secret);
    stored.push({ salt, verifier: recoveryCodeVerifier(salt, compact) });
  }
  return {
    reveals: secrets.map((secret) => singleReveal(secret)),
    stored,
    secrets,
  };
};

export const generateRecoveryCodeMaterial = (): RecoveryCodeMaterial => {
  const generated = generateRecoveryCodes();
  return {
    codes: generated.secrets.map((secret) => Buffer.from(secret).toString('utf8')),
    records: generated.stored,
  };
};

interface ActiveRecoverySet {
  readonly setId: RecoveryCodeSetId;
  readonly version: number;
  readonly createdAt: string;
}

interface StoredRecoveryCode {
  readonly ordinal: number;
  readonly salt: Uint8Array;
  readonly verifier: Uint8Array;
  readonly consumed: boolean;
}

const activeSetOfRow = (row: StoredRow) =>
  row.decode('user', (row): ActiveRecoverySet => {
    const version = integerColumn(row.version);
    if (
      typeof row.id !== 'string' ||
      version === undefined ||
      version < 1 ||
      typeof row.created_at !== 'string'
    ) {
      throw new TypeError('invalid recovery-code set');
    }
    return { setId: recoveryCodeSetId(row.id), version, createdAt: row.created_at };
  });

const readActiveSet = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  id: HumanId,
): ActiveRecoverySet | undefined => {
  const rows = access.queryRows(
    context,
    'SELECT id, version, created_at FROM stendar_identity_recovery_code_sets WHERE human_id = ? AND invalidated = 0',
    [id],
  );
  if (rows.length > 1) throw new TypeError('multiple active recovery-code sets');
  const row = rows.first;
  return row === undefined ? undefined : activeSetOfRow(row);
};

const recoveryCodeAt = (row: StoredRow, position: number) =>
  row.decode('user', (row): StoredRecoveryCode => {
    const ordinal = integerColumn(row.ordinal);
    const salt = blob(row.salt, recoveryCodeSaltBytes);
    const verifier = blob(row.verifier, 32);
    if (
      ordinal !== position ||
      salt === undefined ||
      verifier === undefined ||
      (row.consumed !== 0 && row.consumed !== 1)
    ) {
      throw new TypeError('invalid stored recovery code');
    }
    return { ordinal, salt, verifier, consumed: row.consumed === 1 };
  });

const readStoredCodes = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  setId: RecoveryCodeSetId,
): readonly StoredRecoveryCode[] => {
  const rows = access.queryRows(
    context,
    'SELECT ordinal, salt, verifier, consumed FROM stendar_identity_recovery_codes WHERE set_id = ? ORDER BY ordinal',
    [setId],
  );
  if (rows.length !== recoveryCodeCount) throw new TypeError('recovery-code set is incomplete');
  return rows.map((row, position) => recoveryCodeAt(row, position));
};

const integerCountOfRow = (row: StoredRow) =>
  row.decode('count', ({ count }) => integerColumn(count));

const newestVersionOfRow = (row: StoredRow) =>
  row.decode('count', ({ version }) => integerColumn(version));

const attemptRowOfRow = (row: StoredRow) =>
  row.decode('count', ({ attempt_row }) => integerColumn(attempt_row));

const latestAttemptOfRow = (row: StoredRow) =>
  row.decode('user', ({ latest }): number | null => {
    if (latest === null || latest === undefined) return null;
    const latestAt = integerColumn(latest);
    if (latestAt === undefined) throw new TypeError('invalid recovery admission time');
    return latestAt;
  });

const countRemaining = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  id: HumanId,
): number => {
  const count = integerCountOfRow(
    access.queryRows(
      context,
      'SELECT COUNT(*) AS count FROM stendar_identity_recovery_codes AS codes JOIN stendar_identity_recovery_code_sets AS sets ON sets.id = codes.set_id WHERE sets.human_id = ? AND sets.invalidated = 0 AND codes.consumed = 0',
      [id],
    ).only,
  );
  if (count === undefined) throw new TypeError('invalid recovery-code count');
  return count;
};

const admissionWindow = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  id: HumanId,
  now: number,
): { readonly start: number; readonly end: number } => {
  const latest = latestAttemptOfRow(
    access.queryRows(
      context,
      'SELECT MAX(attempted_at) AS latest FROM stendar_identity_recovery_admission WHERE human_id = ?',
      [id],
    ).only,
  );
  const end = Math.max(now, latest ?? now);
  return { start: end - recoveryAdmissionWindowMilliseconds, end };
};

const recoveryAttemptCount = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  id: HumanId,
  now: number,
): { readonly count: number; readonly end: number } => {
  const window = admissionWindow(context, access, id, now);
  const count = integerCountOfRow(
    access.queryRows(
      context,
      'SELECT COUNT(*) AS count FROM stendar_identity_recovery_admission WHERE human_id = ? AND attempted_at > ? AND attempted_at <= ?',
      [id, window.start, window.end],
    ).only,
  );
  if (count === undefined) throw new TypeError('invalid recovery admission count');
  return { count, end: window.end };
};

const recordRecoveryAttempt = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  id: HumanId,
  now: number,
): { readonly kind: 'admitted'; readonly attemptRow: number } | { readonly kind: 'limited' } => {
  const admission = recoveryAttemptCount(context, access, id, now);
  if (admission.count >= recoveryAdmissionLimit) return { kind: 'limited' };
  const window = admissionWindow(context, access, id, now);
  access.execute(
    context,
    'DELETE FROM stendar_identity_recovery_admission WHERE human_id = ? AND attempted_at <= ?',
    [id, window.start],
  );
  access.execute(
    context,
    'INSERT INTO stendar_identity_recovery_admission (human_id, attempted_at) VALUES (?, ?)',
    [id, admission.end],
  );
  const attemptRow = attemptRowOfRow(
    access.queryRows(context, 'SELECT last_insert_rowid() AS attempt_row').only,
  );
  if (attemptRow === undefined) throw new TypeError('invalid recovery admission row');
  return { kind: 'admitted', attemptRow };
};

const releaseRecoveryAttempt = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  attemptRow: number,
): void => {
  access.execute(context, 'DELETE FROM stendar_identity_recovery_admission WHERE attempt_row = ?', [
    attemptRow,
  ]);
};

const matchUnconsumedCode = (
  codes: readonly StoredRecoveryCode[],
  compact: string,
): number | undefined => {
  let matched: number | undefined;
  for (const code of codes) {
    const digest = recoveryCodeVerifier(code.salt, compact);
    if (sameBytes(digest, code.verifier) && !code.consumed && matched === undefined) {
      matched = code.ordinal;
    }
  }
  return matched;
};

const compareAbsentSet = (compact: string): boolean => {
  const salt = new Uint8Array(recoveryCodeSaltBytes);
  let matched = false;
  for (let index = 0; index < recoveryCodeCount; index += 1) {
    matched = sameBytes(recoveryCodeVerifier(salt, compact), dummyVerifier) || matched;
  }
  return matched;
};

type AuthenticatorVersions =
  | { readonly credentialVersion: number; readonly revocationVersion: number }
  | 'inactive'
  | 'missing';

const authenticatorVersionsOfRow = (row: StoredRow) =>
  row.decode('user', (row): AuthenticatorVersions => {
    if (row.authority_state === 'inactive') return 'inactive';
    const credentialVersion = integerColumn(row.credential_version);
    const revocationVersion = integerColumn(row.revocation_version);
    if (
      row.authority_state !== 'active' ||
      credentialVersion === undefined ||
      credentialVersion < 1 ||
      revocationVersion === undefined ||
      revocationVersion < 0
    ) {
      return 'missing';
    }
    return { credentialVersion, revocationVersion };
  });

const readAuthenticatorVersions = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  id: HumanId,
): AuthenticatorVersions => {
  const row = access.queryRows(
    context,
    'SELECT h.authority_state, a.credential_version, a.revocation_version FROM stendar_identity_humans AS h LEFT JOIN stendar_identity_passphrase_authenticators AS a ON a.human_id = h.id WHERE h.id = ?',
    [id],
  ).first;
  return row === undefined ? 'missing' : authenticatorVersionsOfRow(row);
};

const rejected = (reason: RecoveryRejectionReason): RecoveryWriteRejected =>
  new RecoveryWriteRejected({ kind: 'rejected', reason });

export const commitEnrollmentRecoverySet = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly choice: 'create' | 'decline';
    readonly humanId: HumanId;
    readonly setId: RecoveryCodeSetId;
    readonly createdAt: string;
    readonly records: readonly RecoveryCodeRecord[];
  },
): void => {
  if (input.choice === 'decline') return;
  if (input.choice !== 'create') throw new TypeError('invalid recovery code choice');
  humanId(input.humanId);
  if (
    input.access.queryRows(
      context,
      'SELECT id FROM stendar_identity_recovery_code_sets WHERE human_id = ?',
      [input.humanId],
    ).length !== 0
  ) {
    throw new TypeError('enrollment recovery set already exists');
  }
  if (input.records.length !== recoveryCodeCount) {
    throw new TypeError('recovery-code set must contain eight codes');
  }
  input.access.execute(
    context,
    'INSERT INTO stendar_identity_recovery_code_sets (id, human_id, version, created_at, invalidated) VALUES (?, ?, 1, ?, 0)',
    [input.setId, input.humanId, input.createdAt],
  );
  for (const [ordinal, record] of input.records.entries()) {
    if (record.salt.byteLength !== recoveryCodeSaltBytes || record.verifier.byteLength !== 32) {
      throw new TypeError('invalid recovery-code verifier');
    }
    input.access.execute(
      context,
      'INSERT INTO stendar_identity_recovery_codes (set_id, ordinal, salt, verifier, consumed) VALUES (?, ?, ?, ?, 0)',
      [input.setId, ordinal, Buffer.from(record.salt), Buffer.from(record.verifier)],
    );
  }
};

export const replaceRecoveryCodeSet = (
  context: TransactionContext,
  input: RecoveryCodeSetReplacement,
): void => {
  if (input.codes.length !== recoveryCodeCount)
    throw new TypeError('recovery-code set must contain eight codes');
  const active = readActiveSet(context, input.access, input.humanId);
  const currentVersion = active?.version ?? 0;
  if (currentVersion !== input.expectedVersion) throw rejected('stale-version');
  if (input.expectedVersion > 0) {
    input.access.execute(
      context,
      'UPDATE stendar_identity_recovery_code_sets SET invalidated = 1 WHERE human_id = ? AND invalidated = 0 AND version = ?',
      [input.humanId, input.expectedVersion],
    );
    if (changesCount(context, input.access) !== 1) throw rejected('stale-version');
  }
  const latest = newestVersionOfRow(
    input.access.queryRows(
      context,
      'SELECT MAX(version) AS version FROM stendar_identity_recovery_code_sets WHERE human_id = ?',
      [input.humanId],
    ).only,
  );
  const version = (latest ?? 0) + 1;
  input.access.execute(
    context,
    'INSERT INTO stendar_identity_recovery_code_sets (id, human_id, version, created_at, invalidated) VALUES (?, ?, ?, ?, 0)',
    [input.setId, input.humanId, version, input.createdAt],
  );
  for (const [ordinal, code] of input.codes.entries()) {
    if (code.salt.byteLength !== recoveryCodeSaltBytes || code.verifier.byteLength !== 32) {
      throw new TypeError('invalid recovery-code verifier');
    }
    input.access.execute(
      context,
      'INSERT INTO stendar_identity_recovery_codes (set_id, ordinal, salt, verifier, consumed) VALUES (?, ?, ?, ?, 0)',
      [input.setId, ordinal, Buffer.from(code.salt), Buffer.from(code.verifier)],
    );
  }
};

export const invalidateRecoveryCodeSet = (
  context: TransactionContext,
  input: RecoveryCodeSetInvalidation,
): void => {
  input.access.execute(
    context,
    'UPDATE stendar_identity_recovery_code_sets SET invalidated = 1 WHERE id = ? AND human_id = ? AND version = ? AND invalidated = 0',
    [input.setId, input.humanId, input.version],
  );
  if (changesCount(context, input.access) !== 1) throw rejected('stale-version');
};

const insertReceipt = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  input: RecoveryCodeConsumption,
  versions: { readonly credentialVersion: number; readonly revocationVersion: number },
  setVersion: number,
  remainingCodeCount: number,
): void => {
  access.execute(
    context,
    'INSERT INTO stendar_identity_recovery_receipts (attempt_id, human_id, client_public_key, set_id, set_version, remaining_code_count, named_authenticator_id, revoked_authenticator_ids_json, credential_version, revocation_version, recorded_at, consumed_ordinal, replacement_profile_id, replacement_salt, replacement_verifier, bound_credential_version, bound_revocation_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      input.attemptId,
      input.humanId,
      Buffer.from(input.clientPublicKey),
      input.setId,
      setVersion,
      remainingCodeCount,
      input.namedAuthenticatorId,
      canonicalJsonStringify(input.revokedAuthenticatorIds),
      versions.credentialVersion,
      versions.revocationVersion,
      input.recordedAt,
      input.ordinal,
      input.replacementProfileId,
      Buffer.from(input.replacementSalt),
      Buffer.from(input.replacementVerifier),
      input.boundCredentialVersion,
      input.boundRevocationVersion,
    ],
  );
};

export type OwnerSelectionCodeUse =
  | { readonly kind: 'consumed'; readonly setId: RecoveryCodeSetId; readonly ordinal: number }
  | {
      readonly kind: 'refused';
      readonly reason: 'wrong-code' | 'no-recovery-codes' | 'admission-limited';
    };

export const useRecoveryCodeForOwnerSelection = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly memberId: HumanId;
    readonly compactCode: string;
    readonly now: number;
  },
): OwnerSelectionCodeUse => {
  if (recordRecoveryAttempt(context, input.access, input.memberId, input.now).kind === 'limited') {
    return { kind: 'refused', reason: 'admission-limited' };
  }
  const active = readActiveSet(context, input.access, input.memberId);
  if (active === undefined) {
    compareAbsentSet(input.compactCode);
    return { kind: 'refused', reason: 'no-recovery-codes' };
  }
  const ordinal = matchUnconsumedCode(
    readStoredCodes(context, input.access, active.setId),
    input.compactCode,
  );
  if (ordinal === undefined) return { kind: 'refused', reason: 'wrong-code' };
  input.access.execute(
    context,
    'UPDATE stendar_identity_recovery_codes SET consumed = 1 WHERE set_id = ? AND ordinal = ? AND consumed = 0',
    [active.setId, ordinal],
  );
  if (changesCount(context, input.access) !== 1) return { kind: 'refused', reason: 'wrong-code' };
  return { kind: 'consumed', setId: active.setId, ordinal };
};

export type OwnerSelectionStateProofUse =
  | { readonly kind: 'accepted' }
  | {
      readonly kind: 'refused';
      readonly reason: 'recovery-codes-exist' | 'wrong-proof' | 'admission-limited';
    };

export const useStateProofForOwnerSelection = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly memberId: HumanId;
    readonly proofMatches: boolean;
    readonly now: number;
  },
): OwnerSelectionStateProofUse => {
  if (recordRecoveryAttempt(context, input.access, input.memberId, input.now).kind === 'limited') {
    return { kind: 'refused', reason: 'admission-limited' };
  }
  if (countRemaining(context, input.access, input.memberId) > 0) {
    return { kind: 'refused', reason: 'recovery-codes-exist' };
  }
  if (!input.proofMatches) return { kind: 'refused', reason: 'wrong-proof' };
  return { kind: 'accepted' };
};

export const consumeRecoveryCode = (
  context: TransactionContext,
  input: RecoveryCodeConsumption,
): void => {
  if (
    input.admissionRecorded !== true &&
    recordRecoveryAttempt(context, input.access, input.humanId, input.now).kind === 'limited'
  ) {
    throw new RecoveryWriteRejected({ kind: 'admission-limited' });
  }
  input.access.execute(
    context,
    'UPDATE stendar_identity_recovery_codes SET consumed = 1 WHERE set_id = ? AND ordinal = ? AND consumed = 0',
    [input.setId, input.ordinal],
  );
  if (changesCount(context, input.access) !== 1) throw rejected('wrong-code');
  const active = readActiveSet(context, input.access, input.humanId);
  if (active === undefined || active.setId !== input.setId) throw rejected('wrong-code');
  const versions = readAuthenticatorVersions(context, input.access, input.humanId);
  if (versions === 'inactive') throw rejected('inactive-human');
  if (versions === 'missing') throw rejected('credential-stale');
  insertReceipt(
    context,
    input.access,
    input,
    versions,
    active.version,
    countRemaining(context, input.access, input.humanId),
  );
};

const parseRevokedIds = (value: unknown): readonly string[] | undefined => {
  if (typeof value !== 'string') return undefined;
  const parsed: unknown = parseJsonAnySpelling(value);
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) return undefined;
  return parsed.filter((entry): entry is string => typeof entry === 'string');
};

type StoredRecoveryReceipt = AuthenticatorRecoveryReceipt & {
  readonly clientPublicKey: Uint8Array;
  readonly consumedOrdinal: number;
  readonly replacementProfileId: string;
  readonly replacementSalt: Uint8Array;
  readonly replacementVerifier: Uint8Array;
  readonly boundCredentialVersion: number;
  readonly boundRevocationVersion: number;
};

const receiptOfRow = (row: StoredRow) =>
  row.decode('user', (row): StoredRecoveryReceipt => {
    const clientPublicKey = blob(row.client_public_key, 32);
    const setVersion = integerColumn(row.set_version);
    const remainingCodeCount = integerColumn(row.remaining_code_count);
    const credentialVersion = integerColumn(row.credential_version);
    const revocationVersion = integerColumn(row.revocation_version);
    const boundCredentialVersion = integerColumn(row.bound_credential_version);
    const boundRevocationVersion = integerColumn(row.bound_revocation_version);
    const consumedOrdinal = integerColumn(row.consumed_ordinal);
    const replacementSalt = bufferBytes(row.replacement_salt);
    const replacementVerifier = bufferBytes(row.replacement_verifier);
    const revokedAuthenticatorIds = parseRevokedIds(row.revoked_authenticator_ids_json);
    if (
      typeof row.attempt_id !== 'string' ||
      typeof row.human_id !== 'string' ||
      clientPublicKey === undefined ||
      typeof row.set_id !== 'string' ||
      setVersion === undefined ||
      remainingCodeCount === undefined ||
      typeof row.named_authenticator_id !== 'string' ||
      revokedAuthenticatorIds === undefined ||
      credentialVersion === undefined ||
      revocationVersion === undefined ||
      typeof row.recorded_at !== 'string' ||
      consumedOrdinal === undefined ||
      typeof row.replacement_profile_id !== 'string' ||
      replacementSalt === undefined ||
      replacementVerifier === undefined ||
      boundCredentialVersion === undefined ||
      boundRevocationVersion === undefined
    ) {
      throw new TypeError('invalid recovery receipt');
    }
    return {
      attemptId: row.attempt_id,
      humanId: humanId(row.human_id),
      clientPublicKey,
      setId: recoveryCodeSetId(row.set_id),
      setVersion,
      remainingCodeCount,
      namedAuthenticatorId: row.named_authenticator_id,
      revokedAuthenticatorIds,
      credentialVersion,
      revocationVersion,
      recordedAt: row.recorded_at,
      consumedOrdinal,
      replacementProfileId: row.replacement_profile_id,
      replacementSalt,
      replacementVerifier,
      boundCredentialVersion,
      boundRevocationVersion,
    };
  });

const readReceipt = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  attemptId: string,
): StoredRecoveryReceipt | undefined => {
  const row = access.queryRows(
    context,
    'SELECT attempt_id, human_id, client_public_key, set_id, set_version, remaining_code_count, named_authenticator_id, revoked_authenticator_ids_json, credential_version, revocation_version, recorded_at, consumed_ordinal, replacement_profile_id, replacement_salt, replacement_verifier, bound_credential_version, bound_revocation_version FROM stendar_identity_recovery_receipts WHERE attempt_id = ?',
    [attemptId],
  ).first;
  return row === undefined ? undefined : receiptOfRow(row);
};

const sameRecoveryRequest = (
  existing: {
    readonly clientPublicKey: Uint8Array;
    readonly humanId: HumanId;
    readonly namedAuthenticatorId: string;
    readonly revokedAuthenticatorIds: readonly string[];
    readonly boundCredentialVersion: number;
    readonly boundRevocationVersion: number;
  },
  request: {
    readonly humanId: HumanId;
    readonly namedAuthenticatorId: string;
    readonly expectedCredentialVersion: number;
    readonly expectedRevocationVersion: number;
  },
  clientPublicKey: Uint8Array,
  revokedAuthenticatorIds: readonly string[],
): boolean =>
  sameBytes(existing.clientPublicKey, clientPublicKey) &&
  existing.humanId === request.humanId &&
  existing.namedAuthenticatorId === request.namedAuthenticatorId &&
  existing.boundCredentialVersion === request.expectedCredentialVersion &&
  existing.boundRevocationVersion === request.expectedRevocationVersion &&
  canonicalJsonStringify([...existing.revokedAuthenticatorIds]) ===
    canonicalJsonStringify([...revokedAuthenticatorIds]);

const consumedCodeMatches = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  existing: { readonly setId: RecoveryCodeSetId; readonly consumedOrdinal: number },
  compact: string,
): boolean => {
  const code = readStoredCodes(context, access, existing.setId).find(
    (stored) => stored.ordinal === existing.consumedOrdinal,
  );
  return code !== undefined && sameBytes(recoveryCodeVerifier(code.salt, compact), code.verifier);
};

const publicReceipt = (receipt: AuthenticatorRecoveryReceipt): AuthenticatorRecoveryReceipt => ({
  attemptId: receipt.attemptId,
  humanId: receipt.humanId,
  setId: receipt.setId,
  setVersion: receipt.setVersion,
  remainingCodeCount: receipt.remainingCodeCount,
  namedAuthenticatorId: receipt.namedAuthenticatorId,
  revokedAuthenticatorIds: receipt.revokedAuthenticatorIds,
  credentialVersion: receipt.credentialVersion,
  revocationVersion: receipt.revocationVersion,
  recordedAt: receipt.recordedAt,
});

const keyBytes = (value: unknown): Uint8Array | undefined => {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) return undefined;
  return new Uint8Array(value);
};

const signatureBytes = (value: unknown): Uint8Array | undefined => {
  if (!(value instanceof Uint8Array) || value.byteLength !== 64) return undefined;
  return new Uint8Array(value);
};

const revocationSet = (
  human: HumanId,
  namedAuthenticatorId: string,
  explicit: readonly string[] | undefined,
): readonly string[] | undefined => {
  if (namedAuthenticatorId !== human) return undefined;
  const ids = explicit ?? [namedAuthenticatorId];
  if (ids.length === 0 || ids.length > 8 || new Set(ids).size !== ids.length) return undefined;
  if (!ids.includes(namedAuthenticatorId) || ids.some((id) => id !== human)) return undefined;
  return ids;
};

type RecoveryCommit =
  | { readonly kind: 'rejected'; readonly reason: RecoveryRejectionReason }
  | { readonly kind: 'admission-limited' }
  | ({
      readonly kind: 'replay';
      readonly profileId: string;
      readonly salt: Uint8Array;
      readonly verifier: Uint8Array;
    } & AuthenticatorRecoveryReceipt)
  | ({ readonly kind: 'recovered'; readonly committed: true } & AuthenticatorRecoveryReceipt);

export interface RecoveryAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: string;
  readonly evidence: unknown;
  readonly actorId: string;
}

const auditRecord = (input: {
  readonly humanId: HumanId;
  readonly eventType: string;
  readonly recordedAt: string;
  readonly evidence: unknown;
}): RecoveryAuditRecord => ({
  id: `aud_${randomBytes(16).toString('hex')}`,
  recordedAt: input.recordedAt,
  scope: DEFAULT_WORKSPACE_ID,
  eventType: input.eventType,
  evidence: input.evidence,
  actorId: input.humanId,
});

export const createRecoveryCodeOwner = (input: {
  readonly sessions: HumanSessionService;
  readonly access: IdentityPersistenceAccess;
  readonly derivation: PassphraseDerivationResource;
  readonly admission: AuthenticationAdmissionController;
  readonly clock: TrustedClockResource;
  readonly appendAudit: (context: TransactionContext, record: RecoveryAuditRecord) => void;
}) => {
  const readTrustedNow = Effect.gen(function* () {
    const now = yield* input.clock.wallClockNow();
    const checkpoint = yield* Effect.option(input.clock.readCheckpoint());
    const recorded = checkpoint._tag === 'None' ? null : checkpoint.value;
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      now > maximumClockMilliseconds ||
      recorded === null ||
      recorded.status !== 'trusted'
    ) {
      return { kind: 'uncertain' as const };
    }
    const recordedAt = new Date(now).toISOString();
    if (!Number.isFinite(Date.parse(recordedAt))) return { kind: 'uncertain' as const };
    return { kind: 'trusted' as const, now, recordedAt };
  });
  const challengeConsumption = (request: {
    readonly humanId: HumanId;
    readonly sessionId: string;
    readonly challengeId: string;
    readonly signature: Uint8Array;
    readonly operation: string;
    readonly materialVersions: Readonly<Record<string, number>>;
  }) => ({
    challengeId: request.challengeId,
    signature: request.signature,
    operation: request.operation,
    materialVersions: request.materialVersions,
    humanId: request.humanId,
    sessionId: request.sessionId,
    callerClock: 'transaction-only' as const,
  });
  const transactionTime = (
    context: TransactionContext,
  ): { readonly now: number; readonly recordedAt: string } | undefined => {
    const clock = input.sessions.readTransactionClock(context);
    if (clock.kind !== 'trusted' || clock.now < 0 || clock.now > maximumClockMilliseconds) {
      return undefined;
    }
    return { now: clock.now, recordedAt: new Date(clock.now).toISOString() };
  };
  return {
    readRemainingRecoveryCodes: (
      human: HumanId,
    ): Effect.Effect<
      Extract<RecoveryCodeSetChange, { readonly kind: 'remaining' }>,
      StorageTransactionError
    > =>
      input.sessions.resource.read((context) =>
        Effect.sync(() => ({
          kind: 'remaining' as const,
          count: countRemaining(context, input.access, human),
        })),
      ),
    readActiveRecoveryCodeSet: (
      human: HumanId,
    ): Effect.Effect<
      Extract<RecoveryCodeSetChange, { readonly kind: 'active' }>,
      StorageTransactionError
    > =>
      input.sessions.resource.read((context) =>
        Effect.sync(() => {
          const active = readActiveSet(context, input.access, human);
          return {
            kind: 'active' as const,
            set:
              active === undefined
                ? null
                : {
                    ...active,
                    remainingCodeCount: countRemaining(context, input.access, human),
                  },
          };
        }),
      ),
    replaceRecoveryCodeSet: ({
      grant,
      ...request
    }: {
      readonly humanId: HumanId;
      readonly sessionId: string;
      readonly expectedVersion: number;
      readonly challengeId: string;
      readonly signature: Uint8Array;
      readonly grant: OperationGrantEvidence;
    }): Effect.Effect<RecoveryCodeSetChange, StorageTransactionError> =>
      input.sessions.resource.write((context, refuse) =>
        Effect.sync((): RecoveryCodeSetChange => {
          confirmGrantInTransaction(context, { access: input.access, grant });
          const consumed = input.sessions.consumeDecisionChallenge(
            context,
            challengeConsumption({
              ...request,
              operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
              materialVersions: { expectedVersion: request.expectedVersion },
            }),
          );
          if (consumed.kind === 'rejected') return consumed;
          const clock = transactionTime(context);
          if (clock === undefined) {
            return { kind: 'rejected' as const, reason: 'clock-uncertain' as const };
          }
          const active = readActiveSet(context, input.access, request.humanId);
          if ((active?.version ?? 0) !== request.expectedVersion) {
            return { kind: 'rejected' as const, reason: 'stale-version' as const };
          }
          const generated = generateRecoveryCodes();
          const setId = recoveryCodeSetId(`rcs_${randomBytes(16).toString('hex')}`);
          try {
            replaceRecoveryCodeSet(context, {
              access: input.access,
              humanId: request.humanId,
              expectedVersion: request.expectedVersion,
              setId,
              createdAt: clock.recordedAt,
              codes: generated.stored,
            });
            const created = readActiveSet(context, input.access, request.humanId);
            if (created === undefined || created.setId !== setId) {
              throw new TypeError('recovery-code set was not created');
            }
            input.appendAudit(
              context,
              auditRecord({
                humanId: request.humanId,
                eventType: 'identity.recovery-code-set.replaced',
                recordedAt: clock.recordedAt,
                evidence: {
                  humanId: request.humanId,
                  setId,
                  version: created.version,
                  previousVersion: request.expectedVersion,
                },
              }),
            );
          } catch (error) {
            wipeCodes(generated.secrets);
            if (error instanceof RecoveryWriteRejected && error.rejection.kind === 'rejected') {
              return refuse(error.rejection);
            }
            throw error;
          }
          const created = readActiveSet(context, input.access, request.humanId);
          if (created === undefined || created.setId !== setId) {
            throw new TypeError('recovery-code set was not created');
          }
          return {
            kind: 'replaced' as const,
            set: {
              setId,
              version: created.version,
              createdAt: clock.recordedAt,
              remainingCodeCount: recoveryCodeCount,
            },
            codes: generated.reveals,
          };
        }),
      ),
    invalidateRecoveryCodeSet: (request: {
      readonly humanId: HumanId;
      readonly sessionId: string;
      readonly setId: string;
      readonly version: number;
      readonly challengeId: string;
      readonly signature: Uint8Array;
    }): Effect.Effect<RecoveryCodeSetChange, StorageTransactionError> =>
      input.sessions.resource.write((context, refuse) =>
        Effect.sync((): RecoveryCodeSetChange => {
          const consumed = input.sessions.consumeDecisionChallenge(
            context,
            challengeConsumption({
              humanId: request.humanId,
              sessionId: request.sessionId,
              challengeId: request.challengeId,
              signature: request.signature,
              operation: RECOVERY_CODE_SET_INVALIDATE_OPERATION,
              materialVersions: recoveryCodeSetInvalidationMaterial({
                setId: request.setId,
                version: request.version,
              }),
            }),
          );
          if (consumed.kind === 'rejected') return consumed;
          const clock = transactionTime(context);
          if (clock === undefined) {
            return { kind: 'rejected' as const, reason: 'clock-uncertain' as const };
          }
          if (
            !setIdPattern.test(request.setId) ||
            !Number.isSafeInteger(request.version) ||
            request.version < 1
          ) {
            return { kind: 'rejected' as const, reason: 'stale-version' as const };
          }
          const setId = recoveryCodeSetId(request.setId);
          const active = readActiveSet(context, input.access, request.humanId);
          if (
            active === undefined ||
            active.setId !== setId ||
            active.version !== request.version
          ) {
            return { kind: 'rejected' as const, reason: 'stale-version' as const };
          }
          try {
            invalidateRecoveryCodeSet(context, {
              access: input.access,
              humanId: request.humanId,
              setId,
              version: request.version,
            });
          } catch (error) {
            if (error instanceof RecoveryWriteRejected && error.rejection.kind === 'rejected') {
              return refuse(error.rejection);
            }
            throw error;
          }
          input.appendAudit(
            context,
            auditRecord({
              humanId: request.humanId,
              eventType: 'identity.recovery-code-set.invalidated',
              recordedAt: clock.recordedAt,
              evidence: { humanId: request.humanId, setId, version: request.version },
            }),
          );
          return { kind: 'invalidated' as const, setId, version: request.version };
        }),
      ),
    beginAuthenticatorRecovery: (
      request: AuthenticatorRecoveryProposal,
    ): Effect.Effect<
      | {
          readonly kind: 'challenge';
          readonly challengeId: string;
          readonly challenge: Uint8Array;
          readonly expiresAt: string;
          readonly credentialVersion: number;
          readonly revocationVersion: number;
        }
      | Extract<PassphraseEncodingResult, { readonly kind: 'invalid-secret' }>
      | { readonly kind: 'rejected'; readonly reason: RecoveryRejectionReason },
      StorageTransactionError | import('../../resources/index.js').ResourceUnavailable
    > => {
      let secretBytes: Uint8Array | undefined;
      return Effect.gen(function* () {
        const clientPublicKey = keyBytes(request.clientPublicKey);
        if (clientPublicKey === undefined || !attemptIdPattern.test(request.attemptId)) {
          return { kind: 'rejected' as const, reason: 'malformed' as const };
        }
        const revokedAuthenticatorIds = revocationSet(
          request.humanId,
          request.namedAuthenticatorId,
          request.revokedAuthenticatorIds,
        );
        if (revokedAuthenticatorIds === undefined) {
          return { kind: 'rejected' as const, reason: 'revocation-set' as const };
        }
        const encoding = encodePassphrase(request.replacementPassphrase);
        if (encoding.kind !== 'encoded') return encoding;
        secretBytes = encoding.bytes;
        const begun = yield* input.sessions.beginBoundChallenge({
          humanId: request.humanId,
          clientPublicKey,
          operation: AUTHENTICATOR_RECOVERY_OPERATION,
          bindingDigest: authenticatorRecoveryBindingDigest({
            attemptId: request.attemptId,
            humanId: request.humanId,
            namedAuthenticatorId: request.namedAuthenticatorId,
            revokedAuthenticatorIds,
            replacementPassphraseDigest: authenticatorRecoveryCommitment(encoding.bytes),
          }),
        });
        if (begun.kind === 'challenge') return begun;
        if (begun.kind === 'rejected') {
          switch (begun.reason) {
            case 'malformed':
            case 'clock-uncertain':
            case 'challenge-limit':
            case 'challenge-capacity':
            case 'inactive-human':
            case 'released':
            case 'operation':
            case 'material':
              return { kind: 'rejected' as const, reason: begun.reason };
            case 'admission-limited':
            case 'authority-epoch':
            case 'binding':
            case 'client-key':
            case 'consumed':
            case 'credential-replaced':
            case 'credential-stale':
            case 'dependency-failure':
            case 'ended':
            case 'epoch':
            case 'expired':
            case 'human':
            case 'invalid-client-key':
            case 'invalid-signature':
            case 'lifetime-bounds':
            case 'method':
            case 'missing':
            case 'payload-bounds':
            case 'payload-digest':
            case 'request-limit':
            case 'request-replay':
            case 'revoked':
            case 'runtime-instance':
            case 'session':
            case 'session-limit':
            case 'stale-version':
            case 'wrong-secret':
            default:
              return { kind: 'rejected' as const, reason: 'dependency-failure' as const };
          }
        }
        return { kind: 'rejected' as const, reason: 'dependency-failure' as const };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            secretBytes?.fill(0);
          }),
        ),
      );
    },
    recoverAuthenticator: (request: {
      readonly humanId: HumanId;
      readonly code: unknown;
      readonly replacementPassphrase: unknown;
      readonly namedAuthenticatorId: string;
      readonly revokedAuthenticatorIds?: readonly string[] | undefined;
      readonly expectedCredentialVersion: number;
      readonly expectedRevocationVersion: number;
      readonly challenge: Uint8Array;
      readonly challengeId: string;
      readonly attemptId: string;
      readonly clientPublicKey: Uint8Array;
      readonly signature: Uint8Array;
      readonly codeSignature: Uint8Array;
    }): Effect.Effect<AuthenticatorRecoveryResult, StorageTransactionError> => {
      let secretBytes: Uint8Array | undefined;
      return Effect.gen(function* () {
        const clientPublicKey = keyBytes(request.clientPublicKey);
        const challenge = blob(request.challenge, 32);
        const signature = signatureBytes(request.signature);
        const codeSignature = signatureBytes(request.codeSignature);
        if (
          clientPublicKey === undefined ||
          challenge === undefined ||
          signature === undefined ||
          codeSignature === undefined ||
          !/^hch_[0-9a-f]{32}$/u.test(request.challengeId) ||
          !attemptIdPattern.test(request.attemptId) ||
          !Number.isSafeInteger(request.expectedCredentialVersion) ||
          request.expectedCredentialVersion < 1 ||
          !Number.isSafeInteger(request.expectedRevocationVersion) ||
          request.expectedRevocationVersion < 0
        ) {
          return { kind: 'rejected' as const, reason: 'malformed' as const };
        }
        const revokedAuthenticatorIds = revocationSet(
          request.humanId,
          request.namedAuthenticatorId,
          request.revokedAuthenticatorIds,
        );
        if (revokedAuthenticatorIds === undefined) {
          return { kind: 'rejected' as const, reason: 'revocation-set' as const };
        }
        const compact = canonicalRecoveryCode(request.code);
        if (compact === undefined)
          return { kind: 'rejected' as const, reason: 'malformed' as const };
        const encoding = encodePassphrase(request.replacementPassphrase);
        if (encoding.kind !== 'encoded') return encoding;
        secretBytes = encoding.bytes;
        const bindingDigest = authenticatorRecoveryBindingDigest({
          attemptId: request.attemptId,
          humanId: request.humanId,
          namedAuthenticatorId: request.namedAuthenticatorId,
          revokedAuthenticatorIds,
          replacementPassphraseDigest: authenticatorRecoveryCommitment(encoding.bytes),
        });
        if (
          !verifyEd25519(
            clientPublicKey,
            authenticatorRecoveryCompletionSigningBytes({
              challengeId: request.challengeId,
              challenge,
              attemptId: request.attemptId,
              humanId: request.humanId,
              namedAuthenticatorId: request.namedAuthenticatorId,
              expectedCredentialVersion: request.expectedCredentialVersion,
              expectedRevocationVersion: request.expectedRevocationVersion,
              revokedAuthenticatorIds,
              recoveryCodeDigest: authenticatorRecoveryCommitment(compact),
              replacementPassphraseDigest: authenticatorRecoveryCommitment(encoding.bytes),
            }),
            codeSignature,
          )
        ) {
          return { kind: 'rejected' as const, reason: 'invalid-signature' as const };
        }
        if (
          !verifyEd25519(
            clientPublicKey,
            authenticatorRecoverySigningBytes({
              challengeId: request.challengeId,
              challenge,
              attemptId: request.attemptId,
              humanId: request.humanId,
              namedAuthenticatorId: request.namedAuthenticatorId,
              expectedCredentialVersion: request.expectedCredentialVersion,
              expectedRevocationVersion: request.expectedRevocationVersion,
              revokedAuthenticatorIds,
              recoveryCodeDigest: authenticatorRecoveryCommitment(compact),
              replacementPassphraseDigest: authenticatorRecoveryCommitment(encoding.bytes),
            }),
            signature,
          )
        ) {
          return { kind: 'rejected' as const, reason: 'invalid-signature' as const };
        }
        const boundConsumption = {
          challengeId: request.challengeId,
          signature,
          operation: AUTHENTICATOR_RECOVERY_OPERATION,
          materialVersions: {
            credentialVersion: request.expectedCredentialVersion,
            revocationVersion: request.expectedRevocationVersion,
          },
          humanId: request.humanId,
          sessionId: undefined,
          callerClock: 'transaction-only' as const,
          bindingDigest,
        };
        const refuseSettled = <A>(
          context: TransactionContext,
          result: A,
        ): A | { readonly kind: 'rejected'; readonly reason: RecoveryRejectionReason } => {
          const consumed = input.sessions.consumeDecisionChallenge(context, boundConsumption);
          return consumed.kind === 'rejected' ? consumed : result;
        };
        const reportSettled = <A>(result: A) =>
          input.sessions.resource.write((context) =>
            Effect.sync(() => refuseSettled(context, result)),
          );
        const clock = yield* readTrustedNow;
        if (clock.kind !== 'trusted')
          return { kind: 'rejected' as const, reason: 'clock-uncertain' as const };
        const gate = yield* input.sessions.resource.read((context) =>
          Effect.sync(() => {
            const existing = readReceipt(context, input.access, request.attemptId);
            if (existing !== undefined) {
              if (
                !sameRecoveryRequest(existing, request, clientPublicKey, revokedAuthenticatorIds) ||
                !consumedCodeMatches(context, input.access, existing, compact)
              ) {
                return { kind: 'rejected' as const, reason: 'attempt-binding' as const };
              }
              return {
                kind: 'replay' as const,
                profileId: existing.replacementProfileId,
                salt: existing.replacementSalt,
                verifier: existing.replacementVerifier,
                ...publicReceipt(existing),
              };
            }
            const versions = readAuthenticatorVersions(context, input.access, request.humanId);
            if (versions === 'inactive')
              return { kind: 'rejected' as const, reason: 'inactive-human' as const };
            if (versions === 'missing')
              return { kind: 'rejected' as const, reason: 'wrong-code' as const };
            if (
              versions.credentialVersion !== request.expectedCredentialVersion ||
              versions.revocationVersion !== request.expectedRevocationVersion
            ) {
              return { kind: 'rejected' as const, reason: 'credential-stale' as const };
            }
            if (
              recoveryAttemptCount(context, input.access, request.humanId, clock.now).count >=
              recoveryAdmissionLimit
            ) {
              return { kind: 'admission-limited' as const };
            }
            return { kind: 'open' as const };
          }),
        );
        const confirmReplay = (replay: {
          readonly profileId: string;
          readonly salt: Uint8Array;
          readonly verifier: Uint8Array;
          readonly attemptId: string;
          readonly humanId: HumanId;
          readonly setId: RecoveryCodeSetId;
          readonly setVersion: number;
          readonly remainingCodeCount: number;
          readonly namedAuthenticatorId: string;
          readonly revokedAuthenticatorIds: readonly string[];
          readonly credentialVersion: number;
          readonly revocationVersion: number;
          readonly recordedAt: string;
        }) =>
          Effect.gen(function* () {
            const profile = derivationProfileNamed(passphraseDerivationProfiles, replay.profileId);
            if (
              profile === undefined ||
              replay.salt.byteLength !== profile.saltBytes ||
              replay.verifier.byteLength !== profile.verifierBytes
            ) {
              return { kind: 'dependency-failure' as const };
            }
            const replayed = yield* input.admission.runDetached(
              input.admission.runDerivation(
                input.derivation.derive({
                  normalizedSecret: encoding.bytes,
                  salt: replay.salt,
                  profileId: profile.id,
                }),
              ),
            );
            if (replayed.kind === 'admission-limited') return replayed;
            if (replayed.kind !== 'derived' || !sameBytes(replayed.verifier, replay.verifier)) {
              return { kind: 'rejected' as const, reason: 'attempt-binding' as const };
            }
            return { kind: 'recovered' as const, ...publicReceipt(replay) };
          });
        if (gate.kind === 'replay') return yield* confirmReplay(gate);
        if (gate.kind !== 'open' && gate.kind !== 'admission-limited') {
          return yield* reportSettled(gate);
        }
        const reserved = yield* input.sessions.resource.write((context) =>
          Effect.sync(() => {
            const existing = readReceipt(context, input.access, request.attemptId);
            if (existing !== undefined) {
              if (
                !sameRecoveryRequest(existing, request, clientPublicKey, revokedAuthenticatorIds) ||
                !consumedCodeMatches(context, input.access, existing, compact)
              ) {
                return refuseSettled(context, {
                  kind: 'rejected' as const,
                  reason: 'attempt-binding' as const,
                });
              }
              return {
                kind: 'replay' as const,
                profileId: existing.replacementProfileId,
                salt: existing.replacementSalt,
                verifier: existing.replacementVerifier,
                ...publicReceipt(existing),
              };
            }
            const versions = readAuthenticatorVersions(context, input.access, request.humanId);
            if (versions === 'inactive') {
              return refuseSettled(context, {
                kind: 'rejected' as const,
                reason: 'inactive-human' as const,
              });
            }
            if (versions === 'missing') {
              return refuseSettled(context, {
                kind: 'rejected' as const,
                reason: 'wrong-code' as const,
              });
            }
            if (
              versions.credentialVersion !== request.expectedCredentialVersion ||
              versions.revocationVersion !== request.expectedRevocationVersion
            ) {
              return refuseSettled(context, {
                kind: 'rejected' as const,
                reason: 'credential-stale' as const,
              });
            }
            const attempt = recordRecoveryAttempt(
              context,
              input.access,
              request.humanId,
              clock.now,
            );
            if (attempt.kind === 'limited') {
              return refuseSettled(context, { kind: 'admission-limited' as const });
            }
            return { kind: 'reserved' as const, attemptRow: attempt.attemptRow };
          }),
        );
        if (reserved.kind === 'replay') return yield* confirmReplay(reserved);
        if (reserved.kind !== 'reserved') return reserved;
        const profile = passphraseDerivationProfiles.get(PASSPHRASE_SCRYPT_PROFILE_ID);
        if (profile === undefined) return { kind: 'dependency-failure' as const };
        const salt = new Uint8Array(randomBytes(profile.saltBytes));
        const derived = yield* input.admission.runDetached(
          input.admission.runDerivation(
            input.derivation.derive({
              normalizedSecret: encoding.bytes,
              salt,
              profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
            }),
          ),
        );
        if (derived.kind === 'admission-limited') {
          yield* input.sessions.resource.write((context) =>
            Effect.sync(() => {
              releaseRecoveryAttempt(context, input.access, reserved.attemptRow);
            }),
          );
          return derived;
        }
        if (derived.kind !== 'derived' || derived.verifier.byteLength !== profile.verifierBytes) {
          return { kind: 'dependency-failure' as const };
        }
        const finished = yield* input.sessions.resource.write(
          (context, refuse: (value: RecoveryCommit) => never) =>
            Effect.sync((): RecoveryCommit => {
              const consumed = input.sessions.consumeDecisionChallenge(context, boundConsumption);
              const settled = (result: RecoveryCommit): RecoveryCommit =>
                consumed.kind === 'rejected' ? consumed : result;
              const existing = readReceipt(context, input.access, request.attemptId);
              if (existing !== undefined) {
                if (
                  !sameRecoveryRequest(
                    existing,
                    request,
                    clientPublicKey,
                    revokedAuthenticatorIds,
                  ) ||
                  !consumedCodeMatches(context, input.access, existing, compact)
                ) {
                  return settled({
                    kind: 'rejected' as const,
                    reason: 'attempt-binding' as const,
                  });
                }
                return {
                  kind: 'replay' as const,
                  profileId: existing.replacementProfileId,
                  salt: existing.replacementSalt,
                  verifier: existing.replacementVerifier,
                  ...publicReceipt(existing),
                };
              }
              const versions = readAuthenticatorVersions(context, input.access, request.humanId);
              if (versions === 'inactive') {
                return settled({
                  kind: 'rejected' as const,
                  reason: 'inactive-human' as const,
                });
              }
              if (versions === 'missing') {
                return settled({
                  kind: 'rejected' as const,
                  reason: 'wrong-code' as const,
                });
              }
              if (
                versions.credentialVersion !== request.expectedCredentialVersion ||
                versions.revocationVersion !== request.expectedRevocationVersion
              ) {
                return settled({
                  kind: 'rejected' as const,
                  reason: 'credential-stale' as const,
                });
              }
              const active = readActiveSet(context, input.access, request.humanId);
              const ordinal =
                active === undefined
                  ? undefined
                  : matchUnconsumedCode(
                      readStoredCodes(context, input.access, active.setId),
                      compact,
                    );
              if (active === undefined && compareAbsentSet(compact)) {
                throw new TypeError('absent recovery-code comparison matched');
              }
              if (active === undefined || ordinal === undefined) {
                return settled({
                  kind: 'rejected' as const,
                  reason: 'wrong-code' as const,
                });
              }
              if (consumed.kind === 'rejected') return consumed;
              try {
                recoverAuthenticator(context, {
                  access: input.access,
                  humanId: request.humanId,
                  expectedCredentialVersion: request.expectedCredentialVersion,
                  expectedRevocationVersion: request.expectedRevocationVersion,
                  profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
                  salt,
                  verifier: derived.verifier,
                });
                consumeRecoveryCode(context, {
                  access: input.access,
                  humanId: request.humanId,
                  setId: active.setId,
                  ordinal,
                  attemptId: request.attemptId,
                  clientPublicKey,
                  namedAuthenticatorId: request.namedAuthenticatorId,
                  revokedAuthenticatorIds,
                  recordedAt: clock.recordedAt,
                  now: clock.now,
                  admissionRecorded: true,
                  replacementProfileId: PASSPHRASE_SCRYPT_PROFILE_ID,
                  replacementSalt: salt,
                  replacementVerifier: derived.verifier,
                  boundCredentialVersion: request.expectedCredentialVersion,
                  boundRevocationVersion: request.expectedRevocationVersion,
                });
              } catch (error) {
                if (error instanceof RecoveryWriteRejected) return refuse(error.rejection);
                throw error;
              }
              const receipt = readReceipt(context, input.access, request.attemptId);
              if (receipt === undefined) throw new TypeError('recovery receipt missing');
              input.appendAudit(
                context,
                auditRecord({
                  humanId: request.humanId,
                  eventType: 'identity.authenticator.recovered',
                  recordedAt: clock.recordedAt,
                  evidence: {
                    humanId: request.humanId,
                    attemptId: request.attemptId,
                    setId: receipt.setId,
                    setVersion: receipt.setVersion,
                    remainingCodeCount: receipt.remainingCodeCount,
                    namedAuthenticatorId: receipt.namedAuthenticatorId,
                    revokedAuthenticatorIds: receipt.revokedAuthenticatorIds,
                    credentialVersion: receipt.credentialVersion,
                    revocationVersion: receipt.revocationVersion,
                  },
                }),
              );
              return { kind: 'recovered' as const, committed: true, ...publicReceipt(receipt) };
            }),
        );
        if (finished.kind === 'replay') return yield* confirmReplay(finished);
        if (finished.kind !== 'recovered') return finished;
        if (finished.committed) yield* input.sessions.invalidateHuman(request.humanId);
        return {
          kind: 'recovered' as const,
          attemptId: finished.attemptId,
          humanId: finished.humanId,
          setId: finished.setId,
          setVersion: finished.setVersion,
          remainingCodeCount: finished.remainingCodeCount,
          namedAuthenticatorId: finished.namedAuthenticatorId,
          revokedAuthenticatorIds: finished.revokedAuthenticatorIds,
          credentialVersion: finished.credentialVersion,
          revocationVersion: finished.revocationVersion,
          recordedAt: finished.recordedAt,
        };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            secretBytes?.fill(0);
          }),
        ),
      );
    },
    readRecoveryReceipt: (request: {
      readonly humanId: HumanId;
      readonly attemptId: string;
      readonly clientPublicKey: Uint8Array;
      readonly signature: Uint8Array;
    }): Effect.Effect<RecoveryReceiptRead, StorageTransactionError> =>
      input.sessions.resource.read((context) =>
        Effect.sync(() => {
          const clientPublicKey = keyBytes(request.clientPublicKey);
          const signature = signatureBytes(request.signature);
          if (
            clientPublicKey === undefined ||
            signature === undefined ||
            !attemptIdPattern.test(request.attemptId)
          ) {
            return { kind: 'rejected' as const, reason: 'malformed' as const };
          }
          const receipt = readReceipt(context, input.access, request.attemptId);
          const storedKey = receipt?.clientPublicKey ?? new Uint8Array(32);
          const keyMatches = sameBytes(storedKey, clientPublicKey);
          const signatureMatches = verifyEd25519(
            storedKey,
            recoveryReceiptSigningBytes({ attemptId: request.attemptId, humanId: request.humanId }),
            signature,
          );
          if (
            receipt === undefined ||
            receipt.humanId !== request.humanId ||
            !keyMatches ||
            !signatureMatches
          ) {
            return { kind: 'rejected' as const, reason: 'client-key' as const };
          }
          return { kind: 'receipt' as const, ...publicReceipt(receipt) };
        }),
      ),
  };
};
