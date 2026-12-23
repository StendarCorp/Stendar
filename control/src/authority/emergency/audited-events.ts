import {
  AUDIT_EMERGENCY_INDEX,
  readableEvidence,
  type AuditPersistenceAccess,
} from '../../audit/assembly.js';
import { AUDIT_EMERGENCY_EVENT_TYPES } from '../../audit/index.js';
import { canonicalJsonSha256 } from '../../contracts/index.js';
import { sqlList } from '../../contracts/persistence-checks.js';
import type { TransactionContext } from '../../resources/index.js';
import type { EmergencyPrincipal } from './index.js';

const emergencyEventTypes = sqlList(Object.values(AUDIT_EMERGENCY_EVENT_TYPES));
const emergencyScope = readableEvidence('scopeKey');

type AuditedEmergencyEventKind = keyof typeof AUDIT_EMERGENCY_EVENT_TYPES;

export interface AuditedEmergencyEvent {
  readonly event: AuditedEmergencyEventKind;
  readonly restrictionId: string;
  readonly ordinal: number;
}

const auditedEmergencyEvents = `FROM stendar_audit_records INDEXED BY ${AUDIT_EMERGENCY_INDEX} WHERE event_type IN (${emergencyEventTypes})`;

const withinChain =
  'ordinal < coalesce((SELECT next_ordinal FROM stendar_audit_chain_state WHERE singleton = 1), 1)';

export const latestAuditedEmergencyEvent = (
  context: TransactionContext,
  input: {
    readonly access: AuditPersistenceAccess;
    readonly scopeKey: string;
    readonly event: AuditedEmergencyEventKind;
  },
): AuditedEmergencyEvent | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ordinal, ${readableEvidence('restrictionId')} AS restriction_id ${auditedEmergencyEvents} AND ${emergencyScope} = ? AND event_type = ? AND ${withinChain} ORDER BY ordinal DESC LIMIT 1`,
    [input.scopeKey, AUDIT_EMERGENCY_EVENT_TYPES[input.event]],
  )[0];
  if (row === undefined) return null;
  return {
    event: input.event,
    restrictionId: String(row.restriction_id),
    ordinal: Number(row.ordinal),
  };
};

export const isEmergencyStopAuditedAfter = (
  context: TransactionContext,
  input: {
    readonly access: AuditPersistenceAccess;
    readonly scopeKey: string;
    readonly restrictionId: string;
    readonly ordinal: number;
  },
): boolean =>
  input.access.queryRows(
    context,
    `SELECT 1 AS found ${auditedEmergencyEvents} AND ${emergencyScope} = ? AND event_type = ? AND ordinal > ? AND ${withinChain} AND ${readableEvidence('restrictionId')} = ? ORDER BY ordinal DESC LIMIT 1`,
    [input.scopeKey, AUDIT_EMERGENCY_EVENT_TYPES.stopped, input.ordinal, input.restrictionId],
  ).length > 0;

export const listAuditedEmergencyScopeKeys = (
  context: TransactionContext,
  input: { readonly access: AuditPersistenceAccess },
): readonly string[] =>
  input.access
    .queryRows(context, `SELECT DISTINCT ${emergencyScope} AS scope_key ${auditedEmergencyEvents}`)
    .flatMap(({ scope_key }) => (typeof scope_key === 'string' ? [scope_key] : []));

export interface EmergencyStopRequestKey {
  readonly principal: EmergencyPrincipal;
  readonly workspaceId: string;
  readonly idempotencyKey: string;
}

export interface AuditedStopRequest {
  readonly restrictionId: string | null;
  readonly scopeKey: string | null;
}

export const stopRequestRecordId = ({
  principal: { principalKind, principalId },
  workspaceId,
  idempotencyKey,
}: EmergencyStopRequestKey): string =>
  `authority-emergency-stop-${canonicalJsonSha256({ principalKind, principalId, workspaceId, idempotencyKey })}`;

export const isAuditRecordIdTaken = (
  context: TransactionContext,
  input: { readonly access: AuditPersistenceAccess; readonly id: string },
): boolean =>
  input.access.queryRows(context, 'SELECT 1 AS found FROM stendar_audit_records WHERE id = ?', [
    input.id,
  ]).length > 0;

export const readAuditedStopRequest = (
  context: TransactionContext,
  input: { readonly access: AuditPersistenceAccess; readonly request: EmergencyStopRequestKey },
): AuditedStopRequest | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${readableEvidence('restrictionId')} AS restriction_id, ${emergencyScope} AS scope_key FROM stendar_audit_records WHERE id = ? AND event_type = ?`,
    [stopRequestRecordId(input.request), AUDIT_EMERGENCY_EVENT_TYPES.stopped],
  )[0];
  if (row === undefined) return null;
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return { restrictionId: text(row.restriction_id), scopeKey: text(row.scope_key) };
};
