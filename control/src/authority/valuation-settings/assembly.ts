import { Data, Effect } from 'effect';
import { z } from 'zod';
import {
  CONTROL_CURRENCY,
  type ValuationBasis,
  type ValuationBasisReader,
} from '../../contracts/index.js';
import { safeTokenCheck } from '../../contracts/persistence-checks.js';
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../../identity/index.js';
import {
  type StoredRow,
  type ProductDatabaseResource,
  type StoredRows,
  type TransactionContext,
} from '../../resources/index.js';
import type { ControlChangeProposalV2, ControlChangeRequest } from '../control-changes/index.js';
import { ControlChangeAcceptanceRejected } from '../decisions/assembly.js';
import {
  BUILT_IN_VALUATION_SETTING,
  VALUATION_SETTINGS_FACT_ID,
  ValuationSettingSchema,
  type ValuationSetting,
} from './index.js';

export const VALUATION_PARITY_DISABLED_EVENT_TYPE =
  'authority.valuation-settings.parity-disabled' as const;

export interface ValuationSettingsPersistenceDefinition {
  readonly factId: typeof VALUATION_SETTINGS_FACT_ID;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface ValuationSettingsPersistenceAccess {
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

const settingsTable = 'stendar_authority_valuation_settings';

export const VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS: readonly ValuationSettingsPersistenceDefinition[] =
  [
    {
      factId: VALUATION_SETTINGS_FACT_ID,
      tableName: settingsTable,
      createStatement: `CREATE TABLE IF NOT EXISTS ${settingsTable} (${[
        `asset TEXT NOT NULL CHECK (asset = '${BUILT_IN_VALUATION_SETTING.asset}')`,
        `connector_id TEXT NOT NULL CHECK (connector_id = '${BUILT_IN_VALUATION_SETTING.connectorId}')`,
        "enabled INTEGER NOT NULL CHECK (typeof(enabled) = 'integer' AND enabled IN (0, 1))",
        "version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version > 0)",
        `set_by_human_id TEXT NOT NULL CHECK ${safeTokenCheck('set_by_human_id')}`,
        'recorded_at TEXT NOT NULL CHECK (length(recorded_at) > 0)',
        'PRIMARY KEY (asset, connector_id)',
      ].join(', ')})`,
    },
  ];

export interface ValuationParityAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof VALUATION_PARITY_DISABLED_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly asset: ValuationSetting['asset'];
    readonly connectorId: ValuationSetting['connectorId'];
    readonly version: number;
  };
}

export type ValuationParityDisableResult = {
  readonly kind: 'disabled' | 'already_disabled' | 'version_conflict';
  readonly setting: ValuationSetting;
};

export class ValuationSettingsStoredFactError extends Data.TaggedError(
  'ValuationSettingsStoredFactError',
)<{ readonly cause?: unknown }> {}

const storedSettingSchema = ValuationSettingSchema.extend({
  version: ValuationSettingSchema.shape.version.positive(),
});

const settingFromRow = (row: StoredRow) =>
  row.decode('valuation', (row): ValuationSetting => {
    const parsed = storedSettingSchema.safeParse({
      asset: row.asset,
      connectorId: row.connector_id,
      enabled: row.enabled === 1 ? true : row.enabled === 0 ? false : row.enabled,
      version: row.version,
    });
    if (!parsed.success) throw new ValuationSettingsStoredFactError({ cause: parsed.error });
    return parsed.data;
  });

export const readValuationSettings = (
  context: TransactionContext,
  input: { readonly access: ValuationSettingsPersistenceAccess },
): ValuationSetting => {
  const row = input.access.queryRows(
    context,
    `SELECT asset, connector_id, enabled, version FROM ${settingsTable} WHERE asset = ? AND connector_id = ?`,
    [BUILT_IN_VALUATION_SETTING.asset, BUILT_IN_VALUATION_SETTING.connectorId],
  ).first;
  return row === undefined ? { ...BUILT_IN_VALUATION_SETTING, version: 0 } : settingFromRow(row);
};

export const valuationBasisOnContext = (
  context: TransactionContext,
  input: {
    readonly access: ValuationSettingsPersistenceAccess;
    readonly asset: string;
    readonly connectorId: string | null;
  },
): ValuationBasis | null => {
  if (input.asset === CONTROL_CURRENCY) return { kind: 'control_currency' };
  if (
    input.asset !== BUILT_IN_VALUATION_SETTING.asset ||
    input.connectorId !== BUILT_IN_VALUATION_SETTING.connectorId ||
    !readValuationSettings(context, input).enabled
  ) {
    return null;
  }
  return {
    kind: 'stablecoin_parity',
    asset: BUILT_IN_VALUATION_SETTING.asset,
    connectorId: BUILT_IN_VALUATION_SETTING.connectorId,
    rate: '1',
  };
};

const recordedAtSchema = z.iso.datetime({ offset: true });

export const disableValuationParity = (
  context: TransactionContext,
  input: {
    readonly access: ValuationSettingsPersistenceAccess;
    readonly humanId: HumanId;
    readonly expectedVersion: number;
    readonly recordedAt: string;
    readonly appendAudit: (context: TransactionContext, record: ValuationParityAuditRecord) => void;
  },
): ValuationParityDisableResult => {
  if (!recordedAtSchema.safeParse(input.recordedAt).success) {
    throw new TypeError('valuation parity disable time must be an offset datetime');
  }
  const current = readValuationSettings(context, input);
  if (!current.enabled) return { kind: 'already_disabled', setting: current };
  if (current.version !== input.expectedVersion) {
    return { kind: 'version_conflict', setting: current };
  }
  const setting: ValuationSetting = { ...current, enabled: false, version: current.version + 1 };
  input.access.execute(
    context,
    `INSERT INTO ${settingsTable} (asset, connector_id, enabled, version, set_by_human_id, recorded_at) VALUES (?, ?, 0, ?, ?, ?) ON CONFLICT (asset, connector_id) DO UPDATE SET enabled = excluded.enabled, version = excluded.version, set_by_human_id = excluded.set_by_human_id, recorded_at = excluded.recorded_at`,
    [setting.asset, setting.connectorId, setting.version, input.humanId, input.recordedAt],
  );
  input.appendAudit(context, {
    id: `authority-valuation-settings-parity-disabled-${setting.asset}-${setting.connectorId}-${String(setting.version)}`,
    recordedAt: input.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: VALUATION_PARITY_DISABLED_EVENT_TYPE,
    actorId: input.humanId,
    evidence: { asset: setting.asset, connectorId: setting.connectorId, version: setting.version },
  });
  return { kind: 'disabled', setting };
};

export const applyAcceptedValuationSettings = (
  context: TransactionContext,
  input: {
    readonly access: ValuationSettingsPersistenceAccess;
    readonly request: ControlChangeRequest<
      Extract<ControlChangeProposalV2, { readonly kind: 'change_valuation_settings' }>
    >;
    readonly humanId: HumanId;
    readonly recordedAt: string;
  },
): void => {
  const { setting, expectedVersion } = input.request.proposal;
  const current = readValuationSettings(context, input);
  if (current.enabled || current.version !== expectedVersion) {
    throw new ControlChangeAcceptanceRejected();
  }
  input.access.execute(
    context,
    `INSERT INTO ${settingsTable} (asset, connector_id, enabled, version, set_by_human_id, recorded_at) VALUES (?, ?, 1, ?, ?, ?) ON CONFLICT (asset, connector_id) DO UPDATE SET enabled = excluded.enabled, version = excluded.version, set_by_human_id = excluded.set_by_human_id, recorded_at = excluded.recorded_at`,
    [setting.asset, setting.connectorId, expectedVersion + 1, input.humanId, input.recordedAt],
  );
};

export const makeValuationBasisReader = (input: {
  readonly resource: Pick<ProductDatabaseResource, 'read'>;
  readonly access: ValuationSettingsPersistenceAccess;
}): ValuationBasisReader => ({
  basisFor: ({ asset, connectorId }) =>
    Effect.orDie(
      input.resource.read((context) =>
        Effect.sync(() =>
          valuationBasisOnContext(context, { access: input.access, asset, connectorId }),
        ),
      ),
    ),
});
