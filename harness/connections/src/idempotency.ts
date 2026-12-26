import type { z } from 'zod';
import {
  storedRecord,
  type StoredColumns,
  type TransactionContext,
} from '@stendar/control/resources';
import { ConnectionsIdempotencyBindingSchema, type ConnectionsIdempotencyTarget } from './index.js';
import {
  CONNECTIONS_TABLES,
  parseStored,
  singleRow,
  type ConnectionsPersistenceAccess,
} from './persistence.js';

export type ConnectionsIdempotencyBinding = z.infer<typeof ConnectionsIdempotencyBindingSchema>;

export type ConnectionsIdempotencyClassification =
  | { readonly kind: 'new' }
  | { readonly kind: 'replay'; readonly target: ConnectionsIdempotencyTarget }
  | { readonly kind: 'conflict' };

const bindingColumns =
  'principal_kind, principal_id, workspace_id, operation_id, operation_contract_digest, idempotency_key, intent_digest, target_kind, target_id, caller_request_id, created_at';

const bindingFromRow = (row: StoredColumns): unknown => ({
  principal: { kind: row.principal_kind, id: row.principal_id },
  workspaceId: row.workspace_id,
  operationId: row.operation_id,
  operationContractDigest: row.operation_contract_digest,
  idempotencyKey: row.idempotency_key,
  intentDigest: row.intent_digest,
  target: { kind: row.target_kind, id: row.target_id },
  callerRequestId: row.caller_request_id,
  createdAt: row.created_at,
});

const bindingOfRow = (id: string) =>
  storedRecord(
    'repeated request',
    (row): ConnectionsIdempotencyBinding =>
      parseStored(
        'idempotency_binding',
        id,
        ConnectionsIdempotencyBindingSchema,
        bindingFromRow(row),
      ),
  );

export const lookupConnectionsIdempotencyBinding = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly principal: ConnectionsIdempotencyBinding['principal'];
    readonly workspaceId: string;
    readonly operationId: string;
    readonly idempotencyKey: string;
  },
): ConnectionsIdempotencyBinding | null => {
  const row = singleRow(
    input.access.queryRows(
      context,
      `SELECT ${bindingColumns} FROM ${CONNECTIONS_TABLES.idempotencyBindings} WHERE principal_kind = ? AND principal_id = ? AND workspace_id = ? AND operation_id = ? AND idempotency_key = ?`,
      [
        input.principal.kind,
        input.principal.id,
        input.workspaceId,
        input.operationId,
        input.idempotencyKey,
      ],
    ),
    'idempotency_binding',
    input.idempotencyKey,
  );
  return row === null ? null : bindingOfRow(input.idempotencyKey)(row);
};

export const classifyConnectionsIdempotency = (
  binding: ConnectionsIdempotencyBinding | null,
  expected: Pick<ConnectionsIdempotencyBinding, 'operationContractDigest' | 'intentDigest'>,
): ConnectionsIdempotencyClassification => {
  if (binding === null) return { kind: 'new' };
  if (
    binding.operationContractDigest !== expected.operationContractDigest ||
    binding.intentDigest !== expected.intentDigest
  ) {
    return { kind: 'conflict' };
  }
  return { kind: 'replay', target: binding.target };
};

export const insertConnectionsIdempotencyBinding = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly binding: ConnectionsIdempotencyBinding;
  },
): void => {
  const binding = input.binding;
  input.access.execute(
    context,
    `INSERT INTO ${CONNECTIONS_TABLES.idempotencyBindings} (${bindingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      binding.principal.kind,
      binding.principal.id,
      binding.workspaceId,
      binding.operationId,
      binding.operationContractDigest,
      binding.idempotencyKey,
      binding.intentDigest,
      binding.target.kind,
      binding.target.id,
      binding.callerRequestId,
      binding.createdAt,
    ],
  );
};
