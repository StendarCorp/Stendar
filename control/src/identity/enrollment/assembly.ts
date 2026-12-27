import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  canonicalJsonBytes,
  canonicalJsonSha256,
  parseJsonAnySpelling,
  RefusedValueError,
} from '../../contracts/index.js';
import {
  clockUncertaintyReport,
  readTrustedTime,
  trustedWallClockMilliseconds,
  type ClockUncertaintyReport,
} from '../../lifecycle/index.js';
import { readEnrollmentBinding, type EnrollmentBinding } from '../../lifecycle/assembly.js';
import {
  PASSPHRASE_SCRYPT_PROFILE_ID,
  passphraseDerivationProfiles,
  StorageTransactionError,
  type StoredRow,
  type PassphraseDerivationResource,
  type ProductDatabaseResource,
  type TransactionContext,
  type TrustedClockResource,
} from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import {
  encodePassphrase,
  humanId,
  type HumanId,
  type PassphraseEncodingResult,
} from '../index.js';
import { readOwnership } from '../owner/assembly.js';
import type { AuthenticationAdmissionController } from '../throttle/assembly.js';

declare const EnrollmentAttemptIdTypeId: unique symbol;

export type EnrollmentAttemptId = string & {
  readonly [EnrollmentAttemptIdTypeId]: typeof EnrollmentAttemptIdTypeId;
};

const isEnrollmentAttemptId = (value: string): value is EnrollmentAttemptId =>
  value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value);

export const enrollmentAttemptId = (value: string): EnrollmentAttemptId => {
  if (!isEnrollmentAttemptId(value)) {
    throw new RefusedValueError(
      'enrollment attempt ID must be a nonempty printable value of at most 128 characters',
    );
  }
  return value;
};

export const ENROLLMENT_ATTEMPT_FACT_ID = 'identity.enrollment-attempts' as const;
export const ENROLLMENT_PERMITTED_OPERATION = 'enroll_first_human' as const;
export const ENROLLMENT_ATTEMPT_LIFETIME_MILLISECONDS = 600_000;
export const ENROLLMENT_COMPLETION_DOMAIN_PREFIX = 'stendar:enrollment-completion:v1';
export const ENROLLMENT_RECEIPT_DOMAIN_PREFIX = 'stendar:enrollment-receipt:v1';
export const ENROLLMENT_CANCEL_DOMAIN_PREFIX = 'stendar:enrollment-cancel:v1';
export const SETUP_AUTHORITY_EXPLANATION_REVISION = 'setup-authority-disclosure.v1' as const;

const ed25519Prefix = Buffer.from('302a300506032b6570032100', 'hex');

export const ENROLLMENT_PERSISTENCE_DEFINITIONS = [
  {
    factId: ENROLLMENT_ATTEMPT_FACT_ID,
    tableName: 'stendar_identity_enrollment_attempts',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_identity_enrollment_attempts (id TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK (version > 0), status TEXT NOT NULL CHECK (status IN ('pending', 'consumed', 'cancelled', 'expired')), client_public_key BLOB NOT NULL, installation_generation INTEGER, installation_id TEXT, lineage_floor INTEGER, admission_epoch INTEGER, admission_instance_id TEXT, schema_head TEXT, permitted_operation TEXT NOT NULL CHECK (permitted_operation = 'enroll_first_human'), expires_at_milliseconds INTEGER NOT NULL, payload_digest TEXT, receipt_json TEXT, created_at TEXT NOT NULL)",
  },
  {
    factId: ENROLLMENT_ATTEMPT_FACT_ID,
    tableName: 'stendar_identity_enrollment_attempts_one_pending',
    createStatement:
      "CREATE UNIQUE INDEX IF NOT EXISTS stendar_identity_enrollment_attempts_one_pending ON stendar_identity_enrollment_attempts (status) WHERE status = 'pending'",
  },
] as const;

export type EnrollmentRouteChoice = 'global' | 'decline';
export type EnrollmentRecoveryChoice = 'create' | 'decline';

export type EnrollmentState =
  | { readonly kind: 'uninitialized' }
  | {
      readonly kind: 'enrollment_pending';
      readonly attemptId: EnrollmentAttemptId;
      readonly version: number;
      readonly expiresAtMilliseconds: number;
    }
  | { readonly kind: 'initialized' }
  | { readonly kind: 'recovery_required' };

export type EnrollmentAdmissionResult =
  | {
      readonly kind: 'admitted';
      readonly attemptId: EnrollmentAttemptId;
      readonly version: 1;
      readonly expiresAtMilliseconds: number;
    }
  | { readonly kind: 'initialized'; readonly humanId: HumanId }
  | {
      readonly kind: 'rejected';
      readonly reason:
        | 'recovery-required'
        | 'attempt-pending'
        | 'binding-unavailable'
        | 'invalid-client-key'
        | 'member-ambiguous';
    }
  | {
      readonly kind: 'rejected';
      readonly reason: 'clock-uncertain';
      readonly clock: ClockUncertaintyReport;
    };

export interface EnrollmentReceipt {
  readonly kind: 'enrolled';
  readonly attemptId: EnrollmentAttemptId;
  readonly humanId: string;
  readonly workspaceId: 'default';
  readonly grantId: string;
  readonly route:
    | { readonly kind: 'created'; readonly selectorKey: 'global' }
    | { readonly kind: 'declined' };
  readonly recoveryCodes:
    | { readonly kind: 'created'; readonly count: 8 }
    | { readonly kind: 'declined' };
  readonly profileId: string;
  readonly chainPositionGroup: EnrollmentAttemptId;
}

export type EnrollmentReceiptResult =
  | { readonly kind: 'receipt'; readonly receipt: EnrollmentReceipt }
  | { readonly kind: 'none' };

export type EnrollmentCancelResult =
  | { readonly kind: 'cancelled'; readonly attemptId: EnrollmentAttemptId }
  | { readonly kind: 'none' };

export const ENROLLMENT_MATCHES_UNLOCK_PASSPHRASE = 'matches-unlock-passphrase';

export class EnrollmentRejected extends Error {
  readonly reason:
    | 'already-completed'
    | 'invalid-proof'
    | 'expired'
    | 'binding-changed'
    | 'cancelled'
    | 'clock-uncertain'
    | 'missing-attempt'
    | 'not-pending';
  readonly clock: ClockUncertaintyReport | undefined;

  constructor(reason: Exclude<EnrollmentRejected['reason'], 'clock-uncertain'>);
  constructor(reason: 'clock-uncertain', clock: ClockUncertaintyReport);
  constructor(reason: EnrollmentRejected['reason'], clock?: ClockUncertaintyReport) {
    super(reason);
    this.name = 'EnrollmentRejected';
    this.reason = reason;
    if (reason === 'clock-uncertain') {
      if (clock === undefined) {
        throw new TypeError('clock-uncertain enrollment rejection requires a clock report');
      }
      this.clock = clock;
      return;
    }
    this.clock = undefined;
  }
}

interface AttemptRow {
  readonly id: EnrollmentAttemptId;
  readonly version: number;
  readonly status: 'pending' | 'consumed' | 'cancelled' | 'expired';
  readonly clientPublicKey: Buffer;
  readonly binding: EnrollmentBinding;
  readonly expiresAtMilliseconds: number;
  readonly payloadDigest: string | null;
  readonly receipt: EnrollmentReceipt | null;
}

const prefixed = (prefix: string, value: unknown): Uint8Array =>
  Buffer.concat([Buffer.from(`${prefix}\n`, 'utf8'), canonicalJsonBytes(value)]);

export const enrollmentCompletionPayloadDigest = (input: {
  readonly attemptId: string;
  readonly normalizedPassphrase: Uint8Array;
  readonly routeChoice: EnrollmentRouteChoice;
  readonly recoveryCodeChoice: EnrollmentRecoveryChoice;
}): string =>
  canonicalJsonSha256({
    version: 'enrollment-completion-payload.v1',
    attemptId: input.attemptId,
    passphraseSha256: createHash('sha256').update(input.normalizedPassphrase).digest('hex'),
    routeChoice: input.routeChoice,
    recoveryCodeChoice: input.recoveryCodeChoice,
  });

export const enrollmentCompletionSigningBytes = (input: {
  readonly attemptId: string;
  readonly payloadDigest: string;
}): Uint8Array =>
  prefixed(ENROLLMENT_COMPLETION_DOMAIN_PREFIX, {
    version: 'enrollment-completion.v1',
    attemptId: input.attemptId,
    payloadDigest: input.payloadDigest,
  });

export const enrollmentReceiptSigningBytes = (attemptId: string): Uint8Array =>
  prefixed(ENROLLMENT_RECEIPT_DOMAIN_PREFIX, {
    version: 'enrollment-receipt.v1',
    attemptId,
  });

export const enrollmentCancelSigningBytes = (attemptId: string): Uint8Array =>
  prefixed(ENROLLMENT_CANCEL_DOMAIN_PREFIX, {
    version: 'enrollment-cancel.v1',
    attemptId,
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

const countOfRow = (row: StoredRow) => row.column('count', 'count', z.number().int().nonnegative());

const changedRows = (context: TransactionContext, access: IdentityPersistenceAccess): number =>
  countOfRow(access.queryRows(context, 'SELECT changes() AS count').only);

const nullableInteger = (value: unknown): number | null => {
  if (value === null) return null;
  if (!Number.isSafeInteger(value)) throw new RefusedValueError('invalid enrollment attempt');
  return Number(value);
};

const nullableText = (value: unknown): string | null => {
  if (value === null) return null;
  if (typeof value !== 'string') throw new RefusedValueError('invalid enrollment attempt');
  return value;
};

const parseAttempt = (row: StoredRow) =>
  row.decode('user', (row): AttemptRow => {
    if (
      typeof row.id !== 'string' ||
      !Number.isSafeInteger(row.version) ||
      (row.status !== 'pending' &&
        row.status !== 'consumed' &&
        row.status !== 'cancelled' &&
        row.status !== 'expired') ||
      !Buffer.isBuffer(row.client_public_key) ||
      row.client_public_key.byteLength !== 32 ||
      !Number.isSafeInteger(row.expires_at_milliseconds) ||
      row.permitted_operation !== ENROLLMENT_PERMITTED_OPERATION
    ) {
      throw new RefusedValueError('invalid enrollment attempt');
    }
    return {
      id: enrollmentAttemptId(row.id),
      version: Number(row.version),
      status: row.status,
      clientPublicKey: row.client_public_key,
      expiresAtMilliseconds: Number(row.expires_at_milliseconds),
      payloadDigest: nullableText(row.payload_digest),
      receipt: row.receipt_json === null ? null : parseEnrollmentReceipt(row.receipt_json),
      binding: {
        installationGeneration: nullableInteger(row.installation_generation),
        installationId: nullableText(row.installation_id),
        lineageFloor: nullableInteger(row.lineage_floor),
        admissionEpoch: nullableInteger(row.admission_epoch),
        admissionInstanceId: nullableText(row.admission_instance_id),
        schemaHead: nullableText(row.schema_head),
        installationGenerationCount: 0,
        migrationHistoryCount: 0,
      },
    };
  });

const sameBinding = (stored: EnrollmentBinding, current: EnrollmentBinding): boolean =>
  stored.installationGeneration === current.installationGeneration &&
  stored.installationId === current.installationId &&
  stored.lineageFloor === current.lineageFloor &&
  stored.admissionEpoch === current.admissionEpoch &&
  stored.admissionInstanceId === current.admissionInstanceId &&
  stored.schemaHead === current.schemaHead;

const readAttempt = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  attemptId: string,
): AttemptRow | null => {
  const row = access.queryRows(
    context,
    'SELECT id, version, status, client_public_key, installation_generation, installation_id, lineage_floor, admission_epoch, admission_instance_id, schema_head, permitted_operation, expires_at_milliseconds, payload_digest, receipt_json FROM stendar_identity_enrollment_attempts WHERE id = ?',
    [attemptId],
  ).first;
  return row === undefined ? null : parseAttempt(row);
};

const pendingAttempt = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
): AttemptRow | null => {
  const row = access.queryRows(
    context,
    "SELECT id, version, status, client_public_key, installation_generation, installation_id, lineage_floor, admission_epoch, admission_instance_id, schema_head, permitted_operation, expires_at_milliseconds, payload_digest, receipt_json FROM stendar_identity_enrollment_attempts WHERE status = 'pending'",
  ).first;
  return row === undefined ? null : parseAttempt(row);
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const plainRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (!isPlainRecord(value)) return undefined;
  return value;
};

const parseEnrollmentReceipt = (value: unknown): EnrollmentReceipt => {
  if (typeof value !== 'string') throw new RefusedValueError('completed enrollment has no receipt');
  const parsed: unknown = parseJsonAnySpelling(value);
  const receipt = plainRecord(parsed);
  const route = plainRecord(receipt?.route);
  const recoveryCodes = plainRecord(receipt?.recoveryCodes);
  if (
    receipt === undefined ||
    receipt.kind !== 'enrolled' ||
    typeof receipt.attemptId !== 'string' ||
    typeof receipt.humanId !== 'string' ||
    receipt.workspaceId !== 'default' ||
    typeof receipt.grantId !== 'string' ||
    typeof receipt.profileId !== 'string' ||
    receipt.chainPositionGroup !== receipt.attemptId ||
    route === undefined ||
    recoveryCodes === undefined ||
    (route.kind === 'created' ? route.selectorKey !== 'global' : route.kind !== 'declined') ||
    (recoveryCodes.kind === 'created'
      ? recoveryCodes.count !== 8
      : recoveryCodes.kind !== 'declined')
  ) {
    throw new RefusedValueError('invalid enrollment receipt');
  }
  const attemptId = enrollmentAttemptId(receipt.attemptId);
  return {
    kind: 'enrolled',
    attemptId,
    humanId: receipt.humanId,
    workspaceId: 'default',
    grantId: receipt.grantId,
    route:
      route.kind === 'created' ? { kind: 'created', selectorKey: 'global' } : { kind: 'declined' },
    recoveryCodes:
      recoveryCodes.kind === 'created' ? { kind: 'created', count: 8 } : { kind: 'declined' },
    profileId: receipt.profileId,
    chainPositionGroup: attemptId,
  };
};

export const enrollmentReceiptFromRow = (row: StoredRow) =>
  row.decode('user', (row): EnrollmentReceipt => parseEnrollmentReceipt(row.receipt_json));

const enrolledHumanIdOfRow = (row: StoredRow) =>
  row.decode('user', (_columns, row): HumanId => humanId(enrollmentReceiptFromRow(row).humanId));

const humanIdOfRow = (row: StoredRow) =>
  row.decode('user', (row): HumanId => humanId(z.string().parse(row.id)));

const enrolledHumanId = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
): HumanId | null => {
  const ownership = readOwnership(context, access);
  if (ownership.kind === 'confirmed') return ownership.ownerId;
  const finishedSetup = access
    .queryRows(
      context,
      "SELECT receipt_json FROM stendar_identity_enrollment_attempts WHERE status = 'consumed' AND receipt_json IS NOT NULL",
    )
    .map((row) => enrolledHumanIdOfRow(row));
  if (finishedSetup.length === 1) return finishedSetup[0]!;
  const members = access.queryRows(context, 'SELECT id FROM stendar_identity_humans LIMIT 2');
  return members.length === 1 ? humanIdOfRow(members.only) : null;
};

const initializedAdmission = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
):
  | { readonly kind: 'initialized'; readonly humanId: HumanId }
  | { readonly kind: 'rejected'; readonly reason: 'member-ambiguous' }
  | null => {
  if (readEnrollmentState(context, access).kind !== 'initialized') return null;
  const enrolled = enrolledHumanId(context, access);
  return enrolled === null
    ? { kind: 'rejected', reason: 'member-ambiguous' }
    : { kind: 'initialized', humanId: enrolled };
};

const countQuery = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  sql: string,
): number => countOfRow(access.queryRows(context, sql).only);

const generationStateOfRow = (row: StoredRow) =>
  row.column('runtime', 'state', z.enum(['staged', 'published']));

const publishedBindingReady = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  binding: EnrollmentBinding,
): boolean => {
  if (
    binding.installationGeneration === null ||
    binding.installationId === null ||
    binding.schemaHead === null ||
    binding.admissionEpoch === null
  ) {
    return false;
  }
  const generation = access.queryRows(
    context,
    'SELECT state FROM stendar_lifecycle_installation_identity_generations WHERE generation = ?',
    [binding.installationGeneration],
  ).first;
  return generation !== undefined && generationStateOfRow(generation) === 'published';
};

const expirePendingAttempt = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  attempt: AttemptRow,
): boolean => {
  access.execute(
    context,
    "UPDATE stendar_identity_enrollment_attempts SET status = 'expired', version = version + 1 WHERE id = ? AND status = 'pending' AND version = ?",
    [attempt.id, attempt.version],
  );
  return changedRows(context, access) === 1;
};

export const readEnrollmentState = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
): EnrollmentState => {
  const humans = countQuery(
    context,
    access,
    'SELECT COUNT(*) AS count FROM stendar_identity_humans',
  );
  if (humans > 0) return { kind: 'initialized' };
  if (
    countQuery(
      context,
      access,
      "SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts WHERE status = 'consumed'",
    ) > 0
  ) {
    return { kind: 'recovery_required' };
  }
  const pending = pendingAttempt(context, access);
  if (pending !== null && sameBinding(pending.binding, readEnrollmentBinding(context, access))) {
    return {
      kind: 'enrollment_pending',
      attemptId: pending.id,
      version: pending.version,
      expiresAtMilliseconds: pending.expiresAtMilliseconds,
    };
  }
  return { kind: 'uninitialized' };
};

const clientKey = (value: Uint8Array): Buffer | null =>
  value.byteLength === 32 ? Buffer.from(value) : null;

export const assertEnrollmentAttemptReady = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly attemptId: string;
    readonly payloadDigest: string;
    readonly signature: Uint8Array;
    readonly trustedNowMilliseconds: number;
  },
): AttemptRow => {
  const attempt = readAttempt(context, input.access, input.attemptId);
  if (attempt === null) throw new EnrollmentRejected('missing-attempt');
  const signatureMatches = verifyEd25519(
    attempt.clientPublicKey,
    enrollmentCompletionSigningBytes({
      attemptId: attempt.id,
      payloadDigest: input.payloadDigest,
    }),
    input.signature,
  );
  if (!signatureMatches) throw new EnrollmentRejected('invalid-proof');
  if (attempt.status === 'consumed') throw new EnrollmentRejected('already-completed');
  if (attempt.status !== 'pending') throw new EnrollmentRejected('not-pending');
  if (input.trustedNowMilliseconds >= attempt.expiresAtMilliseconds) {
    throw new EnrollmentRejected('expired');
  }
  const binding = readEnrollmentBinding(context, input.access);
  if (!sameBinding(attempt.binding, binding)) throw new EnrollmentRejected('binding-changed');
  return attempt;
};

export const consumeEnrollmentAttempt = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly attemptId: EnrollmentAttemptId;
    readonly version: number;
    readonly receipt: EnrollmentReceipt;
  },
): void => {
  input.access.execute(
    context,
    "UPDATE stendar_identity_enrollment_attempts SET status = 'consumed', version = version + 1, payload_digest = NULL, receipt_json = ? WHERE id = ? AND status = 'pending' AND version = ?",
    [JSON.stringify(input.receipt), input.attemptId, input.version],
  );
  if (changedRows(context, input.access) !== 1) {
    throw new EnrollmentRejected('already-completed');
  }
};

export const createEnrollmentService = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess;
  readonly derivation: PassphraseDerivationResource;
  readonly clock: TrustedClockResource;
  readonly admission: AuthenticationAdmissionController;
}) => {
  const readRow = (attemptId: string) =>
    input.resource.read((context) =>
      Effect.sync(() => readAttempt(context, input.access, attemptId)),
    );
  return {
    readState: (): Effect.Effect<EnrollmentState, StorageTransactionError> =>
      input.resource.read((context) =>
        Effect.sync(() => readEnrollmentState(context, input.access)),
      ),
    admit: (request: {
      readonly clientPublicKey: Uint8Array;
    }): Effect.Effect<EnrollmentAdmissionResult, StorageTransactionError> =>
      Effect.gen(function* () {
        const key = clientKey(request.clientPublicKey);
        if (key === null) return { kind: 'rejected', reason: 'invalid-client-key' } as const;
        const initialized = yield* input.resource.read((context) =>
          Effect.sync(() => initializedAdmission(context, input.access)),
        );
        if (initialized !== null) return initialized;
        const observation = yield* readTrustedTime(input.clock);
        const now = trustedWallClockMilliseconds(observation);
        if (now === null) {
          return {
            kind: 'rejected',
            reason: 'clock-uncertain',
            clock: clockUncertaintyReport(observation),
          } as const;
        }
        return yield* input.resource.write((context) =>
          Effect.sync((): EnrollmentAdmissionResult => {
            const initializedSince = initializedAdmission(context, input.access);
            if (initializedSince !== null) return initializedSince;
            const state = readEnrollmentState(context, input.access);
            if (state.kind === 'recovery_required') {
              return { kind: 'rejected', reason: 'recovery-required' } as const;
            }
            if (state.kind === 'enrollment_pending') {
              if (now < state.expiresAtMilliseconds) {
                return { kind: 'rejected', reason: 'attempt-pending' } as const;
              }
              const pending = pendingAttempt(context, input.access);
              if (
                pending === null ||
                pending.id !== state.attemptId ||
                !expirePendingAttempt(context, input.access, pending)
              ) {
                return { kind: 'rejected', reason: 'attempt-pending' } as const;
              }
            }
            const binding = readEnrollmentBinding(context, input.access);
            if (!publishedBindingReady(context, input.access, binding)) {
              return { kind: 'rejected', reason: 'binding-unavailable' } as const;
            }
            const stale = pendingAttempt(context, input.access);
            if (
              stale !== null &&
              (sameBinding(stale.binding, binding) ||
                !expirePendingAttempt(context, input.access, stale))
            ) {
              return { kind: 'rejected', reason: 'attempt-pending' } as const;
            }
            const attemptId = enrollmentAttemptId(`enr_${randomBytes(16).toString('hex')}`);
            const expiresAtMilliseconds = now + ENROLLMENT_ATTEMPT_LIFETIME_MILLISECONDS;
            input.access.execute(
              context,
              "INSERT INTO stendar_identity_enrollment_attempts (id, version, status, client_public_key, installation_generation, installation_id, lineage_floor, admission_epoch, admission_instance_id, schema_head, permitted_operation, expires_at_milliseconds, payload_digest, receipt_json, created_at) VALUES (?, 1, 'pending', ?, ?, ?, ?, ?, ?, ?, 'enroll_first_human', ?, NULL, NULL, ?)",
              [
                attemptId,
                key,
                binding.installationGeneration,
                binding.installationId,
                binding.lineageFloor,
                binding.admissionEpoch,
                binding.admissionInstanceId,
                binding.schemaHead,
                expiresAtMilliseconds,
                new Date(now).toISOString(),
              ],
            );
            return {
              kind: 'admitted',
              attemptId,
              version: 1,
              expiresAtMilliseconds,
            };
          }),
        );
      }),
    cancel: (request: {
      readonly attemptId: EnrollmentAttemptId;
      readonly signature: Uint8Array;
    }): Effect.Effect<EnrollmentCancelResult, StorageTransactionError> =>
      input.resource.write((context) =>
        Effect.sync((): EnrollmentCancelResult => {
          const attempt = readAttempt(context, input.access, request.attemptId);
          if (
            attempt === null ||
            attempt.status !== 'pending' ||
            !verifyEd25519(
              attempt.clientPublicKey,
              enrollmentCancelSigningBytes(attempt.id),
              request.signature,
            )
          ) {
            return { kind: 'none' };
          }
          input.access.execute(
            context,
            "UPDATE stendar_identity_enrollment_attempts SET status = 'cancelled', version = version + 1 WHERE id = ? AND status = 'pending' AND version = ?",
            [attempt.id, attempt.version],
          );
          return changedRows(context, input.access) === 1
            ? { kind: 'cancelled', attemptId: attempt.id }
            : { kind: 'none' };
        }),
      ),
    readReceipt: (request: {
      readonly attemptId: EnrollmentAttemptId;
      readonly signature: Uint8Array;
    }): Effect.Effect<EnrollmentReceiptResult, StorageTransactionError> =>
      Effect.map(readRow(request.attemptId), (attempt) => {
        if (
          attempt === null ||
          attempt.status !== 'consumed' ||
          attempt.receipt === null ||
          !verifyEd25519(
            attempt.clientPublicKey,
            enrollmentReceiptSigningBytes(attempt.id),
            request.signature,
          )
        ) {
          return { kind: 'none' };
        }
        return { kind: 'receipt', receipt: attempt.receipt };
      }),
    prepareCompletion: (request: {
      readonly attemptId: EnrollmentAttemptId;
      readonly signature: Uint8Array;
      readonly secret: unknown;
      readonly routeChoice: EnrollmentRouteChoice;
      readonly recoveryCodeChoice: EnrollmentRecoveryChoice;
    }): Effect.Effect<
      | {
          readonly kind: 'ready';
          readonly attempt: AttemptRow;
          readonly encoding: Extract<PassphraseEncodingResult, { readonly kind: 'encoded' }>;
          readonly payloadDigest: string;
          readonly trustedNowMilliseconds: number;
          readonly salt: Uint8Array;
          readonly verifier: Uint8Array;
        }
      | { readonly kind: 'already-completed'; readonly receipt: EnrollmentReceipt }
      | Extract<PassphraseEncodingResult, { readonly kind: 'invalid-secret' }>
      | {
          readonly kind: 'rejected';
          readonly reason:
            | 'invalid-proof'
            | 'expired'
            | 'binding-changed'
            | 'cancelled'
            | 'missing-attempt'
            | 'not-pending';
        }
      | {
          readonly kind: 'rejected';
          readonly reason: 'clock-uncertain';
          readonly clock: ClockUncertaintyReport;
        }
      | { readonly kind: 'dependency-failure' }
      | { readonly kind: 'admission-limited' },
      StorageTransactionError
    > =>
      Effect.gen(function* () {
        const encoding = encodePassphrase(request.secret);
        if (encoding.kind !== 'encoded') return encoding;
        const observation = yield* readTrustedTime(input.clock);
        const now = trustedWallClockMilliseconds(observation);
        if (now === null) {
          return {
            kind: 'rejected',
            reason: 'clock-uncertain',
            clock: clockUncertaintyReport(observation),
          } as const;
        }
        const payloadDigest = enrollmentCompletionPayloadDigest({
          attemptId: request.attemptId,
          normalizedPassphrase: encoding.bytes,
          routeChoice: request.routeChoice,
          recoveryCodeChoice: request.recoveryCodeChoice,
        });
        const attempt = yield* readRow(request.attemptId);
        if (attempt === null) return { kind: 'rejected', reason: 'missing-attempt' } as const;
        const signatureMatches = verifyEd25519(
          attempt.clientPublicKey,
          enrollmentCompletionSigningBytes({ attemptId: attempt.id, payloadDigest }),
          request.signature,
        );
        if (!signatureMatches) return { kind: 'rejected', reason: 'invalid-proof' } as const;
        if (attempt.status === 'consumed' && attempt.receipt !== null) {
          return {
            kind: 'already-completed',
            receipt: attempt.receipt,
          } as const;
        }
        if (attempt.status !== 'pending')
          return { kind: 'rejected', reason: 'not-pending' } as const;
        if (now >= attempt.expiresAtMilliseconds) {
          return { kind: 'rejected', reason: 'expired' } as const;
        }
        const binding = yield* input.resource.read((context) =>
          Effect.sync(() => readEnrollmentBinding(context, input.access)),
        );
        if (!sameBinding(attempt.binding, binding)) {
          return { kind: 'rejected', reason: 'binding-changed' } as const;
        }
        const profile = passphraseDerivationProfiles.get(PASSPHRASE_SCRYPT_PROFILE_ID);
        if (profile === undefined) return { kind: 'dependency-failure' } as const;
        const salt = randomBytes(profile.saltBytes);
        const derived = yield* input.admission.runDerivation(
          input.derivation.derive({
            normalizedSecret: encoding.bytes,
            salt,
            profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
          }),
        );
        if (derived.kind === 'admission-limited') return { kind: 'admission-limited' } as const;
        if (derived.kind !== 'derived' || derived.verifier.byteLength !== profile.verifierBytes) {
          return { kind: 'dependency-failure' } as const;
        }
        return {
          kind: 'ready',
          attempt,
          encoding,
          payloadDigest,
          trustedNowMilliseconds: now,
          salt,
          verifier: derived.verifier,
        } as const;
      }),
  };
};

export type EnrollmentService = ReturnType<typeof createEnrollmentService>;
