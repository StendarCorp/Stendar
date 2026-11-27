import { Data } from 'effect';
import { z } from 'zod';
import {
  canonicalDecimalCheck,
  safeTokenCheck,
  sqlList,
} from '../../contracts/persistence-checks.js';
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../../identity/index.js';
import type { TransactionContext } from '../../resources/index.js';
import {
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

export interface ApprovalSettingsAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof APPROVAL_SETTINGS_SET_EVENT_TYPE;
  readonly actorId: HumanId;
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
  const levels = [
    { source: 'effect_type', settingKey: `${effectTypeKeyPrefix}${input.effectType}` },
    { source: 'global', settingKey: 'global' },
  ] as const satisfies readonly {
    readonly source: ApprovalValiditySource;
    readonly settingKey: ApprovalSettingKey;
  }[];
  for (const level of levels) {
    const { value } = readSetting(context, input.access, level.settingKey);
    if (value.kind !== 'default') return { validity: value, source: level.source };
  }
  return {
    validity: {
      kind: 'milliseconds',
      milliseconds: EXCHANGE_APPROVAL_VALIDITY_DEFAULT_MILLISECONDS,
    },
    source: 'default',
  };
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
    `INSERT INTO ${settingsTable} (setting_key, validity_kind, milliseconds, version, set_by_human_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (setting_key) DO UPDATE SET validity_kind = excluded.validity_kind, milliseconds = excluded.milliseconds, version = excluded.version, set_by_human_id = excluded.set_by_human_id, recorded_at = excluded.recorded_at`,
    [
      setting.settingKey,
      setting.value.kind,
      milliseconds,
      setting.version,
      input.humanId,
      input.recordedAt,
    ],
  );
  input.appendAudit(context, {
    id: `authority-approval-settings-set-${setting.settingKey}-${String(setting.version)}`,
    recordedAt: input.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: APPROVAL_SETTINGS_SET_EVENT_TYPE,
    actorId: input.humanId,
    evidence: {
      settingKey: setting.settingKey,
      validityKind: setting.value.kind,
      milliseconds,
      version: setting.version,
    },
  });
  return { kind: 'set', setting };
};

export interface CardApprovalCapAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof CARD_APPROVAL_CAP_SET_EVENT_TYPE;
  readonly actorId: HumanId;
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
    `INSERT INTO ${cardCapTable} (singleton, cap_kind, amount, version, set_by_human_id, recorded_at) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET cap_kind = excluded.cap_kind, amount = excluded.amount, version = excluded.version, set_by_human_id = excluded.set_by_human_id, recorded_at = excluded.recorded_at`,
    [cap.kind, amount, version, input.humanId, input.recordedAt],
  );
  input.appendAudit(context, {
    id: `authority-card-approval-cap-set-${String(version)}`,
    recordedAt: input.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: CARD_APPROVAL_CAP_SET_EVENT_TYPE,
    actorId: input.humanId,
    evidence: { capKind: cap.kind, amount, version },
  });
  return { kind: 'set', setting: { kind: 'set', cap, version } };
};
