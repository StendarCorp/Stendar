import { Effect } from 'effect';
import type { BooksPublicationInputError } from '@stendar/control/books';
import type { ConnectionObservationPublisher } from '@stendar/control/coordination/connection-observation';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { workspaceId } from '@stendar/control/identity';
import type {
  ProductDatabaseResource,
  ProtectedSecretHandleCustody,
  StorageTransactionError,
  TransactionContext,
} from '@stendar/control/resources';
import {
  classifyConnectionsIdempotency,
  insertConnectionsIdempotencyBinding,
  lookupConnectionsIdempotencyBinding,
} from './idempotency.js';
import { randomHex } from './identifiers.js';
import {
  CONNECTIONS_AUDIT_EVENTS,
  ConnectionIdSchema,
  OBSERVATION_CLOCK_RETRY_MILLISECONDS,
  type CONNECTION_BLOCKING_REASONS,
  type ConnectionId,
  type ConnectionObservationReader,
  type ConnectionRecord,
  type ConnectionsAuditAppend,
  type ConnectionsPrincipal,
  type ConnectionsTrustedNow,
  type ConnectionsTrustedTime,
  type OBSERVATION_FAILURES,
  type ObservationRead,
  type ObservationStatus,
} from './index.js';
import {
  readObservationStatus,
  recordObservationStatus,
  requestObservationRefresh,
} from './observation-status.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import { blockConnection, readConnection, refreshConnectionPermissions } from './records.js';
import { requesterOf, type TrustedNow } from './request-programs.js';

export type ObservationRunOutcome =
  | { readonly kind: 'published' | 'unchanged' | 'skipped' | 'already_running' }
  | { readonly kind: 'failed'; readonly reason: (typeof OBSERVATION_FAILURES)[number] }
  | { readonly kind: 'blocked'; readonly reason: (typeof CONNECTION_BLOCKING_REASONS)[number] };

export interface RefreshInput {
  readonly principal: ConnectionsPrincipal;
  readonly connectionId: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
}

export type RefreshResult =
  | {
      readonly kind: 'requested' | 'replayed';
      readonly connectionId: ConnectionId;
      readonly version: number;
    }
  | {
      readonly kind: 'rejected';
      readonly reason: 'idempotency_conflict' | 'unknown' | 'not_active';
    };

export interface ObservationRuns {
  readonly runOnce: (input: {
    readonly connectionId: string;
  }) => Effect.Effect<ObservationRunOutcome, StorageTransactionError | BooksPublicationInputError>;
  readonly requestRefresh: (
    input: RefreshInput,
  ) => Effect.Effect<RefreshResult, StorageTransactionError>;
}

type BlockingReason = (typeof CONNECTION_BLOCKING_REASONS)[number];
type ObservationFailure = (typeof OBSERVATION_FAILURES)[number];
type Snapshot = Extract<ObservationRead, { readonly kind: 'snapshot' }>;

type RunStart =
  | { readonly kind: 'settled'; readonly outcome: ObservationRunOutcome }
  | { readonly kind: 'ready'; readonly connection: ConnectionRecord; readonly now: TrustedNow };

type ReadVerdict =
  | { readonly kind: 'snapshot'; readonly snapshot: Snapshot }
  | {
      readonly kind: 'failure';
      readonly reason: Extract<ObservationFailure, 'snapshot_too_large' | 'provider_unreachable'>;
    }
  | { readonly kind: 'block'; readonly reason: BlockingReason };

const samePermissions = (
  stored: ConnectionRecord['permissions'],
  observed: Snapshot['permissions'],
): boolean =>
  stored.canView === observed.canView &&
  stored.canTrade === observed.canTrade &&
  stored.canTransfer === observed.canTransfer;

const providerCredentialPurpose = 'provider-credential';
export const refreshOperationId = 'connections.observe';
const observationReadBoundMilliseconds = 120_000;

export const wallClockMilliseconds = (now: ConnectionsTrustedNow): number =>
  now.kind === 'trusted' ? now.nowMilliseconds : Date.parse(now.recordedAt);

const succeededStatus = (status: ObservationStatus, now: TrustedNow): ObservationStatus => ({
  ...status,
  health: 'healthy',
  lastAttemptAt: now.recordedAt,
  lastSuccessAt: now.recordedAt,
  consecutiveFailures: 0,
  nextRunAtMilliseconds: null,
  refreshRequestedAtMilliseconds: null,
  updatedAt: now.recordedAt,
});

const failedStatus = (
  status: ObservationStatus,
  reason: ObservationFailure,
  now: TrustedNow,
): ObservationStatus => ({
  ...status,
  health: 'failing',
  lastAttemptAt: now.recordedAt,
  lastFailureAt: now.recordedAt,
  lastFailureReason: reason,
  consecutiveFailures: status.consecutiveFailures + 1,
  nextRunAtMilliseconds: null,
  refreshRequestedAtMilliseconds: null,
  updatedAt: now.recordedAt,
});

const clockUncertainStatus = (
  status: ObservationStatus,
  now: ConnectionsTrustedNow,
): ObservationStatus => ({
  ...status,
  lastAttemptAt: now.recordedAt,
  lastFailureAt: now.recordedAt,
  lastFailureReason: 'clock_uncertain',
  nextRunAtMilliseconds: wallClockMilliseconds(now) + OBSERVATION_CLOCK_RETRY_MILLISECONDS,
  updatedAt: now.recordedAt,
});

const skippedOutcome = { kind: 'skipped' } as const satisfies ObservationRunOutcome;

interface PermissionsRefreshed {
  readonly kind: 'permissions_refreshed';
  readonly connection: ConnectionRecord;
}

const clockUncertainOutcome = {
  kind: 'failed',
  reason: 'clock_uncertain',
} as const satisfies ObservationRunOutcome;

export const makeObservationRuns = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly trustedTime: ConnectionsTrustedTime;
  readonly appendAudit: ConnectionsAuditAppend;
  readonly custody: ProtectedSecretHandleCustody;
  readonly readers: ReadonlyArray<ConnectionObservationReader>;
  readonly publish: ConnectionObservationPublisher;
}): ObservationRuns => {
  const { resource, access, trustedTime, appendAudit, custody, readers, publish } = dependencies;
  const running = new Set<ConnectionId>();

  const storedStatus = (context: TransactionContext, connectionId: ConnectionId) => {
    const status = readObservationStatus(context, { access, connectionId });
    if (status === null) {
      throw new TypeError(`connection ${connectionId} has no observation status`);
    }
    return status;
  };

  const appendConnectionAudit = (
    context: TransactionContext,
    connection: ConnectionRecord,
    record: {
      readonly eventType: (typeof CONNECTIONS_AUDIT_EVENTS)[
        | 'connectionBlocked'
        | 'permissionsRefreshed'
        | 'observationHealthChanged'];
      readonly recordedAt: string;
      readonly evidence: Readonly<Record<string, unknown>>;
    },
  ): void => {
    appendAudit(context, {
      id: `aud_${randomHex()}`,
      recordedAt: record.recordedAt,
      scope: connection.workspaceId,
      eventType: record.eventType,
      actorId: null,
      evidence: { connectionId: connection.connectionId, ...record.evidence },
    });
  };

  const writeStatus = (
    context: TransactionContext,
    connection: ConnectionRecord,
    next: (status: ObservationStatus) => ObservationStatus,
    recordedAt: string,
  ): void => {
    const previous = storedStatus(context, connection.connectionId);
    const status = recordObservationStatus(context, { access, status: next(previous) });
    if (status.health === previous.health) return;
    appendConnectionAudit(context, connection, {
      eventType: CONNECTIONS_AUDIT_EVENTS.observationHealthChanged,
      recordedAt,
      evidence: {
        from: previous.health,
        to: status.health,
        reason: status.health === 'failing' ? status.lastFailureReason : null,
      },
    });
  };

  const recordClockUncertain = (
    context: TransactionContext,
    connection: ConnectionRecord,
    now: ConnectionsTrustedNow,
  ): void => {
    writeStatus(context, connection, (status) => clockUncertainStatus(status, now), now.recordedAt);
  };

  const isCurrent = (
    connection: ConnectionRecord | null,
    observed: ConnectionRecord,
  ): connection is ConnectionRecord =>
    connection !== null &&
    connection.state === 'active' &&
    connection.credential.handle === observed.credential.handle;

  const commitToCurrentConnection = <A>(
    observed: ConnectionRecord,
    onCurrent: (
      context: TransactionContext,
      connection: ConnectionRecord,
      now: TrustedNow,
    ) => A | ObservationRunOutcome,
  ) =>
    resource.write((context) =>
      Effect.map(trustedTime(context), (now): A | ObservationRunOutcome => {
        const connection = readConnection(context, {
          access,
          connectionId: observed.connectionId,
        });
        if (!isCurrent(connection, observed)) return skippedOutcome;
        if (now.kind === 'clock_uncertain') {
          recordClockUncertain(context, connection, now);
          return clockUncertainOutcome;
        }
        return onCurrent(context, connection, now);
      }),
    );

  const commitBlock = (observed: ConnectionRecord, reason: BlockingReason) =>
    commitToCurrentConnection(observed, (context, connection, now): ObservationRunOutcome => {
      blockConnection(context, {
        access,
        connectionId: connection.connectionId,
        reason,
        recordedAt: now.recordedAt,
      });
      appendConnectionAudit(context, connection, {
        eventType: CONNECTIONS_AUDIT_EVENTS.connectionBlocked,
        recordedAt: now.recordedAt,
        evidence: { reason },
      });
      writeStatus(
        context,
        connection,
        (status) => failedStatus(status, reason, now),
        now.recordedAt,
      );
      return { kind: 'blocked', reason };
    });

  const commitFailure = (
    observed: ConnectionRecord,
    reason: Extract<ReadVerdict, { readonly kind: 'failure' }>['reason'],
  ) =>
    commitToCurrentConnection(observed, (context, connection, now): ObservationRunOutcome => {
      writeStatus(
        context,
        connection,
        (status) => failedStatus(status, reason, now),
        now.recordedAt,
      );
      return { kind: 'failed', reason };
    });

  const commitPermissionsRefresh = (
    observed: ConnectionRecord,
    permissions: Snapshot['permissions'],
    observedAt: string,
  ) =>
    commitToCurrentConnection(observed, (context, connection, now): PermissionsRefreshed => {
      const refreshed = refreshConnectionPermissions(context, {
        access,
        connectionId: connection.connectionId,
        permissions: { ...permissions, observedAt },
        recordedAt: now.recordedAt,
      });
      appendConnectionAudit(context, connection, {
        eventType: CONNECTIONS_AUDIT_EVENTS.permissionsRefreshed,
        recordedAt: now.recordedAt,
        evidence: { permissions: refreshed.permissions },
      });
      return { kind: 'permissions_refreshed', connection: refreshed };
    });

  const startRun = (connectionId: ConnectionId) =>
    resource.write((context) =>
      Effect.map(trustedTime(context), (now: ConnectionsTrustedNow): RunStart => {
        const connection = readConnection(context, { access, connectionId });
        if (connection?.state !== 'active') return { kind: 'settled', outcome: skippedOutcome };
        if (now.kind === 'clock_uncertain') {
          recordClockUncertain(context, connection, now);
          return { kind: 'settled', outcome: clockUncertainOutcome };
        }
        return { kind: 'ready', connection, now };
      }),
    );

  const readThroughConnector = (connection: ConnectionRecord, now: TrustedNow) => {
    const reader = readers.find((entry) => entry.connectorId === connection.connectorId);
    if (reader === undefined) {
      return Effect.die(
        new TypeError(`connector ${connection.connectorId} has no observation reader`),
      );
    }
    return Effect.match(
      reader
        .read({
          connection,
          sign: (payload) =>
            custody.signWithHandle({
              purpose: providerCredentialPurpose,
              handle: connection.credential.handle,
              payload,
              encoding: 'ieee-p1363',
            }),
          observedAt: now.recordedAt,
        })
        .pipe(
          Effect.timeoutOrElse({
            duration: observationReadBoundMilliseconds,
            orElse: () =>
              Effect.succeed<ObservationRead>({ kind: 'failed', reason: 'provider_unreachable' }),
          }),
        ),
      {
        onFailure: (error): ReadVerdict =>
          error._tag === 'ProtectedSecretMissing'
            ? { kind: 'block', reason: 'credential_rejected' }
            : { kind: 'failure', reason: 'provider_unreachable' },
        onSuccess: (observation): ReadVerdict => {
          if (observation.kind === 'snapshot') {
            return observation.providerAccountRef === connection.accountBinding.providerAccountRef
              ? { kind: 'snapshot', snapshot: observation }
              : { kind: 'block', reason: 'account_binding_mismatch' };
          }
          if (observation.reason === 'credential_rejected') {
            return { kind: 'block', reason: 'credential_rejected' };
          }
          return { kind: 'failure', reason: observation.reason };
        },
      },
    );
  };

  const observe = (connectionId: ConnectionId) =>
    Effect.gen(function* () {
      const started = yield* startRun(connectionId);
      if (started.kind === 'settled') return started.outcome;
      const verdict = yield* readThroughConnector(started.connection, started.now);
      if (verdict.kind === 'block') return yield* commitBlock(started.connection, verdict.reason);
      if (verdict.kind === 'failure') {
        return yield* commitFailure(started.connection, verdict.reason);
      }
      const { snapshot } = verdict;
      let connection = started.connection;
      if (!samePermissions(connection.permissions, snapshot.permissions)) {
        const refreshed = yield* commitPermissionsRefresh(
          connection,
          snapshot.permissions,
          started.now.recordedAt,
        );
        if (refreshed.kind !== 'permissions_refreshed') return refreshed;
        connection = refreshed.connection;
      }
      const publication = yield* publish({
        workspaceId: workspaceId(connection.workspaceId),
        connectionId: connection.connectionId,
        connectorId: connection.connectorId,
        batch: snapshot.batch,
        isBindingCurrent: (context) =>
          isCurrent(
            readConnection(context, { access, connectionId: connection.connectionId }),
            connection,
          ),
      });
      if (publication.kind === 'binding_inactive') return skippedOutcome;
      if (publication.kind === 'clock_uncertain') {
        return yield* commitToCurrentConnection(
          connection,
          (context, current, now): ObservationRunOutcome => {
            recordClockUncertain(context, current, now);
            return clockUncertainOutcome;
          },
        );
      }
      return yield* commitToCurrentConnection(
        connection,
        (context, current, now): ObservationRunOutcome => {
          writeStatus(context, current, (status) => succeededStatus(status, now), now.recordedAt);
          return { kind: publication.kind };
        },
      );
    });

  const runOnce: ObservationRuns['runOnce'] = (input) =>
    Effect.suspend(() => {
      const connectionId = ConnectionIdSchema.safeParse(input.connectionId);
      if (!connectionId.success) return Effect.succeed(skippedOutcome);
      const id = connectionId.data;
      if (running.has(id)) return Effect.succeed({ kind: 'already_running' } as const);
      running.add(id);
      return Effect.ensuring(
        observe(id),
        Effect.sync(() => running.delete(id)),
      );
    });

  const refreshOutcome = (
    context: TransactionContext,
    input: RefreshInput,
    now: ConnectionsTrustedNow,
  ): RefreshResult => {
    const intentDigest = canonicalJsonSha256({ connectionId: input.connectionId });
    const requester = requesterOf(input.principal);
    const idempotency = classifyConnectionsIdempotency(
      lookupConnectionsIdempotencyBinding(context, {
        access,
        principal: requester,
        workspaceId: input.principal.workspaceId,
        operationId: refreshOperationId,
        idempotencyKey: input.idempotencyKey,
      }),
      { operationContractDigest: input.operationContractDigest, intentDigest },
    );
    if (idempotency.kind === 'conflict')
      return { kind: 'rejected', reason: 'idempotency_conflict' };
    if (idempotency.kind === 'replay') {
      const target = idempotency.target;
      if (target.kind !== 'connection') {
        throw new TypeError(`a refresh binding names a ${target.kind}`);
      }
      const replayed = readConnection(context, { access, connectionId: target.id });
      if (replayed === null) throw new TypeError(`connection ${target.id} does not exist`);
      return { kind: 'replayed', connectionId: replayed.connectionId, version: replayed.version };
    }
    if (input.principal.kind !== 'human') return { kind: 'rejected', reason: 'unknown' };
    const connectionId = ConnectionIdSchema.safeParse(input.connectionId);
    if (!connectionId.success) return { kind: 'rejected', reason: 'unknown' };
    const connection = readConnection(context, { access, connectionId: connectionId.data });
    if (connection === null || connection.workspaceId !== input.principal.workspaceId) {
      return { kind: 'rejected', reason: 'unknown' };
    }
    if (connection.state !== 'active') return { kind: 'rejected', reason: 'not_active' };
    requestObservationRefresh(context, {
      access,
      connectionId: connection.connectionId,
      nowMilliseconds: wallClockMilliseconds(now),
      recordedAt: now.recordedAt,
    });
    insertConnectionsIdempotencyBinding(context, {
      access,
      binding: {
        principal: requester,
        workspaceId: input.principal.workspaceId,
        operationId: refreshOperationId,
        operationContractDigest: input.operationContractDigest,
        idempotencyKey: input.idempotencyKey,
        intentDigest,
        target: { kind: 'connection', id: connection.connectionId },
        callerRequestId: input.callerRequestId,
        createdAt: now.recordedAt,
      },
    });
    return {
      kind: 'requested',
      connectionId: connection.connectionId,
      version: connection.version,
    };
  };

  const requestRefresh: ObservationRuns['requestRefresh'] = (input) =>
    resource.write((context) =>
      Effect.map(trustedTime(context), (now) => refreshOutcome(context, input, now)),
    );

  return {
    runOnce,
    requestRefresh,
  };
};
