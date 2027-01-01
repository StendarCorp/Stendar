import type {
  StoredRow,
  StoredColumns,
  TransactionContext,
  Unchanged,
} from '@stendar/control/resources';
import {
  ConnectionIdSchema,
  ConnectionRecordSchema,
  type CONNECTION_BLOCKING_REASONS,
  type ConnectionId,
  type ConnectionListPosition,
  type ConnectionRecord,
  type CredentialHandle,
} from './index.js';
import {
  CONNECTIONS_TABLES,
  parseStored,
  singleRow,
  type ConnectionsPersistenceAccess,
} from './persistence.js';

const connectionColumns =
  'connection_id, workspace_id, connector_id, connector_revision, rail, label, provider_account_ref, account_kind, books_account_id, settlement_asset, credential_handle, credential_key_name, credential_fingerprint, credential_algorithm, can_view, can_trade, can_transfer, permissions_observed_at, warnings_json, transfer_override, state, blocked_reason, created_at, updated_at, version';

const storedFlag = (value: unknown): unknown => (value === 0 || value === 1 ? value === 1 : value);

const flagColumn = (value: boolean): number => (value ? 1 : 0);

const nullableFlagColumn = (value: boolean | null): number | null =>
  value === null ? null : flagColumn(value);

const storedJson = (value: unknown): unknown =>
  typeof value === 'string' ? (JSON.parse(value) as unknown) : value;

const connectionFromRow = (row: StoredColumns): unknown => ({
  connectionId: row.connection_id,
  workspaceId: row.workspace_id,
  connectorId: row.connector_id,
  connectorRevision: row.connector_revision,
  rail: row.rail,
  label: row.label,
  accountBinding: {
    providerAccountRef: row.provider_account_ref,
    accountKind: row.account_kind,
    booksAccountId: row.books_account_id,
  },
  settlementAsset: row.settlement_asset,
  credential: {
    handle: row.credential_handle,
    keyName: row.credential_key_name,
    fingerprint: row.credential_fingerprint,
    algorithm: row.credential_algorithm,
  },
  permissions: {
    canView: storedFlag(row.can_view),
    canTrade: storedFlag(row.can_trade),
    canTransfer: storedFlag(row.can_transfer),
    observedAt: row.permissions_observed_at,
  },
  warnings: storedJson(row.warnings_json),
  transferOverride: storedFlag(row.transfer_override),
  state: row.state,
  blockedReason: row.blocked_reason,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  version: row.version,
});

const connectionOfRow = (row: StoredRow, id?: string) =>
  row.decode(
    'connection',
    (row): ConnectionRecord =>
      parseStored(
        'connection',
        id ?? (typeof row.connection_id === 'string' ? row.connection_id : 'unknown'),
        ConnectionRecordSchema,
        connectionFromRow(row),
      ),
  );

export const readConnection = (
  context: TransactionContext,
  input: {
    readonly access: Pick<ConnectionsPersistenceAccess, 'queryRows'>;
    readonly connectionId: ConnectionId;
  },
): ConnectionRecord | null => {
  const row = singleRow(
    input.access.queryRows(
      context,
      `SELECT ${connectionColumns} FROM ${CONNECTIONS_TABLES.records} WHERE connection_id = ?`,
      [input.connectionId],
    ),
    'connection',
    input.connectionId,
  );
  return row === null ? null : connectionOfRow(row, input.connectionId);
};

const currentStates = ['active', 'blocked'] as const satisfies readonly ConnectionRecord['state'][];

export const listCurrentConnections = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly workspaceId: string },
): readonly ConnectionRecord[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${connectionColumns} FROM ${CONNECTIONS_TABLES.records} WHERE workspace_id = ? AND state IN (?, ?) ORDER BY created_at, connection_id`,
      [input.workspaceId, ...currentStates],
    )
    .map((row) => connectionOfRow(row));

export const listConnections = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly workspaceId: string;
    readonly after: ConnectionListPosition | null;
    readonly limit: number;
  },
): {
  readonly items: readonly ConnectionRecord[];
  readonly next: ConnectionListPosition | null;
} => {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
    throw new TypeError('a connection page limit is a positive integer');
  }
  const conditions = ['workspace_id = ?'];
  const parameters: unknown[] = [input.workspaceId];
  if (input.after !== null) {
    conditions.push('(created_at > ? OR (created_at = ? AND connection_id > ?))');
    parameters.push(input.after.createdAt, input.after.createdAt, input.after.connectionId);
  }
  const rows = input.access.queryRows(
    context,
    `SELECT ${connectionColumns} FROM ${CONNECTIONS_TABLES.records} WHERE ${conditions.join(' AND ')} ORDER BY created_at, connection_id LIMIT ?`,
    [...parameters, input.limit + 1],
  );
  const items = rows.upTo(input.limit).map((row) => connectionOfRow(row));
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > input.limit && last !== undefined
        ? { createdAt: last.createdAt, connectionId: last.connectionId }
        : null,
  };
};

export interface ConnectionListing {
  readonly readable: readonly ConnectionRecord[];
  readonly unreadable: readonly string[];
}

type StoredConnection =
  | { readonly kind: 'readable'; readonly record: ConnectionRecord }
  | { readonly kind: 'unreadable'; readonly connectionId: string };

const storedConnection = (row: StoredRow) =>
  row.decode('connection', (row): StoredConnection => {
    const connectionId = typeof row.connection_id === 'string' ? row.connection_id : 'unknown';
    try {
      return {
        kind: 'readable',
        record: parseStored(
          'connection',
          connectionId,
          ConnectionRecordSchema,
          connectionFromRow(row),
        ),
      };
    } catch {
      return { kind: 'unreadable', connectionId };
    }
  });

export const listConnectionsForBinding = (
  context: TransactionContext,
  access: ConnectionsPersistenceAccess,
): ConnectionListing => {
  const readable: ConnectionRecord[] = [];
  const unreadable: string[] = [];
  const connections = access
    .queryRows(
      context,
      `SELECT ${connectionColumns} FROM ${CONNECTIONS_TABLES.records} ORDER BY created_at, connection_id`,
      [],
    )
    .map((row) => storedConnection(row));
  for (const stored of connections) {
    if (stored.kind === 'unreadable') unreadable.push(stored.connectionId);
    else readable.push(stored.record);
  }
  return { readable, unreadable };
};

const disconnectedState = 'disconnected' satisfies ConnectionRecord['state'];

export type ReferencingConnectionId = ConnectionId | 'unreadable';

const referencingConnectionIdOfRow = (row: StoredRow) =>
  row.decode('connection', ({ connection_id: id }): ReferencingConnectionId => {
    const connectionId = ConnectionIdSchema.safeParse(id);
    return connectionId.success ? connectionId.data : 'unreadable';
  });

export const listConnectionsUsingHandle = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly credentialHandle: CredentialHandle;
  },
): readonly ReferencingConnectionId[] =>
  input.access
    .queryRows(
      context,
      `SELECT connection_id FROM ${CONNECTIONS_TABLES.records} WHERE credential_handle = ? AND state <> ? ORDER BY created_at, connection_id`,
      [input.credentialHandle, disconnectedState],
    )
    .map((row) => referencingConnectionIdOfRow(row));

export type NewConnection = Omit<
  ConnectionRecord,
  'state' | 'blockedReason' | 'createdAt' | 'updatedAt' | 'version'
>;

export const createConnection = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly connection: NewConnection;
    readonly recordedAt: string;
  },
): ConnectionRecord => {
  const connection = ConnectionRecordSchema.parse({
    ...input.connection,
    state: 'active',
    blockedReason: null,
    createdAt: input.recordedAt,
    updatedAt: input.recordedAt,
    version: 1,
  });
  const values = [
    connection.connectionId,
    connection.workspaceId,
    connection.connectorId,
    connection.connectorRevision,
    connection.rail,
    connection.label,
    connection.accountBinding.providerAccountRef,
    connection.accountBinding.accountKind,
    connection.accountBinding.booksAccountId,
    connection.settlementAsset,
    connection.credential.handle,
    connection.credential.keyName,
    connection.credential.fingerprint,
    connection.credential.algorithm,
    flagColumn(connection.permissions.canView),
    flagColumn(connection.permissions.canTrade),
    nullableFlagColumn(connection.permissions.canTransfer),
    connection.permissions.observedAt,
    JSON.stringify(connection.warnings),
    flagColumn(connection.transferOverride),
    connection.state,
    connection.blockedReason,
    connection.createdAt,
    connection.updatedAt,
    connection.version,
  ];
  input.access.execute(
    context,
    `INSERT INTO ${CONNECTIONS_TABLES.records} (${connectionColumns}) VALUES (${values.map(() => '?').join(', ')})`,
    values,
  );
  return connection;
};

export const readLiveConnectionForAccount = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly connectorId: string;
    readonly rail: ConnectionRecord['rail'];
    readonly providerAccountRef: string;
  },
): ConnectionRecord | null => {
  const row = singleRow(
    input.access.queryRows(
      context,
      `SELECT ${connectionColumns} FROM ${CONNECTIONS_TABLES.records} WHERE connector_id = ? AND rail = ? AND provider_account_ref = ? AND state <> ?`,
      [input.connectorId, input.rail, input.providerAccountRef, disconnectedState],
    ),
    'connection',
    input.providerAccountRef,
  );
  return row === null ? null : connectionOfRow(row, input.providerAccountRef);
};

const activeState = 'active' satisfies ConnectionRecord['state'];

const connectionIdOfRow = (row: StoredRow) =>
  row.decode('connection', ({ connection_id: id }): ConnectionId => ConnectionIdSchema.parse(id));

export const listActiveConnections = (
  context: TransactionContext,
  access: ConnectionsPersistenceAccess,
): readonly ConnectionId[] =>
  access
    .queryRows(
      context,
      `SELECT connection_id FROM ${CONNECTIONS_TABLES.records} WHERE state = ? ORDER BY created_at, connection_id`,
      [activeState],
    )
    .map((row) => connectionIdOfRow(row));

const currentActiveConnection = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly connectionId: ConnectionId },
): ConnectionRecord => {
  const connection = readConnection(context, input);
  if (connection?.state !== activeState) {
    throw new TypeError(`connection ${input.connectionId} is not active`);
  }
  return connection;
};

const moveConnectionState = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly current: ConnectionRecord;
    readonly state: ConnectionRecord['state'];
    readonly blockedReason: ConnectionRecord['blockedReason'];
    readonly recordedAt: string;
  },
): ConnectionRecord => {
  const { current } = input;
  const moved = ConnectionRecordSchema.parse({
    ...current,
    state: input.state,
    blockedReason: input.blockedReason,
    updatedAt: input.recordedAt,
    version: current.version + 1,
  });
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.records} SET state = ?, blocked_reason = ?, updated_at = ?, version = ? WHERE connection_id = ? AND version = ?`,
    [
      moved.state,
      moved.blockedReason,
      moved.updatedAt,
      moved.version,
      moved.connectionId,
      current.version,
    ],
  );
  return moved;
};

export const blockConnection = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly connectionId: ConnectionId;
    readonly reason: (typeof CONNECTION_BLOCKING_REASONS)[number];
    readonly recordedAt: string;
  },
): ConnectionRecord => {
  return moveConnectionState(context, {
    access: input.access,
    current: currentActiveConnection(context, input),
    state: 'blocked',
    blockedReason: input.reason,
    recordedAt: input.recordedAt,
  });
};

export const isFirstLiveConnection = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly connection: ConnectionRecord },
): boolean =>
  input.connection.rail === 'live_rail' &&
  input.access.queryRows(
    context,
    `SELECT connection_id FROM ${CONNECTIONS_TABLES.records} WHERE rail = 'live_rail' AND rowid < (SELECT rowid FROM ${CONNECTIONS_TABLES.records} WHERE connection_id = ?) LIMIT 1`,
    [input.connection.connectionId],
  ).length === 0;

type ConnectionWarning = ConnectionRecord['warnings'][number];

export const transferWarningsOf = (
  canTransfer: ConnectionRecord['permissions']['canTransfer'],
): readonly ConnectionWarning[] => {
  if (canTransfer === null) return ['key_transfer_unknown'];
  return canTransfer ? ['key_can_transfer'] : [];
};

const transferWarnings: ReadonlySet<ConnectionWarning> = new Set(
  [true, false, null].flatMap((canTransfer) => transferWarningsOf(canTransfer)),
);

export const refreshConnectionPermissions = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly connectionId: ConnectionId;
    readonly permissions: ConnectionRecord['permissions'];
    readonly recordedAt: string;
  },
): ConnectionRecord => {
  const current = currentActiveConnection(context, input);
  const refreshed = ConnectionRecordSchema.parse({
    ...current,
    permissions: input.permissions,
    warnings: [
      ...transferWarningsOf(input.permissions.canTransfer),
      ...current.warnings.filter((warning) => !transferWarnings.has(warning)),
    ],
    updatedAt: input.recordedAt,
    version: current.version + 1,
  });
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.records} SET can_view = ?, can_trade = ?, can_transfer = ?, permissions_observed_at = ?, warnings_json = ?, updated_at = ?, version = ? WHERE connection_id = ? AND version = ?`,
    [
      flagColumn(refreshed.permissions.canView),
      flagColumn(refreshed.permissions.canTrade),
      nullableFlagColumn(refreshed.permissions.canTransfer),
      refreshed.permissions.observedAt,
      JSON.stringify(refreshed.warnings),
      refreshed.updatedAt,
      refreshed.version,
      refreshed.connectionId,
      current.version,
    ],
  );
  return refreshed;
};

export const disconnectConnection = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly connectionId: ConnectionId;
    readonly openActions: Unchanged<'connection_open_actions'>;
    readonly recordedAt: string;
  },
): ConnectionRecord => {
  input.openActions.requireIn(context);
  const current = readConnection(context, input);
  if (current === null || current.state === disconnectedState) {
    throw new TypeError(`connection ${input.connectionId} cannot be disconnected`);
  }
  return moveConnectionState(context, {
    access: input.access,
    current,
    state: disconnectedState,
    blockedReason: null,
    recordedAt: input.recordedAt,
  });
};
