import {
  chmodSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRODUCTION_PERSISTENCE_DEFINITIONS } from '../../src/composition/daemon.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';
import { cleanupCompositionHarness, startDaemon, temporaryLayout } from './composition-harness.js';

const watching: (() => void)[] = [];

afterEach(async () => {
  for (const stop of watching.splice(0)) stop();
  await cleanupCompositionHarness();
});

const sqliteTemporaryFilePrefix = 'etilqs_';
const agentNameIndex = 'stendar_identity_non_human_principals_name';
const agentsWhoseIndexOutgrowsTheSortMemory = 100_000;

const layoutWithOutsideDirectories = () => {
  const layout = temporaryLayout();
  const systemTemporaryDirectory = path.join(layout.root, 'system-temporary');
  const namedByTheCaller = path.join(layout.root, 'named-by-the-caller');
  const sqliteDirectory = path.join(layout.stateDirectory, 'sqlite-temporary');
  mkdirSync(systemTemporaryDirectory);
  mkdirSync(namedByTheCaller);
  return {
    ...layout,
    systemTemporaryDirectory,
    namedByTheCaller,
    sqliteDirectory,
    productDatabasePath: path.join(layout.stateDirectory, 'product.sqlite'),
    env: { ...layout.env, TMPDIR: systemTemporaryDirectory },
  };
};

type Layout = ReturnType<typeof layoutWithOutsideDirectories>;

const databaseBeforeTheAgentNameIndex = async (layout: Layout): Promise<void> => {
  chmodSync(layout.stateDirectory, 0o700);
  await activateBuild({
    stateDirectory: layout.stateDirectory,
    productDatabasePath: layout.productDatabasePath,
    definitions: PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
      0,
      PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(
        (definition) => definition.tableName === agentNameIndex,
      ),
    ),
  });
  const database = new Database(layout.productDatabasePath, { fileMustExist: true });
  try {
    database.exec(
      `INSERT OR IGNORE INTO stendar_identity_workspaces (id, state) VALUES ('default', 'open');
       INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('hum_${'1'.repeat(32)}', 'Owner', 'active', 1, '2026-11-30T09:00:00.000Z');
       WITH RECURSIVE agent (number) AS (SELECT 1 UNION ALL SELECT number + 1 FROM agent WHERE number < ${String(agentsWhoseIndexOutgrowsTheSortMemory)})
       INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id)
       SELECT 'nhp_' || printf('%032x', number), 'agent', hex(randomblob(120)), 'hum_${'1'.repeat(32)}', 'setup', '2026-11-30T09:00:00.000Z', 1, 'default' FROM agent;`,
    );
  } finally {
    database.close();
  }
};

const directoriesWithSqliteTemporaryFiles = (directories: readonly string[]) => {
  const used = new Set<string>();
  for (const directory of directories) {
    const watcher = watch(directory, (_event, name) => {
      if (name?.startsWith(sqliteTemporaryFilePrefix) === true) used.add(directory);
    });
    watching.push(() => watcher.close());
  }
  return used;
};

const start = (layout: Layout, env: NodeJS.ProcessEnv = {}) =>
  startDaemon(
    { ...layout.env, ...env },
    path.join(layout.configDirectory, 'installation-trust.json'),
    { admission: 'deferred' },
  );

describe('the files SQLite writes while it sorts', () => {
  it.each([
    ['the environment names no directory for them', false],
    ['the environment names a directory for them', true],
  ])(
    'stay in an owner-only directory in the state directory when %s',
    async (_name, redirected) => {
      const layout = layoutWithOutsideDirectories();
      await databaseBeforeTheAgentNameIndex(layout);
      mkdirSync(layout.sqliteDirectory);
      const used = directoriesWithSqliteTemporaryFiles([
        layout.systemTemporaryDirectory,
        layout.namedByTheCaller,
        layout.sqliteDirectory,
      ]);

      await start(layout, redirected ? { SQLITE_TMPDIR: layout.namedByTheCaller } : {});

      await vi.waitFor(() => expect([...used]).not.toEqual([]));
      expect([...used]).toEqual([layout.sqliteDirectory]);
      expect(statSync(layout.sqliteDirectory).mode & 0o777).toBe(0o700);
    },
    60_000,
  );

  it.each([
    [
      'a file',
      (layout: Layout) => {
        writeFileSync(layout.sqliteDirectory, '');
      },
    ],
    [
      'a link to a directory elsewhere',
      (layout: Layout) => {
        symlinkSync(layout.namedByTheCaller, layout.sqliteDirectory);
      },
    ],
  ])(
    'stop the start with a named reason when %s takes the place of their directory',
    async (_name, occupy) => {
      const layout = layoutWithOutsideDirectories();
      occupy(layout);

      await expect(start(layout)).rejects.toThrow(
        /^daemon exited 1 before ready\n[^]*DaemonStartupFailed sqlite-temporary-directory/u,
      );
      expect(readdirSync(layout.stateDirectory)).toEqual(['sqlite-temporary']);
    },
    60_000,
  );

  it('are removed at the next start when a crash kept SQLite from removing one, and nothing else is', async () => {
    const layout = layoutWithOutsideDirectories();
    mkdirSync(layout.sqliteDirectory);
    const abandoned = `${sqliteTemporaryFilePrefix}5c1907c8da833271`;
    writeFileSync(path.join(layout.sqliteDirectory, abandoned), '');
    writeFileSync(path.join(layout.sqliteDirectory, `${abandoned}.txt`), 'kept');
    writeFileSync(path.join(layout.systemTemporaryDirectory, abandoned), 'kept');
    mkdirSync(path.join(layout.sqliteDirectory, `${sqliteTemporaryFilePrefix}a1`));

    await start(layout);

    expect(readdirSync(layout.sqliteDirectory).sort()).toEqual([
      `${abandoned}.txt`,
      `${sqliteTemporaryFilePrefix}a1`,
    ]);
    expect(readdirSync(layout.systemTemporaryDirectory)).toContain(abandoned);
  }, 60_000);
});
