import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Cause, Deferred, Effect, Exit, Fiber } from 'effect';
import { afterEach, assert, describe, expect, it, onTestFinished } from 'vitest';
import { columnsOf, firstValueOf } from '../../../../control/tests/support/stored-columns.js';
import { requireLane } from '../../../../tests/applicability.js';
import {
  StorageInitializationError,
  StorageOpenError,
  StorageSettingError,
  StorageTransactionError,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

const tempDirectories: string[] = [];

const createDatabasePath = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-product-database-'));
  tempDirectories.push(directory);
  return path.join(directory, 'product.sqlite');
};

const sha256 = (filePath: string): string =>
  createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

const writeOrphanSidecar = (targetPath: string, suffix: '-wal' | '-journal'): void => {
  const sourcePath = createDatabasePath();
  const source = new Database(sourcePath);
  try {
    if (suffix === '-wal') {
      source.pragma('journal_mode = WAL');
      source.pragma('wal_autocheckpoint = 0');
      source.exec('CREATE TABLE committed_values (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
      source.exec("INSERT INTO committed_values (label) VALUES ('committed')");
    } else {
      source.pragma('journal_mode = DELETE');
      source.exec('CREATE TABLE committed_values (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
      source.exec("INSERT INTO committed_values (label) VALUES ('committed')");
      source.exec('BEGIN IMMEDIATE');
      source.exec("UPDATE committed_values SET label = 'uncommitted'");
    }
    fs.copyFileSync(`${sourcePath}${suffix}`, targetPath);
    if (source.inTransaction) {
      source.exec('ROLLBACK');
    }
  } finally {
    source.close();
  }
};

const waitForChildOutput = (
  child: ChildProcessByStdio<null, Readable, Readable>,
  expected: string,
): Promise<void> =>
  new Promise((resolve, reject) => {
    let output = '';
    let errorOutput = '';
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(expected)) {
        cleanup();
        resolve();
      }
    };
    const onErrorData = (chunk: Buffer) => {
      errorOutput += chunk.toString();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `child exited before readiness: code=${String(code)} signal=${String(signal)} stderr=${errorOutput}`,
        ),
      );
    };
    const cleanup = () => {
      child.stdout.off('data', onData);
      child.stderr.off('data', onErrorData);
      child.off('exit', onExit);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onErrorData);
    child.on('exit', onExit);
  });

const withResource = <A>(
  databasePath: string,
  operation: (resource: SqliteProductDatabaseResource) => Effect.Effect<A, unknown>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        fs.existsSync(databasePath)
          ? Effect.void
          : initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
        () =>
          Effect.flatMap(
            openSqliteProductDatabase({
              databasePath,
              busyTimeoutMs: 250,
            }),
            (resource) =>
              resource.kind === 'healthy'
                ? operation(resource)
                : Effect.fail(new Error('expected a healthy fixture database')),
          ),
      ),
    ),
  );

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('SQLite product database resource', () => {
  it('reports every verified writing-connection setting after open', async () => {
    const databasePath = createDatabasePath();
    await withResource(databasePath, (resource) =>
      Effect.sync(() => {
        expect(resource.settings).toEqual({
          journalMode: 'wal',
          synchronous: 'full',
          fullfsync: process.platform === 'darwin',
          foreignKeys: true,
          busyTimeoutMs: 250,
        });
      }),
    );
  });

  it('enables and verifies fullfsync on macOS', async (context) => {
    requireLane(context, {
      lane: 'macos-latest',
      condition: process.platform === 'darwin',
      reason: 'fullfsync applies only on darwin; no CI lane runs macos-latest yet',
    });
    const databasePath = createDatabasePath();
    await withResource(databasePath, (resource) =>
      Effect.sync(() => {
        expect(resource.settings.fullfsync).toBe(true);
      }),
    );
  });

  it('fails open with the name of a setting that does not read back as required', async () => {
    const databasePath = createDatabasePath();
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath,
        busyTimeoutMs: 250,
      }),
    );
    const originalPragma = Database.prototype.pragma;
    Database.prototype.pragma = function patchedPragma(source, options) {
      if (source === 'foreign_keys' && options !== undefined && options.simple === true) {
        return 0;
      }
      return originalPragma.call(this, source, options);
    };
    try {
      const result = await Effect.runPromise(
        Effect.result(
          Effect.scoped(
            openSqliteProductDatabase({
              databasePath,
              busyTimeoutMs: 250,
            }),
          ),
        ),
      );

      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') {
        assert(result.failure instanceof StorageSettingError);
        expect(result.failure.setting).toBe('foreign_keys');
      }
    } finally {
      Database.prototype.pragma = originalPragma;
    }
  });

  it('rejects an unbounded busy timeout before opening the database', async () => {
    const databasePath = createDatabasePath();
    fs.writeFileSync(databasePath, '');

    const result = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          openSqliteProductDatabase({
            databasePath,
            busyTimeoutMs: Number.MAX_SAFE_INTEGER,
          }),
        ),
      ),
    );

    expect(result._tag).toBe('Failure');
    expect(fs.existsSync(databasePath)).toBe(true);
  });

  it('ordinary open refuses a missing path instead of creating replacement authority', async () => {
    const databasePath = createDatabasePath();

    const result = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          openSqliteProductDatabase({
            databasePath,
            busyTimeoutMs: 250,
          }),
        ),
      ),
    );

    expect(result._tag).toBe('Failure');
    expect(fs.existsSync(databasePath)).toBe(false);
  });

  it('ordinary open rejects a symlinked product database before inspection', async () => {
    const databasePath = createDatabasePath();
    const outsidePath = path.join(path.dirname(databasePath), 'outside.sqlite');
    fs.writeFileSync(outsidePath, 'outside');
    fs.symlinkSync(outsidePath, databasePath);

    const result = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          openSqliteProductDatabase({
            databasePath,
            busyTimeoutMs: 250,
          }),
        ),
      ),
    );

    expect(result._tag).toBe('Failure');
    expect(fs.readFileSync(outsidePath, 'utf8')).toBe('outside');
  });

  it('ordinary open treats an empty existing file as damaged instead of initializing authority', async () => {
    const databasePath = createDatabasePath();
    fs.writeFileSync(databasePath, '');

    const resource = await Effect.runPromise(
      Effect.scoped(
        openSqliteProductDatabase({
          databasePath,
          busyTimeoutMs: 250,
        }),
      ),
    );

    expect(resource.kind).toBe('damaged');
    if (resource.kind === 'damaged') {
      expect(await Effect.runPromise(resource.inspect())).toEqual({
        integrity: 'damaged',
        detail: 'product-database-identity-missing',
      });
    }
    expect(fs.readFileSync(databasePath)).toEqual(Buffer.alloc(0));
  });

  it('does not commit until the owner Effect succeeds', async () => {
    const databasePath = createDatabasePath();
    const count = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
          }),
        ),
        () =>
          Effect.flatMap(
            Effect.result(
              resource.write((context) =>
                Effect.flatMap(
                  Effect.sync(() => {
                    resource
                      .writeTransaction(context)
                      .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [
                        1,
                        'pending',
                      ]);
                  }),
                  () => Effect.fail(new Error('owner effect failed')),
                ),
              ),
            ),
            () =>
              resource.read((context) =>
                Effect.sync(
                  () =>
                    firstValueOf(
                      resource
                        .readTransaction(context)
                        .queryRows('SELECT COUNT(*) FROM fixture_values'),
                    ) ?? -1,
                ),
              ),
          ),
      ),
    );

    expect(count).toBe(0);
  });

  it('rolls back a write whose owner Effect is interrupted, and keeps the resource usable', async () => {
    const databasePath = createDatabasePath();
    const labels = await withResource(databasePath, (resource) =>
      Effect.gen(function* () {
        const insert = (label: string) =>
          resource.write((context) =>
            Effect.sync(() => {
              resource
                .writeTransaction(context)
                .execute('INSERT INTO fixture_values (label) VALUES (?)', [label]);
            }),
          );
        yield* resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (label TEXT NOT NULL)');
          }),
        );
        const written = yield* Deferred.make<void>();
        const interrupted = yield* Effect.forkChild(
          resource.write((context) =>
            Effect.gen(function* () {
              resource
                .writeTransaction(context)
                .execute('INSERT INTO fixture_values (label) VALUES (?)', ['interrupted']);
              yield* Deferred.succeed(written, undefined);
              return yield* Effect.never;
            }),
          ),
        );
        yield* Deferred.await(written);
        yield* Fiber.interrupt(interrupted);
        yield* insert('after');
        return yield* resource.read((context) =>
          Effect.sync(() =>
            firstValueOf(
              resource
                .readTransaction(context)
                .queryRows('SELECT group_concat(label) FROM fixture_values'),
            ),
          ),
        );
      }),
    );

    expect(labels).toBe('after');
  });

  it('rolls back an operation that throws before it gives back an Effect, so the next write can begin', async () => {
    const outcome = await withResource(createDatabasePath(), (resource) =>
      Effect.gen(function* () {
        const failed = yield* Effect.exit(
          resource.write((context): Effect.Effect<void> => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE half_done (label TEXT NOT NULL)');
            throw new Error('thrown while the operation is built');
          }),
        );
        yield* resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (label TEXT NOT NULL)');
          }),
        );
        const tables = yield* resource.read((context) =>
          Effect.sync(() =>
            firstValueOf(
              resource
                .readTransaction(context)
                .queryRows("SELECT group_concat(name) FROM sqlite_schema WHERE type = 'table'"),
            ),
          ),
        );
        return { failed: Exit.isFailure(failed), tables };
      }),
    );

    expect(outcome).toEqual({ failed: true, tables: 'fixture_values' });
  });

  it('ends a read whose owner Effect is interrupted, so the next write can begin', async () => {
    const databasePath = createDatabasePath();
    const count = await withResource(databasePath, (resource) =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const interrupted = yield* Effect.forkChild(
          resource.read(() => Effect.andThen(Deferred.succeed(reading, undefined), Effect.never)),
        );
        yield* Deferred.await(reading);
        yield* Fiber.interrupt(interrupted);
        return yield* resource.write((context) =>
          Effect.sync(() => {
            const transaction = resource.writeTransaction(context);
            transaction.execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY)');
            return firstValueOf(transaction.queryRows('SELECT COUNT(*) FROM fixture_values'));
          }),
        );
      }),
    );

    expect(count).toBe(0);
  });

  it('commits a bounded write as a unit and exposes it to a later read snapshot', async () => {
    const databasePath = createDatabasePath();
    const value = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
            resource
              .writeTransaction(context)
              .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [1, 'committed']);
          }),
        ),
        () =>
          resource.read((context) =>
            Effect.sync(() =>
              firstValueOf(
                resource
                  .readTransaction(context)
                  .queryRows('SELECT value FROM fixture_values WHERE id = ?', [1]),
              ),
            ),
          ),
      ),
    );

    expect(value).toBe('committed');
  });

  it('rolls back every write when the owner operation fails', async () => {
    const databasePath = createDatabasePath();
    const count = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
          }),
        ),
        () =>
          Effect.flatMap(
            Effect.result(
              resource.write((context) =>
                Effect.suspend(() => {
                  resource
                    .writeTransaction(context)
                    .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [
                      1,
                      'rolled-back',
                    ]);
                  return Effect.fail(new Error('fixture owner failed'));
                }),
              ),
            ),
            () =>
              resource.read((context) =>
                Effect.sync(
                  () =>
                    firstValueOf(
                      resource
                        .readTransaction(context)
                        .queryRows('SELECT COUNT(*) FROM fixture_values'),
                    ) ?? -1,
                ),
              ),
          ),
      ),
    );

    expect(count).toBe(0);
  });

  it('refuses fresh initialization at an existing path without changing its bytes', async () => {
    const databasePath = createDatabasePath();
    const existingBytes = Buffer.from('existing development database');
    fs.writeFileSync(databasePath, existingBytes);

    const result = await Effect.runPromise(
      Effect.result(
        initializeFreshSqliteProductDatabase({
          databasePath,
          busyTimeoutMs: 250,
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(StorageInitializationError);
    }
    expect(fs.readFileSync(databasePath)).toEqual(existingBytes);
  });

  it.each([
    ['WAL', '-wal'],
    ['rollback journal', '-journal'],
  ] as const)(
    'refuses fresh initialization beside an orphan %s that holds a committed table without changing it',
    async (_sidecar, suffix) => {
      const databasePath = createDatabasePath();
      const sidecarPath = `${databasePath}${suffix}`;
      writeOrphanSidecar(sidecarPath, suffix);
      const sidecarDigest = sha256(sidecarPath);

      const result = await Effect.runPromise(
        Effect.result(
          initializeFreshSqliteProductDatabase({
            databasePath,
            busyTimeoutMs: 250,
          }),
        ),
      );

      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') {
        expect(result.failure).toBeInstanceOf(StorageInitializationError);
        expect(result.failure).toMatchObject({ reason: 'already-exists', path: sidecarPath });
      }
      expect(sha256(sidecarPath)).toBe(sidecarDigest);
      expect(fs.existsSync(databasePath)).toBe(false);
    },
  );

  it('refuses fresh initialization beside a dangling WAL symlink and keeps the link', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform !== 'win32',
      reason: 'creating a symbolic link needs elevated privileges on Windows',
    });
    const databasePath = createDatabasePath();
    const walPath = `${databasePath}-wal`;
    fs.symlinkSync(path.join(path.dirname(databasePath), 'missing-target'), walPath);

    const result = await Effect.runPromise(
      Effect.result(
        initializeFreshSqliteProductDatabase({
          databasePath,
          busyTimeoutMs: 250,
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toMatchObject({ reason: 'already-exists', path: walPath });
    }
    expect(fs.lstatSync(walPath).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(databasePath)).toBe(false);
  });

  it('fresh initialization succeeds beside a lone shared-memory file', async () => {
    const databasePath = createDatabasePath();
    fs.writeFileSync(`${databasePath}-shm`, Buffer.alloc(32_768));

    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath,
        busyTimeoutMs: 250,
      }),
    );

    await withResource(databasePath, (resource) =>
      Effect.sync(() => {
        expect(resource.settings.journalMode).toBe('wal');
      }),
    );
  });

  it('failed fresh initialization beside a symlinked shared-memory file removes only the files it created', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform !== 'win32',
      reason: 'creating a symbolic link needs elevated privileges on Windows',
    });
    const databasePath = createDatabasePath();
    const sharedMemoryPath = `${databasePath}-shm`;
    const sharedMemoryTarget = path.join(path.dirname(databasePath), 'shared-memory-target');
    fs.writeFileSync(sharedMemoryTarget, Buffer.alloc(32_768));
    fs.symlinkSync(sharedMemoryTarget, sharedMemoryPath);

    const result = await Effect.runPromise(
      Effect.result(
        initializeFreshSqliteProductDatabase({
          databasePath,
          busyTimeoutMs: 250,
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toMatchObject({ reason: 'open-failed', path: databasePath });
    }
    expect(fs.existsSync(databasePath)).toBe(false);
    expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
    expect(fs.existsSync(`${databasePath}-journal`)).toBe(false);
    expect(fs.lstatSync(sharedMemoryPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(sharedMemoryPath)).toBe(sharedMemoryTarget);
  });

  it('failed fresh initialization beside a shared-memory directory names it and keeps the directory', async () => {
    const databasePath = createDatabasePath();
    const sharedMemoryPath = `${databasePath}-shm`;
    fs.mkdirSync(sharedMemoryPath);

    const result = await Effect.runPromise(
      Effect.result(
        initializeFreshSqliteProductDatabase({
          databasePath,
          busyTimeoutMs: 250,
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toMatchObject({
        reason: 'open-failed',
        path: databasePath,
        cause: { _tag: 'SqliteFileRefused', path: sharedMemoryPath, fault: 'not_a_real_file' },
      });
    }
    expect(fs.existsSync(databasePath)).toBe(false);
    expect(fs.statSync(sharedMemoryPath).isDirectory()).toBe(true);
  });

  it('fresh initialization creates a database with the required verified settings', async () => {
    const databasePath = createDatabasePath();

    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath,
        busyTimeoutMs: 250,
      }),
    );

    expect(fs.existsSync(databasePath)).toBe(true);
    await withResource(databasePath, (resource) =>
      Effect.sync(() => {
        expect(resource.settings.journalMode).toBe('wal');
        expect(resource.settings.synchronous).toBe('full');
      }),
    );
  });

  it('restricts the state directory and every SQLite artifact to the installation owner', async () => {
    const databasePath = createDatabasePath();
    fs.chmodSync(path.dirname(databasePath), 0o755);

    await withResource(databasePath, (resource) =>
      resource.write((context) =>
        Effect.sync(() => {
          resource
            .writeTransaction(context)
            .execute('CREATE TABLE restricted_values (id INTEGER PRIMARY KEY)');
          resource
            .writeTransaction(context)
            .execute('INSERT INTO restricted_values (id) VALUES (?)', [1]);
        }),
      ),
    );

    expect(fs.statSync(path.dirname(databasePath)).mode & 0o777).toBe(0o700);
    for (const artifactPath of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
      if (fs.existsSync(artifactPath)) {
        expect(fs.statSync(artifactPath).mode & 0o777).toBe(0o600);
      }
    }
  });

  it('reports database integrity and observable WAL checkpoint progress', async () => {
    const databasePath = createDatabasePath();

    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(resource.inspect(), (inspection) =>
        Effect.map(resource.checkpoint(), (checkpoint) => ({ inspection, checkpoint })),
      ),
    );

    expect(result.inspection).toEqual({ integrity: 'ok', detail: 'ok' });
    expect(result.checkpoint.busy).toBe(false);
    expect(result.checkpoint.checkpointedFrames).toBeLessThanOrEqual(result.checkpoint.logFrames);
  });

  it('checkpoints WAL frames after a bounded reader releases its snapshot', async () => {
    const databasePath = createDatabasePath();
    await withResource(databasePath, (resource) =>
      resource.write((context) =>
        Effect.sync(() => {
          resource
            .writeTransaction(context)
            .execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
          resource
            .writeTransaction(context)
            .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [1, 'first']);
        }),
      ),
    );
    const reader = new Database(databasePath, { readonly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT value FROM fixture_values WHERE id = ?').get(1);
    const checkpoints = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('UPDATE fixture_values SET value = ? WHERE id = ?', ['second', 1]);
          }),
        ),
        () =>
          Effect.flatMap(
            resource.write((context) =>
              Effect.sync(() => {
                resource
                  .writeTransaction(context)
                  .execute('UPDATE fixture_values SET value = ? WHERE id = ?', ['third', 1]);
              }),
            ),
            () =>
              Effect.flatMap(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource
                      .writeTransaction(context)
                      .execute('UPDATE fixture_values SET value = ? WHERE id = ?', ['fourth', 1]);
                  }),
                ),
                () =>
                  Effect.flatMap(resource.checkpoint(), (during) =>
                    Effect.flatMap(
                      Effect.sync(() => {
                        reader.exec('COMMIT');
                        reader.close();
                      }),
                      () => Effect.map(resource.checkpoint(), (after) => ({ during, after })),
                    ),
                  ),
              ),
          ),
      ),
    );

    expect(checkpoints.during.checkpointedFrames).toBeLessThan(checkpoints.during.logFrames);
    expect(checkpoints.after.checkpointedFrames).toBe(checkpoints.after.logFrames);
  });

  it('process-crash evidence recovers a committed write through the next adapter open', async () => {
    const databasePath = createDatabasePath();
    const adapterUrl = new URL('../../src/adapters/sqlite-product-database.ts', import.meta.url)
      .href;
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `
          import { Effect, Scope } from 'effect';
          import {
            initializeFreshSqliteProductDatabase,
            openSqliteProductDatabase,
          } from ${JSON.stringify(adapterUrl)};
          const databasePath = ${JSON.stringify(databasePath)};
          await Effect.runPromise(initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }));
          const scope = await Effect.runPromise(Scope.make());
          const resource = await Effect.runPromise(
            openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }).pipe(
              Effect.provideService(Scope.Scope, scope),
            ),
          );
          if (resource.kind !== 'healthy') {
            throw new Error('expected healthy database');
          }
          await Effect.runPromise(resource.write((context) => Effect.sync(() => {
            resource.writeTransaction(context).execute(
              'CREATE TABLE crash_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)',
            );
            resource.writeTransaction(context).execute(
              'INSERT INTO crash_values (id, value) VALUES (?, ?)',
              [1, 'committed-before-crash'],
            );
          })));
          process.stdout.write('committed\\n');
          setInterval(() => {}, 1000);
        `,
      ],
      {
        cwd: path.dirname(new URL(import.meta.url).pathname),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    await waitForChildOutput(child, 'committed');
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });

    const value = await withResource(databasePath, (resource) =>
      resource.read((context) =>
        Effect.sync(() =>
          firstValueOf(
            resource
              .readTransaction(context)
              .queryRows('SELECT value FROM crash_values WHERE id = ?', [1]),
          ),
        ),
      ),
    );

    expect(value).toBe('committed-before-crash');
  }, 120_000);

  it('reports a failed integrity classification as damaged without replacing the file', async () => {
    const databasePath = createDatabasePath();
    const originalBytes = Buffer.from('not a sqlite database');
    fs.writeFileSync(databasePath, originalBytes);
    const resource = await Effect.runPromise(
      Effect.scoped(
        openSqliteProductDatabase({
          databasePath,
          busyTimeoutMs: 250,
        }),
      ),
    );

    expect(resource.kind).toBe('damaged');
    if (resource.kind === 'damaged') {
      expect(await Effect.runPromise(resource.inspect())).toEqual({
        integrity: 'damaged',
        detail: 'integrity-check-failed',
      });
      expect('write' in resource).toBe(false);
    }
    expect(fs.readFileSync(databasePath)).toEqual(originalBytes);
  });

  it('preserves a damaged database and retained WAL byte-for-byte during inspection open', async () => {
    const databasePath = createDatabasePath();
    const writer = new Database(databasePath);
    writer.pragma('journal_mode = WAL');
    writer.pragma('application_id = 1398036036');
    writer.exec(
      'CREATE TABLE damaged_unit_values (id INTEGER PRIMARY KEY); INSERT INTO damaged_unit_values (id) VALUES (1)',
    );
    const reader = new Database(databasePath, { readonly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT id FROM damaged_unit_values').get();
    writer.close();
    reader.close();
    const walPath = `${databasePath}-wal`;
    const damagedMainBytes = fs.readFileSync(databasePath);
    damagedMainBytes.writeUInt8(damagedMainBytes.readUInt8(0) ^ 0xff, 0);
    fs.writeFileSync(databasePath, damagedMainBytes);
    const damagedWalBytes = fs.readFileSync(walPath);
    damagedWalBytes.writeUInt8(damagedWalBytes.readUInt8(0) ^ 0xff, 0);
    fs.writeFileSync(walPath, damagedWalBytes);

    const resource = await Effect.runPromise(
      Effect.scoped(
        openSqliteProductDatabase({
          databasePath,
          busyTimeoutMs: 250,
        }),
      ),
    );

    expect(resource.kind).toBe('damaged');
    if (resource.kind === 'damaged') {
      expect(await Effect.runPromise(resource.inspect())).toEqual({
        integrity: 'damaged',
        detail: 'integrity-check-failed',
      });
    }
    expect(fs.readFileSync(databasePath)).toEqual(damagedMainBytes);
    expect(fs.readFileSync(walPath)).toEqual(damagedWalBytes);
  });

  it('retains the database and WAL persistent unit after a committed write and close', async () => {
    const databasePath = createDatabasePath();
    await withResource(databasePath, (resource) =>
      resource.write((context) =>
        Effect.sync(() => {
          resource
            .writeTransaction(context)
            .execute('CREATE TABLE retained_wal_values (id INTEGER PRIMARY KEY)');
          resource
            .writeTransaction(context)
            .execute('INSERT INTO retained_wal_values (id) VALUES (?)', [1]);
        }),
      ),
    );

    expect(fs.existsSync(databasePath)).toBe(true);
    expect(fs.existsSync(`${databasePath}-wal`)).toBe(true);
    expect(fs.statSync(`${databasePath}-wal`).size).toBeGreaterThan(0);
    const verifier = new Database(databasePath, { readonly: true });
    try {
      const row = verifier.prepare('SELECT COUNT(*) AS count FROM retained_wal_values').get() as {
        readonly count: number;
      };
      expect(row.count).toBe(1);
    } finally {
      verifier.close();
    }
  });

  it('closes the writing connection when WAL-retention setup fails during scope release', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform !== 'win32',
      reason: 'Windows cannot rename a database file while a connection holds it open',
    });
    const databasePath = createDatabasePath();
    const movedPath = `${databasePath}.moved`;
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath,
        busyTimeoutMs: 250,
      }),
    );

    await expect(
      Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(
            openSqliteProductDatabase({
              databasePath,
              busyTimeoutMs: 250,
            }),
            () =>
              Effect.sync(() => {
                fs.renameSync(databasePath, movedPath);
              }),
          ),
        ),
      ),
    ).rejects.toMatchObject({ code: 'SQLITE_CANTOPEN' });

    fs.renameSync(movedPath, databasePath);
    const exclusiveWriter = new Database(databasePath, { timeout: 250 });
    try {
      exclusiveWriter.pragma('locking_mode = EXCLUSIVE');
      exclusiveWriter.exec('BEGIN EXCLUSIVE');
      exclusiveWriter.exec('CREATE TABLE exclusive_values (id INTEGER PRIMARY KEY)');
      exclusiveWriter.exec('COMMIT');
    } finally {
      exclusiveWriter.close();
    }
  });

  it('maps an execute SQL failure to a typed Fail without committing the write', async () => {
    const databasePath = createDatabasePath();
    const outcome = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
          }),
        ),
        () =>
          Effect.flatMap(
            Effect.result(
              resource.write((context) =>
                Effect.sync(() => {
                  resource
                    .writeTransaction(context)
                    .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [1, null]);
                }),
              ),
            ),
            (result) =>
              Effect.map(
                resource.read((context) =>
                  Effect.sync(
                    () =>
                      firstValueOf(
                        resource
                          .readTransaction(context)
                          .queryRows('SELECT COUNT(*) FROM fixture_values'),
                      ) ?? -1,
                  ),
                ),
                (count) => ({ result, count }),
              ),
          ),
      ),
    );

    expect(outcome.result._tag).toBe('Failure');
    if (outcome.result._tag === 'Failure') {
      expect(outcome.result.failure).toBeInstanceOf(StorageTransactionError);
      expect(outcome.result.failure.kind).toBe('operation-failed');
    }
    expect(outcome.count).toBe(0);
  });

  it.each(['a\ud800', '\udc00', 'b\udc00\ud800'])(
    'refuses text %j that is not well-formed Unicode instead of storing a replacement character',
    async (text) => {
      const databasePath = createDatabasePath();
      const outcome = await withResource(databasePath, (resource) =>
        Effect.flatMap(
          resource.write((context) =>
            Effect.sync(() => {
              resource
                .writeTransaction(context)
                .execute(
                  'CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)',
                );
            }),
          ),
          () =>
            Effect.flatMap(
              Effect.result(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource
                      .writeTransaction(context)
                      .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [1, text]);
                  }),
                ),
              ),
              (write) =>
                Effect.flatMap(
                  Effect.result(
                    resource.read((context) =>
                      Effect.sync(() =>
                        columnsOf(
                          resource
                            .readTransaction(context)
                            .queryRows('SELECT id FROM fixture_values WHERE value = ?', [text]),
                        ),
                      ),
                    ),
                  ),
                  (lookup) =>
                    Effect.map(
                      resource.read((context) =>
                        Effect.sync(
                          () =>
                            firstValueOf(
                              resource
                                .readTransaction(context)
                                .queryRows('SELECT COUNT(*) FROM fixture_values'),
                            ) ?? -1,
                        ),
                      ),
                      (count) => ({ count, lookup, write }),
                    ),
                ),
            ),
        ),
      );

      for (const result of [outcome.write, outcome.lookup]) {
        expect(result._tag).toBe('Failure');
        if (result._tag === 'Failure') {
          expect(result.failure).toBeInstanceOf(StorageTransactionError);
          expect(result.failure.kind).toBe('operation-failed');
        }
      }
      expect(outcome.count).toBe(0);
    },
  );

  it('maps a queryRows SQL failure to a typed Fail without committing the write', async () => {
    const databasePath = createDatabasePath();
    const outcome = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
          }),
        ),
        () =>
          Effect.flatMap(
            Effect.result(
              resource.write((context) =>
                Effect.flatMap(
                  Effect.sync(() => {
                    resource
                      .writeTransaction(context)
                      .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [
                        1,
                        'pending',
                      ]);
                  }),
                  () =>
                    Effect.sync(() =>
                      firstValueOf(
                        resource
                          .writeTransaction(context)
                          .queryRows('SELECT value FROM missing_fixture_values WHERE id = ?', [1]),
                      ),
                    ),
                ),
              ),
            ),
            (result) =>
              Effect.map(
                resource.read((context) =>
                  Effect.sync(
                    () =>
                      firstValueOf(
                        resource
                          .readTransaction(context)
                          .queryRows('SELECT COUNT(*) FROM fixture_values'),
                      ) ?? -1,
                  ),
                ),
                (count) => ({ result, count }),
              ),
          ),
      ),
    );

    expect(outcome.result._tag).toBe('Failure');
    if (outcome.result._tag === 'Failure') {
      expect(outcome.result.failure).toBeInstanceOf(StorageTransactionError);
      expect(outcome.result.failure.kind).toBe('operation-failed');
    }
    expect(outcome.count).toBe(0);
  });

  it('refuses DML through a read snapshot without persisting rows', async () => {
    const databasePath = createDatabasePath();
    const outcome = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
          }),
        ),
        () =>
          Effect.flatMap(
            Effect.result(
              resource.read((context) =>
                Effect.sync(() =>
                  firstValueOf(
                    resource
                      .readTransaction(context)
                      .queryRows('INSERT INTO fixture_values (value) VALUES (?) RETURNING id', [
                        'sneaky',
                      ]),
                  ),
                ),
              ),
            ),
            (result) =>
              Effect.map(
                resource.read((context) =>
                  Effect.sync(
                    () =>
                      firstValueOf(
                        resource
                          .readTransaction(context)
                          .queryRows('SELECT COUNT(*) FROM fixture_values'),
                      ) ?? -1,
                  ),
                ),
                (count) => ({ result, count }),
              ),
          ),
      ),
    );

    expect(outcome.result._tag).toBe('Failure');
    if (outcome.result._tag === 'Failure') {
      expect(outcome.result.failure).toBeInstanceOf(StorageTransactionError);
    }
    expect(outcome.count).toBe(0);
  });

  it('serializes overlapping writes on one resource so both commits remain visible', async () => {
    const databasePath = createDatabasePath();
    const outcome = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
          }),
        ),
        () =>
          Effect.flatMap(
            Effect.all(
              [
                resource.write((context) =>
                  Effect.flatMap(
                    Effect.sync(() => {
                      resource
                        .writeTransaction(context)
                        .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [
                          1,
                          'first',
                        ]);
                    }),
                    () => Effect.as(Effect.sleep('50 millis'), 'first'),
                  ),
                ),
                resource.write((context) =>
                  Effect.sync(() => {
                    resource
                      .writeTransaction(context)
                      .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [
                        2,
                        'second',
                      ]);
                    return 'second';
                  }),
                ),
              ],
              { concurrency: 'unbounded' },
            ),
            (labels) =>
              Effect.map(
                resource.read((context) =>
                  Effect.sync(
                    () =>
                      firstValueOf(
                        resource
                          .readTransaction(context)
                          .queryRows('SELECT COUNT(*) FROM fixture_values'),
                      ) ?? -1,
                  ),
                ),
                (count) => ({ labels, count }),
              ),
          ),
      ),
    );

    expect(outcome.labels).toEqual(['first', 'second']);
    expect(outcome.count).toBe(2);
  });

  it('bounds writer contention with a typed busy failure and no partial commit', async () => {
    const databasePath = createDatabasePath();
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath,
        busyTimeoutMs: 250,
      }),
    );
    const firstWriter = new Database(databasePath);
    firstWriter.pragma('journal_mode = WAL');
    firstWriter.exec(
      'CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL); BEGIN IMMEDIATE',
    );
    try {
      const result = await withResource(databasePath, (resource) =>
        Effect.result(
          resource.write((context) =>
            Effect.sync(() => {
              resource
                .writeTransaction(context)
                .execute('INSERT INTO fixture_values (id, value) VALUES (?, ?)', [1, 'blocked']);
            }),
          ),
        ),
      );

      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') {
        expect(result.failure.kind).toBe('busy');
      }
    } finally {
      firstWriter.exec('ROLLBACK');
      firstWriter.close();
    }
    const verifier = new Database(databasePath, { readonly: true });
    try {
      const row = verifier.prepare('SELECT COUNT(*) AS count FROM fixture_values').get() as {
        readonly count: number;
      };
      expect(row.count).toBe(0);
    } finally {
      verifier.close();
    }
  });

  it('fails open with a storage open error and keeps the directory when the database path is a directory', async () => {
    const databasePath = createDatabasePath();
    fs.mkdirSync(databasePath);

    const result = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          openSqliteProductDatabase({
            databasePath,
            busyTimeoutMs: 250,
          }),
        ),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(StorageOpenError);
      expect(result.failure).toMatchObject({ path: databasePath });
    }
    expect(fs.statSync(databasePath).isDirectory()).toBe(true);
  });

  it('maps a commit that fails a deferred foreign key to the typed storage channel and closes the connection', async () => {
    const databasePath = createDatabasePath();
    const outcome = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE deferred_parents (id TEXT PRIMARY KEY)');
            resource
              .writeTransaction(context)
              .execute(
                'CREATE TABLE deferred_children (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES deferred_parents (id) DEFERRABLE INITIALLY DEFERRED)',
              );
          }),
        ),
        () =>
          Effect.flatMap(
            Effect.result(
              resource.write((context) =>
                Effect.sync(() => {
                  resource
                    .writeTransaction(context)
                    .execute(
                      "INSERT INTO deferred_children (id, parent_id) VALUES ('child', 'missing-parent')",
                    );
                  return 'owner-result';
                }),
              ),
            ),
            (result) =>
              Effect.map(
                Effect.result(resource.read(() => Effect.succeed('unreachable'))),
                (subsequentResult) => ({ result, subsequentResult }),
              ),
          ),
      ),
    );

    expect(outcome.result._tag).toBe('Failure');
    if (outcome.result._tag === 'Failure') {
      expect(outcome.result.failure).toBeInstanceOf(StorageTransactionError);
      expect(outcome.result.failure).toMatchObject({
        kind: 'operation-failed',
        cause: { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' },
      });
    }
    expect(outcome.subsequentResult._tag).toBe('Failure');
    if (outcome.subsequentResult._tag === 'Failure') {
      expect(outcome.subsequentResult.failure).toBeInstanceOf(StorageTransactionError);
    }
    const verifier = new Database(databasePath, { readonly: true });
    try {
      const row = verifier.prepare('SELECT COUNT(*) AS count FROM deferred_children').get() as {
        readonly count: number;
      };
      expect(row.count).toBe(0);
    } finally {
      verifier.close();
    }
  });

  it('retains the write cause when the failed write already ended the transaction before rollback', async () => {
    const databasePath = createDatabasePath();
    const outcome = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute('CREATE TABLE rollback_values (id TEXT PRIMARY KEY)');
            resource
              .writeTransaction(context)
              .execute(
                "CREATE TRIGGER rollback_values_fault BEFORE INSERT ON rollback_values BEGIN SELECT RAISE(ROLLBACK, 'injected'); END",
              );
          }),
        ),
        () =>
          Effect.flatMap(
            Effect.result(
              resource.write((context) =>
                Effect.sync(() => {
                  resource
                    .writeTransaction(context)
                    .execute("INSERT INTO rollback_values (id) VALUES ('value')");
                }),
              ),
            ),
            (result) =>
              Effect.map(
                Effect.result(resource.write(() => Effect.succeed('unreachable'))),
                (subsequentResult) => ({ result, subsequentResult }),
              ),
          ),
      ),
    );

    expect(outcome.result._tag).toBe('Failure');
    if (outcome.result._tag === 'Failure') {
      expect(outcome.result.failure).toBeInstanceOf(StorageTransactionError);
      const cause = outcome.result.failure.cause as {
        readonly operationFailure: Cause.Cause<unknown>;
        readonly finalizationFailure: Error;
      };
      const writeFailure = Cause.squash(cause.operationFailure);
      expect(writeFailure).toBeInstanceOf(StorageTransactionError);
      expect(writeFailure).toMatchObject({ cause: { message: 'injected' } });
      expect(cause.finalizationFailure.message).toBe('cannot rollback - no transaction is active');
    }
    expect(outcome.subsequentResult._tag).toBe('Failure');
    if (outcome.subsequentResult._tag === 'Failure') {
      expect(outcome.subsequentResult.failure).toBeInstanceOf(StorageTransactionError);
    }
  });
});

const referencedFixture = (resource: SqliteProductDatabaseResource) =>
  resource.write((context) =>
    Effect.sync(() => {
      const access = resource.writeTransaction(context);
      access.execute('CREATE TABLE fixture_parents (id TEXT PRIMARY KEY)');
      access.execute(
        'CREATE TABLE fixture_children (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES fixture_parents (id))',
      );
      access.execute('CREATE UNIQUE INDEX fixture_parents_one_named ON fixture_parents (id)');
      access.execute("INSERT INTO fixture_parents (id) VALUES ('parent')");
      access.execute("INSERT INTO fixture_children (id, parent_id) VALUES ('child', 'parent')");
    }),
  );

const rebuildParents = (
  resource: SqliteProductDatabaseResource,
  input: { readonly keptRows: string; readonly recreateIndex: boolean },
) =>
  resource.migrationWrite((context) =>
    Effect.sync(() => {
      const access = resource.writeTransaction(context);
      access.execute(
        'CREATE TABLE fixture_parents_rebuilt (id TEXT PRIMARY KEY CHECK (length(id) > 0))',
      );
      access.execute(
        `INSERT INTO fixture_parents_rebuilt (id) SELECT id FROM fixture_parents WHERE ${input.keptRows}`,
      );
      access.execute('DROP TABLE fixture_parents');
      access.execute('ALTER TABLE fixture_parents_rebuilt RENAME TO fixture_parents');
      if (input.recreateIndex) {
        access.execute('CREATE UNIQUE INDEX fixture_parents_one_named ON fixture_parents (id)');
      }
    }),
  );

const orphanWrite = (resource: SqliteProductDatabaseResource) =>
  Effect.result(
    resource.write((context) =>
      Effect.sync(() => {
        resource
          .writeTransaction(context)
          .execute(
            "INSERT INTO fixture_children (id, parent_id) VALUES ('orphan', 'missing-parent')",
          );
      }),
    ),
  );

const parentIds = (resource: SqliteProductDatabaseResource) =>
  resource.read((context) =>
    Effect.sync(() =>
      columnsOf(
        resource.readTransaction(context).queryRows('SELECT id FROM fixture_parents ORDER BY id'),
      ),
    ),
  );

const migrationOutcome = (input: { readonly keptRows: string; readonly recreateIndex: boolean }) =>
  withResource(createDatabasePath(), (resource) =>
    Effect.flatMap(referencedFixture(resource), () =>
      Effect.flatMap(Effect.result(rebuildParents(resource, input)), (migration) =>
        Effect.flatMap(orphanWrite(resource), (orphan) =>
          Effect.map(parentIds(resource), (parents) => ({ migration, orphan, parents })),
        ),
      ),
    ),
  );

describe('SQLite product database migration write', () => {
  it('rebuilds a table that another table references and keeps foreign keys enforced for later writes', async () => {
    const outcome = await migrationOutcome({ keptRows: '1 = 1', recreateIndex: true });

    expect(outcome.migration._tag).toBe('Success');
    expect(outcome.parents).toStrictEqual([{ id: 'parent' }]);
    expect(outcome.orphan._tag === 'Failure' ? outcome.orphan.failure : undefined).toMatchObject({
      kind: 'operation-failed',
      cause: { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' },
    });
  });

  it('rolls back a migration write that leaves a reference to a missing row and keeps foreign keys enforced afterwards', async () => {
    const outcome = await migrationOutcome({ keptRows: "id <> 'parent'", recreateIndex: true });

    expect(
      outcome.migration._tag === 'Failure' ? outcome.migration.failure : undefined,
    ).toMatchObject({
      kind: 'operation-failed',
      cause: { message: 'the migration leaves rows that reference a missing row: 1' },
    });
    expect(outcome.parents).toStrictEqual([{ id: 'parent' }]);
    expect(outcome.orphan._tag === 'Failure' ? outcome.orphan.failure : undefined).toMatchObject({
      kind: 'operation-failed',
      cause: { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' },
    });
  });

  it('rolls back a migration write that drops an index without creating it again and names the index', async () => {
    const outcome = await migrationOutcome({ keptRows: '1 = 1', recreateIndex: false });

    expect(
      outcome.migration._tag === 'Failure' ? outcome.migration.failure : undefined,
    ).toMatchObject({
      kind: 'operation-failed',
      cause: {
        message:
          'the migration removes indexes or triggers without creating them again: fixture_parents_one_named',
      },
    });
    expect(outcome.parents).toStrictEqual([{ id: 'parent' }]);
  });
});
