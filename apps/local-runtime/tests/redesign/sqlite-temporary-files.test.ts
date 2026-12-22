import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openExclusiveSqliteOccupancy } from '../../src/adapters/owner-restricted-sqlite.js';
import { openSqliteConnection } from '../../src/adapters/sqlite-connection.js';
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
const filesAlreadyThere = {
  'kept-by-the-owner.txt': 'the owner put this here',
  [`${sqliteTemporaryFilePrefix}0123456789abcdef`]: 'named like a SQLite temporary file',
};

const layoutWithOutsideDirectories = () => {
  const layout = temporaryLayout();
  const outside = {
    systemTemporary: path.join(layout.root, 'system-temporary'),
    namedByTheCaller: path.join(layout.root, 'named-by-the-caller'),
    sameNameElsewhere: path.join(layout.root, 'elsewhere', 'state'),
  };
  for (const directory of [...Object.values(outside), layout.stateDirectory]) {
    mkdirSync(directory, { recursive: true });
    for (const [name, contents] of Object.entries(filesAlreadyThere)) {
      writeFileSync(path.join(directory, name), contents);
    }
  }
  mkdirSync(path.join(layout.root, 'elsewhere', 'inner'));
  symlinkSync(path.join(layout.root, 'elsewhere', 'inner'), path.join(layout.root, 'link'));
  return {
    ...layout,
    outside,
    env: { ...layout.env, TMPDIR: outside.systemTemporary },
  };
};

type Layout = ReturnType<typeof layoutWithOutsideDirectories>;

const productDatabaseIn = (stateDirectory: string): string =>
  path.join(stateDirectory, 'product.sqlite');

const agentsIn = (stateDirectory: string) => {
  const database = new Database(productDatabaseIn(stateDirectory), { fileMustExist: true });
  try {
    const digest = createHash('sha256');
    let count = 0;
    for (const row of database
      .prepare('SELECT * FROM stendar_identity_non_human_principals ORDER BY id')
      .raw()
      .iterate()) {
      digest.update(JSON.stringify(row));
      count += 1;
    }
    return {
      integrity: database.pragma('integrity_check', { simple: true }),
      count,
      digest: digest.digest('hex'),
      nameIndexed:
        database.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(agentNameIndex) !==
        undefined,
    };
  } finally {
    database.close();
  }
};

const databaseBeforeTheAgentNameIndex = async (layout: Layout) => {
  chmodSync(layout.stateDirectory, 0o700);
  await activateBuild({
    stateDirectory: layout.stateDirectory,
    productDatabasePath: productDatabaseIn(layout.stateDirectory),
    definitions: PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
      0,
      PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(
        (definition) => definition.tableName === agentNameIndex,
      ),
    ),
  });
  const database = new Database(productDatabaseIn(layout.stateDirectory), { fileMustExist: true });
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
  const before = agentsIn(layout.stateDirectory);
  expect(before).toMatchObject({
    integrity: 'ok',
    count: agentsWhoseIndexOutgrowsTheSortMemory,
    nameIndexed: false,
  });
  return before;
};

const watchSqliteTemporaryFiles = (layout: Layout): ReadonlySet<string> => {
  const used = new Set<string>();
  for (const directory of [...Object.values(layout.outside), layout.stateDirectory]) {
    const watcher = watch(directory, (_event, name) => {
      if (name?.startsWith(sqliteTemporaryFilePrefix) === true) used.add(directory);
    });
    watching.push(() => watcher.close());
  }
  return used;
};

const expectOnlyTheFilesAlreadyThere = (directory: string): void => {
  expect(
    readdirSync(directory).filter((name) => name.startsWith(sqliteTemporaryFilePrefix)),
  ).toEqual(
    Object.keys(filesAlreadyThere).filter((name) => name.startsWith(sqliteTemporaryFilePrefix)),
  );
  for (const [name, contents] of Object.entries(filesAlreadyThere)) {
    expect(readFileSync(path.join(directory, name), 'utf8')).toBe(contents);
  }
};

const expectEveryDirectoryKept = (layout: Layout): void => {
  for (const directory of [...Object.values(layout.outside), layout.stateDirectory]) {
    expectOnlyTheFilesAlreadyThere(directory);
  }
};

const start = (layout: Layout, env: NodeJS.ProcessEnv = {}) =>
  startDaemon(
    { ...layout.env, ...env },
    path.join(layout.configDirectory, 'installation-trust.json'),
    { admission: 'deferred' },
  );

const exitOf = (child: ReturnType<typeof spawnUnlockedDaemon>) =>
  new Promise<number | NodeJS.Signals | null>((resolve) => {
    child.once('exit', (code, signal) => resolve(signal ?? code));
  });

describe('the files SQLite writes while an upgrade sorts', () => {
  it.each<[string, (layout: Layout) => NodeJS.ProcessEnv]>([
    ['the environment names no directory for them', () => ({})],
    [
      'the environment names another directory for them',
      (layout) => ({ SQLITE_TMPDIR: layout.outside.namedByTheCaller }),
    ],
    [
      'the state directory is spelled through a link',
      (layout) => ({
        STENDAR_LOCAL_RUNTIME_STATE_DIR: `${layout.root}/link/../state`,
      }),
    ],
  ])(
    'stay in the state directory when %s',
    async (_name, env) => {
      const layout = layoutWithOutsideDirectories();
      const before = await databaseBeforeTheAgentNameIndex(layout);
      const used = watchSqliteTemporaryFiles(layout);

      await start(layout, env(layout));

      await vi.waitFor(() => expect([...used]).not.toEqual([]));
      expect([...used]).toEqual([layout.stateDirectory]);
      expectEveryDirectoryKept(layout);
      expect(agentsIn(layout.stateDirectory)).toEqual({ ...before, nameIndexed: true });
    },
    60_000,
  );

  it('are gone when the daemon is killed during the sort, and the next start finishes the upgrade', async () => {
    const layout = layoutWithOutsideDirectories();
    const before = await databaseBeforeTheAgentNameIndex(layout);
    const used = watchSqliteTemporaryFiles(layout);
    const child = spawnUnlockedDaemon(layout.env);
    const exited = exitOf(child);

    await vi.waitFor(
      () => {
        expect([...used]).not.toEqual([]);
        expectEveryDirectoryKept(layout);
      },
      { timeout: 30_000, interval: 1 },
    );
    child.kill('SIGKILL');

    await expect(exited).resolves.toBe('SIGKILL');
    expect([...used]).toEqual([layout.stateDirectory]);
    expectEveryDirectoryKept(layout);
    expect(agentsIn(layout.stateDirectory)).toEqual(before);

    await start(layout);

    expect([...used]).toEqual([layout.stateDirectory]);
    expectEveryDirectoryKept(layout);
    expect(agentsIn(layout.stateDirectory)).toEqual({ ...before, nameIndexed: true });
  }, 60_000);

  it.each<[string, (layout: Layout, moved: string) => void]>([
    ['a link to it', (layout, moved) => symlinkSync(moved, layout.stateDirectory)],
    ['a file', (layout) => writeFileSync(layout.stateDirectory, 'not a directory')],
  ])(
    'are never written when %s stands where the state directory should be',
    async (_name, replaceWith) => {
      const layout = layoutWithOutsideDirectories();
      const before = await databaseBeforeTheAgentNameIndex(layout);
      const moved = path.join(layout.root, 'moved');
      renameSync(layout.stateDirectory, moved);
      const entries = readdirSync(moved);
      replaceWith(layout, moved);
      const used = watchSqliteTemporaryFiles({ ...layout, stateDirectory: moved });

      const exit = await exitOf(
        spawnUnlockedDaemon({
          ...layout.env,
          STENDAR_LOCAL_RUNTIME_STATE_DIR: `${layout.stateDirectory}/`,
        }),
      );

      expect(exit).not.toBe(0);
      expect([...used]).toEqual([]);
      expectEveryDirectoryKept({ ...layout, stateDirectory: moved });
      expect(readdirSync(moved)).toEqual(entries);
      expect(agentsIn(moved)).toEqual(before);
    },
    60_000,
  );

  it('stop a daemon from starting in a process where SQLite already chose their directory', () => {
    const { stateDirectory } = temporaryLayout();
    openSqliteConnection(':memory:').close();
    const environmentBefore = process.env.SQLITE_TMPDIR;

    expect(() =>
      openExclusiveSqliteOccupancy({
        databasePath: path.join(stateDirectory, 'occupancy.sqlite'),
        directoryLabel: 'state directory',
        directoryOwnership: 'stendar-owned',
        tableName: 'stendar_occupancy',
        busyTimeoutMs: 1,
        ownsProcess: true,
      }),
    ).toThrow('SQLite already chose the directory for its temporary files');

    expect(process.env.SQLITE_TMPDIR).toBe(environmentBefore);
    expect(readdirSync(stateDirectory)).toEqual([]);
  });
});
