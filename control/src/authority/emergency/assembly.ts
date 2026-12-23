import { randomBytes } from 'node:crypto';
import { Data } from 'effect';
import { z } from 'zod';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseJsonAnySpelling,
} from '../../contracts/index.js';
import { generatedIdCheck, safeTokenCheck, sqlList } from '../../contracts/persistence-checks.js';
import type { AuditPersistenceAccess } from '../../audit/assembly.js';
import { AUDIT_EMERGENCY_EVENT_TYPES } from '../../audit/index.js';
import { DEFAULT_WORKSPACE_ID, humanId, type HumanId } from '../../identity/index.js';
import type { TransactionContext } from '../../resources/index.js';
import type { ControlChangeProposalV2, ControlChangeRequest } from '../control-changes/index.js';
import { ControlChangeAcceptanceRejected } from '../decisions/assembly.js';
import { readPairedPhoneChannel } from '../messaging/assembly.js';
import { MessagingChannelIdSchema, type MessagingChannelId } from '../messaging/index.js';
import {
  isEmergencyStopAuditedAfter,
  latestAuditedEmergencyEvent,
  listAuditedEmergencyScopeKeys,
  readAuditedStopRequest,
  type AuditedEmergencyEvent,
  type AuditedStopRequest,
  type EmergencyStopRequestKey,
} from './audited-events.js';
import {
  EMERGENCY_CAPABILITIES,
  EMERGENCY_SELF_PRINCIPAL_KINDS,
  EmergencyScopeSchema,
  derivedSelfStopAllowed,
  emergencyGrantId,
  emergencyRestrictionId,
  emergencyScopeKey,
  grantCovers,
  scopesOver,
  type EmergencyActionSubject,
  type EmergencyCapability,
  type EmergencyGrantId,
  type EmergencyNewStopReason,
  type EmergencyPrincipal,
  type EmergencyRestrictionId,
  type EmergencyScope,
  type EmergencySelfScope,
} from './index.js';

export const EMERGENCY_FACT_IDS = {
  restrictions: 'authority.emergency-restrictions',
  grants: 'authority.emergency-grants',
} as const;

export const EMERGENCY_RESUME_EVENT_TYPE = AUDIT_EMERGENCY_EVENT_TYPES.resumed;

export const EMERGENCY_SELF_STOP_CONFIGURE_EVENT_TYPE =
  'authority.emergency.self-stop.configure' as const;

export const EMERGENCY_GRANT_EVENT_TYPE = 'authority.emergency.grant' as const;

export const EMERGENCY_GRANT_REVOKE_EVENT_TYPE = 'authority.emergency.grant.revoke' as const;

type EmergencyFactId = (typeof EMERGENCY_FACT_IDS)[keyof typeof EMERGENCY_FACT_IDS];

export interface EmergencyPersistenceDefinition {
  readonly factId: EmergencyFactId;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface EmergencyPersistenceAccess extends AuditPersistenceAccess {}

const restrictionsTable = 'stendar_authority_emergency_restrictions';
const grantsTable = 'stendar_authority_emergency_grants';
const selfStopSettingsTable = 'stendar_authority_self_stop_settings';

const EMERGENCY_EVENTS = ['stop', 'resume'] as const;
const AUTHORITY_SOURCES = ['derived_self_stop', 'emergency_grant', 'paired_phone'] as const;
const GRANT_STATUSES = ['active', 'revoked'] as const;
const SCOPE_KINDS = EmergencyScopeSchema.options.map((option) => option.shape.kind.value);
const PRINCIPAL_KINDS = ['human', ...EMERGENCY_SELF_PRINCIPAL_KINDS] as const;

const positiveIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;

const digestCheck = (column: string): string =>
  `(length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

const timestampCheck = (column: string): string => `(length(${column}) > 0)`;

const scopeColumns = [
  `scope_kind TEXT NOT NULL CHECK (scope_kind IN (${sqlList(SCOPE_KINDS)}))`,
  'scope_key TEXT NOT NULL CHECK (length(scope_key) > 0)',
  "scope_json TEXT NOT NULL CHECK (json_valid(scope_json) AND json_extract(scope_json, '$.kind') IS scope_kind)",
];

const createTable = (tableName: string, columns: readonly string[]): string =>
  `CREATE TABLE IF NOT EXISTS ${tableName} (${columns.join(', ')})`;

const resumeIndex = 'stendar_authority_emergency_restrictions_resume';

export const EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS: readonly EmergencyPersistenceDefinition[] =
  [
    {
      factId: EMERGENCY_FACT_IDS.restrictions,
      tableName: resumeIndex,
      createStatement: `CREATE INDEX IF NOT EXISTS ${resumeIndex} ON ${restrictionsTable} (scope_key, sequence) WHERE event = 'resume'`,
    },
  ];

export const EMERGENCY_PERSISTENCE_DEFINITIONS: readonly EmergencyPersistenceDefinition[] = [
  {
    factId: EMERGENCY_FACT_IDS.restrictions,
    tableName: restrictionsTable,
    createStatement: createTable(restrictionsTable, [
      `id TEXT PRIMARY KEY CHECK ${generatedIdCheck('id', 'emr')}`,
      `sequence INTEGER NOT NULL UNIQUE CHECK ${positiveIntegerCheck('sequence')}`,
      `event TEXT NOT NULL CHECK (event IN (${sqlList(EMERGENCY_EVENTS)}))`,
      ...scopeColumns,
      `actor_kind TEXT NOT NULL CHECK (actor_kind IN (${sqlList(PRINCIPAL_KINDS)}))`,
      `actor_id TEXT NOT NULL CHECK ${safeTokenCheck('actor_id')}`,
      `authority_source TEXT NOT NULL CHECK (authority_source IN (${sqlList(AUTHORITY_SOURCES)}))`,
      `emergency_grant_id TEXT REFERENCES ${grantsTable} (id) CHECK (emergency_grant_id IS NULL OR ${generatedIdCheck('emergency_grant_id', 'emg')})`,
      `messaging_channel_id TEXT CHECK (messaging_channel_id IS NULL OR ${generatedIdCheck('messaging_channel_id', 'mch')})`,
      `principal_kind TEXT NOT NULL CHECK (principal_kind IN (${sqlList(PRINCIPAL_KINDS)}))`,
      `principal_id TEXT NOT NULL CHECK ${safeTokenCheck('principal_id')}`,
      `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
      `operation_contract_digest TEXT NOT NULL CHECK ${digestCheck('operation_contract_digest')}`,
      `idempotency_key TEXT NOT NULL CHECK ${safeTokenCheck('idempotency_key')}`,
      `intent_digest TEXT NOT NULL CHECK ${digestCheck('intent_digest')}`,
      `caller_request_id TEXT NOT NULL CHECK ${safeTokenCheck('caller_request_id')}`,
      `recorded_at TEXT NOT NULL CHECK ${timestampCheck('recorded_at')}`,
      'CHECK (principal_kind = actor_kind AND principal_id = actor_id)',
      "CHECK ((authority_source = 'derived_self_stop' AND emergency_grant_id IS NULL AND messaging_channel_id IS NULL AND event = 'stop' AND actor_kind <> 'human' AND scope_kind = 'self' AND scope_key = 'self:' || actor_kind || ':' || actor_id) OR (authority_source = 'emergency_grant' AND emergency_grant_id IS NOT NULL AND messaging_channel_id IS NULL AND actor_kind = 'human') OR (authority_source = 'paired_phone' AND emergency_grant_id IS NULL AND messaging_channel_id IS NOT NULL AND event = 'stop' AND actor_kind = 'human' AND scope_kind = 'global'))",
      'UNIQUE (principal_kind, principal_id, workspace_id, event, idempotency_key)',
    ]),
  },
  {
    factId: EMERGENCY_FACT_IDS.restrictions,
    tableName: 'stendar_authority_emergency_restrictions_scope',
    createStatement: `CREATE INDEX IF NOT EXISTS stendar_authority_emergency_restrictions_scope ON ${restrictionsTable} (scope_key, sequence)`,
  },
  {
    factId: EMERGENCY_FACT_IDS.grants,
    tableName: grantsTable,
    createStatement: createTable(grantsTable, [
      `id TEXT PRIMARY KEY CHECK ${generatedIdCheck('id', 'emg')}`,
      `holder_human_id TEXT NOT NULL CHECK ${safeTokenCheck('holder_human_id')}`,
      `capability TEXT NOT NULL CHECK (capability IN (${sqlList(EMERGENCY_CAPABILITIES)}))`,
      ...scopeColumns,
      `accepted_request_id TEXT NOT NULL UNIQUE CHECK ${generatedIdCheck('accepted_request_id', 'ccr')}`,
      `status TEXT NOT NULL CHECK (status IN (${sqlList(GRANT_STATUSES)}))`,
      `recorded_at TEXT NOT NULL CHECK ${timestampCheck('recorded_at')}`,
    ]),
  },
  {
    factId: EMERGENCY_FACT_IDS.grants,
    tableName: 'stendar_authority_emergency_grants_holder',
    createStatement: `CREATE INDEX IF NOT EXISTS stendar_authority_emergency_grants_holder ON ${grantsTable} (holder_human_id, capability, status)`,
  },
  {
    factId: EMERGENCY_FACT_IDS.grants,
    tableName: selfStopSettingsTable,
    createStatement: createTable(selfStopSettingsTable, [
      `principal_kind TEXT NOT NULL CHECK (principal_kind IN (${sqlList(EMERGENCY_SELF_PRINCIPAL_KINDS)}))`,
      `principal_id TEXT NOT NULL CHECK ${safeTokenCheck('principal_id')}`,
      'enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))',
      `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
      `set_by_human_id TEXT NOT NULL CHECK ${safeTokenCheck('set_by_human_id')}`,
      `recorded_at TEXT NOT NULL CHECK ${timestampCheck('recorded_at')}`,
      'PRIMARY KEY (principal_kind, principal_id)',
    ]),
  },
];

export type EmergencyEventAuthority =
  | { readonly kind: 'derived_self_stop' }
  | { readonly kind: 'emergency_grant'; readonly grantId: EmergencyGrantId }
  | { readonly kind: 'paired_phone'; readonly messagingChannelId: MessagingChannelId };

export type StopAuthority = EmergencyEventAuthority | { readonly kind: 'none' };

export interface EmergencyIdempotency {
  readonly workspaceId: string;
  readonly operationContractDigest: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
}

export interface EmergencyEvent {
  readonly id: EmergencyRestrictionId;
  readonly sequence: number;
  readonly event: (typeof EMERGENCY_EVENTS)[number];
  readonly scope: EmergencyScope;
  readonly scopeKey: string;
  readonly actor: EmergencyPrincipal;
  readonly authority: EmergencyEventAuthority;
  readonly idempotency: EmergencyIdempotency & { readonly intentDigest: string };
  readonly recordedAt: string;
}

export type EmergencyRestriction = EmergencyEvent & { readonly event: 'stop' };

export type EmergencyResumeEvent = EmergencyEvent & { readonly event: 'resume' };

declare const StopInForceTypeId: unique symbol;
declare const ResumeInEffectTypeId: unique symbol;

export type StopInForce = EmergencyRestriction & { readonly [StopInForceTypeId]: true };

export type ResumeInEffect = EmergencyResumeEvent & { readonly [ResumeInEffectTypeId]: true };

export type ScopeStanding =
  | { readonly kind: 'clear' }
  | { readonly kind: 'lifted'; readonly resume: EmergencyResumeEvent }
  | { readonly kind: 'stopped'; readonly restriction: EmergencyRestriction }
  | { readonly kind: 'unreadable'; readonly id: string };

export interface HeldWork {
  readonly waitingActionIds: readonly string[];
  readonly unreadableActionIds: readonly string[];
  readonly unreadableActionCount: number;
  readonly unplacedActionCount: number;
}

export type EmergencyResumeResult =
  | { readonly kind: 'resumed'; readonly restriction: ResumeInEffect }
  | (HeldWork & { readonly kind: 'work_waiting'; readonly scopeKey: string })
  | { readonly kind: 'not_stopped' }
  | { readonly kind: 'idempotency_conflict' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'unknown' };

export interface EmergencyResumeAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof EMERGENCY_RESUME_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly restrictionId: EmergencyRestrictionId;
    readonly scopeKey: string;
  };
}

export interface EmergencyGrantAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof EMERGENCY_GRANT_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly requestId: string;
    readonly emergencyGrantId: EmergencyGrantId;
    readonly capability: EmergencyCapability;
    readonly scopeKey: string;
  };
}

export interface EmergencyGrantRevokeAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof EMERGENCY_GRANT_REVOKE_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly emergencyGrantId: EmergencyGrantId;
    readonly holderHumanId: HumanId;
    readonly capability: EmergencyCapability;
    readonly scopeKey: string;
  };
}

export type EmergencyGrantRevocationResult =
  | { readonly kind: 'revoked'; readonly revokedCount: number }
  | { readonly kind: 'none_active' };

export interface ConfiguredSelfStopSetting {
  readonly principalKind: EmergencySelfScope['principalKind'];
  readonly principalId: string;
  readonly enabled: boolean;
  readonly version: number;
}

export type SelfStopConfigurationResult =
  | { readonly kind: 'set'; readonly setting: ConfiguredSelfStopSetting }
  | { readonly kind: 'version_conflict'; readonly setting: ConfiguredSelfStopSetting }
  | { readonly kind: 'unknown' };

export interface SelfStopSettingAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof EMERGENCY_SELF_STOP_CONFIGURE_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: ConfiguredSelfStopSetting;
}

export interface EmergencyGrant {
  readonly id: EmergencyGrantId;
  readonly holderHumanId: HumanId;
  readonly capability: EmergencyCapability;
  readonly scope: EmergencyScope;
  readonly scopeKey: string;
  readonly acceptedRequestId: string;
  readonly status: (typeof GRANT_STATUSES)[number];
  readonly recordedAt: string;
}

export type SelfStopSetting =
  | { readonly kind: 'default'; readonly enabled: true }
  | {
      readonly kind: 'stored';
      readonly enabled: boolean;
      readonly version: number;
      readonly setByHumanId: HumanId;
      readonly recordedAt: string;
    };

export class EmergencyStoredFactError extends Data.TaggedError('EmergencyStoredFactError')<{
  readonly fact: 'restriction' | 'grant' | 'self_stop_setting';
  readonly id: string;
}> {}

export class EmergencyStopAuthorityError extends Data.TaggedError('EmergencyStopAuthorityError')<{
  readonly scopeKey: string;
}> {}

export class EmergencyAuthorityGrantRejected extends ControlChangeAcceptanceRejected {
  constructor() {
    super('emergency authority grant rejected');
    this.name = 'EmergencyAuthorityGrantRejected';
  }
}

type Row = Readonly<Record<string, unknown>>;

const safeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
const storedDigest = z.string().regex(/^[0-9a-f]{64}$/u);
const storedTimestamp = z.string().min(1);
const recordedAtSchema = z.iso.datetime({ offset: true });

const storedScopeSchema = z.object({
  scope_kind: z.string(),
  scope_key: z.string(),
  scope_json: z.string(),
});

const storedEventSchema = storedScopeSchema.extend({
  id: z.string().regex(/^emr_[0-9a-f]{32}$/u),
  sequence: z.number().int().positive(),
  event: z.enum(EMERGENCY_EVENTS),
  actor_kind: z.enum(PRINCIPAL_KINDS),
  actor_id: safeToken,
  authority_source: z.enum(AUTHORITY_SOURCES),
  emergency_grant_id: z
    .string()
    .regex(/^emg_[0-9a-f]{32}$/u)
    .nullable(),
  messaging_channel_id: MessagingChannelIdSchema.nullable(),
  workspace_id: safeToken,
  operation_contract_digest: storedDigest,
  idempotency_key: safeToken,
  intent_digest: storedDigest,
  caller_request_id: safeToken,
  recorded_at: storedTimestamp,
});

const storedGrantSchema = storedScopeSchema.extend({
  id: z.string().regex(/^emg_[0-9a-f]{32}$/u),
  holder_human_id: safeToken,
  capability: z.enum(EMERGENCY_CAPABILITIES),
  accepted_request_id: z.string().regex(/^ccr_[0-9a-f]{32}$/u),
  status: z.enum(GRANT_STATUSES),
  recorded_at: storedTimestamp,
});

const storedSettingSchema = z.object({
  enabled: z.union([z.literal(0), z.literal(1)]),
  version: z.number().int().positive(),
  set_by_human_id: safeToken,
  recorded_at: storedTimestamp,
});

const storedFactError = (
  fact: EmergencyStoredFactError['fact'],
  row: Row,
  key: string,
): EmergencyStoredFactError => {
  const id = row[key];
  return new EmergencyStoredFactError({ fact, id: typeof id === 'string' ? id : '' });
};

const storedScope = (
  row: z.infer<typeof storedScopeSchema>,
  invalid: () => EmergencyStoredFactError,
): EmergencyScope => {
  const parsed = EmergencyScopeSchema.safeParse(parseJsonAnySpelling(row.scope_json));
  if (
    !parsed.success ||
    parsed.data.kind !== row.scope_kind ||
    emergencyScopeKey(parsed.data) !== row.scope_key
  ) {
    throw invalid();
  }
  return parsed.data;
};

const storedAuthority = (
  stored: z.infer<typeof storedEventSchema>,
): EmergencyEventAuthority | undefined => {
  const grantId = stored.emergency_grant_id;
  const channelId = stored.messaging_channel_id;
  switch (stored.authority_source) {
    case 'derived_self_stop':
      return grantId === null && channelId === null ? { kind: 'derived_self_stop' } : undefined;
    case 'emergency_grant':
      return grantId === null || channelId !== null
        ? undefined
        : { kind: 'emergency_grant', grantId: emergencyGrantId(grantId) };
    case 'paired_phone':
      return grantId !== null || channelId === null
        ? undefined
        : { kind: 'paired_phone', messagingChannelId: channelId };
    default: {
      const unreachable: never = stored.authority_source;
      throw new TypeError(`unknown emergency authority ${String(unreachable)}`);
    }
  }
};

const eventIntentDigest = (event: EmergencyEvent['event'], scopeKey: string): string =>
  canonicalJsonSha256(event === 'stop' ? { scopeKey } : { scopeKey, event });

const eventFromRow = (row: Row): EmergencyEvent => {
  const parsed = storedEventSchema.safeParse(row);
  if (!parsed.success) throw storedFactError('restriction', row, 'id');
  const stored = parsed.data;
  const scope = storedScope(stored, () => storedFactError('restriction', row, 'id'));
  const authority = storedAuthority(stored);
  if (
    authority === undefined ||
    stored.intent_digest !== eventIntentDigest(stored.event, stored.scope_key)
  ) {
    throw storedFactError('restriction', row, 'id');
  }
  return {
    id: emergencyRestrictionId(stored.id),
    sequence: stored.sequence,
    event: stored.event,
    scope,
    scopeKey: stored.scope_key,
    actor: { principalKind: stored.actor_kind, principalId: stored.actor_id },
    authority,
    idempotency: {
      workspaceId: stored.workspace_id,
      operationContractDigest: stored.operation_contract_digest,
      idempotencyKey: stored.idempotency_key,
      intentDigest: stored.intent_digest,
      callerRequestId: stored.caller_request_id,
    },
    recordedAt: stored.recorded_at,
  };
};

const grantFromRow = (row: Row): EmergencyGrant => {
  const parsed = storedGrantSchema.safeParse(row);
  if (!parsed.success) throw storedFactError('grant', row, 'id');
  const stored = parsed.data;
  const scope = storedScope(stored, () => storedFactError('grant', row, 'id'));
  return {
    id: emergencyGrantId(stored.id),
    holderHumanId: humanId(stored.holder_human_id),
    capability: stored.capability,
    scope,
    scopeKey: stored.scope_key,
    acceptedRequestId: stored.accepted_request_id,
    status: stored.status,
    recordedAt: stored.recorded_at,
  };
};

const readGrant = (
  row: Row,
): { readonly kind: 'read'; readonly grant: EmergencyGrant } | { readonly kind: 'unreadable' } => {
  try {
    return { kind: 'read', grant: grantFromRow(row) };
  } catch {
    return { kind: 'unreadable' };
  }
};

const eventColumns =
  'id, sequence, event, scope_kind, scope_key, scope_json, actor_kind, actor_id, authority_source, emergency_grant_id, messaging_channel_id, principal_kind, principal_id, workspace_id, operation_contract_digest, idempotency_key, intent_digest, caller_request_id, recorded_at';

const grantColumns =
  'id, holder_human_id, capability, scope_kind, scope_key, scope_json, accepted_request_id, status, recorded_at';

const isRestriction = (event: EmergencyEvent): event is EmergencyRestriction =>
  event.event === 'stop';

const isResumeEvent = (event: EmergencyEvent): event is EmergencyResumeEvent =>
  event.event === 'resume';

const newEmergencyRestrictionId = (): EmergencyRestrictionId =>
  emergencyRestrictionId(`emr_${randomBytes(16).toString('hex')}`);

const hasOrder = `typeof(sequence) = 'integer' AND sequence < ${String(Number.MAX_SAFE_INTEGER)}`;

const nextEventSequence = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scopeKey: string,
): number => {
  const after = (bound: string) =>
    access.queryRows(
      context,
      `SELECT coalesce(max(sequence), 0) + 1 AS next FROM ${restrictionsTable} WHERE ${hasOrder}${bound}`,
    )[0]?.next;
  const next = after('');
  const free =
    next === Number.MAX_SAFE_INTEGER
      ? after(` AND sequence <= (SELECT count(*) FROM ${restrictionsTable})`)
      : next;
  if (typeof free !== 'number') {
    throw new EmergencyStoredFactError({ fact: 'restriction', id: scopeKey });
  }
  return free;
};

const insertEvent = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  event: EmergencyEvent,
): void => {
  const { scope, actor, authority, idempotency } = event;
  access.execute(
    context,
    `INSERT INTO ${restrictionsTable} (${eventColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      event.id,
      event.sequence,
      event.event,
      scope.kind,
      event.scopeKey,
      canonicalJsonStringify(scope),
      actor.principalKind,
      actor.principalId,
      authority.kind,
      authority.kind === 'emergency_grant' ? authority.grantId : null,
      authority.kind === 'paired_phone' ? authority.messagingChannelId : null,
      actor.principalKind,
      actor.principalId,
      idempotency.workspaceId,
      idempotency.operationContractDigest,
      idempotency.idempotencyKey,
      idempotency.intentDigest,
      idempotency.callerRequestId,
      event.recordedAt,
    ],
  );
};

export const readSelfStopSetting = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly principalKind: EmergencySelfScope['principalKind'];
    readonly principalId: string;
  },
): SelfStopSetting => {
  const row = input.access.queryRows(
    context,
    `SELECT enabled, version, set_by_human_id, recorded_at FROM ${selfStopSettingsTable} WHERE principal_kind = ? AND principal_id = ?`,
    [input.principalKind, input.principalId],
  )[0];
  if (row === undefined) return { kind: 'default', enabled: true };
  const parsed = storedSettingSchema.safeParse(row);
  if (!parsed.success) {
    throw new EmergencyStoredFactError({ fact: 'self_stop_setting', id: input.principalId });
  }
  return {
    kind: 'stored',
    enabled: parsed.data.enabled === 1,
    version: parsed.data.version,
    setByHumanId: humanId(parsed.data.set_by_human_id),
    recordedAt: parsed.data.recorded_at,
  };
};

export const listEmergencyGrants = (
  context: TransactionContext,
  input: { readonly access: EmergencyPersistenceAccess; readonly holderHumanId: HumanId },
): readonly EmergencyGrant[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${grantColumns} FROM ${grantsTable} WHERE holder_human_id = ? ORDER BY rowid`,
      [input.holderHumanId],
    )
    .map(grantFromRow);

const principalWorkspace = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scope: EmergencySelfScope,
): string | null => {
  const workspace = access.queryRows(
    context,
    'SELECT workspace_id FROM stendar_identity_non_human_principals WHERE id = ? AND kind = ?',
    [scope.principalId, scope.principalKind],
  )[0]?.workspace_id;
  return typeof workspace === 'string' ? workspace : null;
};

export const emergencyScopeWorkspace = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly scope: EmergencyScope;
  },
): string | null => {
  const { scope } = input;
  switch (scope.kind) {
    case 'workspace':
      return scope.workspaceId;
    case 'self':
      return principalWorkspace(context, input.access, scope);
    case 'connector':
    case 'global':
      return DEFAULT_WORKSPACE_ID;
    default: {
      const unreachable: never = scope;
      throw new TypeError(`unknown emergency scope ${String(unreachable)}`);
    }
  }
};

const coveringGrants = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  input: {
    readonly holder: string;
    readonly capability: EmergencyCapability;
    readonly scope: EmergencyScope;
  },
): readonly EmergencyGrant[] => {
  const { scope } = input;
  const grants = access
    .queryRows(
      context,
      `SELECT ${grantColumns} FROM ${grantsTable} WHERE holder_human_id = ? AND capability = ? AND status = 'active' ORDER BY rowid`,
      [input.holder, input.capability],
    )
    .map(readGrant)
    .flatMap((stored) => (stored.kind === 'read' ? [stored.grant] : []));
  if (scope.kind !== 'self') {
    return grants.filter((grant) => grantCovers({ grantScope: grant.scope, targetScope: scope }));
  }
  const workspaceId = principalWorkspace(context, access, scope);
  return grants.filter((grant) =>
    grantCovers(
      workspaceId === null
        ? { grantScope: grant.scope, targetScope: scope }
        : { grantScope: grant.scope, targetScope: scope, principalWorkspaceId: workspaceId },
    ),
  );
};

const derivedSelfStop = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  principal: EmergencyPrincipal,
  scope: EmergencyScope,
): boolean => {
  if (principal.principalKind === 'human') return false;
  const setting = readSelfStopSetting(context, {
    access,
    principalKind: principal.principalKind,
    principalId: principal.principalId,
  });
  return derivedSelfStopAllowed({
    principal,
    targetScope: scope,
    selfStopEnabled: setting.enabled,
  });
};

export const resolveStopAuthority = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly principal: EmergencyPrincipal;
    readonly scope: EmergencyScope;
  },
): StopAuthority => {
  const { access, principal, scope } = input;
  if (principal.principalKind !== 'human') {
    return derivedSelfStop(context, access, principal, scope)
      ? { kind: 'derived_self_stop' }
      : { kind: 'none' };
  }
  const grant = coveringGrants(context, access, {
    holder: principal.principalId,
    capability: 'stop',
    scope,
  })[0];
  return grant === undefined ? { kind: 'none' } : { kind: 'emergency_grant', grantId: grant.id };
};

export const stopAuthorityHolds = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  input: {
    readonly actor: EmergencyPrincipal;
    readonly scope: EmergencyScope;
    readonly authority: EmergencyEventAuthority;
  },
): boolean => {
  switch (input.authority.kind) {
    case 'derived_self_stop':
      return derivedSelfStop(context, access, input.actor, input.scope);
    case 'emergency_grant': {
      const { grantId } = input.authority;
      return (
        input.actor.principalKind === 'human' &&
        coveringGrants(context, access, {
          holder: input.actor.principalId,
          capability: 'stop',
          scope: input.scope,
        }).some((grant) => grant.id === grantId)
      );
    }
    case 'paired_phone': {
      const phone = readPairedPhoneChannel(context, {
        access,
        channelId: input.authority.messagingChannelId,
      });
      return (
        input.actor.principalKind === 'human' &&
        input.scope.kind === 'global' &&
        phone !== null &&
        phone.humanId === input.actor.principalId &&
        phone.status.state === 'active'
      );
    }
    default: {
      const unreachable: never = input.authority;
      throw new TypeError(`unknown emergency authority ${String(unreachable)}`);
    }
  }
};

interface EmergencyEventKey {
  readonly access: EmergencyPersistenceAccess;
  readonly principal: EmergencyPrincipal;
  readonly workspaceId: string;
  readonly event: EmergencyEvent['event'];
  readonly idempotencyKey: string;
}

const emergencyEventRow = (context: TransactionContext, input: EmergencyEventKey): Row | null =>
  input.access.queryRows(
    context,
    `SELECT ${eventColumns} FROM ${restrictionsTable} WHERE principal_kind = ? AND principal_id = ? AND workspace_id = ? AND event = ? AND idempotency_key = ?`,
    [
      input.principal.principalKind,
      input.principal.principalId,
      input.workspaceId,
      input.event,
      input.idempotencyKey,
    ],
  )[0] ?? null;

const eventRowById = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  id: string,
): Row | null =>
  access.queryRows(context, `SELECT ${eventColumns} FROM ${restrictionsTable} WHERE id = ?`, [
    id,
  ])[0] ?? null;

const lookupEmergencyEvent = (
  context: TransactionContext,
  input: EmergencyEventKey,
): EmergencyEvent | null => {
  const row = emergencyEventRow(context, input);
  return row === null ? null : eventFromRow(row);
};

const readEvent = (
  row: Row,
): { readonly kind: 'read'; readonly event: EmergencyEvent } | { readonly kind: 'unreadable' } => {
  try {
    return { kind: 'read', event: eventFromRow(row) };
  } catch {
    return { kind: 'unreadable' };
  }
};

interface StandingWitnesses {
  readonly audited: AuditedEmergencyEvent | null;
  readonly named: EmergencyEvent | null;
  readonly latestRow: Row | null;
  readonly latest: EmergencyEvent | null;
}

const latestAudited = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scopeKey: string,
): AuditedEmergencyEvent | null => {
  const stopped = latestAuditedEmergencyEvent(context, { access, scopeKey, event: 'stopped' });
  const resumed = latestAuditedEmergencyEvent(context, { access, scopeKey, event: 'resumed' });
  if (stopped === null || resumed === null) return stopped ?? resumed;
  return stopped.ordinal > resumed.ordinal ? stopped : resumed;
};

const readWitnesses = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scopeKey: string,
): StandingWitnesses => {
  const audited = latestAudited(context, access, scopeKey);
  const readHere = (stored: Row | null): EmergencyEvent | null => {
    if (stored === null) return null;
    const read = readEvent(stored);
    return read.kind === 'read' && read.event.scopeKey === scopeKey ? read.event : null;
  };
  const latestRow =
    access.queryRows(
      context,
      `SELECT ${eventColumns} FROM ${restrictionsTable} WHERE scope_key = ? AND ${hasOrder} ORDER BY sequence DESC LIMIT 1`,
      [scopeKey],
    )[0] ?? null;
  return {
    audited,
    named: audited === null ? null : readHere(eventRowById(context, access, audited.restrictionId)),
    latestRow,
    latest: readHere(latestRow),
  };
};

export const readScopeStanding = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scopeKey: string,
): ScopeStanding => {
  const { audited, named, latestRow, latest } = readWitnesses(context, access, scopeKey);
  if (audited === null && latestRow === null) return { kind: 'clear' };
  const restriction = [named, latest].find((event) => event !== null && isRestriction(event));
  if (restriction !== undefined && restriction !== null && isRestriction(restriction)) {
    return { kind: 'stopped', restriction };
  }
  if (
    audited?.event === 'resumed' &&
    named !== null &&
    isResumeEvent(named) &&
    latest?.id === named.id
  ) {
    return { kind: 'lifted', resume: named };
  }
  return { kind: 'unreadable', id: audited?.restrictionId ?? String(latestRow?.id) };
};

const isAfterLastResume = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  { id, scopeKey, sequence }: EmergencyRestriction,
): boolean => {
  const resumed = latestAuditedEmergencyEvent(context, { access, scopeKey, event: 'resumed' });
  return (
    isEmergencyStopAuditedAfter(context, {
      access,
      scopeKey,
      restrictionId: id,
      ordinal: resumed?.ordinal ?? 0,
    }) ||
    access.queryRows(
      context,
      `SELECT 1 AS resumed FROM ${restrictionsTable} INDEXED BY ${resumeIndex} WHERE scope_key = ? AND event = 'resume' AND ${hasOrder} AND sequence > ? LIMIT 1`,
      [scopeKey, sequence],
    ).length === 0
  );
};

export const isStopInForce = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  restriction: EmergencyRestriction,
): restriction is StopInForce => isAfterLastResume(context, access, restriction);

const isResumeInEffect = (
  standing: ScopeStanding,
  resume: EmergencyResumeEvent,
): resume is ResumeInEffect =>
  standing.kind === 'lifted' && standing.resume.scopeKey === resume.scopeKey;

export type StopKeyUse =
  | { readonly kind: 'unused' }
  | { readonly kind: 'in-force'; readonly restriction: StopInForce }
  | { readonly kind: 'not-in-force'; readonly reason: EmergencyNewStopReason }
  | { readonly kind: 'bound-to-other-scope' };

const stopRowsUnderResumedKey = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  { principal, workspaceId, idempotencyKey }: EmergencyStopRequestKey,
): readonly Row[] =>
  access
    .queryRows(
      context,
      `SELECT ${eventColumns}, (SELECT lift.id FROM ${restrictionsTable} AS lift INDEXED BY ${resumeIndex} WHERE lift.scope_key = stop.scope_key AND lift.event = 'resume' AND lift.sequence < stop.sequence ORDER BY lift.sequence DESC LIMIT 1) AS resumed_by FROM ${restrictionsTable} AS stop WHERE principal_kind = ? AND principal_id = ? AND workspace_id = ? AND event = 'stop' AND length(idempotency_key) = 64 ORDER BY sequence DESC`,
      [principal.principalKind, principal.principalId, workspaceId],
    )
    .filter(
      ({ resumed_by: resumedBy, idempotency_key: stored }) =>
        typeof resumedBy === 'string' &&
        stored === canonicalJsonSha256({ idempotencyKey, resumedBy }),
    );

const stopRowOfRequest = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  input: {
    readonly request: EmergencyStopRequestKey;
    readonly audited: AuditedStopRequest | null;
    readonly scopeKey: string;
  },
): Row | null => {
  const { request, audited, scopeKey } = input;
  const keyed = emergencyEventRow(context, { ...request, access, event: 'stop' });
  if (audited !== null) {
    return (
      keyed ??
      (audited.restrictionId === null ? null : eventRowById(context, access, audited.restrictionId))
    );
  }
  const rows = [
    ...stopRowsUnderResumedKey(context, access, request),
    ...(keyed === null ? [] : [keyed]),
  ];
  return rows.find((row) => row.scope_key === scopeKey) ?? rows[0] ?? null;
};

export const lookupStopEvent = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly principal: EmergencyPrincipal;
    readonly scope: EmergencyScope;
    readonly workspaceId: string;
    readonly idempotencyKey: string;
  },
): StopKeyUse => {
  const { access } = input;
  const audited = readAuditedStopRequest(context, { access, request: input });
  const wanted = emergencyScopeKey(input.scope);
  const row = stopRowOfRequest(context, access, { request: input, audited, scopeKey: wanted });
  if (audited === null && row === null) return { kind: 'unused' };
  const namedScopes = [audited?.scopeKey, row?.scope_key].filter(
    (scopeKey) => typeof scopeKey === 'string',
  );
  if (namedScopes.length > 0 && !namedScopes.includes(wanted)) {
    return { kind: 'bound-to-other-scope' };
  }
  const stored = row === null ? null : readEvent(row);
  const auditedId = audited?.restrictionId ?? null;
  const isRowOfRequest = auditedId === null || auditedId === row?.id;
  if (
    stored?.kind !== 'read' ||
    !isRestriction(stored.event) ||
    stored.event.scopeKey !== wanted ||
    !isRowOfRequest
  ) {
    return { kind: 'not-in-force', reason: 'unreadable' };
  }
  return isStopInForce(context, access, stored.event)
    ? { kind: 'in-force', restriction: stored.event }
    : { kind: 'not-in-force', reason: 'lifted' };
};

const lookupResumeEvent = (
  context: TransactionContext,
  input: Omit<Parameters<typeof lookupEmergencyEvent>[1], 'event'>,
): EmergencyResumeEvent | null => {
  const found = lookupEmergencyEvent(context, { ...input, event: 'resume' });
  if (found === null || isResumeEvent(found)) return found;
  throw new EmergencyStoredFactError({ fact: 'restriction', id: found.id });
};

export const recordStopEvent = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly scope: EmergencyScope;
    readonly actor: EmergencyPrincipal;
    readonly authority: EmergencyEventAuthority;
    readonly idempotency: EmergencyIdempotency;
    readonly recordedAt: string;
  },
): EmergencyRestriction => {
  const { access, scope, actor, authority, idempotency } = input;
  const scopeKey = emergencyScopeKey(scope);
  if (!stopAuthorityHolds(context, access, { actor, scope, authority })) {
    throw new EmergencyStopAuthorityError({ scopeKey });
  }
  const restriction: EmergencyRestriction = {
    id: newEmergencyRestrictionId(),
    sequence: nextEventSequence(context, access, scopeKey),
    event: 'stop',
    scope,
    scopeKey,
    actor,
    authority,
    idempotency: {
      ...idempotency,
      intentDigest: eventIntentDigest('stop', scopeKey),
    },
    recordedAt: input.recordedAt,
  };
  insertEvent(context, access, restriction);
  return restriction;
};

export const resumeScope = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly principal: EmergencyPrincipal;
    readonly scope: EmergencyScope;
    readonly idempotency: EmergencyIdempotency;
    readonly recordedAt: string;
    readonly appendAudit: (context: TransactionContext, record: EmergencyResumeAuditRecord) => void;
    readonly listHeld: () => HeldWork;
  },
): EmergencyResumeResult => {
  const { access, principal, scope, idempotency } = input;
  if (!recordedAtSchema.safeParse(input.recordedAt).success) {
    throw new TypeError('emergency resume time must be an offset datetime');
  }
  if (principal.principalKind !== 'human') return { kind: 'unknown' };
  const auditWorkspace = emergencyScopeWorkspace(context, { access, scope });
  if (auditWorkspace === null) return { kind: 'unknown' };
  const scopeKey = emergencyScopeKey(scope);
  const intentDigest = eventIntentDigest('resume', scopeKey);
  const standing = readScopeStanding(context, access, scopeKey);
  const existing = lookupResumeEvent(context, {
    access,
    principal,
    workspaceId: idempotency.workspaceId,
    idempotencyKey: idempotency.idempotencyKey,
  });
  if (existing !== null) {
    return existing.idempotency.intentDigest === intentDigest &&
      existing.idempotency.operationContractDigest === idempotency.operationContractDigest &&
      isResumeInEffect(standing, existing)
      ? { kind: 'resumed', restriction: existing }
      : { kind: 'idempotency_conflict' };
  }
  const grant = coveringGrants(context, access, {
    holder: principal.principalId,
    capability: 'resume',
    scope,
  })[0];
  if (grant === undefined) return { kind: 'forbidden' };
  if (standing.kind === 'clear' || standing.kind === 'lifted') return { kind: 'not_stopped' };
  const held = input.listHeld();
  if (held.waitingActionIds.length + held.unplacedActionCount + held.unreadableActionCount > 0) {
    return { kind: 'work_waiting', scopeKey, ...held };
  }
  const restriction: EmergencyResumeEvent = {
    id: newEmergencyRestrictionId(),
    sequence: nextEventSequence(context, access, scopeKey),
    event: 'resume',
    scope,
    scopeKey,
    actor: principal,
    authority: { kind: 'emergency_grant', grantId: grant.id },
    idempotency: { ...idempotency, intentDigest },
    recordedAt: input.recordedAt,
  };
  insertEvent(context, access, restriction);
  input.appendAudit(context, {
    id: `authority-emergency-resume-${restriction.id}`,
    recordedAt: input.recordedAt,
    scope: auditWorkspace,
    eventType: EMERGENCY_RESUME_EVENT_TYPE,
    actorId: humanId(principal.principalId),
    evidence: { restrictionId: restriction.id, scopeKey },
  });
  const now = readScopeStanding(context, access, scopeKey);
  if (!isResumeInEffect(now, restriction)) {
    throw new EmergencyStoredFactError({
      fact: 'restriction',
      id: now.kind === 'stopped' ? now.restriction.id : scopeKey,
    });
  }
  return { kind: 'resumed', restriction };
};

export const configureSelfStop = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly humanId: HumanId;
    readonly principalKind: EmergencySelfScope['principalKind'];
    readonly principalId: string;
    readonly enabled: boolean;
    readonly expectedVersion: number;
    readonly recordedAt: string;
    readonly appendAudit: (context: TransactionContext, record: SelfStopSettingAuditRecord) => void;
  },
): SelfStopConfigurationResult => {
  const { access, principalKind, principalId, enabled } = input;
  if (!recordedAtSchema.safeParse(input.recordedAt).success) {
    throw new TypeError('self-stop setting time must be an offset datetime');
  }
  const workspace = principalWorkspace(context, access, {
    kind: 'self',
    principalKind,
    principalId,
  });
  if (workspace === null) return { kind: 'unknown' };
  const current = readSelfStopSetting(context, { access, principalKind, principalId });
  const currentVersion = current.kind === 'stored' ? current.version : 0;
  if (currentVersion !== input.expectedVersion) {
    return {
      kind: 'version_conflict',
      setting: { principalKind, principalId, enabled: current.enabled, version: currentVersion },
    };
  }
  const setting: ConfiguredSelfStopSetting = {
    principalKind,
    principalId,
    enabled,
    version: currentVersion + 1,
  };
  access.execute(
    context,
    `INSERT INTO ${selfStopSettingsTable} (principal_kind, principal_id, enabled, version, set_by_human_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (principal_kind, principal_id) DO UPDATE SET enabled = excluded.enabled, version = excluded.version, set_by_human_id = excluded.set_by_human_id, recorded_at = excluded.recorded_at WHERE version = ?`,
    [
      principalKind,
      principalId,
      enabled ? 1 : 0,
      setting.version,
      input.humanId,
      input.recordedAt,
      currentVersion,
    ],
  );
  input.appendAudit(context, {
    id: `authority-emergency-self-stop-configure-${principalKind}-${principalId}-${String(setting.version)}`,
    recordedAt: input.recordedAt,
    scope: workspace,
    eventType: EMERGENCY_SELF_STOP_CONFIGURE_EVENT_TYPE,
    actorId: input.humanId,
    evidence: setting,
  });
  return { kind: 'set', setting };
};

const heldScopes = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scopeKeys: readonly string[],
): readonly EmergencyRestriction[] =>
  scopeKeys
    .flatMap((scopeKey) => {
      const standing = readScopeStanding(context, access, scopeKey);
      if (standing.kind === 'unreadable') {
        throw new EmergencyStoredFactError({ fact: 'restriction', id: standing.id });
      }
      return standing.kind === 'stopped' ? [standing.restriction] : [];
    })
    .sort((left, right) => left.sequence - right.sequence);

export const listActiveRestrictions = (
  context: TransactionContext,
  { access }: { readonly access: EmergencyPersistenceAccess },
): readonly EmergencyRestriction[] => {
  const stored = access
    .queryRows(context, `SELECT DISTINCT scope_key FROM ${restrictionsTable}`)
    .flatMap(({ scope_key }) => (typeof scope_key === 'string' ? [scope_key] : []));
  const scopeKeys = new Set([...stored, ...listAuditedEmergencyScopeKeys(context, { access })]);
  return heldScopes(context, access, [...scopeKeys]);
};

export const activeRestrictionsForAction = (
  context: TransactionContext,
  { access, ...subject }: { readonly access: EmergencyPersistenceAccess } & EmergencyActionSubject,
): readonly EmergencyRestriction[] =>
  heldScopes(context, access, scopesOver(subject).map(emergencyScopeKey));

export const activeEmergencyGrantsWithTerms = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly holderHumanId: string;
    readonly capability: EmergencyCapability;
    readonly scope: EmergencyScope;
    readonly limit: number;
  },
): readonly EmergencyGrantId[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${grantColumns} FROM ${grantsTable} WHERE holder_human_id = ? AND capability = ? AND scope_key = ? AND status = 'active' ORDER BY rowid LIMIT ?`,
      [input.holderHumanId, input.capability, emergencyScopeKey(input.scope), input.limit],
    )
    .map((row) => grantFromRow(row).id);

export const applyAcceptedEmergencyAuthority = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly request: ControlChangeRequest<
      Extract<ControlChangeProposalV2, { readonly kind: 'grant_emergency_authority' }>
    >;
    readonly humanId: HumanId;
    readonly recordedAt: string;
    readonly appendAudit: (context: TransactionContext, record: EmergencyGrantAuditRecord) => void;
  },
): void => {
  const { request } = input;
  if (request.requester.kind !== 'human') throw new EmergencyAuthorityGrantRejected();
  const { capability, scope } = request.proposal;
  const id = emergencyGrantId(`emg_${randomBytes(16).toString('hex')}`);
  const scopeKey = emergencyScopeKey(scope);
  input.access.execute(
    context,
    `INSERT INTO ${grantsTable} (${grantColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    [
      id,
      humanId(request.requester.id),
      capability,
      scope.kind,
      scopeKey,
      canonicalJsonStringify(scope),
      request.id,
      input.recordedAt,
    ],
  );
  const auditWorkspace =
    emergencyScopeWorkspace(context, { access: input.access, scope }) ?? request.workspaceId;
  input.appendAudit(context, {
    id: `authority-emergency-grant-${id}`,
    recordedAt: input.recordedAt,
    scope: auditWorkspace,
    eventType: EMERGENCY_GRANT_EVENT_TYPE,
    actorId: input.humanId,
    evidence: { requestId: request.id, emergencyGrantId: id, capability, scopeKey },
  });
};

export const revokeEmergencyGrants = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly holderHumanId: HumanId;
    readonly capability: EmergencyCapability;
    readonly scope: EmergencyScope;
    readonly humanId: HumanId;
    readonly workspaceId: string;
    readonly recordedAt: string;
    readonly appendAudit: (
      context: TransactionContext,
      record: EmergencyGrantRevokeAuditRecord,
    ) => void;
  },
): EmergencyGrantRevocationResult => {
  const scopeKey = emergencyScopeKey(input.scope);
  const grants = input.access
    .queryRows(
      context,
      `SELECT ${grantColumns} FROM ${grantsTable} WHERE holder_human_id = ? AND capability = ? AND scope_key = ? AND status = 'active' ORDER BY rowid`,
      [input.holderHumanId, input.capability, scopeKey],
    )
    .map(grantFromRow);
  if (grants.length === 0) return { kind: 'none_active' };
  const auditWorkspace =
    emergencyScopeWorkspace(context, { access: input.access, scope: input.scope }) ??
    input.workspaceId;
  for (const grant of grants) {
    input.access.execute(
      context,
      `UPDATE ${grantsTable} SET status = 'revoked' WHERE id = ? AND status = 'active'`,
      [grant.id],
    );
    input.appendAudit(context, {
      id: `authority-emergency-grant-revoke-${grant.id}`,
      recordedAt: input.recordedAt,
      scope: auditWorkspace,
      eventType: EMERGENCY_GRANT_REVOKE_EVENT_TYPE,
      actorId: input.humanId,
      evidence: {
        emergencyGrantId: grant.id,
        holderHumanId: grant.holderHumanId,
        capability: grant.capability,
        scopeKey,
      },
    });
  }
  return { kind: 'revoked', revokedCount: grants.length };
};
