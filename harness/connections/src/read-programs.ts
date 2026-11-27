import { Effect } from 'effect';
import type {
  ProductDatabaseResource,
  StorageTransactionError,
  TransactionContext,
} from '@stendar/control/resources';
import {
  ConnectionIdSchema,
  toConnectionAgentView,
  type ConnectionAgentView,
  type ConnectionHumanView,
  type ConnectionListPosition,
  type ConnectionRecord,
  type ConnectionsPrincipal,
  type CurrentConnection,
} from './index.js';
import { readObservationStatus } from './observation-status.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import { listConnections, listCurrentConnections, readConnection } from './records.js';

export interface ConnectionReads {
  readonly read: (input: {
    readonly principal: ConnectionsPrincipal;
    readonly connectionId: string;
  }) => Effect.Effect<
    | { readonly kind: 'human'; readonly connection: ConnectionHumanView }
    | { readonly kind: 'agent'; readonly connection: ConnectionAgentView }
    | { readonly kind: 'unknown' },
    StorageTransactionError
  >;
  readonly list: (input: {
    readonly principal: ConnectionsPrincipal;
    readonly after: ConnectionListPosition | null;
    readonly limit: number;
  }) => Effect.Effect<
    | {
        readonly kind: 'human';
        readonly items: ReadonlyArray<ConnectionHumanView>;
        readonly next: ConnectionListPosition | null;
      }
    | {
        readonly kind: 'agent';
        readonly items: ReadonlyArray<ConnectionAgentView>;
        readonly next: ConnectionListPosition | null;
      },
    StorageTransactionError
  >;
  readonly listCurrent: (input: {
    readonly workspaceId: string;
  }) => Effect.Effect<ReadonlyArray<CurrentConnection>, StorageTransactionError>;
  readonly currentVersion: (input: {
    readonly connectionId: string;
  }) => Effect.Effect<number | null, StorageTransactionError>;
  readonly positionOf: (input: {
    readonly principal: ConnectionsPrincipal;
    readonly connectionId: string;
  }) => Effect.Effect<ConnectionListPosition | null, StorageTransactionError>;
}

type ReadResult = Effect.Success<ReturnType<ConnectionReads['read']>>;
type ListResult = Effect.Success<ReturnType<ConnectionReads['list']>>;

export const toConnectionHumanView = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly connection: ConnectionRecord },
): ConnectionHumanView => {
  const { access, connection } = input;
  return {
    connectionId: connection.connectionId,
    workspaceId: connection.workspaceId,
    connectorId: connection.connectorId,
    connectorRevision: connection.connectorRevision,
    rail: connection.rail,
    label: connection.label,
    state: connection.state,
    blockedReason: connection.blockedReason,
    accountBinding: connection.accountBinding,
    settlementAsset: connection.settlementAsset,
    credential: { algorithm: connection.credential.algorithm },
    permissions: connection.permissions,
    warnings: connection.warnings,
    transferOverride: connection.transferOverride,
    observation: readObservationStatus(context, {
      access,
      connectionId: connection.connectionId,
    }),
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
    version: connection.version,
  };
};

type ConnectionLookup =
  | { readonly kind: 'connection'; readonly connection: ConnectionRecord }
  | { readonly kind: 'unknown' };

export const makeConnectionReads = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
}): ConnectionReads => {
  const { resource, access } = dependencies;
  const connectionById = (context: TransactionContext, connectionId: string): ConnectionLookup => {
    const parsed = ConnectionIdSchema.safeParse(connectionId);
    if (!parsed.success) return { kind: 'unknown' };
    const connection = readConnection(context, { access, connectionId: parsed.data });
    return connection === null ? { kind: 'unknown' } : { kind: 'connection', connection };
  };
  const connectionInWorkspace = (
    context: TransactionContext,
    input: { readonly principal: ConnectionsPrincipal; readonly connectionId: string },
  ): ConnectionRecord | null => {
    const found = connectionById(context, input.connectionId);
    return found.kind === 'connection' &&
      found.connection.workspaceId === input.principal.workspaceId
      ? found.connection
      : null;
  };
  const read: ConnectionReads['read'] = (input) =>
    resource.read((context) =>
      Effect.sync((): ReadResult => {
        const connection = connectionInWorkspace(context, input);
        if (connection === null) return { kind: 'unknown' };
        return input.principal.kind === 'human'
          ? { kind: 'human', connection: toConnectionHumanView(context, { access, connection }) }
          : { kind: 'agent', connection: toConnectionAgentView(connection) };
      }),
    );

  const list: ConnectionReads['list'] = (input) =>
    resource.read((context) =>
      Effect.sync((): ListResult => {
        const page = listConnections(context, {
          access,
          workspaceId: input.principal.workspaceId,
          after: input.after,
          limit: input.limit,
        });
        return input.principal.kind === 'human'
          ? {
              kind: 'human',
              items: page.items.map((connection) =>
                toConnectionHumanView(context, { access, connection }),
              ),
              next: page.next,
            }
          : { kind: 'agent', items: page.items.map(toConnectionAgentView), next: page.next };
      }),
    );

  const currentVersion: ConnectionReads['currentVersion'] = (input) =>
    resource.read((context) =>
      Effect.sync(() => {
        const found = connectionById(context, input.connectionId);
        return found.kind === 'connection' ? found.connection.version : null;
      }),
    );

  const positionOf: ConnectionReads['positionOf'] = (input) =>
    resource.read((context) =>
      Effect.sync((): ConnectionListPosition | null => {
        const connection = connectionInWorkspace(context, input);
        return connection === null
          ? null
          : { createdAt: connection.createdAt, connectionId: connection.connectionId };
      }),
    );

  const listCurrent: ConnectionReads['listCurrent'] = (input) =>
    resource.read((context) =>
      Effect.sync(() =>
        listCurrentConnections(context, { access, workspaceId: input.workspaceId }).flatMap(
          (connection): CurrentConnection[] =>
            connection.state === 'disconnected'
              ? []
              : [
                  {
                    connectionId: connection.connectionId,
                    connectorId: connection.connectorId,
                    rail: connection.rail,
                    state: connection.state,
                    blockedReason: connection.blockedReason,
                    canView: connection.permissions.canView,
                    canTrade: connection.permissions.canTrade,
                    canTransfer: connection.permissions.canTransfer,
                    transferOverride: connection.transferOverride,
                    observation: readObservationStatus(context, {
                      access,
                      connectionId: connection.connectionId,
                    }),
                  },
                ],
        ),
      ),
    );

  return { read, list, listCurrent, currentVersion, positionOf };
};
