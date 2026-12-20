import type { OperationGrantEvidence } from '@stendar/control/contracts';
import {
  confirmGrantWhenGiven,
  OwnerGrantWithdrawn,
} from '@stendar/control/identity/owner/assembly';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { Effect } from 'effect';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import {
  leaveSecretEffectForRecovery,
  type ProductDatabaseResource,
  type ProtectedSecretHandleCustody,
  type ResourceUnavailable,
  type StorageTransactionError,
  type TransactionContext,
} from '@stendar/control/resources';
import { validateEnrollmentClaim } from './claim-programs.js';
import { consumeEnrollmentClaim } from './claims.js';
import {
  classifyConnectionsIdempotency,
  insertConnectionsIdempotencyBinding,
  lookupConnectionsIdempotencyBinding,
} from './idempotency.js';
import { generateConnectionId, randomHex } from './identifiers.js';
import {
  CONNECTION_CREDENTIAL_ALGORITHM,
  type CONNECTION_RAILS,
  type ConnectionEnrollmentVerifier,
  type ConnectionRecord,
  ConnectionRecordSchema,
  CONNECTIONS_AUDIT_EVENTS,
  type ConnectionsAuditAppend,
  type ConnectionsIdempotencyTarget,
  type ConnectionsPrincipal,
  type ConnectionsTrustedTime,
  type CredentialHandle,
  ENROLLMENT_REQUEST_FULFILL_OPERATION,
  type EnrollmentClaim,
  type EnrollmentRequest,
  EnrollmentRequestIdSchema,
  type EnrollmentVerification,
  type FULFILLMENT_FAILURES,
  type SecretEffectId,
  type SETTLEMENT_ASSETS,
} from './index.js';
import { initializeObservationStatus } from './observation-status.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import {
  createConnection,
  isFirstLiveConnection,
  readConnection,
  readLiveConnectionForAccount,
  transferWarningsOf,
} from './records.js';
import { endActiveClaim, expireRequest, requesterOf, type TrustedNow } from './request-programs.js';
import {
  detachEnrollmentClaim,
  markEnrollmentRequestFulfilled,
  readEnrollmentRequest,
  recordEnrollmentFailure,
} from './requests.js';
import type { SecretEffects } from './secret-effect-programs.js';
import { markSecretEffectAbandoned, markSecretEffectApplied } from './secret-effects.js';

type FulfillmentFailure = (typeof FULFILLMENT_FAILURES)[number];

export interface FulfillInput {
  readonly grant?: OperationGrantEvidence;
  readonly principal: ConnectionsPrincipal;
  readonly requestId: string;
  readonly claimId: string;
  readonly keyName: string;
  readonly privateKeyPem: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
  readonly confirmedSettlementAsset: (typeof SETTLEMENT_ASSETS)[number] | null;
  readonly acceptWithdrawalRisk: boolean;
}

type FulfillRejection =
  | 'idempotency_conflict'
  | 'clock_uncertain'
  | 'unknown'
  | 'not_pending'
  | 'wrong_request_kind'
  | 'rail_not_allowed_in_lineage'
  | 'claim_unknown'
  | 'claim_expired'
  | 'claim_not_owned'
  | 'custody_unavailable';

export type FulfillResult =
  | {
      readonly kind: 'fulfilled' | 'replayed';
      readonly connection: ConnectionRecord;
      readonly riskNotice: boolean;
    }
  | {
      readonly kind: 'failed';
      readonly reason: FulfillmentFailure;
      readonly request: EnrollmentRequest;
    }
  | { readonly kind: 'rejected'; readonly reason: FulfillRejection };

export interface Fulfillment {
  readonly fulfill: (
    input: FulfillInput,
  ) => Effect.Effect<FulfillResult, StorageTransactionError | ResourceUnavailable>;
}

type HumanPrincipal = Extract<ConnectionsPrincipal, { readonly kind: 'human' }>;

interface Subject {
  readonly input: FulfillInput;
  readonly principal: HumanPrincipal;
  readonly request: EnrollmentRequest;
  readonly claim: EnrollmentClaim;
  readonly intentDigest: string;
}

interface Attempt extends Subject {
  readonly fingerprint: string;
  readonly definition: ConnectorDefinition;
  readonly verifier: ConnectionEnrollmentVerifier;
}

interface ImportIntent {
  readonly secretEffectId: SecretEffectId;
  readonly handle: CredentialHandle;
}

const providerCredentialPurpose = 'provider-credential';
const sharedKeyRisk = 'shared_key_risk';
const removalFailureMessage = 'connections fulfill handle removal failed';
const KeyNameSchema = ConnectionRecordSchema.shape.credential.shape.keyName;

const publicKeyFingerprint = (privateKeyPem: string): string | null => {
  try {
    const privateKey = createPrivateKey(privateKeyPem);
    if (
      privateKey.asymmetricKeyType !== 'ec' ||
      privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    ) {
      return null;
    }
    return createHash('sha256')
      .update(createPublicKey(privateKey).export({ type: 'spki', format: 'der' }))
      .digest('hex');
  } catch {
    return null;
  }
};

export const makeFulfillment = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly trustedTime: ConnectionsTrustedTime;
  readonly appendAudit: ConnectionsAuditAppend;
  readonly admissionEpoch: number;
  readonly lineageRails: ReadonlyArray<(typeof CONNECTION_RAILS)[number]>;
  readonly definitions: ReadonlyArray<ConnectorDefinition>;
  readonly custody: ProtectedSecretHandleCustody;
  readonly secretEffects: SecretEffects;
  readonly verifiers: ReadonlyArray<ConnectionEnrollmentVerifier>;
}): Fulfillment => {
  const {
    resource,
    access,
    trustedTime,
    appendAudit,
    admissionEpoch,
    lineageRails,
    definitions,
    custody,
    secretEffects,
    verifiers,
  } = dependencies;

  const appendFulfillmentAudit = (
    context: TransactionContext,
    subject: Subject,
    eventType: (typeof CONNECTIONS_AUDIT_EVENTS)['fulfillmentCommitted' | 'fulfillmentFailed'],
    recordedAt: string,
    evidence: Readonly<Record<string, unknown>>,
  ): void => {
    appendAudit(context, {
      id: `aud_${randomHex()}`,
      recordedAt,
      scope: subject.request.workspaceId,
      eventType,
      actorId: subject.principal.humanId,
      evidence: {
        requestId: subject.request.requestId,
        claimId: subject.claim.claimId,
        ...evidence,
      },
    });
  };

  type Admission =
    | { readonly kind: 'settled'; readonly result: FulfillResult }
    | { readonly kind: 'admitted'; readonly attempt: Attempt };

  const settled = (result: FulfillResult): Admission => ({ kind: 'settled', result });
  const rejected = (reason: FulfillRejection): Admission => settled({ kind: 'rejected', reason });

  const priorOutcome = (
    context: TransactionContext,
    input: FulfillInput,
    intentDigest: string,
  ): Admission | null => {
    const idempotency = classifyConnectionsIdempotency(
      lookupConnectionsIdempotencyBinding(context, {
        access,
        principal: requesterOf(input.principal),
        workspaceId: input.principal.workspaceId,
        operationId: ENROLLMENT_REQUEST_FULFILL_OPERATION,
        idempotencyKey: input.idempotencyKey,
      }),
      { operationContractDigest: input.operationContractDigest, intentDigest },
    );
    if (idempotency.kind === 'new') return null;
    if (idempotency.kind === 'conflict') return rejected('idempotency_conflict');
    const target = idempotency.target;
    switch (target.kind) {
      case 'connection': {
        const connection = readConnection(context, { access, connectionId: target.id });
        if (connection === null) throw new TypeError(`connection ${target.id} does not exist`);
        return settled({
          kind: 'replayed',
          connection,
          riskNotice: isFirstLiveConnection(context, { access, connection }),
        });
      }
      case 'enrollment_request': {
        const request = readEnrollmentRequest(context, { access, requestId: target.id });
        if (request === null || request.lastFailureReason === null) {
          throw new TypeError(`enrollment request ${target.id} has no recorded failure`);
        }
        return settled({ kind: 'failed', reason: request.lastFailureReason, request });
      }
      case 'claim':
        throw new TypeError('a fulfillment binding names a claim');
    }
  };

  const admit = (
    context: TransactionContext,
    input: FulfillInput,
    fingerprint: string | null,
    intentDigest: string,
  ) =>
    Effect.map(
      Effect.andThen(
        Effect.sync(() => confirmGrantWhenGiven(context, { access, grant: input.grant })),
        trustedTime(context),
      ),
      (now): Admission => {
        if (now.kind === 'clock_uncertain') return rejected('clock_uncertain');
        const prior = priorOutcome(context, input, intentDigest);
        if (prior !== null) return prior;
        const principal = input.principal;
        if (principal.kind !== 'human') return rejected('unknown');
        const requestId = EnrollmentRequestIdSchema.safeParse(input.requestId);
        if (!requestId.success) return rejected('unknown');
        const request = readEnrollmentRequest(context, { access, requestId: requestId.data });
        if (request === null || request.workspaceId !== principal.workspaceId) {
          return rejected('unknown');
        }
        if (request.state !== 'pending') return rejected('not_pending');
        if (isOverdue(request, now)) {
          expireRequest(context, { access, appendAudit, request, recordedAt: now.recordedAt });
          return rejected('not_pending');
        }
        if (!KeyNameSchema.safeParse(input.keyName).success) return rejected('unknown');
        if (request.kind !== 'new_connection') return rejected('wrong_request_kind');
        if (!lineageRails.includes(request.rail)) return rejected('rail_not_allowed_in_lineage');
        const claim = validateEnrollmentClaim(context, {
          access,
          claimId: input.claimId,
          requestId: request.requestId,
          principal,
          admissionEpoch,
          nowMilliseconds: now.nowMilliseconds,
        });
        if (claim.kind === 'invalid') return rejected(claim.reason);
        const definition = definitions.find((entry) => entry.connectorId === request.connectorId);
        const verifier = verifiers.find((entry) => entry.connectorId === request.connectorId);
        if (definition === undefined || verifier === undefined) {
          throw new TypeError(`connector ${request.connectorId} has no definition and verifier`);
        }
        const subject: Subject = {
          input,
          principal,
          request,
          claim: claim.claim,
          intentDigest,
        };
        if (fingerprint === null) {
          return settled(commitFailure(context, subject, null, 'unsupported_key_algorithm', now));
        }
        return { kind: 'admitted', attempt: { ...subject, fingerprint, definition, verifier } };
      },
    );

  const bindingFor = (
    subject: Subject,
    target: ConnectionsIdempotencyTarget,
    createdAt: string,
  ) => ({
    principal: requesterOf(subject.principal),
    workspaceId: subject.principal.workspaceId,
    operationId: ENROLLMENT_REQUEST_FULFILL_OPERATION,
    operationContractDigest: subject.input.operationContractDigest,
    idempotencyKey: subject.input.idempotencyKey,
    intentDigest: subject.intentDigest,
    target,
    callerRequestId: subject.input.callerRequestId,
    createdAt,
  });

  const currentRequest = (context: TransactionContext, subject: Subject): EnrollmentRequest => {
    const request = readEnrollmentRequest(context, {
      access,
      requestId: subject.request.requestId,
    });
    if (request === null) {
      throw new TypeError(`enrollment request ${subject.request.requestId} does not exist`);
    }
    return request;
  };

  const releaseCurrentClaim = (
    context: TransactionContext,
    subject: Subject,
    recordedAt: string,
  ): void => {
    endActiveClaim(context, {
      access,
      request: currentRequest(context, subject),
      to: 'released',
      recordedAt,
    });
  };

  const isOverdue = (request: EnrollmentRequest, now: TrustedNow): boolean =>
    request.state === 'pending' && request.expiresAtMilliseconds <= now.nowMilliseconds;

  const recordFailedAttempt = (
    context: TransactionContext,
    subject: Subject,
    intent: ImportIntent | null,
    reason: FulfillmentFailure | FulfillRejection,
    recordedAt: string,
  ): void => {
    if (intent !== null) {
      markSecretEffectAbandoned(context, {
        access,
        secretEffectId: intent.secretEffectId,
        recordedAt,
      });
    }
    appendFulfillmentAudit(
      context,
      subject,
      CONNECTIONS_AUDIT_EVENTS.fulfillmentFailed,
      recordedAt,
      {
        reason,
      },
    );
  };

  const commitFailure = (
    context: TransactionContext,
    subject: Subject,
    intent: ImportIntent | null,
    reason: FulfillmentFailure,
    now: TrustedNow,
  ): FulfillResult => {
    releaseCurrentClaim(context, subject, now.recordedAt);
    const request = recordEnrollmentFailure(context, {
      access,
      requestId: subject.request.requestId,
      reason,
      recordedAt: now.recordedAt,
    });
    insertConnectionsIdempotencyBinding(context, {
      access,
      binding: bindingFor(
        subject,
        { kind: 'enrollment_request', id: request.requestId },
        now.recordedAt,
      ),
    });
    recordFailedAttempt(context, subject, intent, reason, now.recordedAt);
    return { kind: 'failed', reason, request };
  };

  interface Settlement {
    readonly result: FulfillResult;
    readonly removeHandle: boolean;
  }

  const removeHandleAfter = (intent: ImportIntent, settlement: Settlement) =>
    settlement.removeHandle
      ? Effect.as(
          secretEffects.removeHandle({ secretEffectId: intent.secretEffectId }),
          settlement.result,
        )
      : Effect.succeed(settlement.result);

  const commitConnection = (
    context: TransactionContext,
    attempt: Attempt,
    intent: ImportIntent,
    verified: Extract<EnrollmentVerification, { readonly kind: 'verified' }>,
    now: TrustedNow,
  ): FulfillResult => {
    const connectionId = generateConnectionId();
    detachEnrollmentClaim(context, {
      access,
      requestId: attempt.request.requestId,
      claimId: attempt.claim.claimId,
    });
    consumeEnrollmentClaim(context, {
      access,
      claimId: attempt.claim.claimId,
      recordedAt: now.recordedAt,
    });
    markEnrollmentRequestFulfilled(context, {
      access,
      requestId: attempt.request.requestId,
      connectionId,
      recordedAt: now.recordedAt,
    });
    const connection = createConnection(context, {
      access,
      connection: {
        connectionId,
        workspaceId: attempt.request.workspaceId,
        connectorId: attempt.request.connectorId,
        connectorRevision: attempt.definition.revision,
        rail: attempt.request.rail,
        label: attempt.request.label,
        accountBinding: {
          providerAccountRef: verified.providerAccountRef,
          accountKind: verified.accountKind,
          booksAccountId: verified.booksAccountId,
        },
        settlementAsset: verified.settlementAsset,
        credential: {
          handle: intent.handle,
          keyName: attempt.input.keyName,
          fingerprint: attempt.fingerprint,
          algorithm: CONNECTION_CREDENTIAL_ALGORITHM,
        },
        permissions: { ...verified.permissions, observedAt: now.recordedAt },
        warnings: [...transferWarningsOf(verified.permissions.canTransfer), sharedKeyRisk],
        transferOverride: verified.permissions.canTransfer === true,
      },
      recordedAt: now.recordedAt,
    });
    markSecretEffectApplied(context, {
      access,
      secretEffectId: intent.secretEffectId,
      recordedAt: now.recordedAt,
    });
    initializeObservationStatus(context, {
      access,
      connectionId,
      nowMilliseconds: now.nowMilliseconds,
      recordedAt: now.recordedAt,
    });
    insertConnectionsIdempotencyBinding(context, {
      access,
      binding: bindingFor(attempt, { kind: 'connection', id: connectionId }, now.recordedAt),
    });
    const riskNotice = isFirstLiveConnection(context, { access, connection });
    appendFulfillmentAudit(
      context,
      attempt,
      CONNECTIONS_AUDIT_EVENTS.fulfillmentCommitted,
      now.recordedAt,
      {
        connectionId,
        connectorId: connection.connectorId,
        connectorRevision: connection.connectorRevision,
        rail: connection.rail,
        settlementAsset: connection.settlementAsset,
        warnings: connection.warnings,
        permissions: connection.permissions,
        transferOverride: connection.transferOverride,
        riskNotice,
      },
    );
    return { kind: 'fulfilled', connection, riskNotice };
  };

  type Recheck =
    | { readonly kind: 'current' }
    | {
        readonly kind: 'stale';
        readonly reason: Extract<
          FulfillRejection,
          'not_pending' | 'claim_unknown' | 'claim_expired' | 'claim_not_owned'
        >;
        readonly request: EnrollmentRequest;
        readonly claimTimedOut: boolean;
      };

  const recheck = (context: TransactionContext, subject: Subject, now: TrustedNow): Recheck => {
    const request = currentRequest(context, subject);
    const validity = validateEnrollmentClaim(context, {
      access,
      claimId: subject.claim.claimId,
      requestId: request.requestId,
      principal: subject.principal,
      admissionEpoch,
      nowMilliseconds: now.nowMilliseconds,
    });
    const claimTimedOut = validity.kind === 'invalid' && validity.reason === 'claim_expired';
    if (request.state !== 'pending' || isOverdue(request, now)) {
      return { kind: 'stale', reason: 'not_pending', request, claimTimedOut };
    }
    if (validity.kind === 'invalid') {
      return { kind: 'stale', reason: validity.reason, request, claimTimedOut };
    }
    return { kind: 'current' };
  };

  interface SettlementOutcome extends Settlement {
    readonly expireOverdueRequest: boolean;
  }

  const settleStale = (
    context: TransactionContext,
    subject: Subject,
    intent: ImportIntent,
    stale: Extract<Recheck, { readonly kind: 'stale' }>,
    now: TrustedNow,
  ): SettlementOutcome => {
    if (stale.request.activeClaimId === subject.claim.claimId) {
      endActiveClaim(context, {
        access,
        request: stale.request,
        to: stale.claimTimedOut ? 'expired' : 'released',
        recordedAt: now.recordedAt,
      });
    }
    recordFailedAttempt(context, subject, intent, stale.reason, now.recordedAt);
    return {
      result: { kind: 'rejected', reason: stale.reason },
      removeHandle: true,
      expireOverdueRequest: isOverdue(stale.request, now),
    };
  };

  const expireOverdueRequest = (subject: Subject) =>
    resource.write((context) =>
      Effect.map(trustedTime(context), (now) => {
        if (now.kind !== 'trusted') return;
        const request = currentRequest(context, subject);
        if (isOverdue(request, now)) {
          expireRequest(context, { access, appendAudit, request, recordedAt: now.recordedAt });
        }
      }),
    );

  const settle = (
    attempt: Attempt,
    intent: ImportIntent,
    onCurrent: (context: TransactionContext, now: TrustedNow) => Settlement,
    removal: 'required' | 'best_effort' = 'required',
  ) =>
    Effect.gen(function* () {
      const outcome = yield* resource.write((context) =>
        Effect.map(trustedTime(context), (now): SettlementOutcome => {
          if (now.kind === 'clock_uncertain') {
            recordFailedAttempt(context, attempt, intent, 'clock_uncertain', now.recordedAt);
            return {
              result: { kind: 'rejected', reason: 'clock_uncertain' },
              removeHandle: true,
              expireOverdueRequest: false,
            };
          }
          const check = recheck(context, attempt, now);
          if (check.kind === 'stale') return settleStale(context, attempt, intent, check, now);
          return { ...onCurrent(context, now), expireOverdueRequest: false };
        }),
      );
      if (outcome.expireOverdueRequest) yield* expireOverdueRequest(attempt);
      if (removal === 'required') return yield* removeHandleAfter(intent, outcome);
      if (outcome.removeHandle) {
        yield* leaveSecretEffectForRecovery(
          secretEffects.removeHandle({ secretEffectId: intent.secretEffectId }),
          {
            message: removalFailureMessage,
            annotations: {
              requestId: attempt.request.requestId,
              secretEffectId: intent.secretEffectId,
            },
          },
        );
      }
      return outcome.result;
    });

  const failureSettlement = (
    context: TransactionContext,
    input: {
      readonly attempt: Attempt;
      readonly intent: ImportIntent;
      readonly reason: FulfillmentFailure;
      readonly now: TrustedNow;
    },
  ): Settlement => ({
    result: commitFailure(context, input.attempt, input.intent, input.reason, input.now),
    removeHandle: true,
  });

  const fail = (attempt: Attempt, intent: ImportIntent, reason: FulfillmentFailure) =>
    settle(attempt, intent, (context, now) =>
      failureSettlement(context, { attempt, intent, reason, now }),
    );

  const outage = (attempt: Attempt, intent: ImportIntent) =>
    settle(
      attempt,
      intent,
      (context, now): Settlement => {
        releaseCurrentClaim(context, attempt, now.recordedAt);
        recordFailedAttempt(context, attempt, intent, 'custody_unavailable', now.recordedAt);
        return { result: { kind: 'rejected', reason: 'custody_unavailable' }, removeHandle: true };
      },
      'best_effort',
    );

  // The owner decision that admitted the fulfillment is confirmed again in the
  // write that commits the connection, because verification runs outside any
  // transaction and the owner can change meanwhile. A withdrawn decision ends
  // the attempt like an outage, leaving no connection and no imported key, and
  // then fails the operation so the dispatcher answers with the owner refusal.
  const commitVerified = (
    attempt: Attempt,
    intent: ImportIntent,
    verified: Extract<EnrollmentVerification, { readonly kind: 'verified' }>,
  ) => {
    let withdrawn: OwnerGrantWithdrawn | undefined;
    const settlement = settle(attempt, intent, (context, now): Settlement => {
      withdrawn = undefined;
      try {
        confirmGrantWhenGiven(context, { access, grant: attempt.input.grant });
      } catch (error) {
        if (!(error instanceof OwnerGrantWithdrawn)) throw error;
        withdrawn = error;
        releaseCurrentClaim(context, attempt, now.recordedAt);
        markSecretEffectAbandoned(context, {
          access,
          secretEffectId: intent.secretEffectId,
          recordedAt: now.recordedAt,
        });
        return { result: { kind: 'rejected', reason: 'unknown' }, removeHandle: true };
      }
      if (verified.permissions.canTransfer === true && !attempt.input.acceptWithdrawalRisk) {
        return failureSettlement(context, {
          attempt,
          intent,
          reason: 'credential_can_transfer',
          now,
        });
      }
      const existing = readLiveConnectionForAccount(context, {
        access,
        connectorId: attempt.request.connectorId,
        rail: attempt.request.rail,
        providerAccountRef: verified.providerAccountRef,
      });
      if (existing !== null) {
        return failureSettlement(context, {
          attempt,
          intent,
          reason: 'account_already_connected',
          now,
        });
      }
      return {
        result: commitConnection(context, attempt, intent, verified, now),
        removeHandle: false,
      };
    });
    return Effect.flatMap(settlement, (result) =>
      withdrawn === undefined ? Effect.succeed(result) : Effect.die(withdrawn),
    );
  };

  const verifyImported = (attempt: Attempt, intent: ImportIntent) =>
    Effect.matchEffect(
      attempt.verifier.verify({
        rail: attempt.request.rail,
        keyName: attempt.input.keyName,
        sign: (payload) =>
          custody.signWithHandle({
            purpose: providerCredentialPurpose,
            handle: intent.handle,
            payload,
            encoding: 'ieee-p1363',
          }),
        confirmedSettlementAsset: attempt.input.confirmedSettlementAsset,
      }),
      {
        onFailure: () => outage(attempt, intent),
        onSuccess: (verification) =>
          verification.kind === 'verified'
            ? commitVerified(attempt, intent, verification)
            : fail(attempt, intent, verification.reason),
      },
    );

  const enroll = (attempt: Attempt, privateKeyPem: string) =>
    Effect.flatMap(
      secretEffects.intendImport({
        workspaceId: attempt.request.workspaceId,
        requestId: attempt.request.requestId,
        actorId: attempt.principal.humanId,
      }),
      (intent) =>
        Effect.matchEffect(secretEffects.importKey({ handle: intent.handle, privateKeyPem }), {
          onFailure: (error) => {
            switch (error._tag) {
              case 'UnsupportedKeyAlgorithm':
                return fail(attempt, intent, 'unsupported_key_algorithm');
              case 'ResourceUnavailable':
                return outage(attempt, intent);
              case 'ProtectedSecretAlreadyExists':
                return Effect.die(error);
            }
          },
          onSuccess: () => verifyImported(attempt, intent),
        }),
    );

  const fulfill: Fulfillment['fulfill'] = (input) =>
    Effect.suspend(() => {
      const privateKeyPem = input.privateKeyPem.replaceAll('\\n', '\n').trim();
      const fingerprint = publicKeyFingerprint(privateKeyPem);
      const intentDigest = canonicalJsonSha256({
        requestId: input.requestId,
        claimId: input.claimId,
        keyName: input.keyName,
        publicKeyFingerprint: fingerprint,
        confirmedSettlementAsset: input.confirmedSettlementAsset,
        acceptWithdrawalRisk: input.acceptWithdrawalRisk,
      });
      return Effect.flatMap(
        resource.write((context) => admit(context, input, fingerprint, intentDigest)),
        (admission) =>
          admission.kind === 'settled'
            ? Effect.succeed(admission.result)
            : enroll(admission.attempt, privateKeyPem),
      );
    });

  return { fulfill };
};
