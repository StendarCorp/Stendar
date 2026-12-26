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
import { reviewGitText } from '../../../../scripts/ci/review-git.js';
import { matching } from '../../../../tests/matchers.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';
import {
  FROZEN_MIGRATION_UNITS,
  frozenMigrationDrift,
  type FrozenMigrationUnit,
} from '../fixtures/redesign/released-migration-sequence.js';
import {
  FROZEN_LEDGER_PATH,
  PROTECTED_MAIN_REF,
  readTrustedLedger,
  trustedLedgerDrift,
} from '../fixtures/redesign/trusted-migration-ledger.js';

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
      index === humansPosition && 'createStatement' in definition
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
      `Released migration unit production-composition-${String(humansPosition + 1)} (identity.humans) changed in place. Put the released definition back as it was and append a new migration unit at the end of PRODUCTION_PERSISTENCE_DEFINITIONS.`,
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

  it('every unit after the audit records, and a VACUUM, keeps them in the order in which they were stored', async () => {
    const state = temporaryState();
    const auditPosition = PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(
      (definition) => definition.tableName === 'stendar_audit_records',
    );
    await activateBuild({
      ...state,
      definitions: PRODUCTION_PERSISTENCE_DEFINITIONS.slice(0, auditPosition + 1),
    });
    const stored = Array.from({ length: 300 }, (_, index) => ({
      id: `stored-${index}`,
      ordinal: 1_000 + ((index * 127) % 307),
    }));
    const inOrder =
      "SELECT id, ordinal FROM stendar_audit_records NOT INDEXED WHERE id LIKE 'stored-%' ORDER BY rowid";
    const database = new Database(state.productDatabasePath, { fileMustExist: true });
    try {
      const insert = database.prepare(
        "INSERT INTO stendar_audit_records (id, ordinal, kind, recorded_at, scope, event_type, evidence_json, previous_hash, record_hash) VALUES (?, ?, 'transactional', '2026-12-01T00:00:00.000Z', 'default', 'order.stored', '{}', NULL, 'hash')",
      );
      database.transaction(() => {
        for (const { id, ordinal } of stored) insert.run(id, ordinal);
      })();
    } finally {
      database.close();
    }

    await activateBuild({
      ...state,
      instanceId: 'after-every-unit',
      definitions: PRODUCTION_PERSISTENCE_DEFINITIONS,
    });
    expect(readRows(state.productDatabasePath, inOrder)).toStrictEqual(stored);

    const vacuumed = new Database(state.productDatabasePath, { fileMustExist: true });
    try {
      vacuumed.prepare("DELETE FROM stendar_audit_records WHERE id = 'stored-7'").run();
      vacuumed.exec('VACUUM');
    } finally {
      vacuumed.close();
    }
    expect(readRows(state.productDatabasePath, inOrder)).toStrictEqual(
      stored.filter(({ id }) => id !== 'stored-7'),
    );
  });

  it('an appended unit that would leave a dangling reference fails activation and commits nothing', async () => {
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
      _tag: 'StorageTransactionError',
      cause: { message: 'the migration leaves rows that reference a missing row: 1' },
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

const repositoryRoot = reviewGitText(import.meta.dirname, 'rev-parse', '--show-toplevel').trim();

const ledgerSource = (units: readonly FrozenMigrationUnit[]) =>
  `export const FROZEN_MIGRATION_UNITS = ${JSON.stringify(units, null, 2)};\n`;

const ledgerRepository = (released: readonly FrozenMigrationUnit[]) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-ledger-repo-'));
  temporaryDirectories.push(repository);
  const git = (...args: readonly string[]) =>
    reviewGitText(
      repository,
      '-c',
      'user.name=Ledger Test',
      '-c',
      'user.email=ledger@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ).trim();
  const commitLedger = (units: readonly FrozenMigrationUnit[], message: string) => {
    const ledgerPath = path.join(repository, FROZEN_LEDGER_PATH);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, ledgerSource(units));
    git('add', '--', FROZEN_LEDGER_PATH);
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const mainCommit = commitLedger(released, 'released ledger');
  git('update-ref', PROTECTED_MAIN_REF, mainCommit);
  return { repository, mainCommit, git, commitLedger };
};

const releasedRows = FROZEN_MIGRATION_UNITS.slice(0, 3);

const withChecksum = (
  unit: FrozenMigrationUnit,
  definitionChecksum: string,
): FrozenMigrationUnit => ({ ...unit, definitionChecksum });

describe('released migration ledger on protected main', () => {
  it('FROZEN_MIGRATION_UNITS keeps every row of the ledger at its merge base with protected main', async () => {
    const trusted = await readTrustedLedger({
      repository: repositoryRoot,
      mainRef: PROTECTED_MAIN_REF,
    });

    expect(trusted.units.length).toBeGreaterThan(0);
    expect(trustedLedgerDrift({ trusted, candidate: FROZEN_MIGRATION_UNITS })).toStrictEqual([]);
  });

  it('a branch that edits a released ledger row in place is refused against the ledger on main', async () => {
    const { repository, mainCommit, commitLedger } = ledgerRepository(releasedRows);
    const [first, second, third] = releasedRows;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error('expected three released rows');
    }
    const edited = [first, withChecksum(second, 'f'.repeat(64)), third];
    commitLedger(edited, 'edit a released row in place');

    const trusted = await readTrustedLedger({ repository, mainRef: PROTECTED_MAIN_REF });

    expect(trusted).toStrictEqual({ base: mainCommit, units: releasedRows });
    expect(trustedLedgerDrift({ trusted, candidate: edited })).toStrictEqual([
      `Released ledger row ${second.unitId} (${second.factId}) differs from FROZEN_MIGRATION_UNITS on protected main at ${mainCommit}. Restore the released row and its definition, and append a new migration unit at the end of PRODUCTION_PERSISTENCE_DEFINITIONS instead.`,
    ]);
  });

  it('a branch that drops the last released row is refused, and one that appends a row is accepted', async () => {
    const { repository, mainCommit } = ledgerRepository(releasedRows);
    const trusted = await readTrustedLedger({ repository, mainRef: PROTECTED_MAIN_REF });
    const last = releasedRows.at(-1);
    const appended = FROZEN_MIGRATION_UNITS[releasedRows.length];
    if (last === undefined || appended === undefined) {
      throw new Error('expected a released row and a row to append');
    }

    expect(trustedLedgerDrift({ trusted, candidate: releasedRows.slice(0, -1) })).toStrictEqual([
      `Released ledger row ${last.unitId} (${last.factId}) on protected main at ${mainCommit} was removed from FROZEN_MIGRATION_UNITS. Restore the released row and its definition, and append a new migration unit at the end of PRODUCTION_PERSISTENCE_DEFINITIONS instead.`,
    ]);
    expect(trustedLedgerDrift({ trusted, candidate: [...releasedRows, appended] })).toStrictEqual(
      [],
    );
  });

  it('a branch is held to the ledger at its merge base with protected main, not at the tip of main', async () => {
    const { repository, mainCommit, git, commitLedger } = ledgerRepository(releasedRows);
    const appendedOnMain = FROZEN_MIGRATION_UNITS[releasedRows.length];
    const appendedOnBranch = FROZEN_MIGRATION_UNITS[releasedRows.length + 1];
    if (appendedOnMain === undefined || appendedOnBranch === undefined) {
      throw new Error('expected two rows to append');
    }
    const mainTip = commitLedger([...releasedRows, appendedOnMain], 'main appends a row');
    git('update-ref', PROTECTED_MAIN_REF, mainTip);
    git('checkout', '-q', '-b', 'branch-from-older-main', mainCommit);
    const candidate = [...releasedRows, appendedOnBranch];
    commitLedger(candidate, 'branch appends a different row');

    const trusted = await readTrustedLedger({ repository, mainRef: PROTECTED_MAIN_REF });

    expect(trusted).toStrictEqual({ base: mainCommit, units: releasedRows });
    expect(trustedLedgerDrift({ trusted, candidate })).toStrictEqual([]);
  });

  it('git reads and writes only the repository it is given, whatever repository the environment selects', async () => {
    const decoy = ledgerRepository(releasedRows.slice(0, 1));
    const decoyState = () =>
      [
        decoy.git('for-each-ref', '--format=%(refname) %(objectname)'),
        decoy.git('rev-parse', 'HEAD'),
        decoy.git('ls-files', '--stage'),
      ].join('\n');
    const before = decoyState();
    const selection = {
      GIT_DIR: path.join(decoy.repository, '.git'),
      GIT_WORK_TREE: decoy.repository,
      GIT_INDEX_FILE: path.join(decoy.repository, '.git', 'index'),
    };
    const inherited = Object.keys(selection).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, selection);
    try {
      const { repository, mainCommit, commitLedger } = ledgerRepository(releasedRows);
      const [first, second, third] = releasedRows;
      if (first === undefined || second === undefined || third === undefined) {
        throw new Error('expected three released rows');
      }
      commitLedger([first, withChecksum(second, 'f'.repeat(64)), third], 'edit a released row');

      const trusted = await readTrustedLedger({ repository, mainRef: PROTECTED_MAIN_REF });

      expect(trusted).toStrictEqual({ base: mainCommit, units: releasedRows });
    } finally {
      for (const [name, value] of inherited) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
    expect(decoyState()).toBe(before);
  });

  it('the trusted ledger cannot be read when protected main is missing or shares no history with the branch', async () => {
    const missingMain = ledgerRepository(releasedRows);
    missingMain.git('update-ref', '-d', PROTECTED_MAIN_REF);
    const unrelated = ledgerRepository(releasedRows);
    unrelated.git('checkout', '-q', '--orphan', 'unrelated');
    unrelated.commitLedger(releasedRows, 'history that does not reach main');

    await expect(
      readTrustedLedger({ repository: missingMain.repository, mainRef: PROTECTED_MAIN_REF }),
    ).rejects.toThrow(/merge-base/u);
    await expect(
      readTrustedLedger({ repository: unrelated.repository, mainRef: PROTECTED_MAIN_REF }),
    ).rejects.toThrow(/merge-base/u);
  });
});
