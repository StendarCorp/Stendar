import { chmodSync, mkdirSync, readdirSync, watch } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRODUCTION_PERSISTENCE_DEFINITIONS } from '../../src/composition/daemon.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';
import {
  cleanupCompositionHarness,
  spawnUnlockedDaemon,
  startDaemon,
  temporaryLayout,
} from './composition-harness.js';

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
  mkdirSync(systemTemporaryDirectory);
  mkdirSync(namedByTheCaller);
  return {
    ...layout,
    systemTemporaryDirectory,
    namedByTheCaller,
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

const directoriesOf = (layout: Layout): readonly string[] => [
  layout.systemTemporaryDirectory,
  layout.namedByTheCaller,
  layout.stateDirectory,
];

const watchSqliteTemporaryFiles = (layout: Layout): ReadonlySet<string> => {
  const used = new Set<string>();
  for (const directory of directoriesOf(layout)) {
    const watcher = watch(directory, (_event, name) => {
      if (name?.startsWith(sqliteTemporaryFilePrefix) === true) used.add(directory);
    });
    watching.push(() => watcher.close());
  }
  return used;
};

const sqliteTemporaryFilesLeft = (layout: Layout): readonly string[] =>
  directoriesOf(layout).flatMap((directory) =>
    readdirSync(directory).filter((name) => name.startsWith(sqliteTemporaryFilePrefix)),
  );

describe('the files SQLite writes while an upgrade sorts', () => {
  it.each([
    ['the environment names no directory for them', false],
    ['the environment names another directory for them', true],
  ])(
    'stay in the state directory when %s',
    async (_name, redirected) => {
      const layout = layoutWithOutsideDirectories();
      await databaseBeforeTheAgentNameIndex(layout);
      const used = watchSqliteTemporaryFiles(layout);

      await startDaemon(
        { ...layout.env, ...(redirected ? { SQLITE_TMPDIR: layout.namedByTheCaller } : {}) },
        path.join(layout.configDirectory, 'installation-trust.json'),
        { admission: 'deferred' },
      );

      await vi.waitFor(() => expect([...used]).not.toEqual([]));
      expect([...used]).toEqual([layout.stateDirectory]);
      expect(sqliteTemporaryFilesLeft(layout)).toEqual([]);
    },
    60_000,
  );

  it('are gone from the state directory when the daemon is killed during the sort', async () => {
    const layout = layoutWithOutsideDirectories();
    await databaseBeforeTheAgentNameIndex(layout);
    const used = watchSqliteTemporaryFiles(layout);
    const child = spawnUnlockedDaemon(layout.env);
    const exited = new Promise((resolve) => {
      child.once('exit', (_code, signal) => resolve(signal));
    });

    await vi.waitFor(() => expect([...used]).not.toEqual([]), { timeout: 30_000, interval: 1 });
    child.kill('SIGKILL');

    await expect(exited).resolves.toBe('SIGKILL');
    expect([...used]).toEqual([layout.stateDirectory]);
    expect(sqliteTemporaryFilesLeft(layout)).toEqual([]);
  }, 60_000);
});
