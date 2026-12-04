import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMigrationSequence } from '@stendar/control/lifecycle';
import {
  PRODUCTION_PERSISTENCE_DEFINITIONS,
  productionMigrationDefinitions,
} from '../../src/composition/daemon.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';
import {
  FROZEN_MIGRATION_UNITS,
  frozenMigrationDrift,
  type FrozenMigrationUnit,
} from '../fixtures/redesign/released-migration-sequence.js';

type PersistenceDefinitions = Parameters<typeof productionMigrationDefinitions>[0];

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const temporaryState = () => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-freeze-'));
  temporaryDirectories.push(stateDirectory);
  return { stateDirectory, productDatabasePath: path.join(stateDirectory, 'product.sqlite') };
};

const migrationUnitsOf = async (
  definitions: PersistenceDefinitions,
): Promise<readonly FrozenMigrationUnit[]> => {
  const { productDatabasePath } = temporaryState();
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath: productDatabasePath, busyTimeoutMs: 250 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        openSqliteProductDatabase({ databasePath: productDatabasePath, busyTimeoutMs: 250 }),
        (resource) =>
          resource.kind === 'healthy'
            ? Effect.succeed(
                defineMigrationSequence(
                  productionMigrationDefinitions(definitions, resource),
                ).units.map(({ unitId, definitionChecksum }, index) => {
                  const definition = definitions[index];
                  if (definition === undefined) {
                    throw new Error(`migration unit ${unitId} has no persistence definition`);
                  }
                  return { unitId, factId: definition.factId, definitionChecksum };
                }),
              )
            : Effect.fail(new Error('expected a healthy product database')),
      ),
    ),
  );
};

const driftOf = async (definitions: PersistenceDefinitions): Promise<readonly string[]> =>
  frozenMigrationDrift({
    frozen: FROZEN_MIGRATION_UNITS,
    current: await migrationUnitsOf(definitions),
  });

const humansPosition = PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(
  (definition) => definition.tableName === 'stendar_identity_humans',
);

const humansRebuildStatements = (keptRows: string) =>
  [
    "CREATE TABLE stendar_identity_humans_rebuilt (id TEXT PRIMARY KEY, display_name TEXT NOT NULL CHECK (length(display_name) > 0), authority_state TEXT NOT NULL CHECK (authority_state IN ('active', 'inactive')), authority_epoch INTEGER NOT NULL CHECK (authority_epoch > 0), created_at TEXT NOT NULL)",
    `INSERT INTO stendar_identity_humans_rebuilt (id, display_name, authority_state, authority_epoch, created_at) SELECT id, display_name, authority_state, authority_epoch, created_at FROM stendar_identity_humans WHERE ${keptRows}`,
    'DROP TABLE stendar_identity_humans',
    'ALTER TABLE stendar_identity_humans_rebuilt RENAME TO stendar_identity_humans',
  ] as const;

const readRows = (databasePath: string, sql: string): readonly unknown[] => {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
};

const migrationHistory = (databasePath: string): readonly unknown[] =>
  readRows(
    databasePath,
    'SELECT unit_id FROM stendar_lifecycle_migration_history ORDER BY ordinal',
  );

const frozenStateWithOneMember = async () => {
  const state = temporaryState();
  await activateBuild({ ...state, definitions: PRODUCTION_PERSISTENCE_DEFINITIONS });
  const database = new Database(state.productDatabasePath, { fileMustExist: true });
  try {
    database.transaction(() => {
      database
        .prepare("INSERT INTO stendar_identity_workspaces (id, state) VALUES ('w1', 'open')")
        .run();
      database
        .prepare(
          "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('h1', 'Ada', 'active', 1, '2026-12-01T00:00:00.000Z')",
        )
        .run();
      database
        .prepare(
          "INSERT INTO stendar_identity_memberships (workspace_id, human_id) VALUES ('w1', 'h1')",
        )
        .run();
    })();
  } finally {
    database.close();
  }
  return state;
};

describe('frozen persistence schema', () => {
  it('the production migration sequence keeps every frozen unit and adds none that is not frozen', async () => {
    expect(await driftOf(PRODUCTION_PERSISTENCE_DEFINITIONS)).toStrictEqual([]);
  });

  it('an in-place edit of a released create statement names the unit and the append route', async () => {
    const edited = PRODUCTION_PERSISTENCE_DEFINITIONS.map((definition, index) =>
      index === humansPosition
        ? {
            factId: definition.factId,
            createStatement: definition.createStatement.replace(
              'created_at TEXT NOT NULL',
              'created_at TEXT NOT NULL, nickname TEXT',
            ),
          }
        : definition,
    );

    expect(await driftOf(edited)).toStrictEqual([
      `Released migration unit production-composition-${String(humansPosition + 1)} (identity.humans) changed in place. Put the released definition back as it was and append a new migration unit at the end of PRODUCTION_PERSISTENCE_DEFINITIONS, as the persistence rule in AGENTS.md says.`,
    ]);
  });

  it('a definition inserted before the last released unit reports every released unit it shifts', async () => {
    const inserted = [
      ...PRODUCTION_PERSISTENCE_DEFINITIONS.slice(0, -1),
      {
        factId: 'identity.humans',
        statements: ['ALTER TABLE stendar_identity_humans ADD COLUMN nickname TEXT'],
      } as const,
      ...PRODUCTION_PERSISTENCE_DEFINITIONS.slice(-1),
    ];

    const drift = await driftOf(inserted);

    expect(drift).toHaveLength(2);
    expect(drift[0]).toContain(
      `Released migration unit production-composition-${String(PRODUCTION_PERSISTENCE_DEFINITIONS.length)}`,
    );
    expect(drift[0]).toContain('changed in place');
    expect(drift[1]).toContain('is not frozen yet');
  });

  it('an appended migration unit is reported with the frozen row to append until that row is added', async () => {
    const appended = [
      ...PRODUCTION_PERSISTENCE_DEFINITIONS,
      {
        factId: 'identity.humans',
        statements: ['ALTER TABLE stendar_identity_humans ADD COLUMN nickname TEXT'],
      } as const,
    ];
    const units = await migrationUnitsOf(appended);
    const added = units.at(-1);

    expect(await driftOf(appended)).toStrictEqual([
      `Migration unit production-composition-${String(appended.length)} (identity.humans) is not frozen yet. Append ${JSON.stringify(added)} to FROZEN_MIGRATION_UNITS in apps/local-runtime/tests/fixtures/redesign/released-migration-sequence.ts.`,
    ]);
    expect(
      frozenMigrationDrift({
        frozen: [...FROZEN_MIGRATION_UNITS, ...(added === undefined ? [] : [added])],
        current: units,
      }),
    ).toStrictEqual([]);
  });

  it('a state directory at the frozen schema keeps its rows through an appended added-column unit and an appended rebuild of a referenced table', async () => {
    const state = await frozenStateWithOneMember();

    await activateBuild({
      ...state,
      instanceId: 'after-the-appended-units',
      definitions: [
        ...PRODUCTION_PERSISTENCE_DEFINITIONS,
        {
          factId: 'identity.workspaces',
          statements: ['ALTER TABLE stendar_identity_workspaces ADD COLUMN label TEXT'],
        },
        { factId: 'identity.humans', statements: humansRebuildStatements('1 = 1') },
      ],
    });

    expect(migrationHistory(state.productDatabasePath).slice(-2)).toStrictEqual([
      {
        unit_id: `production-composition-${String(PRODUCTION_PERSISTENCE_DEFINITIONS.length + 1)}`,
      },
      {
        unit_id: `production-composition-${String(PRODUCTION_PERSISTENCE_DEFINITIONS.length + 2)}`,
      },
    ]);
    expect(
      readRows(
        state.productDatabasePath,
        "SELECT id, state, label FROM stendar_identity_workspaces WHERE id = 'w1'",
      ),
    ).toStrictEqual([{ id: 'w1', state: 'open', label: null }]);
    expect(
      readRows(
        state.productDatabasePath,
        'SELECT id, display_name, authority_state, authority_epoch, created_at FROM stendar_identity_humans',
      ),
    ).toStrictEqual([
      {
        id: 'h1',
        display_name: 'Ada',
        authority_state: 'active',
        authority_epoch: 1,
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ]);
    expect(
      readRows(
        state.productDatabasePath,
        'SELECT workspace_id, human_id FROM stendar_identity_memberships',
      ),
    ).toStrictEqual([{ workspace_id: 'w1', human_id: 'h1' }]);
    expect(
      readRows(
        state.productDatabasePath,
        "SELECT sql FROM sqlite_schema WHERE name = 'stendar_identity_humans'",
      ),
    ).toStrictEqual([{ sql: matching.stringContaining('CHECK (length(display_name) > 0)') }]);
    expect(readRows(state.productDatabasePath, 'PRAGMA foreign_key_check')).toStrictEqual([]);
  });

  it('an appended unit that would leave a dangling reference blocks the migration at that unit and commits nothing', async () => {
    const state = await frozenStateWithOneMember();
    const historyBefore = migrationHistory(state.productDatabasePath);

    await expect(
      activateBuild({
        ...state,
        instanceId: 'after-the-dangling-unit',
        definitions: [
          ...PRODUCTION_PERSISTENCE_DEFINITIONS,
          { factId: 'identity.humans', statements: humansRebuildStatements("id <> 'h1'") },
        ],
      }),
    ).rejects.toMatchObject({
      _tag: 'MigrationHistoryBlocker',
      kind: 'MigrationUnitFailed',
      unitId: `production-composition-${String(PRODUCTION_PERSISTENCE_DEFINITIONS.length + 1)}`,
      cause: {
        _tag: 'StorageTransactionError',
        cause: { message: 'the migration leaves rows that reference a missing row: 1' },
      },
    });

    expect(migrationHistory(state.productDatabasePath)).toStrictEqual(historyBefore);
    expect(
      readRows(state.productDatabasePath, 'SELECT id FROM stendar_identity_humans'),
    ).toStrictEqual([{ id: 'h1' }]);
    expect(
      readRows(
        state.productDatabasePath,
        "SELECT name FROM sqlite_schema WHERE name LIKE 'stendar_identity_humans%' ORDER BY name",
      ),
    ).toStrictEqual([{ name: 'stendar_identity_humans' }]);
  });
});
