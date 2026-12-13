import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDaemonLayout } from '../../src/composition/daemon.js';
import { createPostM4Lineage } from '../fixtures/redesign/m2-lineage.js';
import {
  cleanupCompositionHarness,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  type CompositionLayout,
} from './composition-harness.js';

afterEach(async () => {
  await cleanupCompositionHarness();
});

const POST_M4_MIGRATION_COUNT = 94;

const M5_TABLES_IN_APPEND_ORDER = [
  'stendar_authority_capability_controls',
  'stendar_authority_valuation_settings',
];

const CARD_APPROVAL_TABLES_IN_APPEND_ORDER = [
  'stendar_authority_card_approval_cap',
  'stendar_authority_proposal_card_decisions',
];

const TABLES_AFTER_M4_IN_APPEND_ORDER = [
  ...M5_TABLES_IN_APPEND_ORDER,
  ...CARD_APPROVAL_TABLES_IN_APPEND_ORDER,
  'stendar_identity_credential_os_accounts',
  'stendar_authority_relay_settings',
  'stendar_authority_paired_phone_challenges',
  'stendar_authority_agent_card_approvals',
];

const PAIRED_PHONE_CHALLENGE_INDEX_MIGRATION_COUNT = 1;
const SAME_TERMS_MIGRATION_COUNT = 3;
const EMERGENCY_RESUME_INDEX_MIGRATION_COUNT = 1;

const MIGRATION_UNIT_IDS_AFTER_M4 = Array.from(
  {
    length:
      TABLES_AFTER_M4_IN_APPEND_ORDER.length +
      PAIRED_PHONE_CHALLENGE_INDEX_MIGRATION_COUNT +
      SAME_TERMS_MIGRATION_COUNT +
      EMERGENCY_RESUME_INDEX_MIGRATION_COUNT,
  },
  (_, index) => `production-composition-${String(POST_M4_MIGRATION_COUNT + 1 + index)}`,
);

const readRows = (layout: CompositionLayout, sql: string): readonly unknown[] => {
  const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
};

const textColumn = (row: unknown, column: string): string => {
  const value = recordOf(row)?.[column];
  if (typeof value !== 'string') throw new TypeError(`expected ${column} in ${String(row)}`);
  return value;
};

const tablesInCreationOrder = (layout: CompositionLayout): readonly string[] =>
  readRows(
    layout,
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
  ).map((row) => textColumn(row, 'name'));

const migrationHistory = (layout: CompositionLayout) =>
  readRows(
    layout,
    'SELECT unit_id, definition_checksum, cumulative_head FROM stendar_lifecycle_migration_history ORDER BY ordinal',
  ).map((row) => ({
    unitId: textColumn(row, 'unit_id'),
    definitionChecksum: textColumn(row, 'definition_checksum'),
    cumulativeHead: textColumn(row, 'cumulative_head'),
  }));

const runOnce = async (layout: CompositionLayout): Promise<void> => {
  const daemon = await startInProcessDaemon({ layout });
  await daemon.stop();
};

describe('coinbase exchange composition', () => {
  it('every daemon appends the M5 tables after the M4 migrations in the fixed order: capability controls in table order, then valuation settings, then the card approval cap and card decisions, then the credential OS accounts, then the relay settings, then the paired phone challenges and their index, then the same-terms request column and lookup indexes, then the agent card approvals, then the emergency stop lift index', async () => {
    const layout = temporaryLayout();
    await runOnce(layout);

    const history = migrationHistory(layout);
    expect(history.slice(POST_M4_MIGRATION_COUNT).map((unit) => unit.unitId)).toEqual(
      MIGRATION_UNIT_IDS_AFTER_M4,
    );
    expect(tablesInCreationOrder(layout).slice(-TABLES_AFTER_M4_IN_APPEND_ORDER.length)).toEqual(
      TABLES_AFTER_M4_IN_APPEND_ORDER,
    );
  }, 180_000);

  it('an installation created by the post-M4 daemon keeps its migration history and applies the M5, card approval, credential OS account, relay settings, paired phone challenge, same-terms, agent card approval and emergency stop lift index migrations after the M4 ones on its next start, once across two starts', async () => {
    const layout = temporaryLayout();
    const resolved = resolveDaemonLayout({ platform: process.platform, env: layout.env });
    if (resolved.kind !== 'located')
      throw new Error('expected the daemon to locate the test layout');
    await createPostM4Lineage({
      stateDirectory: resolved.stateDirectory,
      productDatabasePath: resolved.productDatabasePath,
    });
    const postM4History = migrationHistory(layout);
    expect(postM4History.at(-1)?.unitId).toBe(
      `production-composition-${String(POST_M4_MIGRATION_COUNT)}`,
    );
    expect(
      tablesInCreationOrder(layout).filter((table) =>
        TABLES_AFTER_M4_IN_APPEND_ORDER.includes(table),
      ),
    ).toEqual([]);

    await runOnce(layout);
    const history = migrationHistory(layout);
    expect(history.slice(0, POST_M4_MIGRATION_COUNT)).toStrictEqual(postM4History);
    expect(history.slice(POST_M4_MIGRATION_COUNT).map((unit) => unit.unitId)).toEqual(
      MIGRATION_UNIT_IDS_AFTER_M4,
    );
    expect(tablesInCreationOrder(layout).slice(-TABLES_AFTER_M4_IN_APPEND_ORDER.length)).toEqual(
      TABLES_AFTER_M4_IN_APPEND_ORDER,
    );

    await runOnce(layout);
    expect(migrationHistory(layout)).toStrictEqual(history);
  }, 240_000);
});
