import type { OperationGrantEvidence } from '@stendar/control/contracts';
import { confirmGrantInTransaction } from '@stendar/control/identity/owner/assembly';
import { Effect } from 'effect';
import type {
  ProductDatabaseResource,
  StorageTransactionError,
  TransactionContext,
} from '@stendar/control/resources';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import {
  createEnrollmentClaim,
  listExpiredActiveEnrollmentClaims,
  readEnrollmentClaim,
} from './claims.js';
import {
  classifyConnectionsIdempotency,
  insertConnectionsIdempotencyBinding,
  lookupConnectionsIdempotencyBinding,
} from './idempotency.js';
import { generateEnrollmentClaimId, randomHex } from './identifiers.js';
import {
  CONNECTIONS_AUDIT_EVENTS,
  type ConnectionsAuditAppend,
  type ConnectionsPrincipal,
  type ConnectionsTrustedTime,
  ENROLLMENT_REQUEST_CLAIM_OPERATION,
  type EnrollmentClaim,
  EnrollmentClaimIdSchema,
  type EnrollmentRequest,
  EnrollmentRequestIdSchema,
} from './index.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import { endActiveClaim, expireRequest, requesterOf, type TrustedNow } from './request-programs.js';
import { attachEnrollmentClaim, readEnrollmentRequest } from './requests.js';

export interface ClaimInput {
  readonly grant: OperationGrantEvidence;
  readonly principal: ConnectionsPrincipal;
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
}

export type ClaimResult =
  | { readonly kind: 'claimed' | 'replayed'; readonly claim: EnrollmentClaim }
  | {
      readonly kind: 'rejected';
      readonly reason:
        | 'idempotency_conflict'
        | 'clock_uncertain'
        | 'unknown'
        | 'not_pending'
        | 'already_claimed';
    };

export type EnrollmentClaimValidity =
  | { readonly kind: 'valid'; readonly claim: EnrollmentClaim }
  | {
      readonly kind: 'invalid';
      readonly reason: 'claim_unknown' | 'claim_expired' | 'claim_not_owned';
    };

export interface EnrollmentClaims {
  readonly claim: (input: ClaimInput) => Effect.Effect<ClaimResult, StorageTransactionError>;
  readonly expireDue: () => Effect.Effect<{ readonly expired: number }, StorageTransactionError>;
}

const effectiveClaim = (
  claim: EnrollmentClaim,
  admissionEpoch: number,
  nowMilliseconds: number,
): EnrollmentClaim =>
  claim.state === 'active' &&
  (claim.admissionEpoch !== admissionEpoch || nowMilliseconds >= claim.expiresAtMilliseconds)
    ? { ...claim, state: 'expired' }
    : claim;

const appendClaimAudit = (
  context: TransactionContext,
  appendAudit: ConnectionsAuditAppend,
  record: {
    readonly claim: EnrollmentClaim;
    readonly request: EnrollmentRequest;
    readonly eventType: string;
    readonly actorId: string | null;
    readonly recordedAt: string;
  },
): void => {
  appendAudit(context, {
    id: `aud_${randomHex()}`,
    recordedAt: record.recordedAt,
    scope: record.request.workspaceId,
    eventType: record.eventType,
    actorId: record.actorId,
    evidence: {
      claimId: record.claim.claimId,
      requestId: record.claim.requestId,
      state: record.claim.state,
    },
  });
};

export const validateEnrollmentClaim = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly claimId: string;
    readonly requestId: string;
    readonly principal: Extract<ConnectionsPrincipal, { kind: 'human' }>;
    readonly admissionEpoch: number;
    readonly nowMilliseconds: number;
  },
): EnrollmentClaimValidity => {
  const claimId = EnrollmentClaimIdSchema.safeParse(input.claimId);
  if (!claimId.success) return { kind: 'invalid', reason: 'claim_unknown' };
  const claim = readEnrollmentClaim(context, { access: input.access, claimId: claimId.data });
  if (claim === null || claim.requestId !== input.requestId) {
    return { kind: 'invalid', reason: 'claim_unknown' };
  }
  if (claim.humanId !== input.principal.humanId) {
    return { kind: 'invalid', reason: 'claim_not_owned' };
  }
  switch (effectiveClaim(claim, input.admissionEpoch, input.nowMilliseconds).state) {
    case 'active':
      return claim.sessionId === input.principal.sessionId
        ? { kind: 'valid', claim }
        : { kind: 'invalid', reason: 'claim_not_owned' };
    case 'expired':
      return { kind: 'invalid', reason: 'claim_expired' };
    case 'released':
    case 'consumed':
      return { kind: 'invalid', reason: 'claim_unknown' };
  }
};

export const makeEnrollmentClaims = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly trustedTime: ConnectionsTrustedTime;
  readonly appendAudit: ConnectionsAuditAppend;
  readonly admissionEpoch: number;
}): EnrollmentClaims => {
  const { resource, access, trustedTime, appendAudit, admissionEpoch } = dependencies;
  const expireClaim = (
    context: TransactionContext,
    request: EnrollmentRequest,
    recordedAt: string,
  ): void => {
    const expired = endActiveClaim(context, { access, request, to: 'expired', recordedAt });
    if (expired === null) {
      throw new TypeError(`enrollment request ${request.requestId} has no active claim`);
    }
    appendClaimAudit(context, appendAudit, {
      claim: expired,
      request,
      eventType: CONNECTIONS_AUDIT_EVENTS.claimReleased,
      actorId: null,
      recordedAt,
    });
  };
  const priorOutcome = (
    context: TransactionContext,
    input: ClaimInput,
    intentDigest: string,
    now: TrustedNow,
  ):
    | { readonly kind: 'replayed'; readonly claim: EnrollmentClaim }
    | { readonly kind: 'rejected'; readonly reason: 'idempotency_conflict' }
    | null => {
    const idempotency = classifyConnectionsIdempotency(
      lookupConnectionsIdempotencyBinding(context, {
        access,
        principal: requesterOf(input.principal),
        workspaceId: input.principal.workspaceId,
        operationId: ENROLLMENT_REQUEST_CLAIM_OPERATION,
        idempotencyKey: input.idempotencyKey,
      }),
      { operationContractDigest: input.operationContractDigest, intentDigest },
    );
    if (idempotency.kind === 'new') return null;
    if (idempotency.kind === 'conflict') {
      return { kind: 'rejected', reason: 'idempotency_conflict' };
    }
    const target = idempotency.target;
    if (target.kind !== 'claim') {
      throw new TypeError(`an enrollment claim binding names a ${target.kind}`);
    }
    const stored = readEnrollmentClaim(context, { access, claimId: target.id });
    if (stored === null) throw new TypeError(`enrollment claim ${target.id} does not exist`);
    return { kind: 'replayed', claim: effectiveClaim(stored, admissionEpoch, now.nowMilliseconds) };
  };

  const claim: EnrollmentClaims['claim'] = (input) =>
    resource.write((context) =>
      Effect.map(
        Effect.andThen(
          Effect.sync(() => confirmGrantInTransaction(context, { access, grant: input.grant })),
          trustedTime(context),
        ),
        (now): ClaimResult => {
          if (now.kind === 'clock_uncertain')
            return { kind: 'rejected', reason: 'clock_uncertain' };
          const intentDigest = canonicalJsonSha256({ requestId: input.requestId });
          const prior = priorOutcome(context, input, intentDigest, now);
          if (prior !== null) return prior;
          const principal = input.principal;
          if (principal.kind !== 'human') return { kind: 'rejected', reason: 'unknown' };
          const requestId = EnrollmentRequestIdSchema.safeParse(input.requestId);
          if (!requestId.success) return { kind: 'rejected', reason: 'unknown' };
          const request = readEnrollmentRequest(context, { access, requestId: requestId.data });
          if (request === null || request.workspaceId !== principal.workspaceId) {
            return { kind: 'rejected', reason: 'unknown' };
          }
          if (request.state !== 'pending') return { kind: 'rejected', reason: 'not_pending' };
          if (request.expiresAtMilliseconds <= now.nowMilliseconds) {
            expireRequest(context, { access, appendAudit, request, recordedAt: now.recordedAt });
            return { kind: 'rejected', reason: 'not_pending' };
          }
          if (request.activeClaimId !== null) {
            const active = readEnrollmentClaim(context, { access, claimId: request.activeClaimId });
            if (active === null) {
              throw new TypeError(`enrollment claim ${request.activeClaimId} does not exist`);
            }
            if (effectiveClaim(active, admissionEpoch, now.nowMilliseconds).state === 'active') {
              return { kind: 'rejected', reason: 'already_claimed' };
            }
            expireClaim(context, request, now.recordedAt);
          }
          const created = createEnrollmentClaim(context, {
            access,
            claimId: generateEnrollmentClaimId(),
            requestId: request.requestId,
            humanId: principal.humanId,
            sessionId: principal.sessionId,
            admissionEpoch,
            recordedAt: now.recordedAt,
            nowMilliseconds: now.nowMilliseconds,
          });
          attachEnrollmentClaim(context, {
            access,
            requestId: request.requestId,
            claimId: created.claimId,
          });
          insertConnectionsIdempotencyBinding(context, {
            access,
            binding: {
              principal: requesterOf(principal),
              workspaceId: principal.workspaceId,
              operationId: ENROLLMENT_REQUEST_CLAIM_OPERATION,
              operationContractDigest: input.operationContractDigest,
              idempotencyKey: input.idempotencyKey,
              intentDigest,
              target: { kind: 'claim', id: created.claimId },
              callerRequestId: input.callerRequestId,
              createdAt: now.recordedAt,
            },
          });
          appendClaimAudit(context, appendAudit, {
            claim: created,
            request,
            eventType: CONNECTIONS_AUDIT_EVENTS.claimCreated,
            actorId: principal.humanId,
            recordedAt: now.recordedAt,
          });
          return { kind: 'claimed', claim: created };
        },
      ),
    );

  const expireDue: EnrollmentClaims['expireDue'] = () =>
    resource.write((context) =>
      Effect.map(trustedTime(context), (now) => {
        if (now.kind === 'clock_uncertain') return { expired: 0 };
        const due = listExpiredActiveEnrollmentClaims(context, {
          access,
          admissionEpoch,
          nowMilliseconds: now.nowMilliseconds,
        });
        for (const active of due) {
          const request = readEnrollmentRequest(context, { access, requestId: active.requestId });
          if (request === null) {
            throw new TypeError(`enrollment request ${active.requestId} does not exist`);
          }
          expireClaim(context, request, now.recordedAt);
        }
        return { expired: due.length };
      }),
    );

  return { claim, expireDue };
};
