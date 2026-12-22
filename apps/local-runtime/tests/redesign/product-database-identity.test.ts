import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LegacyStateLayout,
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
  StorageOpenError,
  StorageTransactionError,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { isolatedChildEnvironment } from '../../../../tests/isolated-home.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import {
  activateLifecycle,
  sqliteLifecycleActivationStorage,
  type LifecycleActivationStorage,
} from '../../src/composition/lifecycle-activation.js';

type Suffix = '' | '-wal' | '-shm' | '-journal';
type DatabaseFiles = Readonly<Partial<Record<Suffix, Buffer>>>;

const suffixes = ['', '-wal', '-shm', '-journal'] as const;
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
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
    fs.writeFileSync(`${databasePath}${suffix}`, bytes, { mode: 0o644 });
  }
};

const everythingAbout = (stateDirectory: string) =>
  fs
    .readdirSync(stateDirectory)
    .filter((name) => !name.startsWith('occupancy.sqlite'))
    .sort()
    .map((name) => {
      const file = path.join(stateDirectory, name);
      const { ino, uid, gid, mode, size, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
      const bytes = fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'base64') : null;
      return { name, ino, uid, gid, mode, size, mtimeNs, ctimeNs, bytes };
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

const changeDatabase = (
  databasePath: string,
  change: (database: Database.Database) => void,
): void => {
  const database = new Database(databasePath);
  try {
    change(database);
    database.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    database.close();
  }
};

const databaseFile = ({ stateDirectory, productDatabasePath }: ReturnType<typeof temporaryState>) =>
  everythingAbout(stateDirectory).filter(({ name }) => name === path.basename(productDatabasePath));

const inspectedStates: Readonly<
  Record<string, (state: ReturnType<typeof temporaryState>) => Promise<unknown>>
> = {
  'a database in use': async (state) => {
    expect((await start(state, 'ordinary'))._tag).toBe('Success');
  },
  'a database whose first start never finished': ({ productDatabasePath }) =>
    Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath: productDatabasePath,
        busyTimeoutMs: 100,
      }),
    ),
};

const replacements: Readonly<Record<string, (databasePath: string) => void>> = {
  'another file takes its place': (databasePath) => {
    const replacement = `${databasePath}.replacement`;
    fs.copyFileSync(databasePath, replacement);
    fs.renameSync(replacement, databasePath);
  },
  'its identity is written over': (databasePath) => {
    const identity = Buffer.alloc(4);
    identity.writeInt32BE(1_398_036_038);
    const descriptor = fs.openSync(databasePath, 'r+');
    fs.writeSync(descriptor, identity, 0, identity.length, 68);
    fs.closeSync(descriptor);
  },
};

const unknownCreations: Readonly<Record<string, (creatingPath: string) => void>> = {
  'a file of someone else': (creatingPath) => {
    fs.writeFileSync(creatingPath, 'not a database');
  },
  'a larger file': (creatingPath) => {
    fs.writeFileSync(creatingPath, noise);
  },
  'a database with tables': (creatingPath) => {
    fs.writeFileSync(creatingPath, closed()[''] ?? empty);
  },
  'an empty file that has another name': (creatingPath) => {
    fs.writeFileSync(`${creatingPath}.other`, empty);
    fs.linkSync(`${creatingPath}.other`, creatingPath);
  },
  'a directory': (creatingPath) => {
    fs.mkdirSync(creatingPath);
  },
};

const failedDaemonStart = async (stateDirectory: string, linksBeforeRefusal: number) => {
  const { stateDirectory: configDirectory } = temporaryState();
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('daemon-without-hard-links-child.ts', import.meta.url)),
      String(linksBeforeRefusal),
    ],
    {
      env: {
        ...isolatedChildEnvironment(),
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  const exited = once(child, 'exit');
  const log = await text(child.stderr);
  const status: readonly unknown[] = await exited;
  return { log, code: status[0] };
};

const creationStoppedBefore = async (databasePath: string, stopAt: number | 'environment') => {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('product-database-creation-crash-child.ts', import.meta.url)),
      databasePath,
      String(stopAt),
    ],
    { env: isolatedChildEnvironment(), stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const exited = once(child, 'exit');
  const reached: readonly unknown[] = await Promise.race([once(child.stdout, 'data'), exited]);
  return {
    step: String(reached[0]),
    kill: async () => {
      child.kill('SIGKILL');
      await exited;
    },
    resume: async () => {
      child.stdin.end('\n');
      await exited;
    },
  };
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

  it('reports a legacy file before another lineage, and changes no file', async () => {
    const state = temporaryState();
    place(state.productDatabasePath, closed());
    fs.writeFileSync(path.join(state.stateDirectory, 'audit.v1.jsonl'), '{"legacy":true}\n');
    const before = everythingAbout(state.stateDirectory);

    const result = await start(state, 'verification_fixture');

    expect(failureOf(result)).toBeInstanceOf(LegacyStateLayout);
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

  it.each(['ordinary', 'verification_fixture'] as const)(
    'refuses a verification database of the retired format to a start as %s, and leaves its bytes and permissions',
    async (posture) => {
      const state = temporaryState();
      expect((await start(state, 'ordinary'))._tag).toBe('Success');
      changeDatabase(state.productDatabasePath, (database) => {
        database.exec(
          "UPDATE stendar_lifecycle_lineage_posture SET posture = 'verification_fixture'",
        );
      });
      fs.chmodSync(state.productDatabasePath, 0o644);
      const before = databaseFile(state);

      const result = await start(state, posture);

      expect(failureOf(result)).toBeInstanceOf(LineagePostureMismatch);
      expect(databaseFile(state)).toEqual(before);
    },
  );

  it('reports damage past the identity before it changes the bytes or permissions of the database', async () => {
    const state = temporaryState();
    expect((await start(state, 'ordinary'))._tag).toBe('Success');
    changeDatabase(state.productDatabasePath, () => undefined);
    const bytes = fs.readFileSync(state.productDatabasePath);
    fs.writeFileSync(state.productDatabasePath, bytes.fill('x', 100, 4_096));
    fs.chmodSync(state.productDatabasePath, 0o644);
    const before = databaseFile(state);

    const result = await start(state, 'ordinary');

    expect(failureOf(result)).toMatchObject({ message: 'product database is damaged' });
    expect(databaseFile(state)).toEqual(before);
  });

  it.each(
    Object.entries(inspectedStates).flatMap(([name, prepare]) =>
      Object.entries(replacements).map(([change, replace]) => ({ name, prepare, change, replace })),
    ),
  )(
    'refuses $name when $change after the inspection, and changes nothing it finds',
    async ({ prepare, replace }) => {
      const state = temporaryState();
      await prepare(state);
      let found: ReturnType<typeof databaseFile> | undefined;

      const result = await start(state, 'ordinary', {
        ...sqliteLifecycleActivationStorage,
        inspectStoredState: (input) =>
          Effect.tap(sqliteLifecycleActivationStorage.inspectStoredState(input), () =>
            Effect.sync(() => {
              replace(state.productDatabasePath);
              found = databaseFile(state);
            }),
          ),
      });

      expect(failureOf(result)).toBeInstanceOf(StorageOpenError);
      expect(databaseFile(state)).toEqual(found);
    },
  );

  it('refuses a database whose log gives it another identity, and leaves its bytes and permissions', async () => {
    const state = temporaryState();
    place(
      state.productDatabasePath,
      filesWhileOpen((database) => {
        database.pragma('journal_mode = WAL');
        database.pragma('wal_checkpoint(TRUNCATE)');
        database.pragma('application_id = 1398036038');
      }),
    );
    const before = databaseFile(state);

    const result = await start(state, 'ordinary');

    expect(failureOf(result)).toBeInstanceOf(StorageOpenError);
    expect(databaseFile(state)).toEqual(before);
  });

  it.each(Object.entries(replacements))(
    'refuses a database when %s after SQLite read it and before it opens for writing',
    async (_change, replace) => {
      const state = temporaryState();
      expect((await start(state, 'ordinary'))._tag).toBe('Success');
      let found: Buffer | undefined;

      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.result(
            openSqliteProductDatabase({
              databasePath: state.productDatabasePath,
              busyTimeoutMs: 100,
              refusalFrom: () => {
                replace(state.productDatabasePath);
                found = fs.readFileSync(state.productDatabasePath);
                return undefined;
              },
            }),
          ),
        ),
      );

      expect(result._tag).toBe('Failure');
      expect(fs.readFileSync(state.productDatabasePath)).toEqual(found);
    },
  );

  it('creates the database in one step, whichever step its process is killed before', async () => {
    const killedBefore: string[] = [];
    const bystanders = ['notes.txt', '.product.sqlite.0011223344556677.tmp', 'product.sqlite.old'];
    for (let stopAt = 1; killedBefore.at(-1) !== 'created'; stopAt += 1) {
      const state = temporaryState();
      for (const name of bystanders) {
        fs.writeFileSync(path.join(state.stateDirectory, name), `kept ${name}`);
      }
      const kept = () =>
        everythingAbout(state.stateDirectory).filter(({ name }) => bystanders.includes(name));
      const keptBefore = kept();
      const creation = await creationStoppedBefore(state.productDatabasePath, stopAt);
      await creation.kill();
      killedBefore.push(creation.step);

      if (fs.existsSync(state.productDatabasePath)) {
        const page = fs.readFileSync(state.productDatabasePath);
        expect(page.toString('latin1', 0, 16)).toBe('SQLite format 3\0');
        expect(page.readUInt16BE(16)).toBe(page.length);
        expect(page.readInt32BE(68)).toBe(1_398_036_038);
        const before = everythingAbout(state.stateDirectory);
        expect(failureOf(await start(state, 'ordinary'))).toBeInstanceOf(LineagePostureMismatch);
        expect(everythingAbout(state.stateDirectory)).toEqual(before);
      } else {
        expect(killedBefore).not.toContain('rm');
      }
      expect((await start(state, 'verification_fixture'))._tag).toBe('Success');
      expect(
        everythingAbout(state.stateDirectory)
          .map(({ name }) => name)
          .filter((name) => !bystanders.includes(name)),
      ).toEqual(['product.sqlite', 'product.sqlite-shm', 'product.sqlite-wal']);
      expect(kept()).toEqual(keptBefore);
    }
    expect(killedBefore).toEqual([
      'chmod',
      'open',
      'write',
      'write',
      'write',
      'fchmod',
      'fsync',
      'close',
      'link',
      'rm',
      'open',
      'fsync',
      'close',
      'created',
    ]);
  }, 120_000);

  it('creates in a process that is given no variable it has no use for', async () => {
    vi.stubEnv('STENDAR_UNRELATED_SECRET', 'unrelated');

    const { step } = await creationStoppedBefore(
      temporaryState().productDatabasePath,
      'environment',
    );

    expect(step.split('\n')).toContain('HOME');
    expect(step.split('\n')).not.toContain('STENDAR_UNRELATED_SECRET');
  }, 60_000);

  it('keeps a database that appears while another is created, and puts nothing in its place', async () => {
    const state = temporaryState();
    const stepBeforeItIsPutInPlace = 9;
    const creation = await creationStoppedBefore(
      state.productDatabasePath,
      stepBeforeItIsPutInPlace,
    );
    place(state.productDatabasePath, closed());
    const before = databaseFile(state);

    await creation.resume();

    expect(creation.step).toBe('link');
    expect(databaseFile(state)).toEqual(before);
    expect(fs.readdirSync(state.stateDirectory)).toEqual(['product.sqlite']);
  }, 60_000);

  it.each([
    { stage: 'the lock', linksBeforeRefusal: 0, left: [] },
    { stage: 'the database', linksBeforeRefusal: 1, left: ['occupancy.sqlite'] },
  ])(
    'stops and says why when the file system refuses the hard link of $stage, and leaves nothing unfinished',
    async ({ linksBeforeRefusal, left }) => {
      const { stateDirectory } = temporaryState();

      const { log, code } = await failedDaemonStart(stateDirectory, linksBeforeRefusal);

      expect(code).toBe(1);
      expect(log).toContain(
        'keep the state and config directories on a file system that supports hard links',
      );
      expect(fs.readdirSync(stateDirectory)).toEqual(left);
    },
    60_000,
  );

  it('says in the daemon log to use a fresh state directory instead of a retired database', async () => {
    const state = temporaryState();
    expect((await start(state, 'ordinary'))._tag).toBe('Success');
    changeDatabase(state.productDatabasePath, (database) => {
      database.exec(
        "UPDATE stendar_lifecycle_lineage_posture SET posture = 'verification_fixture'",
      );
    });

    const { log, code } = await failedDaemonStart(state.stateDirectory, Number.MAX_SAFE_INTEGER);

    expect(code).toBe(1);
    expect(log).toContain(
      'LineagePostureMismatch start Stendar with a fresh isolated state directory',
    );
  }, 60_000);

  it('takes up a creation that another SQLite version or lineage left unfinished', async () => {
    const source = temporaryState();
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath: source.productDatabasePath,
        busyTimeoutMs: 100,
      }),
    );
    const page = fs.readFileSync(source.productDatabasePath);
    page.writeInt32BE(page.readInt32BE(96) - 1, 96);
    const state = temporaryState();
    fs.writeFileSync(`${state.productDatabasePath}.creating`, page);

    expect((await start(state, 'verification_fixture'))._tag).toBe('Success');

    expect(fs.existsSync(`${state.productDatabasePath}.creating`)).toBe(false);
  });

  it.each(Object.entries(unknownCreations))(
    'leaves %s where a creation is prepared, refuses to create beside it and names it',
    async (_name, prepare) => {
      const state = temporaryState();
      const creatingPath = `${state.productDatabasePath}.creating`;
      prepare(creatingPath);
      const before = everythingAbout(state.stateDirectory);

      const result = await start(state, 'ordinary');

      expect(failureOf(result)).toMatchObject({
        _tag: 'StorageInitializationError',
        reason: 'already-exists',
        path: creatingPath,
      });
      expect(everythingAbout(state.stateDirectory)).toEqual(before);
    },
  );

  it.each(Object.entries(unknownCreations))(
    'leaves %s where a creation is prepared, and starts an existing database beside it',
    async (_name, prepare) => {
      const state = temporaryState();
      expect((await start(state, 'ordinary'))._tag).toBe('Success');
      const creatingPath = `${state.productDatabasePath}.creating`;
      prepare(creatingPath);
      const creation = () =>
        everythingAbout(state.stateDirectory).filter(({ name }) => name.endsWith('.creating'));
      const before = creation();

      expect((await start(state, 'ordinary'))._tag).toBe('Success');

      expect(creation()).toEqual(before);
    },
  );
});
