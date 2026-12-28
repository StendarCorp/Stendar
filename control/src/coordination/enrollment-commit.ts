import { randomBytes } from 'node:crypto';
import { Cause, Data, Effect, Exit } from 'effect';
import {
  appendAuditRecord,
  makeAuditPersistence,
  writeEvidenceSigningLineage,
} from '../audit/assembly.js';
import type { EvidenceSigningLineageRecord } from '../audit/index.js';
import { commitEnrollmentGlobalRoute, commitInitialRoutingGrant } from '../authority/assembly.js';
import { grantId } from '../authority/index.js';
import { commitEnrollmentAcknowledgments } from '../governance/assembly.js';
import {
  ENROLLMENT_MATCHES_UNLOCK_PASSPHRASE,
  SETUP_AUTHORITY_EXPLANATION_REVISION,
  assertEnrollmentAttemptReady,
  consumeEnrollmentAttempt,
  createEnrollmentService,
  enrollmentAttemptId,
  parseEnrollmentReceipt,
  type EnrollmentAttemptId,
  type EnrollmentReceipt,
  type EnrollmentRecoveryChoice,
  type EnrollmentRouteChoice,
  EnrollmentRejected,
} from '../identity/enrollment/assembly.js';
import { commitEnrollmentAuthenticator, commitEnrollmentHuman } from '../identity/assembly.js';
import {
  OWNER_ESTABLISHED_EVENT_TYPE,
  OWNER_FACT_ID,
  establishOwner,
} from '../identity/owner/assembly.js';
import { humanId, type PassphraseEncodingResult } from '../identity/index.js';
import { clockUncertaintyReport, trustedWallClockMilliseconds } from '../lifecycle/index.js';
import { readTrustedTimeOnContext } from '../lifecycle/assembly.js';
import type { AuthenticationAdmissionController } from '../identity/throttle/assembly.js';
import {
  commitEnrollmentRecoverySet,
  generateRecoveryCodeMaterial,
  recoveryCodeSetId,
  type RecoveryCodeRecord,
} from '../identity/recovery/assembly.js';
import {
  PASSPHRASE_SCRYPT_PROFILE_ID,
  StorageTransactionError,
  type PassphraseDerivationResource,
  type ProductDatabaseResource,
  type TrustedClockResource,
  type StoredRow,
} from '../resources/index.js';
import type { IdentityPersistenceAccess } from '../identity/assembly.js';

const completedReceiptOfRow = (row: StoredRow) =>
  row.decode('enrollment', ({ receipt_json: receipt }): EnrollmentReceipt => {
    if (typeof receipt !== 'string') {
      throw new TypeError('completed enrollment has no receipt');
    }
    return parseEnrollmentReceipt(receipt);
  });

export type FirstEnrollmentResult =
  | {
      readonly kind: 'enrolled';
      readonly receipt: EnrollmentReceipt;
      readonly recoveryCodes: readonly string[];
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
        | 'not-pending'
        | typeof ENROLLMENT_MATCHES_UNLOCK_PASSPHRASE;
    }
  | {
      readonly kind: 'rejected';
      readonly reason: 'clock-uncertain';
      readonly clock: {
        readonly state: 'stabilizing' | 'behind-last-trusted';
        readonly retryAfterMilliseconds: number;
      };
    }
  | { readonly kind: 'dependency-failure' }
  | { readonly kind: 'admission-limited' };

export class UnlockPassphraseComparisonFailed extends Data.TaggedError(
  'UnlockPassphraseComparisonFailed',
)<{ readonly cause: unknown }> {}

const unlockComparisonCandidates = (secret: string, normalized: Uint8Array): Uint8Array[] => {
  const sent = Buffer.from(secret, 'utf8');
  return sent.equals(normalized) ? [sent] : [sent, Uint8Array.from(normalized)];
};

const matchesUnlockPassphrase = (input: {
  readonly compare: (candidate: Uint8Array) => Promise<boolean>;
  readonly secret: string;
  readonly normalized: Uint8Array;
}): Effect.Effect<boolean, UnlockPassphraseComparisonFailed> =>
  Effect.tryPromise({
    try: async () => {
      const candidates = unlockComparisonCandidates(input.secret, input.normalized);
      try {
        for (const candidate of candidates) {
          if (await input.compare(candidate)) return true;
        }
        return false;
      } finally {
        for (const candidate of candidates) candidate.fill(0);
      }
    },
    catch: (cause) => new UnlockPassphraseComparisonFailed({ cause }),
  });

const receiptFor = (input: {
  readonly attemptId: EnrollmentAttemptId;
  readonly human: string;
  readonly grant: string;
  readonly routeChoice: EnrollmentRouteChoice;
  readonly recoveryCodeChoice: EnrollmentRecoveryChoice;
}): EnrollmentReceipt => ({
  kind: 'enrolled',
  attemptId: input.attemptId,
  humanId: input.human,
  workspaceId: 'default',
  grantId: input.grant,
  route:
    input.routeChoice === 'global'
      ? { kind: 'created', selectorKey: 'global' }
      : { kind: 'declined' },
  recoveryCodes:
    input.recoveryCodeChoice === 'create' ? { kind: 'created', count: 8 } : { kind: 'declined' },
  profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
  chainPositionGroup: input.attemptId,
});

export const completeFirstEnrollment = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess;
  readonly derivation: PassphraseDerivationResource;
  readonly clock: TrustedClockResource;
  readonly admission: AuthenticationAdmissionController;
  readonly evidenceSigningLineage?: EvidenceSigningLineageRecord;
  readonly matchesUnlockPassphrase?: (candidate: Uint8Array) => Promise<boolean>;
  readonly request: {
    readonly attemptId: string;
    readonly signature: Uint8Array;
    readonly secret: unknown;
    readonly routeChoice: EnrollmentRouteChoice;
    readonly recoveryCodeChoice: EnrollmentRecoveryChoice;
  };
}): Effect.Effect<
  FirstEnrollmentResult,
  StorageTransactionError | EnrollmentRejected | UnlockPassphraseComparisonFailed
> => {
  const attemptId = enrollmentAttemptId(input.request.attemptId);
  const service = createEnrollmentService(input);
  const persistence = makeAuditPersistence({ resource: input.resource, access: input.access });
  return Effect.gen(function* () {
    const prepared = yield* service.prepareCompletion({
      attemptId,
      signature: input.request.signature,
      secret: input.request.secret,
      routeChoice: input.request.routeChoice,
      recoveryCodeChoice: input.request.recoveryCodeChoice,
    });
    if (prepared.kind !== 'ready') return prepared;
    const sent = input.request.secret;
    if (
      input.matchesUnlockPassphrase !== undefined &&
      typeof sent === 'string' &&
      (yield* matchesUnlockPassphrase({
        compare: input.matchesUnlockPassphrase,
        secret: sent,
        normalized: prepared.encoding.bytes,
      }))
    ) {
      return { kind: 'rejected', reason: ENROLLMENT_MATCHES_UNLOCK_PASSPHRASE } as const;
    }
    const enrolledHuman = humanId(`hum_${randomBytes(16).toString('hex')}`);
    const enrolledGrant = grantId(`grn_${randomBytes(16).toString('hex')}`);
    const recordedAt = new Date(prepared.trustedNowMilliseconds).toISOString();
    const recovery =
      input.request.recoveryCodeChoice === 'create' ? generateRecoveryCodeMaterial() : null;
    const receipt = receiptFor({
      attemptId: prepared.attempt.id,
      human: enrolledHuman,
      grant: enrolledGrant,
      routeChoice: input.request.routeChoice,
      recoveryCodeChoice: input.request.recoveryCodeChoice,
    });
    const records: RecoveryCodeRecord[] = recovery === null ? [] : [...recovery.records];
    const write = yield* Effect.exit(
      input.resource.write((context) =>
        Effect.gen(function* () {
          const observation = yield* readTrustedTimeOnContext(context, {
            clock: input.clock,
            access: input.access,
          });
          const now = trustedWallClockMilliseconds(observation);
          if (now === null) {
            return yield* Effect.fail(
              new EnrollmentRejected('clock-uncertain', clockUncertaintyReport(observation)),
            );
          }
          return yield* Effect.try({
            try: () => {
              const attempt = assertEnrollmentAttemptReady(context, {
                access: input.access,
                attemptId: prepared.attempt.id,
                payloadDigest: prepared.payloadDigest,
                signature: input.request.signature,
                trustedNowMilliseconds: now,
              });
              if (input.evidenceSigningLineage !== undefined) {
                writeEvidenceSigningLineage(context, {
                  persistence,
                  record: input.evidenceSigningLineage,
                });
              }
              commitEnrollmentHuman(context, {
                access: input.access,
                human: {
                  id: enrolledHuman,
                  displayName: enrolledHuman,
                  createdAt: recordedAt,
                },
              });
              commitEnrollmentAuthenticator(context, {
                access: input.access,
                humanId: enrolledHuman,
                salt: prepared.salt,
                verifier: prepared.verifier,
              });
              const ownerAssociation = establishOwner(context, {
                access: input.access,
                ownerId: enrolledHuman,
                establishedBy: 'enrollment',
                establishedAt: recordedAt,
              });
              commitInitialRoutingGrant(context, {
                access: input.access,
                grantId: enrolledGrant,
                humanId: enrolledHuman,
              });
              commitEnrollmentGlobalRoute(context, {
                access: input.access,
                choice: input.request.routeChoice,
                humanId: enrolledHuman,
                attemptId: attempt.id,
              });
              commitEnrollmentRecoverySet(context, {
                access: input.access,
                choice: input.request.recoveryCodeChoice,
                humanId: enrolledHuman,
                setId: recoveryCodeSetId(`rcs_${randomBytes(16).toString('hex')}`),
                createdAt: recordedAt,
                records,
              });
              const auditRecords = [
                ['identity.human.enrolled', 'identity.humans'],
                ['identity.authenticator.enrolled', 'identity.authenticators'],
                [OWNER_ESTABLISHED_EVENT_TYPE, OWNER_FACT_ID],
                ['authority.grant.created', 'authority.grants'],
                ...(input.request.routeChoice === 'global'
                  ? [['authority.route.created', 'authority.routes'] as const]
                  : []),
                ['identity.enrollment.consumed', 'identity.enrollment-attempts'],
              ] as const;
              for (const [eventType, fact] of auditRecords) {
                appendAuditRecord(context, {
                  persistence,
                  record: {
                    id: `aud_${randomBytes(16).toString('hex')}`,
                    recordedAt,
                    scope: 'default',
                    eventType,
                    actorId: enrolledHuman,
                    evidence: {
                      chainPositionGroup: attempt.id,
                      attemptId: attempt.id,
                      fact,
                      ...(eventType === OWNER_ESTABLISHED_EVENT_TYPE
                        ? {
                            ownerId: enrolledHuman,
                            ownerAssociationId: ownerAssociation.id,
                            establishedBy: 'enrollment',
                          }
                        : { humanId: enrolledHuman }),
                    },
                  },
                });
              }
              const acknowledgments: {
                readonly id: string;
                readonly humanId: string;
                readonly recordedAt: string;
                readonly subject: unknown;
              }[] = [
                {
                  id: `ack_${randomBytes(16).toString('hex')}`,
                  humanId: enrolledHuman,
                  recordedAt,
                  subject: {
                    kind: 'setup_authority_disclosure',
                    explanationTextRevision: SETUP_AUTHORITY_EXPLANATION_REVISION,
                  },
                },
              ];
              if (input.request.recoveryCodeChoice === 'decline') {
                acknowledgments.push({
                  id: `ack_${randomBytes(16).toString('hex')}`,
                  humanId: enrolledHuman,
                  recordedAt,
                  subject: {
                    kind: 'recovery_codes_declined',
                    enrollmentAttemptId: attempt.id,
                  },
                });
              }
              commitEnrollmentAcknowledgments(context, {
                access: input.access,
                appendAudit: (auditContext, record) =>
                  appendAuditRecord(auditContext, { persistence, record }),
                acknowledgments,
              });
              consumeEnrollmentAttempt(context, {
                access: input.access,
                attemptId: attempt.id,
                version: attempt.version,
                receipt,
              });
            },
            catch: (cause) =>
              cause instanceof EnrollmentRejected
                ? cause
                : new StorageTransactionError({ kind: 'operation-failed', cause }),
          });
        }),
      ),
    );
    if (Exit.isFailure(write)) {
      const failure = Cause.squash(write.cause);
      if (failure instanceof EnrollmentRejected) {
        if (failure.reason === 'clock-uncertain') {
          if (failure.clock === undefined) {
            throw new TypeError('clock-uncertain enrollment rejection requires a clock report');
          }
          return {
            kind: 'rejected',
            reason: failure.reason,
            clock: failure.clock,
          } as const;
        }
        if (failure.reason === 'already-completed') {
          const stored = yield* input.resource.read((context) =>
            Effect.sync(() =>
              completedReceiptOfRow(
                input.access.queryRows(
                  context,
                  'SELECT receipt_json FROM stendar_identity_enrollment_attempts WHERE id = ? AND status = ?',
                  [prepared.attempt.id, 'consumed'],
                ).only,
              ),
            ),
          );
          return { kind: 'already-completed', receipt: stored } as const;
        }
        return { kind: 'rejected', reason: failure.reason } as const;
      }
      return yield* Effect.fail(
        failure instanceof StorageTransactionError
          ? failure
          : new StorageTransactionError({ kind: 'operation-failed', cause: failure }),
      );
    }
    return {
      kind: 'enrolled',
      receipt,
      recoveryCodes: recovery === null ? [] : recovery.codes,
    } as const;
  });
};
