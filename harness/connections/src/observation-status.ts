import { damaged, type TransactionContext, type StoredRow } from '@stendar/control/resources';
import {
  ConnectionIdSchema,
  ObservationStatusSchema,
  type ConnectionId,
  type ConnectionRecord,
  type ObservationStatus,
} from './index.js';
import {
  CONNECTIONS_TABLES,
  parseStored,
  singleRow,
  type ConnectionsPersistenceAccess,
} from './persistence.js';

const statusColumns =
  'connection_id, health, last_attempt_at, last_success_at, last_failure_at, last_failure_reason, consecutive_failures, next_run_at_milliseconds, refresh_requested_at_milliseconds, updated_at';

const statusFromRow = (row: StoredRow) =>
  row.decode(
    'connection',
    (row): ObservationStatus =>
      parseStored('observation_status', row.connection_id, ObservationStatusSchema, {
        connectionId: row.connection_id,
        health: row.health,
        lastAttemptAt: row.last_attempt_at,
        lastSuccessAt: row.last_success_at,
        lastFailureAt: row.last_failure_at,
        lastFailureReason: row.last_failure_reason,
        consecutiveFailures: row.consecutive_failures,
        nextRunAtMilliseconds: row.next_run_at_milliseconds,
        refreshRequestedAtMilliseconds: row.refresh_requested_at_milliseconds,
        updatedAt: row.updated_at,
      }),
  );

export const readObservationStatus = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly connectionId: ConnectionId },
): ObservationStatus | null => {
  const row = singleRow(
    context,
    input.access.queryRows(
      context,
      `SELECT ${statusColumns} FROM ${CONNECTIONS_TABLES.observationStatus} WHERE connection_id = ?`,
      [input.connectionId],
    ),
    'observation_status',
    input.connectionId,
  );
  return row === null ? null : statusFromRow(row);
};

const missingStatus = (context: TransactionContext, connectionId: ConnectionId): TypeError =>
  damaged(
    context,
    'connection',
    new TypeError(`connection ${connectionId} has no observation status`),
  );

interface ObservationStatusChangeInput {
  readonly access: ConnectionsPersistenceAccess;
  readonly connectionId: ConnectionId;
  readonly nowMilliseconds: number;
  readonly recordedAt: string;
}

export const initializeObservationStatus = (
  context: TransactionContext,
  input: ObservationStatusChangeInput,
): ObservationStatus => {
  const status = ObservationStatusSchema.parse({
    connectionId: input.connectionId,
    health: 'unobserved',
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureReason: null,
    consecutiveFailures: 0,
    nextRunAtMilliseconds: null,
    refreshRequestedAtMilliseconds: input.nowMilliseconds,
    updatedAt: input.recordedAt,
  });
  input.access.execute(
    context,
    `INSERT INTO ${CONNECTIONS_TABLES.observationStatus} (${statusColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      status.connectionId,
      status.health,
      status.lastAttemptAt,
      status.lastSuccessAt,
      status.lastFailureAt,
      status.lastFailureReason,
      status.consecutiveFailures,
      status.nextRunAtMilliseconds,
      status.refreshRequestedAtMilliseconds,
      status.updatedAt,
    ],
  );
  return status;
};

export const requestObservationRefresh = (
  context: TransactionContext,
  input: ObservationStatusChangeInput,
): ObservationStatus => {
  const current = readObservationStatus(context, input);
  if (current === null) {
    throw missingStatus(context, input.connectionId);
  }
  if (current.refreshRequestedAtMilliseconds !== null) return current;
  const requested = ObservationStatusSchema.parse({
    ...current,
    refreshRequestedAtMilliseconds: input.nowMilliseconds,
    updatedAt: input.recordedAt,
  });
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.observationStatus} SET refresh_requested_at_milliseconds = ?, updated_at = ? WHERE connection_id = ? AND refresh_requested_at_milliseconds IS NULL`,
    [requested.refreshRequestedAtMilliseconds, requested.updatedAt, requested.connectionId],
  );
  return requested;
};

export const recordObservationStatus = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly status: ObservationStatus },
): ObservationStatus => {
  const status = ObservationStatusSchema.parse(input.status);
  if (readObservationStatus(context, { ...input, connectionId: status.connectionId }) === null) {
    throw missingStatus(context, status.connectionId);
  }
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.observationStatus} SET health = ?, last_attempt_at = ?, last_success_at = ?, last_failure_at = ?, last_failure_reason = ?, consecutive_failures = ?, next_run_at_milliseconds = ?, refresh_requested_at_milliseconds = ?, updated_at = ? WHERE connection_id = ?`,
    [
      status.health,
      status.lastAttemptAt,
      status.lastSuccessAt,
      status.lastFailureAt,
      status.lastFailureReason,
      status.consecutiveFailures,
      status.nextRunAtMilliseconds,
      status.refreshRequestedAtMilliseconds,
      status.updatedAt,
      status.connectionId,
    ],
  );
  return status;
};

const activeState = 'active' satisfies ConnectionRecord['state'];
const clockUncertainReason = 'clock_uncertain' satisfies ObservationStatus['lastFailureReason'];

const connectionIdFromRow = (row: StoredRow) =>
  row.decode('connection', (row): ConnectionId => ConnectionIdSchema.parse(row.connection_id));

export const listDueObservations = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly nowMilliseconds: number },
): readonly ConnectionId[] =>
  input.access
    .queryRows(
      context,
      `SELECT status.connection_id FROM ${CONNECTIONS_TABLES.observationStatus} AS status JOIN ${CONNECTIONS_TABLES.records} AS connection ON connection.connection_id = status.connection_id WHERE connection.state = ? AND ((status.refresh_requested_at_milliseconds IS NOT NULL AND NOT (status.last_failure_reason IS ? AND status.last_failure_at IS status.last_attempt_at)) OR status.next_run_at_milliseconds <= ?) ORDER BY status.connection_id`,
      [activeState, clockUncertainReason, input.nowMilliseconds],
    )
    .map((row) => connectionIdFromRow(row));
