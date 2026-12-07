import { Effect } from 'effect';
import { connectorRailFor, type ConnectorDefinition } from '@stendar/control/connectors';
import type {
  ProductDatabaseResource,
  StorageTransactionError,
  TransactionContext,
} from '@stendar/control/resources';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import {
  classifyConnectionsIdempotency,
  insertConnectionsIdempotencyBinding,
  lookupConnectionsIdempotencyBinding,
  type ConnectionsIdempotencyBinding,
} from './idempotency.js';
import { generateEnrollmentRequestId } from './identifiers.js';
import {
  type CONNECTION_RAILS,
  type ConnectionId,
  ConnectionIdSchema,
  type ConnectionsAuditAppend,
  type ConnectionsPrincipal,
  type ConnectionsTrustedNow,
  type ConnectionsTrustedTime,
  ENROLLMENT_REQUEST_CREATE_OPERATION,
  ENROLLMENT_REQUEST_DECLINE_OPERATION,
  ENROLLMENT_REQUEST_WITHDRAW_OPERATION,
  ENROLLMENT_REQUEST_PENDING_LIMIT,
  ENROLLMENT_REQUEST_STATES,
  ENROLLMENT_REQUEST_VALIDITY_DEFAULT_MILLISECONDS,
  ENROLLMENT_REQUEST_VALIDITY_MAXIMUM_MILLISECONDS,
  ENROLLMENT_REQUEST_VALIDITY_MINIMUM_MILLISECONDS,
  type EnrollmentClaim,
  type EnrollmentRequest,
  EnrollmentRequestIdSchema,
} from './index.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import { releaseEnrollmentClaim, type EnrollmentClaimRelease } from './claims.js';
import { readConnection } from './records.js';
import {
  countPendingEnrollmentRequests,
  countWaitingEnrollmentRequests,
  createEnrollmentRequest,
  declineEnrollmentRequest,
  detachEnrollmentClaim,
  expireEnrollmentRequest,
  listEnrollmentRequests,
  listOverduePendingEnrollmentRequests,
  readEnrollmentRequest,
  withdrawEnrollmentRequest,
  type EnrollmentRequestPagePosition,
  type EnrollmentRequestRequester,
  type EnrollmentRequestState,
} from './requests.js';

type ConnectionRail = (typeof CONNECTION_RAILS)[number];
export type TrustedNow = Extract<ConnectionsTrustedNow, { readonly kind: 'trusted' }>;

interface DurableRequestInput {
  readonly principal: ConnectionsPrincipal;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
}

export type CreateEnrollmentRequestInput = DurableRequestInput & {
  readonly connectorId: string;
  readonly rail: ConnectionRail;
  readonly label?: string;
  readonly validityMilliseconds?: number;
} & (
    | { readonly kind: 'new_connection'; readonly targetConnectionId: null }
    | { readonly kind: 'credential_replacement'; readonly targetConnectionId: string }
  );

type CreateRejection =
  | 'idempotency_conflict'
  | 'clock_uncertain'
  | 'connector_unknown'
  | 'rail_not_supported'
  | 'rail_not_allowed_in_lineage'
  | 'validity_out_of_range'
  | 'target_connection_unknown'
  | 'pending_limit_reached';

export type CreateEnrollmentRequestResult =
  | {
      readonly kind: 'created' | 'replayed';
      readonly request: EnrollmentRequest;
      readonly setupGuideUrl: string | null;
    }
  | { readonly kind: 'rejected'; readonly reason: CreateRejection };

export type RequestDecisionInput = DurableRequestInput & { readonly requestId: string };

export type RequestDecisionResult =
  | { readonly kind: 'withdrawn' | 'declined' | 'replayed'; readonly request: EnrollmentRequest }
  | {
      readonly kind: 'rejected';
      readonly reason: 'idempotency_conflict' | 'clock_uncertain' | 'unknown' | 'not_pending';
    };

export interface ListEnrollmentRequestsInput {
  readonly principal: ConnectionsPrincipal;
  readonly states?: readonly EnrollmentRequestState[];
  readonly cursor: EnrollmentRequestPagePosition | null;
  readonly limit: number;
}

export type EnrollmentRequestPage = ReturnType<typeof listEnrollmentRequests>;

export interface EnrollmentRequests {
  readonly create: (
    input: CreateEnrollmentRequestInput,
  ) => Effect.Effect<CreateEnrollmentRequestResult, StorageTransactionError>;
  readonly read: (input: {
    readonly principal: ConnectionsPrincipal;
    readonly requestId: string;
  }) => Effect.Effect<EnrollmentRequest | null, StorageTransactionError>;
  readonly list: (
    input: ListEnrollmentRequestsInput,
  ) => Effect.Effect<EnrollmentRequestPage, StorageTransactionError>;
  readonly countWaiting: (input: {
    readonly workspaceId: string;
  }) => Effect.Effect<number, StorageTransactionError>;
  readonly withdraw: (
    input: RequestDecisionInput,
  ) => Effect.Effect<RequestDecisionResult, StorageTransactionError>;
  readonly decline: (
    input: RequestDecisionInput,
  ) => Effect.Effect<RequestDecisionResult, StorageTransactionError>;
  readonly expireDue: () => Effect.Effect<{ readonly expired: number }, StorageTransactionError>;
}

export const requesterOf = (principal: ConnectionsPrincipal): EnrollmentRequestRequester =>
  principal.kind === 'human'
    ? { kind: 'human', id: principal.humanId }
    : { kind: principal.kind, id: principal.principalId };

export const endActiveClaim = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly request: EnrollmentRequest;
    readonly to: EnrollmentClaimRelease;
    readonly recordedAt: string;
  },
): EnrollmentClaim | null => {
  const claimId = input.request.activeClaimId;
  if (claimId === null) return null;
  const ended = releaseEnrollmentClaim(context, {
    access: input.access,
    claimId,
    to: input.to,
    recordedAt: input.recordedAt,
  });
  detachEnrollmentClaim(context, {
    access: input.access,
    requestId: input.request.requestId,
    claimId,
  });
  return ended;
};

export const expireRequest = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly appendAudit: ConnectionsAuditAppend;
    readonly request: EnrollmentRequest;
    readonly recordedAt: string;
  },
): EnrollmentRequest => {
  endActiveClaim(context, { ...input, to: 'expired' });
  return expireEnrollmentRequest(context, {
    access: input.access,
    appendAudit: input.appendAudit,
    requestId: input.request.requestId,
    actor: null,
    recordedAt: input.recordedAt,
  });
};

const createdBy = (principal: ConnectionsPrincipal, request: EnrollmentRequest): boolean => {
  const requester = requesterOf(principal);
  return (
    request.workspaceId === principal.workspaceId &&
    request.requesterKind === requester.kind &&
    request.requesterId === requester.id
  );
};

type VisibleRequest =
  | { readonly kind: 'request'; readonly request: EnrollmentRequest }
  | { readonly kind: 'unknown' };

const visibleTo = (principal: ConnectionsPrincipal, request: EnrollmentRequest): boolean =>
  principal.kind === 'human'
    ? request.workspaceId === principal.workspaceId
    : createdBy(principal, request);

const effectiveRequest = (
  request: EnrollmentRequest,
  now: ConnectionsTrustedNow,
): EnrollmentRequest =>
  now.kind === 'trusted' &&
  request.state === 'pending' &&
  request.expiresAtMilliseconds <= now.nowMilliseconds
    ? { ...request, state: 'expired' }
    : request;

const isNonEmpty = <A>(values: readonly A[]): values is readonly [A, ...A[]] => values.length > 0;

const storedStatesFor = (
  states: readonly EnrollmentRequestState[],
): readonly [EnrollmentRequestState, ...EnrollmentRequestState[]] | null => {
  const stored = ENROLLMENT_REQUEST_STATES.filter(
    (state) => states.includes(state) || (state === 'pending' && states.includes('expired')),
  );
  return isNonEmpty(stored) ? stored : null;
};

const requestDecisions = {
  withdraw: {
    operationId: ENROLLMENT_REQUEST_WITHDRAW_OPERATION,
    result: 'withdrawn',
    transition: withdrawEnrollmentRequest,
    allowed: createdBy,
  },
  decline: {
    operationId: ENROLLMENT_REQUEST_DECLINE_OPERATION,
    result: 'declined',
    transition: declineEnrollmentRequest,
    allowed: (principal: ConnectionsPrincipal, request: EnrollmentRequest): boolean =>
      principal.kind === 'human' && visibleTo(principal, request),
  },
} as const;

export const enrollmentRequestOperationIds = [
  ENROLLMENT_REQUEST_CREATE_OPERATION,
  requestDecisions.withdraw.operationId,
  requestDecisions.decline.operationId,
] as const;

export const makeEnrollmentRequests = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly trustedTime: ConnectionsTrustedTime;
  readonly appendAudit: ConnectionsAuditAppend;
  readonly lineageRails: ReadonlyArray<ConnectionRail>;
  readonly definitions: ReadonlyArray<ConnectorDefinition>;
}): EnrollmentRequests => {
  const { resource, access, trustedTime, appendAudit, lineageRails, definitions } = dependencies;
  const priorOutcome = (
    context: TransactionContext,
    input: DurableRequestInput,
    expected: Pick<ConnectionsIdempotencyBinding, 'operationId' | 'intentDigest'>,
    now: ConnectionsTrustedNow,
  ):
    | { readonly kind: 'replayed'; readonly request: EnrollmentRequest }
    | { readonly kind: 'rejected'; readonly reason: 'idempotency_conflict' }
    | null => {
    const idempotency = classifyConnectionsIdempotency(
      lookupConnectionsIdempotencyBinding(context, {
        access,
        principal: requesterOf(input.principal),
        workspaceId: input.principal.workspaceId,
        operationId: expected.operationId,
        idempotencyKey: input.idempotencyKey,
      }),
      {
        operationContractDigest: input.operationContractDigest,
        intentDigest: expected.intentDigest,
      },
    );
    if (idempotency.kind === 'new') return null;
    if (idempotency.kind === 'conflict') {
      return { kind: 'rejected', reason: 'idempotency_conflict' };
    }
    const target = idempotency.target;
    if (target.kind !== 'enrollment_request') {
      throw new TypeError(`an enrollment request binding names a ${target.kind}`);
    }
    const request = readEnrollmentRequest(context, { access, requestId: target.id });
    if (request === null) throw new TypeError(`enrollment request ${target.id} does not exist`);
    return { kind: 'replayed', request: effectiveRequest(request, now) };
  };
  const insertRequestBinding = (
    context: TransactionContext,
    binding: {
      readonly input: DurableRequestInput;
      readonly operationId: string;
      readonly intentDigest: string;
      readonly request: EnrollmentRequest;
    },
  ): void => {
    const { input, operationId, intentDigest, request } = binding;
    insertConnectionsIdempotencyBinding(context, {
      access,
      binding: {
        principal: requesterOf(input.principal),
        workspaceId: input.principal.workspaceId,
        operationId,
        operationContractDigest: input.operationContractDigest,
        idempotencyKey: input.idempotencyKey,
        intentDigest,
        target: { kind: 'enrollment_request', id: request.requestId },
        callerRequestId: input.callerRequestId,
        createdAt: request.updatedAt,
      },
    });
  };
  const setupGuideUrlFor = (connectorId: string): string | null =>
    definitions.find((entry) => entry.connectorId === connectorId)?.setupGuideUrl ?? null;
  const creationRejection = (
    input: CreateEnrollmentRequestInput,
    validityMilliseconds: number,
  ): CreateRejection | null => {
    const definition = definitions.find((entry) => entry.connectorId === input.connectorId);
    if (definition === undefined) return 'connector_unknown';
    if (connectorRailFor(definition, input.rail) === null) return 'rail_not_supported';
    if (!lineageRails.includes(input.rail)) return 'rail_not_allowed_in_lineage';
    if (
      !Number.isInteger(validityMilliseconds) ||
      validityMilliseconds < ENROLLMENT_REQUEST_VALIDITY_MINIMUM_MILLISECONDS ||
      validityMilliseconds > ENROLLMENT_REQUEST_VALIDITY_MAXIMUM_MILLISECONDS
    ) {
      return 'validity_out_of_range';
    }
    return null;
  };
  const replacementTarget = (
    context: TransactionContext,
    input: CreateEnrollmentRequestInput,
  ):
    | { readonly kind: 'resolved'; readonly connectionId: ConnectionId | null }
    | { readonly kind: 'unknown' } => {
    if (input.kind === 'new_connection') return { kind: 'resolved', connectionId: null };
    const connectionId = ConnectionIdSchema.safeParse(input.targetConnectionId);
    if (!connectionId.success) return { kind: 'unknown' };
    const connection = readConnection(context, { access, connectionId: connectionId.data });
    if (
      connection === null ||
      connection.state === 'disconnected' ||
      connection.workspaceId !== input.principal.workspaceId ||
      connection.connectorId !== input.connectorId ||
      connection.rail !== input.rail
    ) {
      return { kind: 'unknown' };
    }
    return { kind: 'resolved', connectionId: connection.connectionId };
  };
  const expireOverdue = (
    context: TransactionContext,
    requester: EnrollmentRequestRequester | null,
    now: TrustedNow,
  ): number => {
    const overdue = listOverduePendingEnrollmentRequests(context, {
      access,
      requester,
      nowMilliseconds: now.nowMilliseconds,
    });
    for (const request of overdue) {
      expireRequest(context, { access, appendAudit, request, recordedAt: now.recordedAt });
    }
    return overdue.length;
  };
  const pendingAfterExpiry = (
    context: TransactionContext,
    requester: EnrollmentRequestRequester,
    now: TrustedNow,
  ): number => {
    expireOverdue(context, requester, now);
    return countPendingEnrollmentRequests(context, {
      access,
      requester,
      nowMilliseconds: now.nowMilliseconds,
    });
  };
  const visibleRequest = (
    context: TransactionContext,
    input: { readonly principal: ConnectionsPrincipal; readonly requestId: string },
  ): VisibleRequest => {
    const requestId = EnrollmentRequestIdSchema.safeParse(input.requestId);
    if (!requestId.success) return { kind: 'unknown' };
    const request = readEnrollmentRequest(context, { access, requestId: requestId.data });
    return request === null || !visibleTo(input.principal, request)
      ? { kind: 'unknown' }
      : { kind: 'request', request };
  };
  const read: EnrollmentRequests['read'] = (input) =>
    resource.read((context) =>
      Effect.map(trustedTime(context), (now) => {
        const found = visibleRequest(context, input);
        return found.kind === 'request' ? effectiveRequest(found.request, now) : null;
      }),
    );

  const list: EnrollmentRequests['list'] = (input) =>
    resource.read((context) =>
      Effect.map(trustedTime(context), (now): EnrollmentRequestPage => {
        const states = input.states ?? ENROLLMENT_REQUEST_STATES;
        const storedStates = storedStatesFor(states);
        if (storedStates === null) return { items: [], nextCursor: null };
        const page = listEnrollmentRequests(context, {
          access,
          workspaceId: input.principal.workspaceId,
          requester: input.principal.kind === 'human' ? null : requesterOf(input.principal),
          states: storedStates,
          cursor: input.cursor,
          limit: input.limit,
        });
        return {
          items: page.items
            .map((request) => effectiveRequest(request, now))
            .filter((request) => states.includes(request.state)),
          nextCursor: page.nextCursor,
        };
      }),
    );

  const expireDue: EnrollmentRequests['expireDue'] = () =>
    resource.write((context) =>
      Effect.map(trustedTime(context), (now) => ({
        expired: now.kind === 'clock_uncertain' ? 0 : expireOverdue(context, null, now),
      })),
    );

  const decide =
    (decision: (typeof requestDecisions)[keyof typeof requestDecisions]) =>
    (input: RequestDecisionInput) =>
      resource.write((context) =>
        Effect.map(trustedTime(context), (now): RequestDecisionResult => {
          if (now.kind === 'clock_uncertain') {
            return { kind: 'rejected', reason: 'clock_uncertain' };
          }
          const requester = requesterOf(input.principal);
          const intentDigest = canonicalJsonSha256({ requestId: input.requestId });
          const prior = priorOutcome(
            context,
            input,
            { operationId: decision.operationId, intentDigest },
            now,
          );
          if (prior !== null) return prior;
          const requestId = EnrollmentRequestIdSchema.safeParse(input.requestId);
          if (!requestId.success) return { kind: 'rejected', reason: 'unknown' };
          const current = readEnrollmentRequest(context, { access, requestId: requestId.data });
          if (current === null || !decision.allowed(input.principal, current)) {
            return { kind: 'rejected', reason: 'unknown' };
          }
          if (effectiveRequest(current, now).state !== 'pending') {
            return { kind: 'rejected', reason: 'not_pending' };
          }
          endActiveClaim(context, {
            access,
            request: current,
            to: 'released',
            recordedAt: now.recordedAt,
          });
          const request = decision.transition(context, {
            access,
            appendAudit,
            requestId: current.requestId,
            actor: requester,
            recordedAt: now.recordedAt,
          });
          insertRequestBinding(context, {
            input,
            operationId: decision.operationId,
            intentDigest,
            request,
          });
          return { kind: decision.result, request };
        }),
      );

  const create: EnrollmentRequests['create'] = (input) =>
    resource.write((context) =>
      Effect.map(trustedTime(context), (now): CreateEnrollmentRequestResult => {
        if (now.kind === 'clock_uncertain') return { kind: 'rejected', reason: 'clock_uncertain' };
        const requester = requesterOf(input.principal);
        const label = input.label ?? null;
        const validityMilliseconds =
          input.validityMilliseconds ?? ENROLLMENT_REQUEST_VALIDITY_DEFAULT_MILLISECONDS;
        const intentDigest = canonicalJsonSha256({
          kind: input.kind,
          connectorId: input.connectorId,
          rail: input.rail,
          label,
          validityMilliseconds,
          targetConnectionId: input.targetConnectionId,
        });
        const prior = priorOutcome(
          context,
          input,
          { operationId: ENROLLMENT_REQUEST_CREATE_OPERATION, intentDigest },
          now,
        );
        if (prior?.kind === 'replayed') {
          return { ...prior, setupGuideUrl: setupGuideUrlFor(prior.request.connectorId) };
        }
        if (prior !== null) return prior;
        const rejection = creationRejection(input, validityMilliseconds);
        if (rejection !== null) return { kind: 'rejected', reason: rejection };
        const target = replacementTarget(context, input);
        if (target.kind === 'unknown') {
          return { kind: 'rejected', reason: 'target_connection_unknown' };
        }
        if (
          requester.kind !== 'human' &&
          pendingAfterExpiry(context, requester, now) >= ENROLLMENT_REQUEST_PENDING_LIMIT
        ) {
          return { kind: 'rejected', reason: 'pending_limit_reached' };
        }
        const request = createEnrollmentRequest(context, {
          access,
          appendAudit,
          requestId: generateEnrollmentRequestId(),
          workspaceId: input.principal.workspaceId,
          kind: input.kind,
          connectorId: input.connectorId,
          rail: input.rail,
          label,
          targetConnectionId: target.connectionId,
          requester,
          recordedAt: now.recordedAt,
          expiresAtMilliseconds: now.nowMilliseconds + validityMilliseconds,
        });
        insertRequestBinding(context, {
          input,
          operationId: ENROLLMENT_REQUEST_CREATE_OPERATION,
          intentDigest,
          request,
        });
        return { kind: 'created', request, setupGuideUrl: setupGuideUrlFor(request.connectorId) };
      }),
    );

  const countWaiting: EnrollmentRequests['countWaiting'] = (input) =>
    resource.read((context) =>
      Effect.map(trustedTime(context), (now) =>
        countWaitingEnrollmentRequests(context, {
          access,
          workspaceId: input.workspaceId,
          nowMilliseconds: now.kind === 'trusted' ? now.nowMilliseconds : null,
        }),
      ),
    );

  return {
    create,
    read,
    list,
    countWaiting,
    withdraw: decide(requestDecisions.withdraw),
    decline: decide(requestDecisions.decline),
    expireDue,
  };
};
