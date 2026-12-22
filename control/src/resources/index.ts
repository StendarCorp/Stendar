import type { Scope } from 'effect';
import { Data, Effect } from 'effect';
import type { ExecutionPosture } from '../contracts/index.js';

import { annotateLog, type HeldLogAnnotations } from './log-annotations.js';

export { defectOnRejection } from './rejection.js';
export {
  annotateLog,
  closedLogAnnotations,
  identifierLogAnnotation,
  listedLogAnnotation,
  REGISTERED_SWEEPS,
  SWEEP_LOGS,
  type ClosedLogAnnotation,
  type HeldLogAnnotations,
  type LogAnnotations,
  type ReadLogAnnotation,
  type SweepLog,
} from './log-annotations.js';
export {
  LOG_ERROR_CODES,
  LOG_ERROR_TAGS,
  logErrorTag,
  UNCLASSIFIED_LOG_ERROR,
  type LogErrorCode,
  type LogErrorTag,
} from './log-error-tags.js';
export { SECRET_REDACTION_MARKER, Secret, SecretWiped } from './secret.js';

declare const TransactionContextTypeId: unique symbol;
declare const PassphraseProfileIdTypeId: unique symbol;
declare const RuntimeInstanceIdTypeId: unique symbol;
declare const MonotonicEpochTypeId: unique symbol;

export interface TransactionContext {
  readonly [TransactionContextTypeId]: typeof TransactionContextTypeId;
}

export type PassphraseProfileId = string & {
  readonly [PassphraseProfileIdTypeId]: typeof PassphraseProfileIdTypeId;
};

export type RuntimeInstanceId = string & {
  readonly [RuntimeInstanceIdTypeId]: typeof RuntimeInstanceIdTypeId;
};

export type MonotonicEpoch = string & {
  readonly [MonotonicEpochTypeId]: typeof MonotonicEpochTypeId;
};

const isRuntimeInstanceId = (value: string): value is RuntimeInstanceId => value.length > 0;

export const runtimeInstanceId = (value: string): RuntimeInstanceId => {
  if (!isRuntimeInstanceId(value)) {
    throw new TypeError('runtime instance ID must be nonempty');
  }
  return value;
};

const isMonotonicEpoch = (value: string): value is MonotonicEpoch => value.length > 0;

export const monotonicEpoch = (value: string): MonotonicEpoch => {
  if (!isMonotonicEpoch(value)) {
    throw new TypeError('monotonic epoch must be nonempty');
  }
  return value;
};

export interface PassphraseDerivationProfile {
  readonly id: PassphraseProfileId;
  readonly algorithm: 'scrypt';
  readonly cost: number;
  readonly blockSize: number;
  readonly parallelization: number;
  readonly saltBytes: number;
  readonly verifierBytes: number;
  readonly maximumMemoryBytes: number;
}

const passphraseProfileIds = ['passphrase-scrypt-v1', 'passphrase-scrypt-legacy-v1'] as const;

const isPassphraseProfileId = (value: string): value is PassphraseProfileId =>
  passphraseProfileIds.some((id) => id === value);

const passphraseProfileId = (value: (typeof passphraseProfileIds)[number]): PassphraseProfileId => {
  if (!isPassphraseProfileId(value)) {
    throw new TypeError(`${value} is not a passphrase profile ID`);
  }
  return value;
};

export const PASSPHRASE_SCRYPT_PROFILE_ID = passphraseProfileId('passphrase-scrypt-v1');
export const PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID = passphraseProfileId(
  'passphrase-scrypt-legacy-v1',
);

export const passphraseDerivationProfiles: ReadonlyMap<
  PassphraseProfileId,
  PassphraseDerivationProfile
> = new Map([
  [
    PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID,
    {
      id: PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID,
      algorithm: 'scrypt',
      cost: 65_536,
      blockSize: 8,
      parallelization: 1,
      saltBytes: 16,
      verifierBytes: 32,
      maximumMemoryBytes: 96 * 1024 * 1024,
    },
  ],
  [
    PASSPHRASE_SCRYPT_PROFILE_ID,
    {
      id: PASSPHRASE_SCRYPT_PROFILE_ID,
      algorithm: 'scrypt',
      cost: 131_072,
      blockSize: 8,
      parallelization: 1,
      saltBytes: 16,
      verifierBytes: 32,
      maximumMemoryBytes: 192 * 1024 * 1024,
    },
  ],
]);

export const derivationProfileNamed = (
  profiles: ReadonlyMap<PassphraseProfileId, PassphraseDerivationProfile>,
  id: string,
): PassphraseDerivationProfile | undefined => {
  for (const [profileId, profile] of profiles) {
    if (profileId === id) return profile;
  }
  return undefined;
};

export type PassphraseDerivationResult =
  | {
      readonly kind: 'derived';
      readonly verifier: Uint8Array;
    }
  | {
      readonly kind: 'invalid-input';
      readonly reason: 'unknown-profile' | 'invalid-salt-length';
    }
  | {
      readonly kind: 'resource-unavailable';
      readonly resource: 'passphrase-derivation';
      readonly cause: unknown;
    };

export interface PassphraseDerivationResource {
  readonly derive: (input: {
    readonly normalizedSecret: Uint8Array;
    readonly salt: Uint8Array;
    readonly profileId: PassphraseProfileId;
  }) => Effect.Effect<PassphraseDerivationResult>;
}

export type TrustedClockStatus = 'trusted' | 'clock_uncertain';

export interface TrustedClockCheckpoint<Status extends TrustedClockStatus = TrustedClockStatus> {
  readonly wallClockMilliseconds: number;
  readonly monotonicMilliseconds: number;
  readonly monotonicEpoch: MonotonicEpoch;
  readonly status: Status;
  readonly lastTrustedWallClockMilliseconds: number;
}

export interface TrustedClockSource {
  readonly monotonicEpoch: () => Effect.Effect<MonotonicEpoch>;
  readonly monotonicNow: () => Effect.Effect<number>;
  readonly wallClockNow: () => Effect.Effect<number>;
}

type ReadTrustedClockCheckpoint = () => Effect.Effect<
  TrustedClockCheckpoint | null,
  ResourceUnavailable
>;

export interface TrustedClockResource extends TrustedClockSource {
  readonly readCheckpoint: ReadTrustedClockCheckpoint;
  readonly withCheckpoint: <A>(
    observe: (readCheckpoint: ReadTrustedClockCheckpoint) => Effect.Effect<A>,
  ) => Effect.Effect<A, ResourceUnavailable>;
}

export type ProtectedSecretPurpose = 'installation-identity' | 'evidence-signing';

export interface InstallationIdentityStaging {
  readonly installationId: string;
  readonly stagingId: string;
}

export interface InstallationIdentityPublicMaterial {
  readonly purpose: 'installation-identity';
  readonly algorithm: 'ecdsa-p256';
  readonly publicKeyPem: string;
  readonly fingerprint: string;
  readonly installationStaging: InstallationIdentityStaging;
}

export interface EvidenceSigningPublicMaterial {
  readonly purpose: 'evidence-signing';
  readonly algorithm: 'ed25519';
  readonly publicKeyPem: string;
  readonly fingerprint: string;
}

export type ProtectedPublicMaterial =
  | InstallationIdentityPublicMaterial
  | EvidenceSigningPublicMaterial;

export class ResourceUnavailable extends Data.TaggedError('ResourceUnavailable')<{
  readonly resource:
    | 'passphrase-derivation'
    | 'trusted-clock-checkpoint'
    | 'protected-secret-custody'
    | 'trust-record';
  readonly cause: unknown;
}> {}

export class ProtectedSecretAlreadyExists extends Data.TaggedError('ProtectedSecretAlreadyExists')<{
  readonly purpose: ProtectedSecretPurpose | ProtectedHandlePurpose;
  readonly handle?: string;
}> {}

export class ProtectedSecretMissing extends Data.TaggedError('ProtectedSecretMissing')<{
  readonly purpose: ProtectedSecretPurpose | ProtectedHandlePurpose;
  readonly handle?: string;
}> {}

export class ProtectedSecretProvenanceMissing extends Data.TaggedError(
  'ProtectedSecretProvenanceMissing',
)<{
  readonly purpose: 'installation-identity';
}> {}

export interface ProtectedSecretCustodyResource {
  readonly generate: (
    input:
      | {
          readonly purpose: 'installation-identity';
          readonly rotation: 'forbid' | 'replace';
          readonly installationStaging: InstallationIdentityStaging;
        }
      | {
          readonly purpose: 'evidence-signing';
          readonly rotation: 'forbid' | 'replace';
        },
  ) => Effect.Effect<ProtectedPublicMaterial, ResourceUnavailable | ProtectedSecretAlreadyExists>;
  readonly sign: (input: {
    readonly purpose: ProtectedSecretPurpose;
    readonly payload: Uint8Array;
  }) => Effect.Effect<Uint8Array, ResourceUnavailable | ProtectedSecretMissing>;
  readonly verify: (input: {
    readonly purpose: ProtectedSecretPurpose;
    readonly payload: Uint8Array;
    readonly signature: Uint8Array;
  }) => Effect.Effect<boolean, ResourceUnavailable | ProtectedSecretMissing>;
  readonly listPurposes: () => Effect.Effect<
    readonly ProtectedSecretPurpose[],
    ResourceUnavailable
  >;
  readonly exportPublicMaterial: (
    purpose: ProtectedSecretPurpose,
  ) => Effect.Effect<
    ProtectedPublicMaterial,
    ResourceUnavailable | ProtectedSecretMissing | ProtectedSecretProvenanceMissing
  >;
}

export type ProtectedHandlePurpose =
  | 'provider-credential'
  | 'messaging-credential'
  | 'relay-credential';

export class UnsupportedKeyAlgorithm extends Data.TaggedError('UnsupportedKeyAlgorithm')<{
  readonly detected: 'ed25519' | 'rsa' | 'ec-other-curve' | 'unrecognized';
}> {}

export interface ImportedSigningKey {
  readonly handle: string;
  readonly algorithm: 'ecdsa-p256';
  readonly publicKeyFingerprint: string;
}

export interface MessagingBearerDestination {
  readonly kind: 'telegram';
}

export interface RelayBearerDestination {
  readonly kind: 'relay';
}

export type ProtectedBearerDestination =
  | {
      readonly kind: 'connector_rail';
      readonly connectorId: string;
      readonly rail: ExecutionPosture;
      readonly slot: string;
    }
  | MessagingBearerDestination
  | RelayBearerDestination;

export interface ProtectedBearerEntry {
  readonly kind: 'opaque_bearer';
  readonly value: string;
  readonly destination: ProtectedBearerDestination;
}

export interface ImportedBearer {
  readonly handle: string;
  readonly destination: ProtectedBearerDestination;
}

export interface ProtectedBearerReadPort {
  readonly readBearer: (input: {
    readonly purpose: ProtectedHandlePurpose;
    readonly handle: string;
  }) => Effect.Effect<ProtectedBearerEntry, ProtectedSecretMissing | ResourceUnavailable>;
}

export interface ProtectedSecretHandleCustody {
  readonly importBearer: (input: {
    readonly purpose: ProtectedHandlePurpose;
    readonly handle: string;
    readonly value: string;
    readonly destination: ProtectedBearerDestination;
  }) => Effect.Effect<ImportedBearer, ProtectedSecretAlreadyExists | ResourceUnavailable>;
  readonly importSigningKey: (input: {
    readonly purpose: ProtectedHandlePurpose;
    readonly handle: string;
    readonly privateKeyPem: string;
  }) => Effect.Effect<
    ImportedSigningKey,
    ProtectedSecretAlreadyExists | UnsupportedKeyAlgorithm | ResourceUnavailable
  >;
  readonly signWithHandle: (input: {
    readonly purpose: ProtectedHandlePurpose;
    readonly handle: string;
    readonly payload: Uint8Array;
    readonly encoding: 'ieee-p1363' | 'der';
  }) => Effect.Effect<Uint8Array, ProtectedSecretMissing | ResourceUnavailable>;
  readonly deleteHandle: (input: {
    readonly purpose: ProtectedHandlePurpose;
    readonly handle: string;
  }) => Effect.Effect<{ readonly deleted: boolean }, ResourceUnavailable>;
  readonly listHandles: (input: {
    readonly purpose: ProtectedHandlePurpose;
  }) => Effect.Effect<ReadonlyArray<string>, ResourceUnavailable>;
}

export interface MessagingCredentialCustody {
  readonly importBearer: (input: {
    readonly handle: string;
    readonly value: string;
    readonly destination: MessagingBearerDestination;
  }) => Effect.Effect<ImportedBearer, ProtectedSecretAlreadyExists | ResourceUnavailable>;
  readonly deleteHandle: (input: {
    readonly handle: string;
  }) => Effect.Effect<{ readonly deleted: boolean }, ResourceUnavailable>;
  readonly listHandles: () => Effect.Effect<ReadonlyArray<string>, ResourceUnavailable>;
}

export interface RelayCredentialCustody {
  readonly importBearer: (input: {
    readonly handle: string;
    readonly value: string;
    readonly destination: RelayBearerDestination;
  }) => Effect.Effect<ImportedBearer, ProtectedSecretAlreadyExists | ResourceUnavailable>;
  readonly readBearer: (input: {
    readonly handle: string;
  }) => Effect.Effect<ProtectedBearerEntry, ProtectedSecretMissing | ResourceUnavailable>;
  readonly deleteHandle: (input: {
    readonly handle: string;
  }) => Effect.Effect<{ readonly deleted: boolean }, ResourceUnavailable>;
  readonly listHandles: () => Effect.Effect<ReadonlyArray<string>, ResourceUnavailable>;
}

export interface InstallationTrustRecord {
  readonly certificatePem: string;
  readonly generation: number;
  readonly publicKeyFingerprint: string;
}

export class InvalidTrustRecord extends Data.TaggedError('InvalidTrustRecord')<{
  readonly reason:
    | 'malformed-record'
    | 'missing-generation'
    | 'malformed-certificate'
    | 'fingerprint-mismatch';
}> {}

export interface TrustRecordReaderResource {
  readonly read: () => Effect.Effect<
    InstallationTrustRecord,
    ResourceUnavailable | InvalidTrustRecord
  >;
}

export interface InstallationTrustPublisherResource {
  readonly readPublished: () => Effect.Effect<InstallationTrustRecord | null, ResourceUnavailable>;
  readonly stage: (record: InstallationTrustRecord) => Effect.Effect<void, ResourceUnavailable>;
  readonly publish: () => Effect.Effect<void, ResourceUnavailable>;
}

export type StorageSettingName =
  | 'journal_mode'
  | 'synchronous'
  | 'fullfsync'
  | 'foreign_keys'
  | 'busy_timeout';

export interface VerifiedConnectionSettings {
  readonly journalMode: 'wal';
  readonly synchronous: 'full';
  readonly fullfsync: boolean;
  readonly foreignKeys: true;
  readonly busyTimeoutMs: number;
}

export interface CheckpointFacts {
  readonly busy: boolean;
  readonly logFrames: number;
  readonly checkpointedFrames: number;
}

export interface StorageInspection {
  readonly integrity: 'ok' | 'damaged';
  readonly detail: string;
}

export class StorageOpenError extends Data.TaggedError('StorageOpenError')<{
  readonly path: string;
  readonly cause: unknown;
}> {}

export class StorageSettingError extends Data.TaggedError('StorageSettingError')<{
  readonly setting: StorageSettingName;
  readonly expected: string | number | boolean;
  readonly actual: unknown;
}> {}

export class StorageInitializationError extends Data.TaggedError('StorageInitializationError')<{
  readonly path: string;
  readonly reason: 'already-exists' | 'open-failed';
  readonly cause?: unknown;
  readonly cleanupFailures?: readonly unknown[];
}> {}

export class StorageTransactionError extends Data.TaggedError('StorageTransactionError')<{
  readonly kind: 'busy' | 'unavailable' | 'operation-failed';
  readonly cause?: unknown;
}> {}

const busySqliteCodes = /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/u;
const unavailableSqliteCodes =
  /^SQLITE_(?:CANTOPEN|CORRUPT|FULL|IOERR|NOLFS|NOTADB|PERM|PROTOCOL|READONLY)(?:_|$)/u;

const storageFailureKind = (cause: unknown): StorageTransactionError['kind'] => {
  if (!(cause instanceof Error)) return 'operation-failed';
  const code = 'code' in cause && typeof cause.code === 'string' ? cause.code : '';
  if (busySqliteCodes.test(code) || /database is (?:busy|locked)/iu.test(cause.message)) {
    return 'busy';
  }
  return unavailableSqliteCodes.test(code) ? 'unavailable' : 'operation-failed';
};

export const storageTransactionError = (cause: unknown): StorageTransactionError =>
  cause instanceof StorageTransactionError
    ? cause
    : new StorageTransactionError({ kind: storageFailureKind(cause), cause });

export type StorageUnavailable = StorageTransactionError | ResourceUnavailable;

const unavailableFileCodes: ReadonlySet<unknown> = new Set([
  'EACCES',
  'EBUSY',
  'EDQUOT',
  'EIO',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'EROFS',
  'ESTALE',
]);

const isUnavailableFile = (cause: unknown): boolean =>
  cause instanceof Error &&
  'syscall' in cause &&
  'code' in cause &&
  unavailableFileCodes.has(cause.code);

export const isStorageUnavailable = (failure: unknown): failure is StorageUnavailable => {
  if (failure instanceof StorageTransactionError) return failure.kind !== 'operation-failed';
  if (!(failure instanceof ResourceUnavailable)) return false;
  const { cause } = failure;
  return (
    isStorageUnavailable(cause) ||
    isUnavailableFile(cause) ||
    (cause instanceof Error && isUnavailableFile(cause.cause))
  );
};

export type StorageResourceError = StorageOpenError | StorageSettingError;

export interface ProductDatabaseResource {
  readonly settings: VerifiedConnectionSettings;
  readonly inspect: () => Effect.Effect<StorageInspection, StorageTransactionError>;
  readonly checkpoint: () => Effect.Effect<CheckpointFacts, StorageTransactionError>;
  readonly write: <A, E, R>(
    operation: (context: TransactionContext) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StorageTransactionError, R>;
  readonly read: <A, E, R>(
    operation: (context: TransactionContext) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StorageTransactionError, R>;
}

export interface ProductDatabaseOpenOptions {
  readonly databasePath: string;
  readonly busyTimeoutMs: number;
}

export type ProductDatabaseAcquirer = (
  options: ProductDatabaseOpenOptions,
) => Effect.Effect<
  ProductDatabaseResource | DamagedProductDatabaseResource,
  StorageResourceError,
  Scope.Scope
>;

export interface DamagedProductDatabaseResource {
  readonly kind: 'damaged';
  readonly inspect: () => Effect.Effect<StorageInspection>;
}

export const PROVIDER_REQUEST_TIMEOUT_DEFAULT_MILLISECONDS = 10_000;
export const PROVIDER_RESPONSE_MAXIMUM_BYTES = 1_048_576;

export type ProviderHttpMethod = 'GET' | 'POST';

export type ProviderRequestCredential =
  | { readonly kind: 'none' }
  | { readonly kind: 'caller_signed' }
  | { readonly kind: 'opaque_bearer'; readonly handle: string };

export type ProviderRequestDestination =
  | { readonly kind: 'connector_rail'; readonly rail: ExecutionPosture; readonly host: string }
  | { readonly kind: 'telegram' }
  | { readonly kind: 'web_push'; readonly host: string };

export interface ProviderHttpRequest {
  readonly destination: ProviderRequestDestination;
  readonly method: ProviderHttpMethod;
  readonly path: string;
  readonly pathTemplate: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array | null;
  readonly timeoutMilliseconds: number;
  readonly credential: ProviderRequestCredential;
}

export interface ProviderHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export class ProviderTransportNotSent extends Data.TaggedError('ProviderTransportNotSent')<{
  readonly reason:
    | 'rail_not_allowed'
    | 'host_not_allowed'
    | 'credential_host_not_allowed'
    | 'credential_unavailable'
    | 'request_invalid'
    | 'dns'
    | 'connect'
    | 'tls';
  readonly host: string;
}> {}

export class ProviderTransportUncertain extends Data.TaggedError('ProviderTransportUncertain')<{
  readonly reason:
    | 'timeout'
    | 'reset'
    | 'redirect_refused'
    | 'response_too_large'
    | 'response_invalid';
  readonly host: string;
}> {}

export interface ProviderHttpTransport {
  readonly send: (
    request: ProviderHttpRequest,
  ) => Effect.Effect<ProviderHttpResponse, ProviderTransportNotSent | ProviderTransportUncertain>;
}

const TELEGRAM_BOT_API_HOST = 'api.telegram.org';

export const providerRequestHost = (destination: ProviderRequestDestination): string => {
  switch (destination.kind) {
    case 'connector_rail':
      return destination.host;
    case 'telegram':
      return TELEGRAM_BOT_API_HOST;
    case 'web_push':
      return destination.host;
  }
};

export const providerRequestTarget = (
  request: Pick<ProviderHttpRequest, 'path' | 'query'>,
): string =>
  request.query.length === 0
    ? request.path
    : `${request.path}?${new URLSearchParams(request.query.map(([name, value]): [string, string] => [name, value])).toString()}`;

export const SECRET_EFFECT_KINDS = ['import', 'delete'] as const;
export type SecretEffectKind = (typeof SECRET_EFFECT_KINDS)[number];
export const SECRET_EFFECT_STATES = ['intended', 'applied', 'abandoned', 'removed'] as const;
export type SecretEffectState = (typeof SECRET_EFFECT_STATES)[number];

const SECRET_EFFECT_MOVES = {
  import: {
    intended: ['applied', 'abandoned', 'removed'],
    applied: [],
    abandoned: ['removed'],
    removed: [],
  },
  delete: {
    intended: ['removed'],
    applied: [],
    abandoned: [],
    removed: [],
  },
} as const satisfies {
  readonly [K in SecretEffectKind]: {
    readonly [S in SecretEffectState]: readonly SecretEffectState[];
  };
};

export const isAllowedSecretEffectMove = (
  kind: SecretEffectKind,
  from: SecretEffectState,
  to: SecretEffectState,
): boolean => {
  const moves: readonly SecretEffectState[] = SECRET_EFFECT_MOVES[kind][from];
  return moves.includes(to);
};

export const isTerminalSecretEffectState = (
  kind: SecretEffectKind,
  state: SecretEffectState,
): boolean =>
  SECRET_EFFECT_MOVES[kind][state].length === 0 &&
  SECRET_EFFECT_STATES.some((from) => isAllowedSecretEffectMove(kind, from, state));

export type SecretEffectRecoveryStep =
  | 'mark_applied'
  | 'delete_then_mark_removed'
  | 'mark_removed'
  | 'none';

export const secretEffectRecoveryStep = (input: {
  readonly kind: SecretEffectKind;
  readonly state: SecretEffectState;
  readonly referencedByCommittedState: boolean;
  readonly listedInCustody: boolean;
}): SecretEffectRecoveryStep => {
  const canBeRemoved = isAllowedSecretEffectMove(input.kind, input.state, 'removed');
  const canBeApplied = isAllowedSecretEffectMove(input.kind, input.state, 'applied');
  if (!canBeRemoved) return 'none';
  if (input.referencedByCommittedState && canBeApplied) return 'mark_applied';
  if (!input.listedInCustody) return 'mark_removed';
  return input.referencedByCommittedState ? 'none' : 'delete_then_mark_removed';
};

export const leaveSecretEffectForRecovery = (
  removal: Effect.Effect<void, ResourceUnavailable | StorageTransactionError>,
  failure: {
    readonly message: string;
    readonly annotations?: HeldLogAnnotations;
  },
): Effect.Effect<void> => {
  const logFailure =
    (log: typeof Effect.logWarning) => (error: ResourceUnavailable | StorageTransactionError) =>
      log(failure.message).pipe(annotateLog({ ...failure.annotations, error: error._tag }));
  return removal.pipe(
    Effect.catchTags({
      ResourceUnavailable: logFailure(Effect.logError),
      StorageTransactionError: logFailure(Effect.logWarning),
    }),
  );
};
export * from './read-snapshot.js';
