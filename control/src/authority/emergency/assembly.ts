import { randomBytes } from 'node:crypto';
import { Data } from 'effect';
import { z } from 'zod';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseJsonAnySpelling,
  RefusedValueError,
} from '../../contracts/index.js';
import { generatedIdCheck, safeTokenCheck, sqlList } from '../../contracts/persistence-checks.js';
import { DEFAULT_WORKSPACE_ID, humanId, type HumanId } from '../../identity/index.js';
import {
  attemptPart,
  attemptRead,
  damaged,
  damagedToo,
  readableAmong,
  StoredFactError,
  type AttemptedRead,
  type StoredColumns,
  type StoredRow,
  type StoredRows,
  type TransactionContext,
} from '../../resources/index.js';
import type { ControlChangeProposalV2, ControlChangeRequest } from '../control-changes/index.js';
import { ControlChangeAcceptanceRejected } from '../decisions/assembly.js';
import { readPairedPhoneChannel } from '../messaging/assembly.js';
import { MessagingChannelIdSchema, type MessagingChannelId } from '../messaging/index.js';
import {
  EMERGENCY_CAPABILITIES,
  EMERGENCY_SELF_PRINCIPAL_KINDS,
  EmergencyRestrictionIdSchema,
  EmergencyScopeKeySchema,
  EmergencyScopeSchema,
  derivedSelfStopAllowed,
  emergencyGrantId,
  emergencyRestrictionId,
  emergencyScopeFromKey,
  emergencyScopeKey,
  grantCovers,
  restrictionAppliesTo,
  type EmergencyActionSubject,
  type EmergencyCapability,
  type EmergencyGrantId,
  type EmergencyPrincipal,
  type EmergencyRestrictionId,
  type EmergencyScope,
  type StoredEmergencyScope,
  type EmergencySelfScope,
} from './index.js';

export const EMERGENCY_FACT_IDS = {
  restrictions: 'authority.emergency-restrictions',
  grants: 'authority.emergency-grants',
  standings: 'authority.emergency-standings',
  actionNumbers: 'authority.emergency-action-numbers',
} as const;

export const EMERGENCY_RESUME_EVENT_TYPE = 'authority.emergency.resume' as const;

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

export interface EmergencyPersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => StoredRows;
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

const restrictionsTable = 'stendar_authority_emergency_restrictions';
const grantsTable = 'stendar_authority_emergency_grants';
const standingsTable = 'stendar_authority_emergency_standings';
const actionNumbersTable = 'stendar_authority_emergency_action_numbers';
const actionsTable = 'stendar_actions_records';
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

const refusingTrigger = (input: {
  readonly name: string;
  readonly before: 'INSERT' | 'UPDATE' | 'DELETE';
  readonly on: string;
  readonly when?: string;
  readonly message: string;
}): string =>
  `CREATE TRIGGER ${input.name} BEFORE ${input.before} ON ${input.on}${input.when === undefined ? '' : ` WHEN ${input.when}`} BEGIN SELECT RAISE(ABORT, '${input.message}'); END`;

const neverChanges = (table: string, message: string): readonly [string, string] => [
  refusingTrigger({ name: `${table}_kept_update`, before: 'UPDATE', on: table, message }),
  refusingTrigger({ name: `${table}_kept_delete`, before: 'DELETE', on: table, message }),
];

const HIGHEST_FIRST_EVENT_NUMBER = 2 ** 52;

const isEventNumber = (column: string): string =>
  `(typeof(${column}) = 'integer' AND (${column} BETWEEN 1 AND ${String(HIGHEST_FIRST_EVENT_NUMBER)} OR ${column} - 1 IN (SELECT earlier.sequence FROM ${restrictionsTable} AS earlier WHERE earlier.sequence >= ${String(HIGHEST_FIRST_EVENT_NUMBER)})))`;

const isLatestStopOf = (standing: string): string =>
  `EXISTS (SELECT 1 FROM ${restrictionsTable} WHERE id = ${standing}.stop_id AND event = 'stop' AND scope_key = ${standing}.scope_key AND sequence = ${standing}.stop_number) AND NOT EXISTS (SELECT 1 FROM ${restrictionsTable} WHERE event = 'stop' AND scope_key = ${standing}.scope_key AND ${isEventNumber('sequence')} AND sequence > ${standing}.stop_number)`;

const isLiftedBy = (standing: string): string =>
  `EXISTS (SELECT 1 FROM ${restrictionsTable} WHERE id = ${standing}.lifted_by AND event = 'resume' AND scope_key = ${standing}.scope_key AND sequence = ${standing}.lifted_number AND sequence > ${standing}.stop_number)`;

const highestNumber = `SELECT coalesce(max(number), 0) FROM (${[
  [restrictionsTable, 'sequence'] as const,
  [standingsTable, 'stop_number'] as const,
  [standingsTable, 'lifted_number'] as const,
]
  .map(
    ([table, column]) =>
      `SELECT max(${column}) AS number FROM ${table} WHERE ${isEventNumber(column)}`,
  )
  .join(' UNION ALL ')})`;

export interface EmergencyStandingPersistenceDefinition {
  readonly factId: EmergencyFactId;
  readonly tableName: string;
  readonly statements: readonly [string, ...string[]];
}

export const EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS: readonly EmergencyStandingPersistenceDefinition[] =
  [
    {
      factId: EMERGENCY_FACT_IDS.restrictions,
      tableName: restrictionsTable,
      statements: neverChanges(restrictionsTable, 'a recorded stop or resume never changes'),
    },
    {
      factId: EMERGENCY_FACT_IDS.standings,
      tableName: standingsTable,
      statements: [
        createTable(standingsTable, [
          'scope_key TEXT PRIMARY KEY NOT NULL CHECK (length(scope_key) > 0)',
          `stop_id TEXT NOT NULL REFERENCES ${restrictionsTable} (id) CHECK ${generatedIdCheck('stop_id', 'emr')}`,
          `stop_number INTEGER NOT NULL CHECK ${positiveIntegerCheck('stop_number')}`,
          `lifted_by TEXT REFERENCES ${restrictionsTable} (id) CHECK (lifted_by IS NULL OR ${generatedIdCheck('lifted_by', 'emr')})`,
          `lifted_number INTEGER CHECK (lifted_number IS NULL OR ${positiveIntegerCheck('lifted_number')})`,
          'CHECK ((lifted_by IS NULL) = (lifted_number IS NULL))',
        ]),
        `INSERT INTO ${standingsTable} (scope_key, stop_id, stop_number, lifted_by, lifted_number) SELECT stop.scope_key, stop.id, stop.sequence, lift.id, lift.sequence FROM ${restrictionsTable} AS stop LEFT JOIN ${restrictionsTable} AS lift ON lift.sequence = (SELECT min(sequence) FROM ${restrictionsTable} WHERE event = 'resume' AND scope_key = stop.scope_key AND sequence > stop.sequence) WHERE stop.event = 'stop' AND stop.sequence = (SELECT max(sequence) FROM ${restrictionsTable} WHERE event = 'stop' AND scope_key = stop.scope_key)`,
        refusingTrigger({
          name: `${standingsTable}_starts_stopped`,
          before: 'INSERT',
          on: standingsTable,
          when: `NEW.lifted_by IS NOT NULL OR NOT (${isLatestStopOf('NEW')})`,
          message: 'a scope starts as stopped by its latest recorded stop',
        }),
        refusingTrigger({
          name: `${standingsTable}_follows_records`,
          before: 'UPDATE',
          on: standingsTable,
          when: `NEW.scope_key IS NOT OLD.scope_key OR NOT (${isLatestStopOf('NEW')}) OR (NEW.lifted_by IS NOT NULL AND NOT ${isLiftedBy('NEW')})`,
          message: 'a scope is stopped by its latest stop until a recorded resume lifts that stop',
        }),
        refusingTrigger({
          name: `${standingsTable}_kept`,
          before: 'DELETE',
          on: standingsTable,
          message: 'the standing of a scope is kept',
        }),
      ],
    },
    {
      factId: EMERGENCY_FACT_IDS.actionNumbers,
      tableName: actionNumbersTable,
      statements: [
        createTable(actionNumbersTable, [
          `action_id TEXT PRIMARY KEY NOT NULL REFERENCES ${actionsTable} (id)`,
          "accepted_after INTEGER NOT NULL CHECK (typeof(accepted_after) = 'integer' AND accepted_after >= 0)",
        ]),
        `INSERT INTO ${actionNumbersTable} (action_id, accepted_after) SELECT id, (${highestNumber}) FROM ${actionsTable}`,
        `CREATE TRIGGER ${actionNumbersTable}_assigned AFTER INSERT ON ${actionsTable} BEGIN INSERT INTO ${actionNumbersTable} (action_id, accepted_after) VALUES (NEW.id, (${highestNumber})); END`,
        ...neverChanges(actionNumbersTable, 'the number of an accepted action never changes'),
      ],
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

export type EmergencyResumeResult =
  | { readonly kind: 'resumed'; readonly restriction: EmergencyResumeEvent }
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
  readonly fact: 'restriction' | 'standing' | 'grant' | 'self_stop_setting';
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
  recorded_at: recordedAtSchema,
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
  row: StoredColumns,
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
      throw new RefusedValueError(`unknown emergency authority ${String(unreachable)}`);
    }
  }
};

const eventFromRow = (row: StoredRow) =>
  row.decode('stop record', (row): EmergencyEvent => {
    const parsed = storedEventSchema.safeParse(row);
    if (!parsed.success) throw storedFactError('restriction', row, 'id');
    const stored = parsed.data;
    const scope = storedScope(stored, () => storedFactError('restriction', row, 'id'));
    const authority = storedAuthority(stored);
    if (authority === undefined) throw storedFactError('restriction', row, 'id');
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
  });

const grantFromRow = (row: StoredRow) =>
  row.decode('stop permission', (row): EmergencyGrant => {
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
  });

type EmergencyPermission = Pick<EmergencyGrant, 'id' | 'scope'>;

const storedPermissionSchema = storedGrantSchema.pick({
  id: true,
  scope_kind: true,
  scope_key: true,
  scope_json: true,
});

const permissionFromRow = (row: StoredRow) =>
  row.decode('stop permission', (row): EmergencyPermission => {
    const parsed = storedPermissionSchema.safeParse(row);
    if (!parsed.success) throw storedFactError('grant', row, 'id');
    return {
      id: emergencyGrantId(parsed.data.id),
      scope: storedScope(parsed.data, () => storedFactError('grant', row, 'id')),
    };
  });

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

const nextEventSequence = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
): number =>
  access
    .queryRows(context, `SELECT (${highestNumber}) + 1 AS next`)
    .only.column('count', 'next', z.number().int());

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

const selfStopEnabledOfRow = (row: StoredRow) =>
  row.column('self-stop setting', 'enabled', storedSettingSchema.shape.enabled);

const selfStopSettingFromRow = (row: StoredRow) =>
  row.decode('self-stop setting', (row): SelfStopSetting => {
    const parsed = storedSettingSchema.safeParse(row);
    if (!parsed.success) throw storedFactError('self_stop_setting', row, 'principal_id');
    return {
      kind: 'stored',
      enabled: parsed.data.enabled === 1,
      version: parsed.data.version,
      setByHumanId: humanId(parsed.data.set_by_human_id),
      recordedAt: parsed.data.recorded_at,
    };
  });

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
    `SELECT principal_id, enabled, version, set_by_human_id, recorded_at FROM ${selfStopSettingsTable} WHERE principal_kind = ? AND principal_id = ?`,
    [input.principalKind, input.principalId],
  ).first;
  return row === undefined ? { kind: 'default', enabled: true } : selfStopSettingFromRow(row);
};

export const listActiveEmergencyGrants = (
  context: TransactionContext,
  input: { readonly access: EmergencyPersistenceAccess; readonly holderHumanId: HumanId },
): readonly AttemptedRead<EmergencyGrant>[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${grantColumns} FROM ${grantsTable} WHERE holder_human_id = ? AND status <> 'revoked' ORDER BY rowid`,
      [input.holderHumanId],
    )
    .each((row) => grantFromRow(row));

const workspaceOfRow = (row: StoredRow) => row.column('user', 'workspace_id', z.string());

const principalWorkspace = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scope: EmergencySelfScope,
): string | null => {
  const row = access.queryRows(
    context,
    'SELECT workspace_id FROM stendar_identity_non_human_principals WHERE id = ? AND kind = ?',
    [scope.principalId, scope.principalKind],
  ).first;
  return row === undefined ? null : workspaceOfRow(row);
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
): readonly EmergencyPermission[] => {
  const { scope } = input;
  const grants = access
    .queryRows(
      context,
      `SELECT id, scope_kind, scope_key, scope_json FROM ${grantsTable} WHERE holder_human_id = ? AND capability = ? AND status = 'active' ORDER BY rowid`,
      [input.holder, input.capability],
    )
    .each((row) => permissionFromRow(row))
    .flatMap((read) => (read.kind === 'read' ? [read.fact] : []));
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
  const setting = access.queryRows(
    context,
    `SELECT enabled FROM ${selfStopSettingsTable} WHERE principal_kind = ? AND principal_id = ?`,
    [principal.principalKind, principal.principalId],
  ).first;
  return derivedSelfStopAllowed({
    principal,
    targetScope: scope,
    selfStopEnabled: setting === undefined || selfStopEnabledOfRow(setting) === 1,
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

const emergencyEventRow = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly principal: EmergencyPrincipal;
    readonly workspaceId: string;
    readonly event: EmergencyEvent['event'];
    readonly idempotencyKey: string;
  },
): StoredRow | undefined =>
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
  ).first;

const storedStandingSchema = z
  .object({
    scope_key: EmergencyScopeKeySchema,
    stop_id: EmergencyRestrictionIdSchema,
    stop_number: z.number().int().positive(),
    lifted_by: EmergencyRestrictionIdSchema.nullable(),
    lifted_number: z.number().int().positive().nullable(),
  })
  .refine(({ stop_number: stopNumber, lifted_by: liftedBy, lifted_number: liftedNumber }) =>
    liftedBy === null ? liftedNumber === null : liftedNumber !== null && liftedNumber > stopNumber,
  );

type Standing =
  | {
      readonly kind: 'stopped' | 'lifted';
      readonly stopId: EmergencyRestrictionId;
      readonly stopNumber: number;
    }
  | { readonly kind: 'unreadable' };

const standingFromRow = (row: StoredRow) =>
  row.decode(
    'stop',
    (row): { readonly scope: StoredEmergencyScope; readonly standing: Standing } => {
      const stored = storedStandingSchema.safeParse(row);
      return {
        scope: emergencyScopeFromKey(row.scope_key),
        standing: stored.success
          ? {
              kind: stored.data.lifted_by === null ? 'stopped' : 'lifted',
              stopId: emergencyRestrictionId(stored.data.stop_id),
              stopNumber: stored.data.stop_number,
            }
          : { kind: 'unreadable' },
      };
    },
  );

const standingColumns = 'scope_key, stop_id, stop_number, lifted_by, lifted_number';

const misplacedStanding = (row: StoredRow) =>
  row.decode('stop record', (row): string => {
    const record = z
      .object({ standing_key: z.string(), scope_key: z.string(), scope_json: z.string() })
      .parse(row);
    const scope = EmergencyScopeSchema.parse(parseJsonAnySpelling(record.scope_json));
    if (emergencyScopeKey(scope) !== record.scope_key) {
      throw new StoredFactError({ message: 'invalid scope_key' });
    }
    return record.standing_key;
  });

const readMisplacedStandings = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
): readonly string[] =>
  readableAmong(
    access
      .queryRows(
        context,
        `SELECT standing.scope_key AS standing_key, record.scope_key, record.scope_json FROM ${restrictionsTable} AS record JOIN ${standingsTable} AS standing ON standing.stop_id = record.id AND standing.scope_key <> record.scope_key`,
      )
      .each((row) => misplacedStanding(row)),
  );

const readStandingsExcept = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  misplaced: readonly string[],
) =>
  access
    .queryRows(context, `SELECT ${standingColumns} FROM ${standingsTable}`)
    .map((row) => standingFromRow(row))
    .map(({ scope, standing }) => ({
      scope:
        scope !== 'unreadable' && misplaced.includes(emergencyScopeKey(scope))
          ? ('unreadable' as const)
          : scope,
      standing,
    }));

export const readStandings = (context: TransactionContext, access: EmergencyPersistenceAccess) =>
  readStandingsExcept(context, access, readMisplacedStandings(context, access));

export type Standings = ReturnType<typeof readStandings>;

const standingOf = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scopeKey: string,
): Standing | null => {
  const row = access.queryRows(
    context,
    `SELECT ${standingColumns} FROM ${standingsTable} WHERE scope_key = ?`,
    [scopeKey],
  ).first;
  return row === undefined ? null : standingFromRow(row).standing;
};

export type StopInForce = Pick<EmergencyRestriction, 'id' | 'scopeKey'>;

export type ScopeStanding =
  | { readonly kind: 'stopped'; readonly restriction: StopInForce }
  | { readonly kind: 'lifted' | 'unreadable' | 'missing' };

export const readScopeStanding = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scope: EmergencyScope,
): ScopeStanding => {
  const scopeKey = emergencyScopeKey(scope);
  const standing = standingOf(context, access, scopeKey);
  return standing?.kind === 'stopped'
    ? { kind: 'stopped', restriction: { id: standing.stopId, scopeKey } }
    : { kind: standing?.kind ?? 'missing' };
};

export interface HoldingStop {
  readonly restrictionId: EmergencyRestrictionId;
  readonly scopeKey: string;
}

const acceptedAfterOfRow = (row: StoredRow) =>
  row.decode('stop', (row): number => {
    const { accepted_after: number, highest } = z
      .object({ accepted_after: z.number().int().nonnegative(), highest: z.number().int() })
      .parse({ accepted_after: row.accepted_after, highest: row.highest });
    if (number > highest) throw new StoredFactError({ message: 'invalid accepted_after' });
    return number;
  });

const acceptedAfter = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  actionId: string,
): AttemptedRead<number> | null => {
  const row = access.queryRows(
    context,
    `SELECT action_id, accepted_after, (${highestNumber}) AS highest FROM ${actionNumbersTable} WHERE action_id = ?`,
    [actionId],
  ).first;
  return row === undefined ? null : attemptRead(() => acceptedAfterOfRow(row));
};

type HoldingSubject = {
  readonly access: EmergencyPersistenceAccess;
  readonly actionId: string | null;
} & EmergencyActionSubject;

export const stopHoldingAmong = (
  context: TransactionContext,
  standings: Standings,
  { access, actionId, ...subject }: HoldingSubject,
): HoldingStop | null => {
  const covering = standings.filter(
    ({ scope }) => scope === 'unreadable' || restrictionAppliesTo(scope, subject),
  );
  if (covering.length === 0) return null;
  const number = actionId === null ? null : acceptedAfter(context, access, actionId);
  const accepted =
    actionId === null ? Number.POSITIVE_INFINITY : number?.kind === 'read' ? number.fact : null;
  let isKnown = true;
  for (const { scope, standing } of covering) {
    if (scope === 'unreadable' || standing.kind === 'unreadable') isKnown = false;
    else if (standing.kind === 'stopped' || (accepted !== null && standing.stopNumber > accepted)) {
      return { restrictionId: standing.stopId, scopeKey: emergencyScopeKey(scope) };
    }
  }
  if (!isKnown || accepted === null) {
    const failure = new EmergencyStoredFactError({
      fact: 'standing',
      id: isKnown ? (actionId ?? '') : '',
    });
    if (isKnown && number?.kind === 'unreadable') throw damagedToo(number, failure);
    throw damaged(context, 'stop', failure, actionId === null ? {} : { actionId });
  }
  return null;
};

export const stopHolding = (
  context: TransactionContext,
  input: HoldingSubject,
): HoldingStop | null => stopHoldingAmong(context, readStandings(context, input.access), input);

const scopeKeyOfRow = (row: StoredRow) => row.column('stop record', 'scope_key', z.string());

export type StopKeyUse = 'unused' | 'recorded' | 'bound-to-other-scope';

export const lookupStopKey = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly principal: EmergencyPrincipal;
    readonly scope: EmergencyScope;
    readonly workspaceId: string;
    readonly idempotencyKey: string;
  },
): StopKeyUse => {
  const row = emergencyEventRow(context, { ...input, event: 'stop' });
  if (row === undefined) return 'unused';
  return scopeKeyOfRow(row) === emergencyScopeKey(input.scope)
    ? 'recorded'
    : 'bound-to-other-scope';
};

const lookupResumeEvent = (
  context: TransactionContext,
  input: Omit<Parameters<typeof emergencyEventRow>[1], 'event'>,
): EmergencyResumeEvent | null => {
  const row = emergencyEventRow(context, { ...input, event: 'resume' });
  if (row === undefined) return null;
  const found = eventFromRow(row);
  if (isResumeEvent(found)) return found;
  throw damaged(
    context,
    'stop record',
    new EmergencyStoredFactError({ fact: 'restriction', id: found.id }),
  );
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
  const stop = {
    id: newEmergencyRestrictionId(),
    sequence: nextEventSequence(context, access),
    event: 'stop' as const,
    scope,
    scopeKey,
    actor,
    authority,
    idempotency: { ...idempotency, intentDigest: canonicalJsonSha256({ scopeKey }) },
    recordedAt: input.recordedAt,
  };
  insertEvent(context, access, stop);
  access.execute(
    context,
    `INSERT INTO ${standingsTable} (scope_key, stop_id, stop_number) VALUES (?, ?, ?) ON CONFLICT (scope_key) DO UPDATE SET stop_id = excluded.stop_id, stop_number = excluded.stop_number, lifted_by = NULL, lifted_number = NULL`,
    [scopeKey, stop.id, stop.sequence],
  );
  return stop;
};

const latestStopFromRow = (row: StoredRow) =>
  row.decode('stop record', (row) => z.object({ id: z.string(), sequence: z.number() }).parse(row));

const latestStopOf = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  scopeKey: string,
) =>
  latestStopFromRow(
    access.queryRows(
      context,
      `SELECT id, sequence FROM ${restrictionsTable} WHERE scope_key = ? AND event = 'stop' AND ${isEventNumber('sequence')} ORDER BY sequence DESC LIMIT 1`,
      [scopeKey],
    ).only,
  );

export const resumeScope = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly principal: EmergencyPrincipal;
    readonly scope: EmergencyScope;
    readonly idempotency: EmergencyIdempotency;
    readonly recordedAt: string;
    readonly appendAudit: (context: TransactionContext, record: EmergencyResumeAuditRecord) => void;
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
  const intentDigest = canonicalJsonSha256({ scopeKey, event: 'resume' });
  const standing = standingOf(context, access, scopeKey);
  const stoppedNow = standing !== null && standing.kind !== 'lifted';
  const existing = lookupResumeEvent(context, {
    access,
    principal,
    workspaceId: idempotency.workspaceId,
    idempotencyKey: idempotency.idempotencyKey,
  });
  if (existing !== null) {
    return existing.idempotency.intentDigest === intentDigest &&
      existing.idempotency.operationContractDigest === idempotency.operationContractDigest &&
      !stoppedNow
      ? { kind: 'resumed', restriction: existing }
      : { kind: 'idempotency_conflict' };
  }
  const grant = coveringGrants(context, access, {
    holder: principal.principalId,
    capability: 'resume',
    scope,
  })[0];
  if (grant === undefined) return { kind: 'forbidden' };
  if (!stoppedNow) {
    return { kind: 'not_stopped' };
  }
  const lifted = latestStopOf(context, access, scopeKey);
  const restriction: EmergencyResumeEvent = {
    id: newEmergencyRestrictionId(),
    sequence: nextEventSequence(context, access),
    event: 'resume',
    scope,
    scopeKey,
    actor: principal,
    authority: { kind: 'emergency_grant', grantId: grant.id },
    idempotency: { ...idempotency, intentDigest },
    recordedAt: input.recordedAt,
  };
  insertEvent(context, access, restriction);
  access.execute(
    context,
    `UPDATE ${standingsTable} SET stop_id = ?, stop_number = ?, lifted_by = ?, lifted_number = ? WHERE scope_key = ?`,
    [lifted.id, lifted.sequence, restriction.id, restriction.sequence, scopeKey],
  );
  input.appendAudit(context, {
    id: `authority-emergency-resume-${restriction.id}`,
    recordedAt: input.recordedAt,
    scope: auditWorkspace,
    eventType: EMERGENCY_RESUME_EVENT_TYPE,
    actorId: humanId(principal.principalId),
    evidence: { restrictionId: restriction.id, scopeKey },
  });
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
  const read = attemptRead(() =>
    readSelfStopSetting(context, { access, principalKind, principalId }),
  );
  const replaced = read.kind === 'unreadable' ? 1 : 0;
  const currentVersion =
    read.kind === 'unreadable'
      ? input.expectedVersion
      : read.fact.kind === 'stored'
        ? read.fact.version
        : 0;
  if (read.kind === 'read' && currentVersion !== input.expectedVersion) {
    return {
      kind: 'version_conflict',
      setting: { principalKind, principalId, enabled: read.fact.enabled, version: currentVersion },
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
    `INSERT INTO ${selfStopSettingsTable} (principal_kind, principal_id, enabled, version, set_by_human_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (principal_kind, principal_id) DO UPDATE SET enabled = excluded.enabled, version = excluded.version, set_by_human_id = excluded.set_by_human_id, recorded_at = excluded.recorded_at WHERE version = ? OR ? = 1`,
    [
      principalKind,
      principalId,
      enabled ? 1 : 0,
      setting.version,
      input.humanId,
      input.recordedAt,
      currentVersion,
      replaced,
    ],
  );
  input.appendAudit(context, {
    id: `authority-emergency-self-stop-configure-${randomBytes(16).toString('hex')}`,
    recordedAt: input.recordedAt,
    scope: workspace,
    eventType: EMERGENCY_SELF_STOP_CONFIGURE_EVENT_TYPE,
    actorId: input.humanId,
    evidence: setting,
  });
  return { kind: 'set', setting };
};

const recordedStop = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  stopId: EmergencyRestrictionId,
): AttemptedRead<EmergencyRestriction> =>
  attemptPart(context, 'stop record', () => {
    const event = eventFromRow(
      access.queryRows(context, `SELECT ${eventColumns} FROM ${restrictionsTable} WHERE id = ?`, [
        stopId,
      ]).only,
    );
    if (isRestriction(event)) return event;
    throw damaged(
      context,
      'stop record',
      new EmergencyStoredFactError({ fact: 'restriction', id: stopId }),
    );
  });

export type ActiveStop = StopInForce & {
  readonly scope: EmergencyScope;
  readonly record: AttemptedRead<Pick<EmergencyRestriction, 'actor' | 'recordedAt'>>;
};

export interface ActiveStops {
  readonly restrictions: readonly ActiveStop[];
  readonly unreadableScopes: readonly StoredEmergencyScope[];
}

export const listActiveStops = (
  context: TransactionContext,
  { access }: { readonly access: EmergencyPersistenceAccess },
): ActiveStops => {
  const restrictions: (ActiveStop & { readonly number: number })[] = [];
  const unreadableScopes: StoredEmergencyScope[] = [];
  const misplaced = attemptPart(context, 'stop record', () =>
    readMisplacedStandings(context, access),
  );
  for (const { scope, standing } of readStandingsExcept(
    context,
    access,
    misplaced.kind === 'read' ? misplaced.fact : [],
  )) {
    if (scope === 'unreadable' || standing.kind === 'unreadable') {
      unreadableScopes.push(scope);
    } else if (standing.kind === 'stopped') {
      restrictions.push({
        id: standing.stopId,
        number: standing.stopNumber,
        scope,
        scopeKey: emergencyScopeKey(scope),
        record: recordedStop(context, access, standing.stopId),
      });
    }
  }
  return {
    restrictions: restrictions
      .toSorted((left, right) => left.number - right.number)
      .map(({ number: _number, ...stop }) => stop),
    unreadableScopes,
  };
};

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
      `SELECT id, scope_kind, scope_key, scope_json FROM ${grantsTable} WHERE holder_human_id = ? AND capability = ? AND scope_key = ? AND status = 'active' ORDER BY rowid`,
      [input.holderHumanId, input.capability, emergencyScopeKey(input.scope)],
    )
    .each((row) => permissionFromRow(row))
    .flatMap((grant) => (grant.kind === 'read' ? [grant.fact.id] : []))
    .slice(0, input.limit);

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

const revokedGrantId = (row: StoredRow) =>
  row.decode('stop permission', (row) => emergencyGrantId(z.string().parse(row.id)));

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
      `UPDATE ${grantsTable} SET status = 'revoked' WHERE holder_human_id = ? AND capability = ? AND scope_key = ? AND status = 'active' RETURNING id`,
      [input.holderHumanId, input.capability, scopeKey],
    )
    .each((row) => revokedGrantId(row));
  if (grants.length === 0) return { kind: 'none_active' };
  const auditWorkspace =
    emergencyScopeWorkspace(context, { access: input.access, scope: input.scope }) ??
    input.workspaceId;
  for (const id of readableAmong(grants)) {
    input.appendAudit(context, {
      id: `authority-emergency-grant-revoke-${id}`,
      recordedAt: input.recordedAt,
      scope: auditWorkspace,
      eventType: EMERGENCY_GRANT_REVOKE_EVENT_TYPE,
      actorId: input.humanId,
      evidence: {
        emergencyGrantId: id,
        holderHumanId: input.holderHumanId,
        capability: input.capability,
        scopeKey,
      },
    });
  }
  return { kind: 'revoked', revokedCount: grants.length };
};
