import { Effect } from 'effect';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import {
  ReadSnapshot,
  Unchanged,
  leaveSecretEffectForRecovery,
  type ProductDatabaseResource,
  type StorageTransactionError,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  classifyConnectionsIdempotency,
  insertConnectionsIdempotencyBinding,
  lookupConnectionsIdempotencyBinding,
} from './idempotency.js';
import { generateSecretEffectId, randomHex } from './identifiers.js';
import {
  CONNECTIONS_AUDIT_EVENTS,
  ConnectionIdSchema,
  type ConnectionHumanView,
  type ConnectionRecord,
  type ConnectionsAuditAppend,
  type ConnectionsPrincipal,
  type ConnectionsTrustedTime,
  type SecretEffectId,
} from './index.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import { toConnectionHumanView } from './read-programs.js';
import { disconnectConnection, readConnection } from './records.js';
import { requesterOf } from './request-programs.js';
import type { makeSecretEffects } from './secret-effect-programs.js';
import { recordSecretEffectIntent } from './secret-effects.js';

export interface DisconnectInput {
  readonly principal: ConnectionsPrincipal;
  readonly connectionId: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
  readonly acknowledgeOutstanding?: string;
}

export interface OpenAction {
  readonly actionId: string;
  readonly state: string;
}

export interface DisconnectionObligations {
  readonly listOpenActions: (
    context: TransactionContext,
    bindingId: string,
  ) => ReadonlyArray<OpenAction>;
  readonly disableControls: (input: {
    readonly bindingId: string;
    readonly workspaceId: string;
    readonly humanId: string;
  }) => Effect.Effect<void, StorageTransactionError>;
}

export type DisconnectResult =
  | {
      readonly kind: 'disconnected' | 'replayed';
      readonly connection: ConnectionHumanView;
      readonly providerRevocation: 'required_by_human';
    }
  | {
      readonly kind: 'rejected';
      readonly reason: 'idempotency_conflict' | 'unknown' | 'already_disconnected';
    }
  | {
      readonly kind: 'rejected';
      readonly reason: 'outstanding_obligations';
      readonly actions: ReadonlyArray<OpenAction>;
      readonly acknowledgment: string;
    };

type Rejection = Exclude<
  Extract<DisconnectResult, { readonly kind: 'rejected' }>['reason'],
  'outstanding_obligations'
>;

type Outcome =
  | { readonly kind: 'settled'; readonly result: DisconnectResult }
  | {
      readonly kind: 'committed';
      readonly result: Extract<DisconnectResult, { readonly kind: 'disconnected' | 'replayed' }>;
      readonly secretEffectId: SecretEffectId;
    };

type Committed = Extract<Outcome, { readonly kind: 'committed' }>;

type Settled = Extract<Outcome, { readonly kind: 'settled' }>;

interface Eligible {
  readonly kind: 'eligible';
  readonly principal: Extract<ConnectionsPrincipal, { readonly kind: 'human' }>;
  readonly previous: ConnectionRecord;
  readonly requester: ReturnType<typeof requesterOf>;
  readonly intentDigest: string;
}

const providerRevocation = 'required_by_human';
export const disconnectOperationId = 'connections.disconnect';
const removalFailureMessage = 'connections disconnect handle removal failed';

const acknowledgmentOf = (actions: ReadonlyArray<OpenAction>): string =>
  canonicalJsonSha256(
    [...actions]
      .sort((left, right) => (left.actionId < right.actionId ? -1 : 1))
      .map((action) => ({ actionId: action.actionId, state: action.state })),
  );

const openActionKey = (action: OpenAction): string => `${action.actionId}:${action.state}`;

const outstandingObligations = (actions: ReadonlyArray<OpenAction>) =>
  ({
    kind: 'rejected',
    reason: 'outstanding_obligations',
    actions,
    acknowledgment: acknowledgmentOf(actions),
  }) as const;

type OpenActionsSnapshot = ReadSnapshot<'connection_open_actions', ReadonlyArray<OpenAction>>;

const openActionsOf = (obligations: DisconnectionObligations, bindingId: string) => ({
  subject: 'connection_open_actions' as const,
  read: (context: TransactionContext) => obligations.listOpenActions(context, bindingId),
  holds: (taken: ReadonlyArray<OpenAction>, current: ReadonlyArray<OpenAction>) => {
    const acknowledged = new Set(taken.map(openActionKey));
    return current.every((action) => acknowledged.has(openActionKey(action)));
  },
});

export const makeDisconnection = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly trustedTime: ConnectionsTrustedTime;
  readonly appendAudit: ConnectionsAuditAppend;
  readonly secretEffects: ReturnType<typeof makeSecretEffects>;
  readonly obligations: DisconnectionObligations;
}): {
  readonly disconnect: (
    input: DisconnectInput,
  ) => Effect.Effect<DisconnectResult, StorageTransactionError>;
} => {
  const { resource, access, trustedTime, appendAudit, secretEffects, obligations } = dependencies;

  const settled = (result: DisconnectResult): Settled => ({ kind: 'settled', result });
  const rejected = (reason: Rejection): Settled => settled({ kind: 'rejected', reason });

  const humanView = (context: TransactionContext, connection: ConnectionRecord) =>
    toConnectionHumanView(context, { access, connection });

  const intentDigestOf = (input: DisconnectInput): string =>
    input.acknowledgeOutstanding === undefined
      ? canonicalJsonSha256({ connectionId: input.connectionId })
      : canonicalJsonSha256({
          connectionId: input.connectionId,
          acknowledgeOutstanding: input.acknowledgeOutstanding,
        });

  const screen = (context: TransactionContext, input: DisconnectInput): Settled | Eligible => {
    const intentDigest = intentDigestOf(input);
    const requester = requesterOf(input.principal);
    const binding = lookupConnectionsIdempotencyBinding(context, {
      access,
      principal: requester,
      workspaceId: input.principal.workspaceId,
      operationId: disconnectOperationId,
      idempotencyKey: input.idempotencyKey,
    });
    const idempotency = classifyConnectionsIdempotency(binding, {
      operationContractDigest: input.operationContractDigest,
      intentDigest,
    });
    if (idempotency.kind === 'conflict') return rejected('idempotency_conflict');
    if (idempotency.kind === 'replay') {
      const target = idempotency.target;
      if (target.kind !== 'connection') {
        throw new TypeError(`a disconnection binding names a ${target.kind}`);
      }
      const replayed = readConnection(context, { access, connectionId: target.id });
      if (replayed === null) throw new TypeError(`connection ${target.id} does not exist`);
      return settled({
        kind: 'replayed',
        connection: humanView(context, replayed),
        providerRevocation,
      });
    }
    const principal = input.principal;
    if (principal.kind !== 'human') return rejected('unknown');
    const connectionId = ConnectionIdSchema.safeParse(input.connectionId);
    if (!connectionId.success) return rejected('unknown');
    const previous = readConnection(context, { access, connectionId: connectionId.data });
    if (previous === null || previous.workspaceId !== principal.workspaceId) {
      return rejected('unknown');
    }
    if (previous.state === 'disconnected') return rejected('already_disconnected');
    return { kind: 'eligible', principal, previous, requester, intentDigest };
  };

  const commit = (
    context: TransactionContext,
    input: DisconnectInput,
    openActions: OpenActionsSnapshot,
    recordedAt: string,
  ): Outcome => {
    const screened = screen(context, input);
    if (screened.kind !== 'eligible') return screened;
    const { principal, previous, requester, intentDigest } = screened;
    const confirmed = Unchanged.confirm(context, openActions);
    if (confirmed.kind === 'changed') return settled(outstandingObligations(confirmed.current));
    const connection = disconnectConnection(context, {
      access,
      connectionId: previous.connectionId,
      openActions: confirmed.proof,
      recordedAt,
    });
    const deletion = recordSecretEffectIntent(context, {
      access,
      secretEffectId: generateSecretEffectId(),
      workspaceId: connection.workspaceId,
      kind: 'delete',
      credentialHandle: connection.credential.handle,
      requestId: null,
      connectionId: connection.connectionId,
      recordedAt,
    });
    insertConnectionsIdempotencyBinding(context, {
      access,
      binding: {
        principal: requester,
        workspaceId: principal.workspaceId,
        operationId: disconnectOperationId,
        operationContractDigest: input.operationContractDigest,
        idempotencyKey: input.idempotencyKey,
        intentDigest,
        target: { kind: 'connection', id: connection.connectionId },
        callerRequestId: input.callerRequestId,
        createdAt: recordedAt,
      },
    });
    appendAudit(context, {
      id: `aud_${randomHex()}`,
      recordedAt,
      scope: connection.workspaceId,
      eventType: CONNECTIONS_AUDIT_EVENTS.connectionDisconnected,
      actorId: principal.humanId,
      evidence: {
        connectionId: connection.connectionId,
        connectorId: connection.connectorId,
        rail: connection.rail,
        previousState: previous.state,
      },
    });
    return {
      kind: 'committed',
      result: {
        kind: 'disconnected',
        connection: humanView(context, connection),
        providerRevocation,
      },
      secretEffectId: deletion.secretEffectId,
    };
  };

  const removeHandleLoggingFailure = (outcome: Committed) =>
    leaveSecretEffectForRecovery(
      secretEffects.removeHandle({ secretEffectId: outcome.secretEffectId }),
      {
        message: removalFailureMessage,
        annotations: {
          connectionId: outcome.result.connection.connectionId,
          secretEffectId: outcome.secretEffectId,
        },
      },
    );

  const commitDisconnection = (input: DisconnectInput, openActions: OpenActionsSnapshot) =>
    Effect.flatMap(
      resource.write((context) =>
        Effect.map(trustedTime(context), (now) =>
          commit(context, input, openActions, now.recordedAt),
        ),
      ),
      (outcome) =>
        outcome.kind === 'settled'
          ? Effect.succeed(outcome.result)
          : Effect.as(removeHandleLoggingFailure(outcome), outcome.result),
    );

  const disconnect = (
    input: DisconnectInput,
  ): Effect.Effect<DisconnectResult, StorageTransactionError> =>
    Effect.gen(function* () {
      const read = yield* resource.read((context) =>
        Effect.sync(() => {
          const screened = screen(context, input);
          return screened.kind === 'settled'
            ? screened
            : {
                ...screened,
                openActions: ReadSnapshot.take(
                  context,
                  openActionsOf(obligations, screened.previous.connectionId),
                ),
              };
        }),
      );
      if (read.kind === 'settled') return read.result;
      const { connectionId, workspaceId } = read.previous;
      const actions = read.openActions.value;
      if (actions.length > 0 && input.acknowledgeOutstanding !== acknowledgmentOf(actions)) {
        return outstandingObligations(actions);
      }
      yield* obligations.disableControls({
        bindingId: connectionId,
        workspaceId,
        humanId: read.principal.humanId,
      });
      return yield* commitDisconnection(input, read.openActions);
    });

  return { disconnect };
};
