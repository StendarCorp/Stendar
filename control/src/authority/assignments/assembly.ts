import { RefusedValueError } from '../../contracts/index.js';
import { humanId, type HumanId } from '../../identity/index.js';
import {
  type StoredRow,
  type StoredColumns,
  type TransactionContext,
} from '../../resources/index.js';
import type { AuthorityPersistenceAccess } from '../assembly.js';
import type { RouteFallback } from '../index.js';
import { CONTROL_CHANGE_V2_TABLES } from '../control-changes/tables.js';

export const CONTROL_CHANGE_ASSIGNMENT_FACT_ID = 'authority.assignments' as const;

export interface ControlChangeAssignmentRow {
  readonly requestId: string;
  readonly assignmentVersion: 1;
  readonly requestVersion: number;
  readonly revisionDigest: string;
  readonly decisionEpoch: number;
  readonly selectorKey: string;
  readonly routeRevision: number;
  readonly assignedHumanId: HumanId;
  readonly humanAuthorityEpoch: number;
  readonly fallback: RouteFallback;
  readonly runtimeInstanceId: string;
  readonly cause: 'initial_resolution' | 'retry_routing';
  readonly assignedAt: string;
  readonly status: 'active' | 'invalidated';
}

export const controlChangeAssignmentExists = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  requestId: string,
): boolean =>
  access.queryRows(
    context,
    `SELECT request_id FROM ${CONTROL_CHANGE_V2_TABLES.assignments} WHERE request_id = ?`,
    [requestId],
  ).length === 1;

export const insertControlChangeAssignment = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  assignment: ControlChangeAssignmentRow,
): void => {
  access.execute(
    context,
    `INSERT INTO ${CONTROL_CHANGE_V2_TABLES.assignments} (request_id, assignment_version, request_version, revision_digest, decision_epoch, selector_key, route_revision, assigned_human_id, human_authority_epoch, fallback_human_id, fallback_delay_ms, runtime_instance_id, cause, assigned_at, status) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      assignment.requestId,
      assignment.requestVersion,
      assignment.revisionDigest,
      assignment.decisionEpoch,
      assignment.selectorKey,
      assignment.routeRevision,
      assignment.assignedHumanId,
      assignment.humanAuthorityEpoch,
      assignment.fallback.kind === 'human' ? assignment.fallback.humanId : null,
      assignment.fallback.kind === 'human' ? assignment.fallback.delayMilliseconds : null,
      assignment.runtimeInstanceId,
      assignment.cause,
      assignment.assignedAt,
      assignment.status,
    ],
  );
};

export const invalidateControlChangeAssignment = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  requestId: string,
): void => {
  access.execute(
    context,
    `UPDATE ${CONTROL_CHANGE_V2_TABLES.assignments} SET status = 'invalidated' WHERE request_id = ? AND status = 'active'`,
    [requestId],
  );
};

const parseFallback = (row: StoredColumns): RouteFallback => {
  if (row.fallback_human_id === null && row.fallback_delay_ms === null) return { kind: 'none' };
  if (
    typeof row.fallback_human_id !== 'string' ||
    !Number.isSafeInteger(row.fallback_delay_ms) ||
    Number(row.fallback_delay_ms) < 1
  ) {
    throw new RefusedValueError('invalid control-change assignment fallback');
  }
  return {
    kind: 'human',
    humanId: humanId(row.fallback_human_id),
    delayMilliseconds: Number(row.fallback_delay_ms),
  };
};

const assignmentFromRow = (row: StoredRow) =>
  row.decode('change request', (row): ControlChangeAssignmentRow => {
    if (
      typeof row.request_id !== 'string' ||
      row.assignment_version !== 1 ||
      !Number.isSafeInteger(row.request_version) ||
      typeof row.revision_digest !== 'string' ||
      !Number.isSafeInteger(row.decision_epoch) ||
      typeof row.selector_key !== 'string' ||
      !Number.isSafeInteger(row.route_revision) ||
      typeof row.assigned_human_id !== 'string' ||
      !Number.isSafeInteger(row.human_authority_epoch) ||
      typeof row.runtime_instance_id !== 'string' ||
      (row.cause !== 'initial_resolution' && row.cause !== 'retry_routing') ||
      typeof row.assigned_at !== 'string' ||
      (row.status !== 'active' && row.status !== 'invalidated')
    ) {
      throw new RefusedValueError('invalid control-change assignment');
    }
    return {
      requestId: row.request_id,
      assignmentVersion: 1,
      requestVersion: Number(row.request_version),
      revisionDigest: row.revision_digest,
      decisionEpoch: Number(row.decision_epoch),
      selectorKey: row.selector_key,
      routeRevision: Number(row.route_revision),
      assignedHumanId: humanId(row.assigned_human_id),
      humanAuthorityEpoch: Number(row.human_authority_epoch),
      fallback: parseFallback(row),
      runtimeInstanceId: row.runtime_instance_id,
      cause: row.cause,
      assignedAt: row.assigned_at,
      status: row.status,
    };
  });

export const readControlChangeAssignment = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  requestId: string,
): ControlChangeAssignmentRow | null => {
  const row = access.queryRows(
    context,
    `SELECT request_id, assignment_version, request_version, revision_digest, decision_epoch, selector_key, route_revision, assigned_human_id, human_authority_epoch, fallback_human_id, fallback_delay_ms, runtime_instance_id, cause, assigned_at, status FROM ${CONTROL_CHANGE_V2_TABLES.assignments} WHERE request_id = ?`,
    [requestId],
  ).first;
  return row === undefined ? null : assignmentFromRow(row);
};
