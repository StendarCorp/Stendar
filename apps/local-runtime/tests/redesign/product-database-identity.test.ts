import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LineagePostureMismatch,
  type LineagePosture,
  type MigrationDefinition,
} from '@stendar/control/lifecycle';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  StorageTransactionError,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  readProductDatabaseIdentity,
  storedLineagePosture,
} from '../../src/adapters/product-database-identity.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { acquireSqliteStateDirectoryOccupancy } from '../../src/adapters/sqlite-state-occupancy.js';
import {
  activateLifecycle,
  type LifecycleActivationStorage,
} from '../../src/composition/lifecycle-activation.js';

type Suffix = '' | '-wal' | '-shm' | '-journal';
type DatabaseFiles = Readonly<Partial<Record<Suffix, Buffer>>>;

const suffixes = ['', '-wal', '-shm', '-journal'] as const;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const temporaryState = () => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-database-identity-'));
  roots.push(stateDirectory);
  return { stateDirectory, productDatabasePath: path.join(stateDirectory, 'product.sqlite') };
};

const filesAt = (databasePath: string): DatabaseFiles =>
  Object.fromEntries(
    suffixes
      .filter((suffix) => fs.existsSync(`${databasePath}${suffix}`))
      .map((suffix) => [suffix, fs.readFileSync(`${databasePath}${suffix}`)]),
  );

const filesWhileOpen = (write: (database: Database.Database) => void): DatabaseFiles => {
  const { productDatabasePath } = temporaryState();
  const database = new Database(productDatabasePath);
  try {
    database.pragma('application_id = 1398036036');
    write(database);
    return filesAt(productDatabasePath);
  } finally {
    if (database.inTransaction) database.exec('ROLLBACK');
    database.close();
  }
};

const place = (databasePath: string, files: DatabaseFiles): void => {
  for (const [suffix, bytes] of Object.entries(files)) {
    fs.writeFileSync(`${databasePath}${suffix}`, bytes, { mode: 0o600 });
  }
};

const everythingAbout = (stateDirectory: string) =>
  fs
    .readdirSync(stateDirectory)
    .filter((name) => !name.startsWith('occupancy.sqlite'))
    .sort()
    .map((name) => {
      const file = path.join(stateDirectory, name);
      const { ino, uid, gid, mode, size, mtimeNs } = fs.lstatSync(file, { bigint: true });
      return { name, ino, uid, gid, mode, size, mtimeNs, bytes: fs.readFileSync(file, 'base64') };
    });

const migrations = (resource: SqliteProductDatabaseResource): readonly MigrationDefinition[] =>
  [...LIFECYCLE_PERSISTENCE_DEFINITIONS, ...LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS].map(
    (definition, index) => ({
      kind: 'transactional',
      id: `database-identity-${String(index + 1)}`,
      compatibilityClass: 'backward_compatible',
      semantics: 'database-identity-v1',
      definition,
      apply: (context) =>
        Effect.try({
          try: () => {
            resource.writeTransaction(context).execute(definition.createStatement);
          },
          catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
        }),
    }),
  );

const clock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('database-identity-epoch')),
  wallClockNow: () => Effect.succeed(Date.UTC(2026, 8, 21)),
  monotonicNow: () => Effect.succeed(1_000),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () => Effect.succeed(null),
};

const start = (
  state: ReturnType<typeof temporaryState>,
  lineagePosture: LineagePosture,
  storage?: LifecycleActivationStorage,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: migrations,
          authorizeMigrations: (sequence) => ({
            rules: [null, ...sequence.heads].map((sourceHead, index) => ({
              sourceHead,
              targetHeads: sequence.heads.slice(index),
              compatibilityClasses: ['backward_compatible'],
              semantics: sequence.units.slice(index).map((unit) => unit.semantics),
            })),
          }),
          clock,
          exchangeLifecycle: { lineagePosture },
          ...(storage === undefined ? {} : { storage }),
        }),
      ),
    ),
  );

const failureOf = (result: Awaited<ReturnType<typeof start>>): unknown =>
  result._tag === 'Failure' ? result.failure : 'the start went ahead';

const logged = () =>
  filesWhileOpen((database) => {
    database.pragma('journal_mode = WAL');
    database.exec('CREATE TABLE first (id INTEGER)');
    database.pragma('wal_checkpoint(TRUNCATE)');
    database.exec('CREATE TABLE committed (id INTEGER); INSERT INTO committed VALUES (1)');
  });

const closed = () =>
  filesWhileOpen((database) => {
    database.exec('CREATE TABLE first (id INTEGER)');
  });

const interrupted = () =>
  filesWhileOpen((database) => {
    database.exec('CREATE TABLE first (value BLOB)');
    database.pragma('cache_size = 2');
    database.exec(
      'BEGIN; INSERT INTO first WITH RECURSIVE counter(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM counter WHERE i < 400) SELECT randomblob(900) FROM counter',
    );
  });

const only = (files: DatabaseFiles, ...kept: readonly Suffix[]): DatabaseFiles =>
  Object.fromEntries(kept.map((suffix) => [suffix, files[suffix]]));

const empty = Buffer.alloc(0);
const noise = Buffer.alloc(8_192, 'x');

const recognized: Readonly<Record<string, () => DatabaseFiles>> = {
  'no log': closed,
  'a log': logged,
  'a log without its index': () => only(logged(), '', '-wal'),
  'a log with an empty index': () => ({ ...logged(), '-shm': empty }),
  'a log of noise': () => ({ ...only(logged(), ''), '-wal': noise }),
  'a log of noise and an index': () => ({ ...logged(), '-wal': noise }),
  'a log it never used': () => ({ ...closed(), '-wal': noise }),
  'a log and an interrupted journal': () => ({
    ...only(logged(), '', '-wal'),
    ...only(interrupted(), '-journal'),
  }),
  'an interrupted journal': interrupted,
  'an interrupted journal and a log': () => ({ ...interrupted(), ...only(logged(), '-wal') }),
  'a log and nothing after its header': () => {
    const files = logged();
    return { ...only(files, '-wal'), '': files['']?.subarray(0, 100) ?? empty };
  },
};

const unusable: Readonly<Record<string, () => DatabaseFiles>> = {
  'an empty database': () => ({ '': empty }),
  'an empty database and a log': () => ({ ...only(logged(), '-wal'), '': empty }),
  'an empty database, a log and its index': () => ({ ...logged(), '': empty }),
  'an empty database and a journal': () => ({ ...only(interrupted(), '-journal'), '': empty }),
  'an empty database, a log and a journal': () => ({
    ...only(logged(), '-wal'),
    ...only(interrupted(), '-journal'),
    '': empty,
  }),
  'a log without its database': () => only(logged(), '-wal'),
  'a log and its index without their database': () => only(logged(), '-wal', '-shm'),
  'a journal without its database': () => only(interrupted(), '-journal'),
  'noise and a log': () => ({ ...logged(), '': noise }),
  'part of a header and a log': () => {
    const files = logged();
    return { ...only(files, '-wal'), '': files['']?.subarray(0, 99) ?? empty };
  },
};

describe('product database identity', () => {
  it.each(Object.entries(recognized))(
    'a start for another lineage is refused and changes no file beside %s',
    async (_name, files) => {
      const state = temporaryState();
      place(state.productDatabasePath, files());
      const before = everythingAbout(state.stateDirectory);

      const result = await start(state, 'verification_fixture');

      expect(failureOf(result)).toBeInstanceOf(LineagePostureMismatch);
      expect(everythingAbout(state.stateDirectory)).toEqual(before);
    },
  );

  it.each(
    Object.entries(unusable).flatMap(([name, files]) =>
      (['ordinary', 'verification_fixture'] as const).map((posture) => ({ name, files, posture })),
    ),
  )('a start as $posture is refused and changes no file with $name', async ({ files, posture }) => {
    const state = temporaryState();
    place(state.productDatabasePath, files());
    const before = everythingAbout(state.stateDirectory);

    const result = await start(state, posture);

    expect(failureOf(result)).toBeInstanceOf(Error);
    expect(everythingAbout(state.stateDirectory)).toEqual(before);
  });

  it('refuses another lineage while another connection writes, and changes no file', async () => {
    const state = temporaryState();
    place(state.productDatabasePath, closed());
    const writer = new Database(state.productDatabasePath);
    try {
      writer.pragma('journal_mode = WAL');
      writer.exec('BEGIN IMMEDIATE; CREATE TABLE uncommitted (id INTEGER)');
      const before = everythingAbout(state.stateDirectory);

      const result = await start(state, 'verification_fixture');

      expect(failureOf(result)).toBeInstanceOf(LineagePostureMismatch);
      expect(everythingAbout(state.stateDirectory)).toEqual(before);
    } finally {
      writer.close();
    }
  });

  it('refuses a database that takes the place of the one it identified, and records nothing in it', async () => {
    const fixture = temporaryState();
    expect((await start(fixture, 'verification_fixture'))._tag).toBe('Success');
    const state = temporaryState();
    expect((await start(state, 'ordinary'))._tag).toBe('Success');
    const recorded = (databasePath: string) => {
      const database = new Database(databasePath, { readonly: true });
      try {
        return {
          epochs: database.prepare('SELECT * FROM stendar_lifecycle_admission_epochs').all(),
          lineage: database.prepare('SELECT * FROM stendar_lifecycle_lineage_posture').all(),
          migrations: database.prepare('SELECT * FROM stendar_lifecycle_migration_history').all(),
        };
      } finally {
        database.close();
      }
    };
    const before = recorded(fixture.productDatabasePath);

    const result = await start(state, 'ordinary', {
      acquireOccupancy: acquireSqliteStateDirectoryOccupancy,
      productDatabaseExists: fs.existsSync,
      inspectLegacyLayout: () => Effect.succeed(false),
      inspectLineagePosture: ({ productDatabasePath }) =>
        Effect.sync(() => {
          const posture = storedLineagePosture(productDatabasePath);
          for (const suffix of suffixes) {
            fs.rmSync(`${productDatabasePath}${suffix}`, { force: true });
          }
          place(productDatabasePath, filesAt(fixture.productDatabasePath));
          return posture;
        }),
      initializeProductDatabase: initializeFreshSqliteProductDatabase,
      openProductDatabase: openSqliteProductDatabase,
    });

    expect(failureOf(result)).toBeInstanceOf(LineagePostureMismatch);
    expect(recorded(state.productDatabasePath)).toEqual(before);
  });

  it.each(['after application_id', 'before journal_mode', 'after journal_mode', 'before close'])(
    'knows the lineage of a database whose creation was killed %s, and starts it',
    async (moment) => {
      const state = temporaryState();
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          fileURLToPath(new URL('product-database-creation-crash-child.ts', import.meta.url)),
          state.productDatabasePath,
          moment,
        ],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      );
      const exited = once(child, 'exit');
      const reached: readonly unknown[] = await Promise.race([once(child.stdout, 'data'), exited]);
      expect(reached.map(String)).toEqual(['reached']);
      child.kill('SIGKILL');
      expect(await exited).toEqual([null, 'SIGKILL']);

      expect(readProductDatabaseIdentity(state.productDatabasePath)).toBe('verification_fixture');
      const before = everythingAbout(state.stateDirectory);
      expect(failureOf(await start(state, 'ordinary'))).toBeInstanceOf(LineagePostureMismatch);
      expect(everythingAbout(state.stateDirectory)).toEqual(before);
      expect((await start(state, 'verification_fixture'))._tag).toBe('Success');
    },
    60_000,
  );
});
