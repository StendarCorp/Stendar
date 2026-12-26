import { Data } from 'effect';
import { z } from 'zod';
import { parseJsonAnySpelling } from '../../contracts/index.js';
import { compareDecimal } from '../../contracts/decimal.js';
import { rankOrder, type Order } from '../../contracts/fact-order.js';
import {
  decidedByEvidence,
  setterColumnCheck,
  type OwnerDecidedThrough,
} from '../../contracts/operation-contract.js';
import {
  canonicalDecimalCheck,
  safeTokenCheck,
  sqlList,
} from '../../contracts/persistence-checks.js';
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../../identity/index.js';
import type { TransactionContext } from '../../resources/index.js';
import { ACTIONS_APPROVE_ON_CARD_SCOPE, holdsCardScope } from '../proposals/index.js';
import {
  AGENT_CARD_APPROVALS_KINDS,
  AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS,
  AGENT_CARD_CAP_KINDS,
  AgentCardApprovalsSchema,
  agentCardApprovalsState,
  type AgentCardApprovals,
  type AgentCardApprovalsCarriedFrom,
  type AgentCardApprovalsListed,
  type AgentCardApprovalsListInput,
  type AgentCardApprovalsRequest,
  type AgentCardApprovalsSetResult,
  type AgentCardApprovalsSetting,
  type CardApprovalClock,
  APPROVAL_VALIDITY_KINDS,
  CARD_APPROVAL_CAP_KINDS,
  CardApprovalCapSchema,
  type CardApprovalCap,
  type CardApprovalCapSetting,
  ApprovalSettingKeySchema,
  ApprovalSettingValueSchema,
  EXCHANGE_APPROVAL_VALIDITY_DEFAULT_MILLISECONDS,
  type ApprovalSettingKey,
  type ApprovalSettingValue,
  type ApprovalValidity,
  type ApprovalValidityKind,
  type ApprovalValiditySource,
} from './index.js';

export const APPROVAL_SETTINGS_FACT_ID = 'authority.approval-settings' as const;

export const APPROVAL_SETTINGS_SET_EVENT_TYPE = 'authority.approval-settings.set' as const;

export const CARD_APPROVAL_CAP_FACT_ID = 'authority.card-approval-cap' as const;

export const CARD_APPROVAL_CAP_SET_EVENT_TYPE = 'authority.card-approval-cap.set' as const;

export interface ApprovalSettingsPersistenceDefinition {
  readonly factId: typeof APPROVAL_SETTINGS_FACT_ID | typeof CARD_APPROVAL_CAP_FACT_ID;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface ApprovalSettingsPersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => readonly Readonly<Record<string, unknown>>[];
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

const settingsTable = 'stendar_authority_approval_settings';

const cardCapTable = 'stendar_authority_card_approval_cap';

const effectTypeKeyPrefix = 'effect_type:';

const settingKeyCheck = `(setting_key = 'global' OR (length(setting_key) BETWEEN ${String(effectTypeKeyPrefix.length + 1)} AND ${String(effectTypeKeyPrefix.length + 64)} AND setting_key GLOB '${effectTypeKeyPrefix}[a-z]*' AND substr(setting_key, ${String(effectTypeKeyPrefix.length + 1)}) NOT GLOB '*[^a-z0-9_]*'))`;

const positiveIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;

export const APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS: readonly ApprovalSettingsPersistenceDefinition[] =
  [
    {
      factId: APPROVAL_SETTINGS_FACT_ID,
      tableName: settingsTable,
      createStatement: `CREATE TABLE IF NOT EXISTS ${settingsTable} (${[
        `setting_key TEXT PRIMARY KEY CHECK ${settingKeyCheck}`,
        `validity_kind TEXT NOT NULL CHECK (validity_kind IN (${sqlList(APPROVAL_VALIDITY_KINDS)}))`,
        'milliseconds INTEGER',
        `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
        `set_by_human_id TEXT NOT NULL CHECK ${safeTokenCheck('set_by_human_id')}`,
        'recorded_at TEXT NOT NULL CHECK (length(recorded_at) > 0)',
        `CHECK ((validity_kind = 'milliseconds' AND ${positiveIntegerCheck('milliseconds')} AND milliseconds <= ${String(Number.MAX_SAFE_INTEGER)}) OR (validity_kind <> 'milliseconds' AND milliseconds IS NULL))`,
      ].join(', ')})`,
    },
  ];

export const CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS: readonly ApprovalSettingsPersistenceDefinition[] =
  [
    {
      factId: CARD_APPROVAL_CAP_FACT_ID,
      tableName: cardCapTable,
      createStatement: `CREATE TABLE IF NOT EXISTS ${cardCapTable} (${[
        "singleton INTEGER PRIMARY KEY CHECK (typeof(singleton) = 'integer' AND singleton = 1)",
        `cap_kind TEXT NOT NULL CHECK (cap_kind IN (${sqlList(CARD_APPROVAL_CAP_KINDS)}))`,
        `amount TEXT CHECK (amount IS NULL OR ${canonicalDecimalCheck('amount')})`,
        `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
        `set_by_human_id TEXT NOT NULL CHECK ${safeTokenCheck('set_by_human_id')}`,
        'recorded_at TEXT NOT NULL CHECK (length(recorded_at) > 0)',
        "CHECK ((cap_kind = 'bounded' AND amount IS NOT NULL) OR (cap_kind = 'unbounded' AND amount IS NULL))",
      ].join(', ')})`,
    },
  ];

export class ApprovalSettingsStoredFactError extends Data.TaggedError(
  'ApprovalSettingsStoredFactError',
)<{ readonly settingKey: string; readonly cause?: unknown }> {}

export interface ApprovalSetting {
  readonly settingKey: ApprovalSettingKey;
  readonly value: ApprovalSettingValue;
  readonly version: number;
}

export interface ResolvedApprovalValidity {
  readonly validity: ApprovalValidity;
  readonly source: ApprovalValiditySource;
}

export type ApprovalSettingSetResult =
  | { readonly kind: 'set'; readonly setting: ApprovalSetting }
  | { readonly kind: 'version_conflict'; readonly setting: ApprovalSetting }
  | { readonly kind: 'invalid_key' };

const setterAssociationColumn = (factId: string, table: string) =>
  ({
    factId,
    tableName: table,
    createStatement: `ALTER TABLE ${table} ADD COLUMN set_through_association_id TEXT ${setterColumnCheck('set_through_association_id')}`,
  }) as const;

export const APPROVAL_SETTINGS_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS = [
  setterAssociationColumn(APPROVAL_SETTINGS_FACT_ID, settingsTable),
] as const;

export const CARD_APPROVAL_CAP_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS = [
  setterAssociationColumn(CARD_APPROVAL_CAP_FACT_ID, cardCapTable),
] as const;

export interface ApprovalSettingsAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof APPROVAL_SETTINGS_SET_EVENT_TYPE;
  readonly actorId: string;
  readonly evidence: {
    readonly settingKey: ApprovalSettingKey;
    readonly validityKind: ApprovalValidityKind;
    readonly milliseconds: number | null;
    readonly version: number;
  };
}

type Row = Readonly<Record<string, unknown>>;

const storedSettingSchema = z.object({
  settingKey: ApprovalSettingKeySchema,
  value: ApprovalSettingValueSchema,
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

const settingFromRow = (row: Row): ApprovalSetting => {
  const parsed = storedSettingSchema.safeParse({
    settingKey: row.setting_key,
    value: {
      kind: row.validity_kind,
      ...(row.milliseconds === null ? {} : { milliseconds: row.milliseconds }),
    },
    version: row.version,
  });
  if (!parsed.success) {
    throw new ApprovalSettingsStoredFactError({
      settingKey: typeof row.setting_key === 'string' ? row.setting_key : '',
      cause: parsed.error,
    });
  }
  return parsed.data;
};

const settingColumns = 'setting_key, validity_kind, milliseconds, version';

const unsetSetting = (settingKey: ApprovalSettingKey): ApprovalSetting => ({
  settingKey,
  value: { kind: 'default' },
  version: 0,
});

const readSetting = (
  context: TransactionContext,
  access: ApprovalSettingsPersistenceAccess,
  settingKey: ApprovalSettingKey,
): ApprovalSetting => {
  const row = access.queryRows(
    context,
    `SELECT ${settingColumns} FROM ${settingsTable} WHERE setting_key = ?`,
    [settingKey],
  )[0];
  return row === undefined ? unsetSetting(settingKey) : settingFromRow(row);
};

export const readApprovalSettings = (
  context: TransactionContext,
  input: { readonly access: ApprovalSettingsPersistenceAccess },
): readonly ApprovalSetting[] =>
  input.access
    .queryRows(context, `SELECT ${settingColumns} FROM ${settingsTable} ORDER BY setting_key`)
    .map(settingFromRow);

export const resolveApprovalValidity = (
  context: TransactionContext,
  input: {
    readonly access: ApprovalSettingsPersistenceAccess;
    readonly effectType: string;
    readonly override: ApprovalValidity | null;
  },
): ResolvedApprovalValidity => {
  if (input.override !== null) return { validity: input.override, source: 'approval' };
  const { value } = readSetting(context, input.access, `${effectTypeKeyPrefix}${input.effectType}`);
  if (value.kind !== 'default') return { validity: value, source: 'effect_type' };
  return resolveGlobalApprovalValidity(context, { access: input.access });
};

const resolveGlobalApprovalValidity = (
  context: TransactionContext,
  input: { readonly access: ApprovalSettingsPersistenceAccess },
): ResolvedApprovalValidity => {
  const { value } = readSetting(context, input.access, 'global');
  if (value.kind !== 'default') return { validity: value, source: 'global' };
  return {
    validity: {
      kind: 'milliseconds',
      milliseconds: EXCHANGE_APPROVAL_VALIDITY_DEFAULT_MILLISECONDS,
    },
    source: 'default',
  };
};

export type GovernedApprovalValidity =
  | {
      readonly kind: 'governed';
      readonly follows: 'own-setting' | 'installation-wide';
      readonly validity: ApprovalValidity;
    }
  | { readonly kind: 'invalid-key' };

const governed = (
  resolved: ResolvedApprovalValidity,
  follows: GovernedApprovalValidity & { readonly kind: 'governed' } extends infer G
    ? G extends { readonly follows: infer F }
      ? F
      : never
    : never,
): GovernedApprovalValidity => ({ kind: 'governed', follows, validity: resolved.validity });

export const approvalValidityGovernedBy = (
  context: TransactionContext,
  input: { readonly access: ApprovalSettingsPersistenceAccess; readonly settingKey: string },
): GovernedApprovalValidity => {
  if (input.settingKey === 'global') {
    return governed(
      resolveGlobalApprovalValidity(context, { access: input.access }),
      'own-setting',
    );
  }
  const parsed = ApprovalSettingKeySchema.safeParse(input.settingKey);
  if (!parsed.success) return { kind: 'invalid-key' };
  const resolved = resolveApprovalValidity(context, {
    access: input.access,
    effectType: input.settingKey.slice(effectTypeKeyPrefix.length),
    override: null,
  });
  return governed(
    resolved,
    resolved.source === 'effect_type' ? 'own-setting' : 'installation-wide',
  );
};

const validityRank = rankOrder<ApprovalValidity>((validity) =>
  validity.kind === 'no_expiry' ? Number.POSITIVE_INFINITY : validity.milliseconds,
);

export const approvalValidityOrder: Order<GovernedApprovalValidity> = (before, after) => {
  if (before.kind !== 'governed' || after.kind !== 'governed') return 'unknown';
  if (before.follows !== after.follows) return 'unknown';
  return validityRank(before.validity, after.validity);
};

export const cardApprovalCapOrder: Order<CardApprovalCapSetting> = (before, after) => {
  const capOf = (setting: CardApprovalCapSetting): CardApprovalCap =>
    setting.kind === 'set' ? setting.cap : { kind: 'unbounded' };
  const earlier = capOf(before);
  const later = capOf(after);
  if (earlier.kind === 'unbounded') return later.kind === 'unbounded' ? 'unchanged' : 'narrows';
  if (later.kind === 'unbounded') return 'widens';
  const compared = compareDecimal(later.amount, earlier.amount);
  if (compared > 0) return 'widens';
  return compared < 0 ? 'narrows' : 'unchanged';
};

const recordedAtSchema = z.iso.datetime({ offset: true });

export const setApprovalSetting = (
  context: TransactionContext,
  input: {
    readonly access: ApprovalSettingsPersistenceAccess;
    readonly humanId: HumanId;
    readonly settingKey: string;
    readonly value: ApprovalSettingValue;
    readonly expectedVersion: number;
    readonly throughAssociation?: OwnerDecidedThrough | null;
    readonly recordedAt: string;
    readonly appendAudit: (
      context: TransactionContext,
      record: ApprovalSettingsAuditRecord,
    ) => void;
  },
): ApprovalSettingSetResult => {
  const key = ApprovalSettingKeySchema.safeParse(input.settingKey);
  if (!key.success) return { kind: 'invalid_key' };
  const value = ApprovalSettingValueSchema.safeParse(input.value);
  if (!value.success) {
    throw new TypeError('approval setting value must be milliseconds, no_expiry, or default');
  }
  if (!recordedAtSchema.safeParse(input.recordedAt).success) {
    throw new TypeError('approval setting time must be an offset datetime');
  }
  const current = readSetting(context, input.access, key.data);
  if (current.version !== input.expectedVersion) {
    return { kind: 'version_conflict', setting: current };
  }
  const setting: ApprovalSetting = {
    settingKey: key.data,
    value: value.data,
    version: current.version + 1,
  };
  const milliseconds = setting.value.kind === 'milliseconds' ? setting.value.milliseconds : null;
  input.access.execute(
    context,
    `INSERT INTO ${settingsTable} (setting_key, validity_kind, milliseconds, version, set_by_human_id, set_through_association_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (setting_key) DO UPDATE SET validity_kind = excluded.validity_kind, milliseconds = excluded.milliseconds, version = excluded.version, set_by_human_id = excluded.set_by_human_id, set_through_association_id = excluded.set_through_association_id, recorded_at = excluded.recorded_at`,
    [
      setting.settingKey,
      setting.value.kind,
      milliseconds,
      setting.version,
      input.humanId,
      input.throughAssociation?.associationId ?? null,
      input.recordedAt,
    ],
  );
  input.appendAudit(context, {
    id: `authority-approval-settings-set-${setting.settingKey}-${String(setting.version)}`,
    recordedAt: input.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: APPROVAL_SETTINGS_SET_EVENT_TYPE,
    actorId: input.throughAssociation?.associationId ?? input.humanId,
    evidence: {
      settingKey: setting.settingKey,
      validityKind: setting.value.kind,
      milliseconds,
      version: setting.version,
      ...decidedByEvidence(input.humanId, input.throughAssociation),
    },
  });
  return { kind: 'set', setting };
};

export interface CardApprovalCapAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof CARD_APPROVAL_CAP_SET_EVENT_TYPE;
  readonly actorId: string;
  readonly evidence: {
    readonly capKind: CardApprovalCap['kind'];
    readonly amount: string | null;
    readonly version: number;
  };
}

export type CardApprovalCapSetResult =
  | { readonly kind: 'set'; readonly setting: CardApprovalCapSetting }
  | { readonly kind: 'version_conflict'; readonly setting: CardApprovalCapSetting };

const storedCardCapSchema = z.object({
  cap: CardApprovalCapSchema,
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

export const readCardApprovalCap = (
  context: TransactionContext,
  input: { readonly access: ApprovalSettingsPersistenceAccess },
): CardApprovalCapSetting => {
  const row = input.access.queryRows(
    context,
    `SELECT cap_kind, amount, version FROM ${cardCapTable} WHERE singleton = 1`,
  )[0];
  if (row === undefined) return { kind: 'unset', version: 0 };
  const parsed = storedCardCapSchema.safeParse({
    cap: { kind: row.cap_kind, ...(row.amount === null ? {} : { amount: row.amount }) },
    version: row.version,
  });
  if (!parsed.success) {
    throw new ApprovalSettingsStoredFactError({
      settingKey: 'card_approval_cap',
      cause: parsed.error,
    });
  }
  return { kind: 'set', cap: parsed.data.cap, version: parsed.data.version };
};

export const setCardApprovalCap = (
  context: TransactionContext,
  input: {
    readonly access: ApprovalSettingsPersistenceAccess;
    readonly humanId: HumanId;
    readonly cap: CardApprovalCap;
    readonly expectedVersion: number;
    readonly throughAssociation?: OwnerDecidedThrough | null;
    readonly recordedAt: string;
    readonly appendAudit: (context: TransactionContext, record: CardApprovalCapAuditRecord) => void;
  },
): CardApprovalCapSetResult => {
  const cap = CardApprovalCapSchema.parse(input.cap);
  if (!recordedAtSchema.safeParse(input.recordedAt).success) {
    throw new TypeError('card approval cap time must be an offset datetime');
  }
  const current = readCardApprovalCap(context, { access: input.access });
  if (current.version !== input.expectedVersion) {
    return { kind: 'version_conflict', setting: current };
  }
  const version = current.version + 1;
  const amount = cap.kind === 'bounded' ? cap.amount : null;
  input.access.execute(
    context,
    `INSERT INTO ${cardCapTable} (singleton, cap_kind, amount, version, set_by_human_id, set_through_association_id, recorded_at) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET cap_kind = excluded.cap_kind, amount = excluded.amount, version = excluded.version, set_by_human_id = excluded.set_by_human_id, set_through_association_id = excluded.set_through_association_id, recorded_at = excluded.recorded_at`,
    [
      cap.kind,
      amount,
      version,
      input.humanId,
      input.throughAssociation?.associationId ?? null,
      input.recordedAt,
    ],
  );
  input.appendAudit(context, {
    id: `authority-card-approval-cap-set-${String(version)}`,
    recordedAt: input.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: CARD_APPROVAL_CAP_SET_EVENT_TYPE,
    actorId: input.throughAssociation?.associationId ?? input.humanId,
    evidence: {
      capKind: cap.kind,
      amount,
      version,
      ...decidedByEvidence(input.humanId, input.throughAssociation),
    },
  });
  return { kind: 'set', setting: { kind: 'set', cap, version } };
};

export const AGENT_CARD_APPROVALS_FACT_ID = 'authority.agent-card-approvals' as const;

export const AGENT_CARD_APPROVALS_SET_EVENT_TYPE = 'authority.agent-card-approvals.set' as const;

const agentCardTable = 'stendar_authority_agent_card_approvals';

export interface AgentCardApprovalsPersistenceDefinition {
  readonly factId: typeof AGENT_CARD_APPROVALS_FACT_ID;
  readonly tableName: string;
  readonly statements: readonly [string, ...string[]];
}

export const AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS: readonly AgentCardApprovalsPersistenceDefinition[] =
  [
    {
      factId: AGENT_CARD_APPROVALS_FACT_ID,
      tableName: agentCardTable,
      statements: [
        `CREATE TABLE IF NOT EXISTS ${agentCardTable} (${[
          'credential_id TEXT PRIMARY KEY REFERENCES stendar_identity_credentials (id)',
          `state TEXT NOT NULL CHECK (state IN (${sqlList(AGENT_CARD_APPROVALS_KINDS)}))`,
          `cap_kind TEXT CHECK (cap_kind IS NULL OR cap_kind IN (${sqlList(AGENT_CARD_CAP_KINDS)}))`,
          `amount TEXT CHECK (amount IS NULL OR ${canonicalDecimalCheck('amount')})`,
          'ends_at TEXT CHECK (ends_at IS NULL OR length(ends_at) > 0)',
          `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
          `set_by_human_id TEXT NOT NULL CHECK ${safeTokenCheck('set_by_human_id')}`,
          'recorded_at TEXT NOT NULL CHECK (length(recorded_at) > 0)',
          "CHECK ((state = 'off' AND cap_kind IS NULL AND amount IS NULL AND ends_at IS NULL) OR (state = 'on' AND ((cap_kind = 'none' AND amount IS NULL) OR (cap_kind = 'bounded' AND amount IS NOT NULL))))",
        ].join(', ')})`,
        `INSERT INTO ${agentCardTable} (credential_id, state, cap_kind, amount, ends_at, version, set_by_human_id, recorded_at) SELECT c.id, 'on', 'none', NULL, NULL, 1, p.deciding_human_id, c.issued_at FROM stendar_identity_credentials c JOIN stendar_identity_non_human_principals p ON p.id = c.principal_id WHERE c.revoked_at IS NULL AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(c.scopes_json) THEN c.scopes_json ELSE '[]' END) WHERE json_each.value = '${ACTIONS_APPROVE_ON_CARD_SCOPE}') ON CONFLICT (credential_id) DO NOTHING`,
      ],
    },
  ];

export const AGENT_CARD_APPROVALS_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS: readonly AgentCardApprovalsPersistenceDefinition[] =
  [
    {
      factId: AGENT_CARD_APPROVALS_FACT_ID,
      tableName: agentCardTable,
      statements: [
        setterAssociationColumn(AGENT_CARD_APPROVALS_FACT_ID, agentCardTable).createStatement,
      ],
    },
  ];

export interface AgentCardApprovalsAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof AGENT_CARD_APPROVALS_SET_EVENT_TYPE;
  readonly actorId: string;
  readonly subjectCredentialIds: readonly [string];
  readonly evidence: {
    readonly credentialId: string;
    readonly state: AgentCardApprovals['kind'];
    readonly capKind: AgentCardCapKind | null;
    readonly amount: string | null;
    readonly endsAt: string | null;
    readonly version: number;
  };
}

type AgentCardCapKind = (typeof AGENT_CARD_CAP_KINDS)[number];

const agentCardOff: AgentCardApprovalsSetting = { approvals: { kind: 'off' }, version: 0 };

const storedAgentCardSchema = z.object({
  approvals: AgentCardApprovalsSchema,
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

const agentCardSettingFromRow = (row: Row): AgentCardApprovalsSetting => {
  if (row.state === null || row.state === undefined) return agentCardOff;
  const parsed = storedAgentCardSchema.safeParse({
    approvals:
      row.state === 'on'
        ? {
            kind: 'on',
            cap:
              row.cap_kind === 'bounded'
                ? { kind: 'bounded', amount: row.amount }
                : { kind: row.cap_kind },
            endsAt: row.ends_at,
          }
        : { kind: row.state },
    version: row.version,
  });
  if (!parsed.success) {
    throw new ApprovalSettingsStoredFactError({
      settingKey: 'agent_card_approvals',
      cause: parsed.error,
    });
  }
  return parsed.data;
};

const agentCardColumns = 'a.state, a.cap_kind, a.amount, a.ends_at, a.version';

const storedScopesHoldCardScope = (scopesJson: unknown): boolean => {
  if (typeof scopesJson !== 'string') return false;
  const scopes = z.array(z.string()).safeParse(parseJsonAnySpelling(scopesJson));
  return scopes.success && holdsCardScope(scopes.data);
};

export const readAgentCardApprovals = (
  context: TransactionContext,
  input: { readonly access: ApprovalSettingsPersistenceAccess; readonly credentialId: string },
): AgentCardApprovalsSetting => {
  const row = input.access.queryRows(
    context,
    `SELECT ${agentCardColumns} FROM ${agentCardTable} a WHERE a.credential_id = ?`,
    [input.credentialId],
  )[0];
  return row === undefined ? agentCardOff : agentCardSettingFromRow(row);
};

export const listAgentCardApprovals = (
  context: TransactionContext,
  input: {
    readonly access: ApprovalSettingsPersistenceAccess;
    readonly recordedAt: string;
    readonly clock: CardApprovalClock;
  } & AgentCardApprovalsListInput,
): Omit<AgentCardApprovalsListed, 'kind'> => {
  const now = Date.parse(input.recordedAt);
  const credentialIdParameters = input.credentialIds ?? [];
  const onlyCredentialIds =
    input.credentialIds === undefined
      ? ''
      : ` AND c.id IN (${credentialIdParameters.map(() => '?').join(', ')})`;
  const listed = input.access
    .queryRows(
      context,
      `SELECT c.id, c.scopes_json, c.expires_at, p.display_name, ${agentCardColumns}
       FROM stendar_identity_credentials c
       JOIN stendar_identity_non_human_principals p ON p.id = c.principal_id
       LEFT JOIN ${agentCardTable} a ON a.credential_id = c.id
       WHERE c.revoked_at IS NULL${onlyCredentialIds}
       ORDER BY c.issued_at, c.id`,
      credentialIdParameters,
    )
    .filter((row) => storedScopesHoldCardScope(row.scopes_json))
    .map((row) => {
      const setting = agentCardSettingFromRow(row);
      if (
        typeof row.id !== 'string' ||
        typeof row.display_name !== 'string' ||
        typeof row.expires_at !== 'string'
      ) {
        throw new ApprovalSettingsStoredFactError({ settingKey: 'agent_card_approvals' });
      }
      return {
        expired: Date.parse(row.expires_at) <= now,
        entry: {
          credentialId: row.id,
          displayName: row.display_name,
          ...setting,
          state: agentCardApprovalsState({ approvals: setting.approvals, clock: input.clock }),
        },
      };
    });
  return {
    agents: listed.filter((row) => !row.expired).map((row) => row.entry),
    expired: listed.filter((row) => row.expired).map((row) => row.entry),
  };
};

type RequestedEnd =
  | { readonly kind: 'end'; readonly endsAt: string | null }
  | { readonly kind: 'end_time_out_of_range' };

const requestedEnd = (
  duration: Extract<AgentCardApprovalsRequest, { readonly kind: 'on' }>['duration'],
  nowMilliseconds: number,
): RequestedEnd => {
  switch (duration.kind) {
    case 'no_end':
      return { kind: 'end', endsAt: null };
    case 'milliseconds':
      return {
        kind: 'end',
        endsAt: new Date(nowMilliseconds + duration.milliseconds).toISOString(),
      };
    case 'until': {
      const endsAt = Date.parse(duration.endsAt);
      return endsAt > nowMilliseconds &&
        endsAt <= nowMilliseconds + AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS
        ? { kind: 'end', endsAt: new Date(endsAt).toISOString() }
        : { kind: 'end_time_out_of_range' };
    }
  }
};

const requestedApprovals = (
  request: AgentCardApprovalsRequest,
  clock: CardApprovalClock,
):
  | AgentCardApprovals
  | Extract<CardApprovalClock, { readonly kind: 'clock_uncertain' }>
  | Extract<RequestedEnd, { readonly kind: 'end_time_out_of_range' }> => {
  if (request.kind === 'off') return request;
  if (clock.kind === 'clock_uncertain') return { kind: 'clock_uncertain', clock: clock.clock };
  const end = requestedEnd(request.duration, clock.nowMilliseconds);
  return end.kind === 'end' ? { kind: 'on', cap: request.cap, endsAt: end.endsAt } : end;
};

type AgentCardAuditAppend = (
  context: TransactionContext,
  record: AgentCardApprovalsAuditRecord,
) => void;

const writeAgentCardApprovals = (
  context: TransactionContext,
  input: {
    readonly access: ApprovalSettingsPersistenceAccess;
    readonly humanId: HumanId;
    readonly credentialId: string;
    readonly setting: AgentCardApprovalsSetting;
    readonly throughAssociation?: OwnerDecidedThrough | null;
    readonly recordedAt: string;
    readonly appendAudit: AgentCardAuditAppend;
  },
): void => {
  const { approvals, version } = input.setting;
  const capKind = approvals.kind === 'on' ? approvals.cap.kind : null;
  const amount =
    approvals.kind === 'on' && approvals.cap.kind === 'bounded' ? approvals.cap.amount : null;
  const endsAt = approvals.kind === 'on' ? approvals.endsAt : null;
  input.access.execute(
    context,
    `INSERT INTO ${agentCardTable} (credential_id, state, cap_kind, amount, ends_at, version, set_by_human_id, set_through_association_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (credential_id) DO UPDATE SET state = excluded.state, cap_kind = excluded.cap_kind, amount = excluded.amount, ends_at = excluded.ends_at, version = excluded.version, set_by_human_id = excluded.set_by_human_id, set_through_association_id = excluded.set_through_association_id, recorded_at = excluded.recorded_at`,
    [
      input.credentialId,
      approvals.kind,
      capKind,
      amount,
      endsAt,
      version,
      input.humanId,
      input.throughAssociation?.associationId ?? null,
      input.recordedAt,
    ],
  );
  input.appendAudit(context, {
    id: `authority-agent-card-approvals-set-${input.credentialId}-${String(version)}`,
    recordedAt: input.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: AGENT_CARD_APPROVALS_SET_EVENT_TYPE,
    actorId: input.throughAssociation?.associationId ?? input.humanId,
    subjectCredentialIds: [input.credentialId],
    evidence: {
      credentialId: input.credentialId,
      state: approvals.kind,
      capKind,
      amount,
      endsAt,
      version,
      ...decidedByEvidence(input.humanId, input.throughAssociation),
    },
  });
};

const assertRecordedAt = (recordedAt: string): void => {
  if (!recordedAtSchema.safeParse(recordedAt).success) {
    throw new TypeError('agent card approvals time must be an offset datetime');
  }
};

export const turnAgentCardApprovalsOffOnCardScopeChange = (
  context: TransactionContext,
  input: {
    readonly access: ApprovalSettingsPersistenceAccess;
    readonly humanId: HumanId;
    readonly credentialId: string;
    readonly scopes: readonly string[];
    readonly recordedAt: string;
    readonly appendAudit: AgentCardAuditAppend;
  },
): void => {
  assertRecordedAt(input.recordedAt);
  const credential = input.access.queryRows(
    context,
    'SELECT scopes_json FROM stendar_identity_credentials WHERE id = ?',
    [input.credentialId],
  )[0];
  if (
    credential === undefined ||
    storedScopesHoldCardScope(credential.scopes_json) === holdsCardScope(input.scopes)
  ) {
    return;
  }
  const current = readAgentCardApprovals(context, input);
  if (current.approvals.kind === 'off') return;
  writeAgentCardApprovals(context, {
    ...input,
    setting: { approvals: { kind: 'off' }, version: current.version + 1 },
  });
};

export const setAgentCardApprovals = (
  context: TransactionContext,
  input: {
    readonly access: ApprovalSettingsPersistenceAccess;
    readonly humanId: HumanId;
    readonly credentialId: string;
    readonly request: AgentCardApprovalsRequest;
    readonly expectedVersion: number;
    readonly carriedFrom?: AgentCardApprovalsCarriedFrom;
    readonly throughAssociation?: OwnerDecidedThrough | null;
    readonly clock: CardApprovalClock;
    readonly recordedAt: string;
    readonly appendAudit: AgentCardAuditAppend;
  },
): AgentCardApprovalsSetResult => {
  assertRecordedAt(input.recordedAt);
  const credential = input.access.queryRows(
    context,
    'SELECT scopes_json, revoked_at, expires_at FROM stendar_identity_credentials WHERE id = ?',
    [input.credentialId],
  )[0];
  if (
    credential === undefined ||
    (credential.revoked_at !== null && credential.revoked_at !== undefined) ||
    typeof credential.expires_at !== 'string' ||
    Date.parse(credential.expires_at) <= Date.parse(input.recordedAt)
  ) {
    return { kind: 'unknown_credential' };
  }
  const moved = (input.carriedFrom ?? []).some(
    (carried) =>
      readAgentCardApprovals(context, { access: input.access, credentialId: carried.credentialId })
        .version !== carried.version,
  );
  if (moved) return { kind: 'replaced_changed' };
  const current = readAgentCardApprovals(context, input);
  if (input.request.kind === 'off' && current.approvals.kind === 'off') {
    return { kind: 'set', credentialId: input.credentialId, setting: current };
  }
  if (input.request.kind === 'on' && !storedScopesHoldCardScope(credential.scopes_json)) {
    return { kind: 'not_eligible' };
  }
  if (current.version !== input.expectedVersion) {
    return { kind: 'version_conflict', credentialId: input.credentialId, setting: current };
  }
  const requested = requestedApprovals(input.request, input.clock);
  if (requested.kind === 'clock_uncertain' || requested.kind === 'end_time_out_of_range') {
    return requested;
  }
  const setting: AgentCardApprovalsSetting = {
    approvals: AgentCardApprovalsSchema.parse(requested),
    version: current.version + 1,
  };
  writeAgentCardApprovals(context, { ...input, setting });
  return { kind: 'set', credentialId: input.credentialId, setting };
};
