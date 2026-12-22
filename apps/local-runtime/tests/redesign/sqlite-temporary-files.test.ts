import { chmodSync, mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  openSqliteConnection,
  type SqliteConnection,
} from '../../src/adapters/sqlite-connection.js';
import { PRODUCTION_PERSISTENCE_DEFINITIONS } from '../../src/composition/daemon.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';
import {
  cleanupCompositionHarness,
  startDaemon,
  temporaryLayout,
  type CompositionLayout,
} from './composition-harness.js';

const rowsThatOutgrowTheSortMemory = 300_000;
const agentsWhoseIndexOutgrowsTheSortMemory = 100_000;
const agentNameIndex = 'stendar_identity_non_human_principals_name';

const temporaryFilesAllowed = new URL('./sqlite-temporary-files-allowed-child.ts', import.meta.url)
  .href;

const temporaryFilesMadeIn = (directory: string) => {
  const seen = new Set<string>();
  const watcher = watch(directory, (_event, name) => {
    if (name !== null) seen.add(name);
  });
  let marks = 0;
  return {
    drain: async (): Promise<readonly string[]> => {
      marks += 1;
      const mark = `watcher-caught-up-${String(marks)}`;
      writeFileSync(path.join(directory, mark), '');
      await vi.waitFor(() => expect([...seen]).toContain(mark), { interval: 5 });
      const made = [...seen].filter((name) => name.startsWith('etilqs_'));
      seen.clear();
      return made;
    },
    stop: () => watcher.close(),
  };
};

interface TemporaryWork {
  readonly work: string;
  readonly encrypted?: true;
  readonly run: (connection: SqliteConnection) => unknown;
}

const temporaryWork: readonly TemporaryWork[] = [
  {
    work: 'an index build',
    run: (connection) => connection.exec('CREATE INDEX record_digest ON record (digest)'),
  },
  {
    work: 'an index build on an encrypted database',
    encrypted: true,
    run: (connection) => connection.exec('CREATE INDEX record_digest ON record (digest)'),
  },
  {
    work: 'an ORDER BY',
    run: (connection) =>
      connection.prepare('SELECT digest FROM record ORDER BY digest').pluck().all().length,
  },
  {
    work: 'a DISTINCT and a GROUP BY',
    run: (connection) => [
      connection.prepare('SELECT count(*) FROM (SELECT DISTINCT digest FROM record)').get(),
      connection
        .prepare('SELECT count(*) FROM (SELECT count(*) FROM record GROUP BY substr(digest, 2))')
        .get(),
    ],
  },
  {
    work: 'a temporary table with an index',
    run: (connection) =>
      connection.exec(
        'CREATE TEMP TABLE copied AS SELECT digest FROM record; CREATE INDEX temp.copied_digest ON copied (digest)',
      ),
  },
  {
    work: 'a statement undone inside a transaction',
    run: (connection) => {
      connection.exec(
        'CREATE TABLE single (id INTEGER PRIMARY KEY, digest TEXT UNIQUE); INSERT INTO single SELECT id, digest FROM record; BEGIN',
      );
      expect(() =>
        connection.exec(
          `UPDATE single SET digest = CASE WHEN id = ${String(rowsThatOutgrowTheSortMemory)} THEN (SELECT digest FROM single WHERE id = 1) ELSE digest || 'x' END`,
        ),
      ).toThrow('UNIQUE constraint failed');
      connection.exec('COMMIT');
    },
  },
  { work: 'a VACUUM', run: (connection) => connection.exec('VACUUM') },
  {
    work: 'a subquery kept for lookups',
    run: (connection) =>
      connection
        .prepare("SELECT count(*) FROM record WHERE digest IN (SELECT digest || 'x' FROM record)")
        .get(),
  },
  {
    work: 'a window function',
    run: (connection) =>
      connection
        .prepare(
          'SELECT max(total) FROM (SELECT sum(id) OVER (ORDER BY digest ROWS 100000 PRECEDING) AS total FROM record)',
        )
        .get(),
  },
];

let root: string;
let systemTemporary: string;
let watched: ReturnType<typeof temporaryFilesMadeIn>;
let originalDirectory: string | undefined;

const openRecords = (work: Pick<TemporaryWork, 'encrypted'>): SqliteConnection => {
  const connection = openSqliteConnection(
    path.join(mkdtempSync(path.join(root, 'records-')), 'records.sqlite'),
  );
  if (work.encrypted === true) connection.pragma("key = 'test key'");
  connection.pragma('journal_mode = WAL');
  connection.exec(
    `CREATE TABLE record (id INTEGER PRIMARY KEY, digest TEXT NOT NULL);
     WITH RECURSIVE step (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM step WHERE n < ${String(rowsThatOutgrowTheSortMemory)})
     INSERT INTO record SELECT n, hex(randomblob(32)) FROM step;`,
  );
  return connection;
};

const productDatabaseIn = (layout: CompositionLayout): string =>
  path.join(layout.stateDirectory, 'product.sqlite');

const layoutWithLargeHistory = async (): Promise<CompositionLayout> => {
  const layout = temporaryLayout();
  mkdirSync(layout.stateDirectory, { recursive: true });
  chmodSync(layout.stateDirectory, 0o700);
  await activateBuild({
    stateDirectory: layout.stateDirectory,
    productDatabasePath: productDatabaseIn(layout),
    definitions: PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
      0,
      PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(
        (definition) => definition.tableName === agentNameIndex,
      ),
    ),
  });
  const earlier = openSqliteConnection(productDatabaseIn(layout));
  earlier.exec(
    `INSERT OR IGNORE INTO stendar_identity_workspaces (id, state) VALUES ('default', 'open');
     INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('hum_${'1'.repeat(32)}', 'Owner', 'active', 1, '2026-11-30T09:00:00.000Z');
     WITH RECURSIVE agent (number) AS (SELECT 1 UNION ALL SELECT number + 1 FROM agent WHERE number < ${String(agentsWhoseIndexOutgrowsTheSortMemory)})
     INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id)
     SELECT 'nhp_' || printf('%032x', number), 'agent', hex(randomblob(120)), 'hum_${'1'.repeat(32)}', 'setup', '2026-11-30T09:00:00.000Z', 1, 'default' FROM agent;`,
  );
  earlier.close();
  return layout;
};

const upgradedByDaemon = async (
  layout: CompositionLayout,
  env: NodeJS.ProcessEnv = {},
): Promise<void> => {
  const daemon = await startDaemon(
    { ...layout.env, ...env, SQLITE_TMPDIR: systemTemporary },
    path.join(layout.configDirectory, 'installation-trust.json'),
    { admission: 'deferred' },
  );
  const upgraded = openSqliteConnection(productDatabaseIn(layout), { fileMustExist: true });
  expect(upgraded.pragma('quick_check', { simple: true })).toBe('ok');
  expect(
    upgraded.prepare('SELECT count(*) FROM stendar_identity_non_human_principals').pluck().get(),
  ).toBe(agentsWhoseIndexOutgrowsTheSortMemory);
  expect(
    upgraded.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').pluck().get(agentNameIndex),
  ).toBe(1);
  upgraded.close();
  expect(daemon.child.exitCode).toBeNull();
};

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'stendar-sqlite-temporary-'));
  systemTemporary = path.join(root, 'system-temporary');
  mkdirSync(systemTemporary);
  originalDirectory = process.env.SQLITE_TMPDIR;
  process.env.SQLITE_TMPDIR = systemTemporary;
  watched = temporaryFilesMadeIn(systemTemporary);
});

afterAll(() => {
  watched.stop();
  if (originalDirectory === undefined) delete process.env.SQLITE_TMPDIR;
  else process.env.SQLITE_TMPDIR = originalDirectory;
  rmSync(root, { recursive: true, force: true });
});

afterEach(cleanupCompositionHarness);

describe('the temporary data SQLite needs', () => {
  it.each(temporaryWork)('stays out of files during $work', async (work) => {
    const kept = openRecords(work);
    await watched.drain();

    work.run(kept);

    expect(await watched.drain()).toEqual([]);
    kept.close();

    const allowed = openRecords(work);
    allowed.pragma('temp_store = FILE');
    work.run(allowed);

    expect(await watched.drain(), 'the same work writes a file when files are allowed').not.toEqual(
      [],
    );
    allowed.close();
  });

  it('stays out of files while the daemon upgrades a large history', async () => {
    const kept = await layoutWithLargeHistory();
    await watched.drain();

    await upgradedByDaemon(kept);

    expect(await watched.drain()).toEqual([]);

    const allowed = await layoutWithLargeHistory();
    await watched.drain();

    await upgradedByDaemon(allowed, { NODE_OPTIONS: `--import=${temporaryFilesAllowed}` });

    expect(
      await watched.drain(),
      'the same upgrade writes a file when files are allowed',
    ).not.toEqual([]);
  }, 60_000);
});
