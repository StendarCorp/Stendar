import { z } from 'zod';
import type {
  StoredRow,
  StoredColumns,
  TransactionContext,
  StoredRows,
} from '@stendar/control/resources';
import type { ConnectionsIdempotencyBinding } from './idempotency.js';
import { randomHex } from './identifiers.js';
import {
  CONNECTIONS_AUDIT_EVENTS,
  EnrollmentRequestSchema,
  type ConnectionId,
  type ConnectionsAuditAppend,
  type EnrollmentClaimId,
  type EnrollmentRequest,
  type EnrollmentRequestId,
} from './index.js';
import {
  CONNECTIONS_TABLES,
  parseStored,
  singleRow,
  type ConnectionsPersistenceAccess,
} from './persistence.js';

const requestColumns =
  'request_id, workspace_id, kind, connector_id, rail, label, target_connection_id, requester_kind, requester_id, state, active_claim_id, last_failure_reason, fulfilled_connection_id, created_at, expires_at, expires_at_milliseconds, updated_at, version';

const requestFromRow = (row: StoredColumns): unknown => ({
  requestId: row.request_id,
  workspaceId: row.workspace_id,
  kind: row.kind,
  connectorId: row.connector_id,
  rail: row.rail,
  label: row.label,
  targetConnectionId: row.target_connection_id,
  requesterKind: row.requester_kind,
  requesterId: row.requester_id,
  state: row.state,
  activeClaimId: row.active_claim_id,
  lastFailureReason: row.last_failure_reason,
  fulfilledConnectionId: row.fulfilled_connection_id,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  expiresAtMilliseconds: row.expires_at_milliseconds,
  updatedAt: row.updated_at,
  version: row.version,
});

const parseStoredRequest = (row: StoredRow) =>
  row.decode(
    'enrollment',
    (row): EnrollmentRequest =>
      parseStored(
        'enrollment_request',
        typeof row.request_id === 'string' ? row.request_id : 'unknown',
        EnrollmentRequestSchema,
        requestFromRow(row),
      ),
  );

export const readEnrollmentRequest = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly requestId: EnrollmentRequestId },
): EnrollmentRequest | null => {
  const row = singleRow(
    input.access.queryRows(
      context,
      `SELECT ${requestColumns} FROM ${CONNECTIONS_TABLES.enrollmentRequests} WHERE request_id = ?`,
      [input.requestId],
    ),
    'enrollment_request',
    input.requestId,
  );
  return row === null ? null : parseStoredRequest(row);
};

export type EnrollmentRequestState = EnrollmentRequest['state'];

export type EnrollmentRequestRequester = ConnectionsIdempotencyBinding['principal'];

export interface EnrollmentRequestPagePosition {
  readonly createdAt: string;
  readonly requestId: EnrollmentRequestId;
}

interface EnrollmentRequestMoveInput {
  readonly access: ConnectionsPersistenceAccess;
  readonly appendAudit: ConnectionsAuditAppend;
  readonly requestId: EnrollmentRequestId;
  readonly actor: EnrollmentRequestRequester | null;
  readonly recordedAt: string;
}

const appendRequestAudit = (
  context: TransactionContext,
  appendAudit: ConnectionsAuditAppend,
  request: EnrollmentRequest,
  eventType: string,
  actor: EnrollmentRequestRequester | null,
): void => {
  appendAudit(context, {
    id: `aud_${randomHex()}`,
    recordedAt: request.updatedAt,
    scope: request.workspaceId,
    eventType,
    actorId: actor?.id ?? null,
    evidence: {
      requestId: request.requestId,
      kind: request.kind,
      connectorId: request.connectorId,
      rail: request.rail,
      requesterKind: request.requesterKind,
      state: request.state,
      expiresAt: request.expiresAt,
    },
  });
};

export const createEnrollmentRequest = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly appendAudit: ConnectionsAuditAppend;
    readonly requestId: EnrollmentRequestId;
    readonly workspaceId: string;
    readonly kind: EnrollmentRequest['kind'];
    readonly connectorId: string;
    readonly rail: EnrollmentRequest['rail'];
    readonly label: string | null;
    readonly targetConnectionId: ConnectionId | null;
    readonly requester: EnrollmentRequestRequester;
    readonly recordedAt: string;
    readonly expiresAtMilliseconds: number;
  },
): EnrollmentRequest => {
  const request = EnrollmentRequestSchema.parse({
    requestId: input.requestId,
    workspaceId: input.workspaceId,
    kind: input.kind,
    connectorId: input.connectorId,
    rail: input.rail,
    label: input.label,
    targetConnectionId: input.targetConnectionId,
    requesterKind: input.requester.kind,
    requesterId: input.requester.id,
    state: 'pending',
    activeClaimId: null,
    lastFailureReason: null,
    fulfilledConnectionId: null,
    createdAt: input.recordedAt,
    expiresAt: new Date(input.expiresAtMilliseconds).toISOString(),
    expiresAtMilliseconds: input.expiresAtMilliseconds,
    updatedAt: input.recordedAt,
    version: 1,
  });
  input.access.execute(
    context,
    `INSERT INTO ${CONNECTIONS_TABLES.enrollmentRequests} (${requestColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      request.requestId,
      request.workspaceId,
      request.kind,
      request.connectorId,
      request.rail,
      request.label,
      request.targetConnectionId,
      request.requesterKind,
      request.requesterId,
      request.state,
      request.activeClaimId,
      request.lastFailureReason,
      request.fulfilledConnectionId,
      request.createdAt,
      request.expiresAt,
      request.expiresAtMilliseconds,
      request.updatedAt,
      request.version,
    ],
  );
  appendRequestAudit(
    context,
    input.appendAudit,
    request,
    CONNECTIONS_AUDIT_EVENTS.requestCreated,
    input.requester,
  );
  return request;
};

const moveEnrollmentRequest = (
  context: TransactionContext,
  input: EnrollmentRequestMoveInput,
  to: Exclude<EnrollmentRequestState, 'pending' | 'fulfilled'>,
  eventType: string,
): EnrollmentRequest => {
  const current = readEnrollmentRequest(context, input);
  if (current === null) throw new TypeError(`enrollment request ${input.requestId} does not exist`);
  if (current.state !== 'pending') {
    throw new TypeError(`enrollment request cannot move from ${current.state} to ${to}`);
  }
  const moved = EnrollmentRequestSchema.parse({
    ...current,
    state: to,
    updatedAt: input.recordedAt,
    version: current.version + 1,
  });
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.enrollmentRequests} SET state = ?, updated_at = ?, version = ? WHERE request_id = ? AND version = ?`,
    [moved.state, moved.updatedAt, moved.version, moved.requestId, current.version],
  );
  appendRequestAudit(context, input.appendAudit, moved, eventType, input.actor);
  return moved;
};

export const withdrawEnrollmentRequest = (
  context: TransactionContext,
  input: EnrollmentRequestMoveInput,
): EnrollmentRequest =>
  moveEnrollmentRequest(context, input, 'withdrawn', CONNECTIONS_AUDIT_EVENTS.requestWithdrawn);

export const declineEnrollmentRequest = (
  context: TransactionContext,
  input: EnrollmentRequestMoveInput,
): EnrollmentRequest =>
  moveEnrollmentRequest(context, input, 'declined', CONNECTIONS_AUDIT_EVENTS.requestDeclined);

export const expireEnrollmentRequest = (
  context: TransactionContext,
  input: EnrollmentRequestMoveInput,
): EnrollmentRequest =>
  moveEnrollmentRequest(context, input, 'expired', CONNECTIONS_AUDIT_EVENTS.requestExpired);

interface ActiveClaimInput {
  readonly access: ConnectionsPersistenceAccess;
  readonly requestId: EnrollmentRequestId;
  readonly claimId: EnrollmentClaimId;
}

const replaceActiveClaim = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly requestId: EnrollmentRequestId;
    readonly from: EnrollmentClaimId | null;
    readonly to: EnrollmentClaimId | null;
  },
): EnrollmentRequest => {
  const current = readEnrollmentRequest(context, input);
  if (current === null) throw new TypeError(`enrollment request ${input.requestId} does not exist`);
  if (current.state !== 'pending' || current.activeClaimId !== input.from) {
    throw new TypeError(
      `enrollment request ${input.requestId} cannot replace claim ${String(input.from)} with ${String(input.to)}`,
    );
  }
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.enrollmentRequests} SET active_claim_id = ? WHERE request_id = ? AND version = ?`,
    [input.to, current.requestId, current.version],
  );
  return EnrollmentRequestSchema.parse({ ...current, activeClaimId: input.to });
};

export const attachEnrollmentClaim = (
  context: TransactionContext,
  input: ActiveClaimInput,
): EnrollmentRequest =>
  replaceActiveClaim(context, {
    access: input.access,
    requestId: input.requestId,
    from: null,
    to: input.claimId,
  });

export const detachEnrollmentClaim = (
  context: TransactionContext,
  input: ActiveClaimInput,
): EnrollmentRequest =>
  replaceActiveClaim(context, {
    access: input.access,
    requestId: input.requestId,
    from: input.claimId,
    to: null,
  });

export const listEnrollmentRequests = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly workspaceId: string;
    readonly requester: EnrollmentRequestRequester | null;
    readonly states: readonly [EnrollmentRequestState, ...EnrollmentRequestState[]];
    readonly cursor: EnrollmentRequestPagePosition | null;
    readonly limit: number;
  },
): {
  readonly items: readonly EnrollmentRequest[];
  readonly nextCursor: EnrollmentRequestPagePosition | null;
} => {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
    throw new TypeError('an enrollment request page limit is a positive integer');
  }
  const conditions = ['workspace_id = ?', `state IN (${input.states.map(() => '?').join(', ')})`];
  const parameters: unknown[] = [input.workspaceId, ...input.states];
  if (input.requester !== null) {
    conditions.push('requester_kind = ?', 'requester_id = ?');
    parameters.push(input.requester.kind, input.requester.id);
  }
  if (input.cursor !== null) {
    conditions.push('(created_at > ? OR (created_at = ? AND request_id > ?))');
    parameters.push(input.cursor.createdAt, input.cursor.createdAt, input.cursor.requestId);
  }
  const rows = input.access.queryRows(
    context,
    `SELECT ${requestColumns} FROM ${CONNECTIONS_TABLES.enrollmentRequests} WHERE ${conditions.join(' AND ')} ORDER BY created_at, request_id LIMIT ?`,
    [...parameters, input.limit + 1],
  );
  const items = rows.upTo(input.limit).map((row) => parseStoredRequest(row));
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > input.limit && last !== undefined
        ? { createdAt: last.createdAt, requestId: last.requestId }
        : null,
  };
};

const pendingState = 'pending' satisfies EnrollmentRequestState;

const pendingCountSchema = z.object({ pending: z.number().int().nonnegative() });

const pendingCountOf = (row: unknown): number => pendingCountSchema.parse(row).pending;

const pendingCountOfRow = (row: StoredRow) =>
  row.decode('count', (columns) => pendingCountOf(columns));

const pendingCountIn = ({ first }: StoredRows): number =>
  first === undefined ? pendingCountOf(first) : pendingCountOfRow(first);

export const countPendingEnrollmentRequests = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly requester: EnrollmentRequestRequester;
    readonly nowMilliseconds: number;
  },
): number =>
  pendingCountIn(
    input.access.queryRows(
      context,
      `SELECT COUNT(*) AS pending FROM ${CONNECTIONS_TABLES.enrollmentRequests} WHERE requester_kind = ? AND requester_id = ? AND state = ? AND expires_at_milliseconds > ?`,
      [input.requester.kind, input.requester.id, pendingState, input.nowMilliseconds],
    ),
  );

export const countWaitingEnrollmentRequests = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly workspaceId: string;
    readonly nowMilliseconds: number | null;
  },
): number =>
  pendingCountIn(
    input.nowMilliseconds === null
      ? input.access.queryRows(
          context,
          `SELECT COUNT(*) AS pending FROM ${CONNECTIONS_TABLES.enrollmentRequests} WHERE workspace_id = ? AND state = ?`,
          [input.workspaceId, pendingState],
        )
      : input.access.queryRows(
          context,
          `SELECT COUNT(*) AS pending FROM ${CONNECTIONS_TABLES.enrollmentRequests} WHERE workspace_id = ? AND state = ? AND expires_at_milliseconds > ?`,
          [input.workspaceId, pendingState, input.nowMilliseconds],
        ),
  );

export const listOverduePendingEnrollmentRequests = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly requester: EnrollmentRequestRequester | null;
    readonly nowMilliseconds: number;
  },
): readonly EnrollmentRequest[] => {
  const requesterCondition =
    input.requester === null ? '' : ' AND requester_kind = ? AND requester_id = ?';
  const requesterParameters =
    input.requester === null ? [] : [input.requester.kind, input.requester.id];
  return input.access
    .queryRows(
      context,
      `SELECT ${requestColumns} FROM ${CONNECTIONS_TABLES.enrollmentRequests} WHERE state = ? AND expires_at_milliseconds <= ?${requesterCondition} ORDER BY expires_at_milliseconds, request_id`,
      [pendingState, input.nowMilliseconds, ...requesterParameters],
    )
    .map((row) => parseStoredRequest(row));
};

interface PendingRequestChangeInput {
  readonly access: ConnectionsPersistenceAccess;
  readonly requestId: EnrollmentRequestId;
  readonly recordedAt: string;
}

const requirePendingRequest = (
  context: TransactionContext,
  input: PendingRequestChangeInput,
): EnrollmentRequest => {
  const current = readEnrollmentRequest(context, input);
  if (current === null) throw new TypeError(`enrollment request ${input.requestId} does not exist`);
  if (current.state !== 'pending') {
    throw new TypeError(`enrollment request ${input.requestId} is ${current.state}, not pending`);
  }
  return current;
};

export const markEnrollmentRequestFulfilled = (
  context: TransactionContext,
  input: PendingRequestChangeInput & { readonly connectionId: ConnectionId },
): EnrollmentRequest => {
  const current = requirePendingRequest(context, input);
  if (current.activeClaimId !== null) {
    throw new TypeError(`enrollment request ${input.requestId} still has an active claim`);
  }
  const fulfilled = EnrollmentRequestSchema.parse({
    ...current,
    state: 'fulfilled',
    fulfilledConnectionId: input.connectionId,
    updatedAt: input.recordedAt,
    version: current.version + 1,
  });
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.enrollmentRequests} SET state = ?, fulfilled_connection_id = ?, updated_at = ?, version = ? WHERE request_id = ? AND version = ?`,
    [
      fulfilled.state,
      fulfilled.fulfilledConnectionId,
      fulfilled.updatedAt,
      fulfilled.version,
      fulfilled.requestId,
      current.version,
    ],
  );
  return fulfilled;
};

export const recordEnrollmentFailure = (
  context: TransactionContext,
  input: PendingRequestChangeInput & {
    readonly reason: NonNullable<EnrollmentRequest['lastFailureReason']>;
  },
): EnrollmentRequest => {
  const current = requirePendingRequest(context, input);
  const failed = EnrollmentRequestSchema.parse({
    ...current,
    lastFailureReason: input.reason,
    updatedAt: input.recordedAt,
    version: current.version + 1,
  });
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.enrollmentRequests} SET last_failure_reason = ?, updated_at = ?, version = ? WHERE request_id = ? AND version = ?`,
    [failed.lastFailureReason, failed.updatedAt, failed.version, failed.requestId, current.version],
  );
  return failed;
};
