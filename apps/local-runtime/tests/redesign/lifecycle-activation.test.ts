import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3';
import { Effect, Exit, Fiber, Scope } from 'effect';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  LIFECYCLE_CAPABILITY_ACTIVATION,
  LegacyStateLayout,
  LineagePostureMismatch,
  LineagePostureUnprepared,
  OccupancyHeld,
  OccupancyUnavailable,
  exchangeLifecycleCapabilityActivation,
  isObservedTrustedClockCheckpoint,
  readTrustedTime,
  type LineagePosture,
  type MigrationDefinition,
  type MigrationHistoryAuthorization,
} from '@stendar/control/lifecycle';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  LINEAGE_POSTURE_FACT_ID,
  LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS,
  commitAdmissionEpoch,
  readTrustedClockCheckpoint,
  recordLineagePosture,
  refreshTrustedTimeOnContext,
  type LifecyclePersistenceAccess,
} from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  ResourceUnavailable,
  StorageInitializationError,
  StorageTransactionError,
  StoredRows,
  type StoredColumns,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';
import {
  activateLifecycle,
  observeLifecycleTime,
  type LifecycleActivationStorage,
} from '../../src/composition/lifecycle-activation.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { requireLane } from '../../../../tests/applicability.js';
import { matching } from '../../../../tests/matchers.js';
import { inspectSqliteFiles } from '../../src/adapters/owner-restricted-sqlite.js';
import {
  acquireSqliteStateDirectoryOccupancy,
  inspectHeldProductFiles,
  type StateDirectoryOccupancy,
} from '../../src/adapters/sqlite-state-occupancy.js';
import { operationPause } from '../fixtures/redesign/operation-pause.js';
import { readStoredRecords } from '../fixtures/redesign/stored-records.js';

const temporaryDirectories: string[] = [];
const childProcesses: ChildProcess[] = [];

const temporaryState = () => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-activation-'));
  temporaryDirectories.push(stateDirectory);
  return {
    stateDirectory,
    productDatabasePath: path.join(stateDirectory, 'product.sqlite'),
  };
};

const migrationDefinitionsFrom = (
  resource: SqliteProductDatabaseResource,
  definitions: readonly { readonly createStatement: string }[],
  onApply?: () => void,
): readonly MigrationDefinition[] =>
  definitions.map(
    (definition, index): MigrationDefinition => ({
      kind: 'transactional',
      id: `lifecycle-activation-${String(index + 1)}`,
      compatibilityClass: 'backward_compatible',
      semantics: 'lifecycle-activation-v1',
      definition,
      apply: (context) =>
        Effect.try({
          try: () => {
            onApply?.();
            resource.writeTransaction(context).execute(definition.createStatement);
          },
          catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
        }),
    }),
  );

const migrationDefinitions = (
  resource: SqliteProductDatabaseResource,
  onApply?: () => void,
): readonly MigrationDefinition[] =>
  migrationDefinitionsFrom(resource, LIFECYCLE_PERSISTENCE_DEFINITIONS, onApply);

const postureMigrationDefinitions = (
  resource: SqliteProductDatabaseResource,
): readonly MigrationDefinition[] =>
  migrationDefinitionsFrom(resource, [
    ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
    ...LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS,
  ]);

const readPostureRows = (
  databasePath: string,
): readonly { singleton: number; posture: string; recorded_at: string }[] => {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const tableName = LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].tableName;
    const rows: readonly unknown[] = database
      .prepare(`SELECT singleton, posture, recorded_at FROM ${tableName} ORDER BY singleton`)
      .all();
    return rows.map((row) => {
      if (
        typeof row !== 'object' ||
        row === null ||
        !('singleton' in row) ||
        !('posture' in row) ||
        !('recorded_at' in row) ||
        typeof row.singleton !== 'number' ||
        typeof row.posture !== 'string' ||
        typeof row.recorded_at !== 'string'
      ) {
        throw new TypeError('invalid lineage posture row');
      }
      return { singleton: row.singleton, posture: row.posture, recorded_at: row.recorded_at };
    });
  } finally {
    database.close();
  }
};

const authorizationFor = (
  sequence: Parameters<Parameters<typeof activateLifecycle>[0]['authorizeMigrations']>[0],
): MigrationHistoryAuthorization => ({
  rules: [null, ...sequence.heads].map((sourceHead, index) => ({
    sourceHead,
    targetHeads: sequence.heads.slice(index),
    compatibilityClasses: ['backward_compatible'],
    semantics: sequence.units.slice(index).map((unit) => unit.semantics),
  })),
});

const clock = (
  wallClockMilliseconds: number,
  monotonicMilliseconds: number,
  previous: {
    readonly wallClockMilliseconds: number;
    readonly monotonicMilliseconds: number;
    readonly monotonicEpoch: ReturnType<typeof monotonicEpoch>;
    readonly status: 'trusted' | 'clock_uncertain';
    readonly lastTrustedWallClockMilliseconds: number;
  } | null = null,
  epoch = 'fixture-monotonic-epoch',
): TrustedClockResource => ({
  monotonicEpoch: () => Effect.succeed(monotonicEpoch(epoch)),
  wallClockNow: () => Effect.succeed(wallClockMilliseconds),
  monotonicNow: () => Effect.succeed(monotonicMilliseconds),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () => Effect.succeed(previous),
});

const withClockDatabase = <A, E>(
  databasePath: string,
  use: (
    resource: SqliteProductDatabaseResource,
    access: Pick<LifecyclePersistenceAccess, 'execute' | 'queryRows'>,
  ) => Effect.Effect<A, E>,
): Promise<A> =>
  runScoped(
    Effect.gen(function* () {
      const opened = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 100 });
      if (opened.kind !== 'healthy') throw new Error('product database is damaged');
      return yield* use(opened, {
        queryRows: (context, sql, parameters) =>
          opened.readTransaction(context).queryRows(sql, parameters),
        execute: (context, sql, parameters) =>
          opened.writeTransaction(context).execute(sql, parameters),
      });
    }),
  );

const digestDirectory = (directory: string): readonly { path: string; bytes: string }[] =>
  fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const relativePath = path.relative(directory, path.join(entry.parentPath, entry.name));
      return {
        path: relativePath,
        bytes: fs.readFileSync(path.join(directory, relativePath)).toString('base64'),
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));

const digestPreexistingArtifacts = (
  directory: string,
): readonly { path: string; bytes: string }[] =>
  digestDirectory(directory).filter((entry) => !entry.path.startsWith('occupancy.sqlite'));

const runScoped = <A>(effect: Effect.Effect<A, unknown, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect));

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const child of childProcesses.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise((resolve) => {
        child.once('exit', resolve);
      });
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('lifecycle activation', () => {
  it('restricts occupancy state before authoritative state opens', async () => {
    const layout = temporaryState();
    fs.mkdirSync(layout.stateDirectory, { recursive: true, mode: 0o755 });

    const scope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(
      acquireSqliteStateDirectoryOccupancy({
        stateDirectory: layout.stateDirectory,
        busyTimeoutMs: 250,
      }).pipe(Effect.provideService(Scope.Scope, scope)),
    );
    try {
      expect(fs.statSync(layout.stateDirectory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(layout.stateDirectory, 'occupancy.sqlite')).mode & 0o777).toBe(
        0o600,
      );
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it('acquires occupancy before it looks at, creates or opens product state', async () => {
    const state = temporaryState();
    const events: string[] = [];
    const storage = {
      acquireOccupancy: (input) =>
        Effect.tap(acquireSqliteStateDirectoryOccupancy(input), () =>
          Effect.sync(() => events.push('occupancy')),
        ),
      inspectProductFiles: (occupancy, databasePath) =>
        Effect.tap(inspectHeldProductFiles(occupancy, databasePath), () =>
          Effect.sync(() => events.push('product-look')),
        ),
      inspectLegacyLayout: () => Effect.succeed(false),
      inspectLineagePosture: () =>
        Effect.sync(() => {
          events.push('posture');
          return 'fresh' as const;
        }),
      initializeProductDatabase: (input) =>
        Effect.tap(initializeFreshSqliteProductDatabase(input), () =>
          Effect.sync(() => events.push('product-create')),
        ),
      openProductDatabase: (input) =>
        Effect.tap(openSqliteProductDatabase(input), () =>
          Effect.sync(() => events.push('product-open')),
        ),
    } satisfies LifecycleActivationStorage;
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: (resource) =>
          migrationDefinitions(resource, () => {
            events.push('migration');
          }),
        authorizeMigrations: authorizationFor,
        clock: clock(Date.UTC(2026, 8, 21), 1_000),
        storage,
        mintInstanceId: () => 'ordering-instance',
      }),
    );

    expect(events.slice(0, 4)).toEqual([
      'occupancy',
      'product-look',
      'product-create',
      'product-open',
    ]);
  });

  it('commits a distinct admission epoch while retaining previous epochs as history', async () => {
    const state = temporaryState();
    const first = await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.UTC(2026, 8, 21), 1_000),
        mintInstanceId: () => 'instance-one',
      }),
    );
    const second = await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.UTC(2026, 8, 21, 0, 0, 1), 2_000),
        mintInstanceId: () => 'instance-two',
      }),
    );
    const rows = new Database(state.productDatabasePath, { readonly: true })
      .prepare('SELECT epoch, instance_id FROM stendar_lifecycle_admission_epochs ORDER BY epoch')
      .all();

    expect(first.admissionEpoch).toMatchObject({ epoch: 1, instanceId: 'instance-one' });
    expect(second.admissionEpoch).toMatchObject({ epoch: 2, instanceId: 'instance-two' });
    expect(rows).toEqual([
      { epoch: 1, instance_id: 'instance-one' },
      { epoch: 2, instance_id: 'instance-two' },
    ]);
  });

  it('samples activation time after a newer checkpoint commits while activation waits to write', async () => {
    const state = temporaryState();
    const startWall = Date.UTC(2026, 8, 21);
    const activationInput = {
      ...state,
      busyTimeoutMs: 100,
      migrationDefinitions,
      authorizeMigrations: authorizationFor,
    };
    await runScoped(activateLifecycle({ ...activationInput, clock: clock(startWall, 1_000) }));

    let elapsed = 100;
    const activationClock = {
      ...clock(startWall, 1_000),
      wallClockNow: () => Effect.sync(() => startWall + elapsed),
      monotonicNow: () => Effect.sync(() => 1_000 + elapsed),
    };
    const { pause, wait, resume } = operationPause();
    const storage = {
      acquireOccupancy: acquireSqliteStateDirectoryOccupancy,
      inspectProductFiles: inspectHeldProductFiles,
      inspectLegacyLayout: () => Effect.succeed(false),
      inspectLineagePosture: () => Effect.succeed('ordinary' as const),
      initializeProductDatabase: initializeFreshSqliteProductDatabase,
      openProductDatabase: ((input) =>
        Effect.map(openSqliteProductDatabase(input), (resource) =>
          resource.kind === 'healthy'
            ? {
                ...resource,
                write: (operation) => Effect.andThen(pause, resource.write(operation)),
              }
            : resource,
        )) satisfies typeof openSqliteProductDatabase,
    };

    const result = await runScoped(
      Effect.gen(function* () {
        const pending = yield* Effect.forkScoped(
          activateLifecycle({ ...activationInput, clock: activationClock, storage }),
        );
        yield* wait(pending);
        const refresh = yield* Effect.promise(() =>
          withClockDatabase(state.productDatabasePath, (resource, access) =>
            observeLifecycleTime({ resource, access, clock: clock(startWall + 200, 1_200) }),
          ),
        );
        expect(refresh.status).toBe('trusted');
        elapsed = 300;
        yield* resume;
        const activation = yield* Fiber.join(pending);
        const checkpoint = yield* activation.resource.read((context) =>
          Effect.sync(() =>
            readTrustedClockCheckpoint(context, {
              access: {
                queryRows: (transactionContext, sql, parameters) =>
                  activation.resource
                    .readTransaction(transactionContext)
                    .queryRows(sql, parameters),
              },
            }),
          ),
        );
        return { activatedAt: activation.activatedAt, checkpoint };
      }),
    );

    expect(result).toEqual({
      activatedAt: new Date(startWall + 300).toISOString(),
      checkpoint: {
        wallClockMilliseconds: startWall + 300,
        monotonicMilliseconds: 1_300,
        monotonicEpoch: 'fixture-monotonic-epoch',
        status: 'trusted',
        lastTrustedWallClockMilliseconds: startWall + 300,
      },
    });
  });

  it('records the M2 capability families as active and every unavailable family with its restoring unit', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.UTC(2026, 8, 21), 1_000),
        mintInstanceId: () => 'capability-instance',
      }),
    );
    const database = new Database(state.productDatabasePath, { readonly: true });
    const rows = database
      .prepare(
        'SELECT family, status, restoring_unit FROM stendar_lifecycle_capability_activations ORDER BY family',
      )
      .all();
    database.close();

    expect(rows).toEqual([
      { family: 'access-review', status: 'unavailable', restoring_unit: 'M15' },
      { family: 'actions', status: 'unavailable', restoring_unit: 'M3' },
      { family: 'agent-interfaces', status: 'active', restoring_unit: null },
      { family: 'audit', status: 'active', restoring_unit: null },
      { family: 'authority', status: 'active', restoring_unit: null },
      { family: 'books', status: 'unavailable', restoring_unit: 'M3' },
      { family: 'connector-sync', status: 'unavailable', restoring_unit: 'M4' },
      { family: 'discovery', status: 'active', restoring_unit: null },
      { family: 'evidence-export-requests', status: 'unavailable', restoring_unit: 'M15' },
      { family: 'governance-acknowledgment', status: 'active', restoring_unit: null },
      { family: 'holds', status: 'unavailable', restoring_unit: 'M15' },
      { family: 'identity', status: 'active', restoring_unit: null },
      { family: 'lifecycle', status: 'active', restoring_unit: null },
      { family: 'policy', status: 'unavailable', restoring_unit: 'M3' },
      { family: 'provider-credentials', status: 'unavailable', restoring_unit: 'M4' },
      { family: 'standing-authorizations', status: 'unavailable', restoring_unit: 'M3' },
      { family: 'wallets', status: 'unavailable', restoring_unit: 'M7' },
      { family: 'workflows', status: 'unavailable', restoring_unit: 'M6' },
    ]);
  });

  it('preserves a persisted clock_uncertain checkpoint through activation when the clock reports no previous checkpoint', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.UTC(2026, 8, 21), 1_000),
        mintInstanceId: () => 'trusted-instance',
      }),
    );
    const seeded = new Database(state.productDatabasePath);
    seeded
      .prepare(
        "UPDATE stendar_lifecycle_trusted_time_checkpoints SET status = 'clock_uncertain' WHERE singleton = 1",
      )
      .run();
    seeded.close();

    const activation = await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.UTC(2026, 8, 21, 0, 0, 2), 50, null, 'new-process-epoch'),
        mintInstanceId: () => 'restart-instance',
      }),
    );
    const database = new Database(state.productDatabasePath, { readonly: true });
    const checkpoint = database
      .prepare(
        'SELECT status, monotonic_epoch, last_trusted_wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
      )
      .get();
    database.close();

    expect(activation.trustedTime.status).toBe('clock_uncertain');
    expect(activation.trustedTime.timeDrivenAuthorityTransitionsAllowed).toBe(false);
    expect(checkpoint).toEqual({
      status: 'clock_uncertain',
      monotonic_epoch: 'new-process-epoch',
      last_trusted_wall_clock_milliseconds: Date.UTC(2026, 8, 21),
    });
  });

  it('does not advance the trusted-time checkpoint when admission epoch persistence fails', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.UTC(2026, 8, 21), 1_000),
        mintInstanceId: () => 'duplicate-instance',
      }),
    );
    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.UTC(2026, 8, 21, 0, 0, 5), 5_000, {
            wallClockMilliseconds: Date.UTC(2026, 8, 21),
            monotonicMilliseconds: 1_000,
            monotonicEpoch: monotonicEpoch('fixture-monotonic-epoch'),
            status: 'trusted',
            lastTrustedWallClockMilliseconds: Date.UTC(2026, 8, 21),
          }),
          mintInstanceId: () => 'duplicate-instance',
        }),
      ),
    );
    const database = new Database(state.productDatabasePath, { readonly: true });
    const checkpoint = database
      .prepare(
        'SELECT wall_clock_milliseconds, monotonic_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
      )
      .get();
    database.close();

    expect(result._tag).toBe('Failure');
    expect(checkpoint).toEqual({
      wall_clock_milliseconds: Date.UTC(2026, 8, 21),
      monotonic_milliseconds: 1_000,
    });
  });

  it('keeps a stored high-water mark when a lower reading in another epoch makes time uncertain', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(5_000, 10),
        mintInstanceId: () => 'high-water-instance',
      }),
    );
    await withClockDatabase(state.productDatabasePath, (resource, access) =>
      Effect.gen(function* () {
        const { observation } = yield* resource.write((context) =>
          refreshTrustedTimeOnContext(context, {
            access,
            clock: clock(1_000, 20, null, 'later-epoch'),
          }),
        );
        const row = yield* resource.read((context) =>
          Effect.sync(() => readTrustedClockCheckpoint(context, { access })),
        );
        expect(row).toEqual({
          wallClockMilliseconds: 1_000,
          monotonicMilliseconds: 20,
          monotonicEpoch: 'later-epoch',
          lastTrustedWallClockMilliseconds: 5_000,
          status: 'clock_uncertain',
        });
        expect(observation.uncertainty).toBe('behind-last-trusted');
      }),
    );
  });

  it('keeps a stored high-water mark when trusted time advances from an existing lower anchor', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(5_000, 10),
        mintInstanceId: () => 'trusted-high-water-instance',
      }),
    );
    await withClockDatabase(state.productDatabasePath, (resource, access) =>
      Effect.gen(function* () {
        yield* resource.write((context) =>
          Effect.sync(() => {
            access.execute(
              context,
              'UPDATE stendar_lifecycle_trusted_time_checkpoints SET wall_clock_milliseconds = 990 WHERE singleton = 1',
            );
          }),
        );
        const observation = yield* observeLifecycleTime({
          resource,
          access,
          clock: clock(1_000, 20),
        });
        const row = yield* resource.read((context) =>
          Effect.sync(() => readTrustedClockCheckpoint(context, { access })),
        );
        expect(observation.status).toBe('trusted');
        expect(row).toEqual({
          wallClockMilliseconds: 1_000,
          monotonicMilliseconds: 20,
          monotonicEpoch: 'fixture-monotonic-epoch',
          lastTrustedWallClockMilliseconds: 5_000,
          status: 'trusted',
        });
      }),
    );
  });

  it('applies trusted-time observation on periodic ticks and persists the resulting checkpoint', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(10_000, 2_000),
        mintInstanceId: () => 'periodic-clock-instance',
      }),
    );
    const { observation, persisted } = await withClockDatabase(
      state.productDatabasePath,
      (resource, access) =>
        Effect.gen(function* () {
          const observation = yield* observeLifecycleTime({
            resource,
            access,
            clock: clock(71_000, 63_000),
          });
          const persisted = yield* resource.read((context) =>
            Effect.sync(() => readTrustedClockCheckpoint(context, { access })),
          );
          return { observation, persisted };
        }),
    );

    expect(observation.hostResumed).toBe(true);
    expect(persisted).toEqual(observation.checkpoint);
  });

  it('leaves the trusted-time row unchanged when the checkpoint read fails', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(8_000, 40),
        mintInstanceId: () => 'failed-read-instance',
      }),
    );
    const database = new Database(state.productDatabasePath, { readonly: true });
    const before = database
      .prepare(
        'SELECT wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
      )
      .get();
    database.close();
    const observation = await Effect.runPromise(
      readTrustedTime({
        ...clock(9_000, 80),
        readCheckpoint: () =>
          Effect.fail(
            new ResourceUnavailable({
              resource: 'trusted-clock-checkpoint',
              cause: 'checkpoint read failed',
            }),
          ),
      }),
    );
    const afterDatabase = new Database(state.productDatabasePath, { readonly: true });
    const after = afterDatabase
      .prepare(
        'SELECT wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
      )
      .get();
    afterDatabase.close();
    expect(observation).toMatchObject({
      status: 'clock_uncertain',
      uncertainty: 'stabilizing',
      retryAfterMilliseconds: 60_000,
      checkpoint: {
        wallClockMilliseconds: 0,
        monotonicMilliseconds: 0,
        lastTrustedWallClockMilliseconds: 0,
      },
    });
    expect(isObservedTrustedClockCheckpoint(observation.checkpoint)).toBe(false);
    expect(after).toEqual(before);
  });

  it.each(['database', 'jsonl', 'runtime-state'] as const)(
    'refuses a legacy %s layout without changing pre-existing directory artifacts',
    async (kind) => {
      const state = temporaryState();
      if (kind === 'database') {
        const database = new Database(state.productDatabasePath);
        database.exec('CREATE TABLE legacy_accounts (id TEXT PRIMARY KEY)');
        database.close();
      } else if (kind === 'jsonl') {
        fs.writeFileSync(path.join(state.stateDirectory, 'audit.v1.jsonl'), '{"legacy":true}\n');
      } else {
        const database = new Database(path.join(state.stateDirectory, 'runtime-state.v1.sqlite'));
        database.exec('CREATE TABLE users (id TEXT PRIMARY KEY)');
        database.close();
      }
      const before = digestPreexistingArtifacts(state.stateDirectory);
      const result = await runScoped(
        Effect.result(
          activateLifecycle({
            ...state,
            busyTimeoutMs: 100,
            migrationDefinitions: () => [
              {
                kind: 'transactional',
                id: 'unreached',
                compatibilityClass: 'backward_compatible',
                semantics: 'unreached-v1',
                definition: {},
                apply: () => Effect.void,
              },
            ],
            authorizeMigrations: () => ({
              rules: [
                {
                  sourceHead: null,
                  targetHeads: [],
                  compatibilityClasses: [],
                  semantics: [],
                },
              ],
            }),
            clock: clock(Date.UTC(2026, 8, 21), 1_000),
          }),
        ),
      );

      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') {
        expect(result.failure).toBeInstanceOf(LegacyStateLayout);
      }
      expect(digestPreexistingArtifacts(state.stateDirectory)).toEqual(before);
      expect(fs.existsSync(state.productDatabasePath)).toBe(kind === 'database');
    },
  );

  it('refuses a legacy database when exchangeLifecycle is set and leaves pre-existing files unchanged', async () => {
    const state = temporaryState();
    const database = new Database(state.productDatabasePath);
    database.exec('CREATE TABLE legacy_accounts (id TEXT PRIMARY KEY)');
    database.close();
    const before = digestPreexistingArtifacts(state.stateDirectory);
    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
          mintInstanceId: () => 'verification-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture' },
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(LegacyStateLayout);
    }
    expect(digestPreexistingArtifacts(state.stateDirectory)).toEqual(before);
    const opened = new Database(state.productDatabasePath, { readonly: true });
    try {
      expect(
        opened
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          )
          .all(),
      ).toEqual([{ name: 'legacy_accounts' }]);
    } finally {
      opened.close();
    }
  });

  it('refuses activation over an orphan product WAL with the typed storage error and creates no product database', async () => {
    const state = temporaryState();
    const source = temporaryState();
    const sourceDatabase = new Database(source.productDatabasePath);
    try {
      sourceDatabase.pragma('journal_mode = WAL');
      sourceDatabase.pragma('wal_autocheckpoint = 0');
      sourceDatabase.exec('CREATE TABLE committed_values (id INTEGER PRIMARY KEY)');
      sourceDatabase.exec('INSERT INTO committed_values (id) VALUES (1)');
      fs.copyFileSync(`${source.productDatabasePath}-wal`, `${state.productDatabasePath}-wal`);
    } finally {
      sourceDatabase.close();
    }
    const before = digestPreexistingArtifacts(state.stateDirectory);

    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.UTC(2026, 8, 21), 1_000),
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(StorageInitializationError);
      expect(result.failure).toMatchObject({
        reason: 'already-exists',
        path: `${state.productDatabasePath}-wal`,
      });
    }
    expect(fs.existsSync(state.productDatabasePath)).toBe(false);
    expect(digestPreexistingArtifacts(state.stateDirectory)).toEqual(before);
  });

  it('reports unreadable product state as an occupancy dependency failure instead of legacy layout', async () => {
    const state = temporaryState();
    fs.mkdirSync(state.productDatabasePath);
    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.UTC(2026, 8, 21), 1_000),
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(OccupancyUnavailable);
    }
  });

  it('reports OccupancyHeld to a second process and reacquires immediately after SIGKILL', async () => {
    const state = temporaryState();
    const moduleUrl = new URL('../../dist/adapters/sqlite-state-occupancy.js', import.meta.url);
    const child = spawn(
      process.execPath,
      [
        '--expose-gc',
        '--input-type=module',
        '--eval',
        `import { Effect } from 'effect'; import { acquireSqliteStateDirectoryOccupancy } from ${JSON.stringify(moduleUrl.href)}; const timer = setInterval(() => {}, 1000); await Effect.runPromise(Effect.scoped(Effect.flatMap(acquireSqliteStateDirectoryOccupancy({ stateDirectory: ${JSON.stringify(state.stateDirectory)}, busyTimeoutMs: 100 }), () => Effect.promise(() => new Promise((release) => { globalThis.releaseOccupancy = release; setImmediate(() => { globalThis.gc(); process.stdout.write('locked\\n'); }); }))))); clearInterval(timer);`,
      ],
      {
        cwd: path.dirname(fileURLToPath(import.meta.url)),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    childProcesses.push(child);
    await new Promise<void>((resolve, reject) => {
      let stderr = '';
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.stdout?.once('data', () => resolve());
      child.once('error', reject);
      child.once('exit', (code) =>
        reject(new Error(`occupancy child exited early: ${String(code)} ${stderr}`)),
      );
    });
    const held = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          acquireSqliteStateDirectoryOccupancy({
            stateDirectory: state.stateDirectory,
            busyTimeoutMs: 50,
          }),
        ),
      ),
    );
    child.kill('SIGKILL');
    await new Promise((resolve) => {
      child.once('exit', resolve);
    });
    const acquired = await Effect.runPromise(
      Effect.scoped(
        acquireSqliteStateDirectoryOccupancy({
          stateDirectory: state.stateDirectory,
          busyTimeoutMs: 100,
        }),
      ),
    );

    expect(held._tag).toBe('Failure');
    if (held._tag === 'Failure') {
      expect(held.failure).toBeInstanceOf(OccupancyHeld);
    }
    expect(acquired.databasePath).toBe(path.join(state.stateDirectory, 'occupancy.sqlite'));
  });

  it('reports OccupancyHeld without unlinking occupancy.sqlite while the first acquire holds its scope', async () => {
    const state = temporaryState();
    const occupancyPath = path.join(state.stateDirectory, 'occupancy.sqlite');
    let releaseWinner!: () => void;
    const winnerHeld = new Promise<void>((resolve) => {
      releaseWinner = resolve;
    });
    const winner = Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(
          acquireSqliteStateDirectoryOccupancy({
            stateDirectory: state.stateDirectory,
            busyTimeoutMs: 100,
          }),
          () => Effect.promise(() => winnerHeld),
        ),
      ),
    );
    try {
      const loser = await Effect.runPromise(
        Effect.result(
          Effect.scoped(
            acquireSqliteStateDirectoryOccupancy({
              stateDirectory: state.stateDirectory,
              busyTimeoutMs: 50,
            }),
          ),
        ),
      );
      const third = await Effect.runPromise(
        Effect.result(
          Effect.scoped(
            acquireSqliteStateDirectoryOccupancy({
              stateDirectory: state.stateDirectory,
              busyTimeoutMs: 50,
            }),
          ),
        ),
      );

      expect(loser._tag).toBe('Failure');
      if (loser._tag === 'Failure') {
        expect(loser.failure).toBeInstanceOf(OccupancyHeld);
      }
      expect(third._tag).toBe('Failure');
      if (third._tag === 'Failure') {
        expect(third.failure).toBeInstanceOf(OccupancyHeld);
      }
      expect(fs.existsSync(occupancyPath)).toBe(true);
    } finally {
      releaseWinner();
      await winner;
    }
  });

  it('retains occupancy artifacts after successful activation', async () => {
    const activated = temporaryState();
    await runScoped(
      activateLifecycle({
        ...activated,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.UTC(2026, 8, 21), 1_000),
      }),
    );

    expect(fs.existsSync(path.join(activated.stateDirectory, 'occupancy.sqlite'))).toBe(true);
  });

  it('keeps occupancy.sqlite after activation refusal so a later acquire locks the same inode', async () => {
    const refused = temporaryState();
    fs.writeFileSync(path.join(refused.stateDirectory, 'audit.v1.jsonl'), '{"legacy":true}\n');
    await runScoped(
      Effect.result(
        activateLifecycle({
          ...refused,
          busyTimeoutMs: 100,
          migrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.UTC(2026, 8, 21), 1_000),
        }),
      ),
    );
    const occupancyPath = path.join(refused.stateDirectory, 'occupancy.sqlite');
    expect(fs.existsSync(occupancyPath)).toBe(true);
    const firstInode = fs.statSync(occupancyPath).ino;
    const acquired = await Effect.runPromise(
      Effect.scoped(
        acquireSqliteStateDirectoryOccupancy({
          stateDirectory: refused.stateDirectory,
          busyTimeoutMs: 100,
        }),
      ),
    );

    expect(acquired.databasePath).toBe(occupancyPath);
    expect(fs.statSync(occupancyPath).ino).toBe(firstInode);
  });

  it('rejects duplicate capability families before committing an admission epoch', async () => {
    const state = temporaryState();
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath: state.productDatabasePath,
        busyTimeoutMs: 100,
      }),
    );
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(
          openSqliteProductDatabase({
            databasePath: state.productDatabasePath,
            busyTimeoutMs: 100,
          }),
          (resource) => {
            if (resource.kind !== 'healthy') {
              return Effect.fail(new Error('expected healthy product database'));
            }
            return Effect.flatMap(
              resource.write((context) =>
                Effect.sync(() => {
                  for (const definition of LIFECYCLE_PERSISTENCE_DEFINITIONS) {
                    resource.writeTransaction(context).execute(definition.createStatement);
                  }
                }),
              ),
              () =>
                Effect.result(
                  resource.write((context) =>
                    Effect.try({
                      try: () =>
                        commitAdmissionEpoch(context, {
                          access: {
                            queryValue: (transactionContext, sql, parameters) =>
                              resource
                                .writeTransaction(transactionContext)
                                .queryValue(sql, parameters),
                            execute: (transactionContext, sql, parameters) =>
                              resource
                                .writeTransaction(transactionContext)
                                .execute(sql, parameters),
                          },
                          instanceId: 'duplicate-family-instance',
                          recordedAt: '2026-09-21T00:00:00.000Z',
                          activations: [
                            LIFECYCLE_CAPABILITY_ACTIVATION[0],
                            LIFECYCLE_CAPABILITY_ACTIVATION[0],
                          ],
                        }),
                      catch: (cause) =>
                        new StorageTransactionError({ kind: 'operation-failed', cause }),
                    }),
                  ),
                ),
            );
          },
        ),
      ),
    );

    expect(result._tag).toBe('Failure');
    const database = new Database(state.productDatabasePath, { readonly: true });
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM stendar_lifecycle_admission_epochs').get(),
    ).toEqual({ count: 0 });
    database.close();
  });

  it('records verification_fixture on a fresh lineage and leaves that row unchanged when the same posture activates again', async () => {
    const state = temporaryState();
    const recordedAt = '2026-09-21T00:00:00.000Z';
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse(recordedAt), 1_000),
        mintInstanceId: () => 'verification-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );

    expect(readPostureRows(state.productDatabasePath)).toEqual([
      { singleton: 1, posture: 'verification_fixture', recorded_at: recordedAt },
    ]);

    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:01:00.000Z'), 61_000),
        mintInstanceId: () => 'verification-instance-again',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );

    expect(readPostureRows(state.productDatabasePath)).toEqual([
      { singleton: 1, posture: 'verification_fixture', recorded_at: recordedAt },
    ]);
  });

  it('rejects a verification lineage activated as ordinary and leaves its records unchanged', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        mintInstanceId: () => 'verification-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );
    const before = readStoredRecords(state.stateDirectory, state.productDatabasePath);
    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:01:00.000Z'), 61_000),
          mintInstanceId: () => 'ordinary-instance',
          exchangeLifecycle: { lineagePosture: 'ordinary' },
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(LineagePostureMismatch);
      if (result.failure instanceof LineagePostureMismatch) {
        expect(result.failure.requested).toBe('ordinary');
        expect(result.failure.recorded).toBe('verification_fixture');
        expect(result.failure.stateDirectory).toBe(state.stateDirectory);
      }
    }
    expect(readStoredRecords(state.stateDirectory, state.productDatabasePath)).toEqual(before);
    expect(readPostureRows(state.productDatabasePath)).toEqual([
      {
        singleton: 1,
        posture: 'verification_fixture',
        recorded_at: '2026-09-21T00:00:00.000Z',
      },
    ]);
  });

  it('rejects an ordinary lineage activated as verification_fixture and leaves its records unchanged', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        mintInstanceId: () => 'ordinary-instance',
        exchangeLifecycle: { lineagePosture: 'ordinary' },
      }),
    );
    const before = readStoredRecords(state.stateDirectory, state.productDatabasePath);
    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:01:00.000Z'), 61_000),
          mintInstanceId: () => 'verification-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture' },
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(LineagePostureMismatch);
      if (result.failure instanceof LineagePostureMismatch) {
        expect(result.failure.requested).toBe('verification_fixture');
        expect(result.failure.recorded).toBe('ordinary');
      }
    }
    expect(readStoredRecords(state.stateDirectory, state.productDatabasePath)).toEqual(before);
  });

  const activateAs = (
    state: ReturnType<typeof temporaryState>,
    lineagePosture: 'ordinary' | 'verification_fixture',
  ) =>
    runScoped(
      Effect.map(
        Effect.result(
          activateLifecycle({
            ...state,
            busyTimeoutMs: 100,
            migrationDefinitions: postureMigrationDefinitions,
            authorizeMigrations: authorizationFor,
            clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
            exchangeLifecycle: { lineagePosture },
          }),
        ),
        (result) => (result._tag === 'Failure' ? result.failure : 'started'),
      ),
    );

  it('takes a look at product files only from a lock that is held', () => {
    expectTypeOf(inspectHeldProductFiles).parameter(0).toEqualTypeOf<StateDirectoryOccupancy>();
    expectTypeOf<{
      readonly stateDirectory: string;
      readonly databasePath: string;
    }>().not.toExtend<StateDirectoryOccupancy>();
  });

  const productFileLooks = (productDatabasePath: string) => {
    const lstat = vi.spyOn(fs, 'lstatSync');
    const exists = vi.spyOn(fs, 'existsSync');
    return () =>
      [...lstat.mock.calls, ...exists.mock.calls]
        .map(([entryPath]) => String(entryPath))
        .filter((entryPath) => entryPath.startsWith(productDatabasePath));
  };

  it('looks at no product file while another activation holds the lock', async () => {
    const state = temporaryState();
    expect(await activateAs(state, 'ordinary')).toBe('started');
    const [looks, failure] = await runScoped(
      Effect.gen(function* () {
        yield* acquireSqliteStateDirectoryOccupancy({ ...state, busyTimeoutMs: 100 });
        const looksSoFar = productFileLooks(state.productDatabasePath);
        const refused = yield* Effect.promise(() => activateAs(state, 'ordinary'));
        return [looksSoFar(), refused] as const;
      }),
    );

    expect(failure).toBeInstanceOf(OccupancyHeld);
    expect(looks).toEqual([]);
  });

  it.for([
    { code: 'ENOTDIR', parent: 'a file', prepare: (at: string) => fs.writeFileSync(at, '') },
    {
      code: 'EACCES',
      parent: 'a closed directory',
      prepare: (at: string) => fs.mkdirSync(at, { mode: 0o000 }),
    },
  ])(
    'refuses a state directory below $parent and looks at no product file',
    async ({ code, prepare }, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: code !== 'EACCES' || (process.platform !== 'win32' && process.getuid?.() !== 0),
        reason: 'root and Windows enter a directory without permissions',
      });
      const parent = path.join(temporaryState().stateDirectory, 'parent');
      prepare(parent);
      const below = {
        stateDirectory: path.join(parent, 'state'),
        productDatabasePath: path.join(parent, 'state', 'product.sqlite'),
      };
      const looks = productFileLooks(below.productDatabasePath);

      const failure = await activateAs(below, 'ordinary');
      fs.chmodSync(parent, 0o700);

      expect(failure).toBeInstanceOf(OccupancyUnavailable);
      expect(failure).toMatchObject({ cause: { code } });
      expect(looks()).toEqual([]);
    },
  );

  it.each(['ENOTDIR', 'EACCES'])(
    'reports a look at the product files that fails with %s as an unavailable lock',
    async (code) => {
      const state = temporaryState();
      const { lstatSync } = fs;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((
        entryPath: fs.PathLike,
        options?: fs.StatOptions,
      ) => {
        if (entryPath === state.productDatabasePath) throw Object.assign(new Error(code), { code });
        return lstatSync(entryPath, options);
      }) as typeof fs.lstatSync);

      const failure = await activateAs(state, 'ordinary');
      vi.restoreAllMocks();

      expect(failure).toBeInstanceOf(OccupancyUnavailable);
      expect(failure).toMatchObject({ stateDirectory: state.stateDirectory, cause: { code } });
      expect(fs.existsSync(state.productDatabasePath)).toBe(false);
    },
  );

  it('starts on an existing database without the system temporary directory', async () => {
    const state = temporaryState();
    expect(await activateAs(state, 'ordinary')).toBe('started');
    vi.stubEnv('TMPDIR', path.join(state.stateDirectory, 'missing'));

    expect(await activateAs(state, 'ordinary')).toBe('started');
  });

  const moveLogIntoDatabase = (databasePath: string) => {
    const database = new Database(databasePath);
    database.pragma('wal_checkpoint(TRUNCATE)');
    database.close();
  };

  describe.each([
    { stored: 'ordinary', requested: 'verification_fixture' },
    { stored: 'verification_fixture', requested: 'ordinary' },
  ] as const)('a stored $stored lineage started as $requested', ({ stored, requested }) => {
    it.each([
      {
        condition: 'without its log index',
        prepare: (databasePath: string) => fs.rmSync(`${databasePath}-shm`),
      },
      {
        condition: 'with every record in the database file',
        prepare: moveLogIntoDatabase,
      },
    ])('is refused $condition and keeps its records', async ({ prepare }) => {
      const state = temporaryState();
      expect(await activateAs(state, stored)).toBe('started');
      prepare(state.productDatabasePath);
      const before = readStoredRecords(state.stateDirectory, state.productDatabasePath);

      expect(await activateAs(state, requested)).toBeInstanceOf(LineagePostureMismatch);
      expect(readStoredRecords(state.stateDirectory, state.productDatabasePath)).toEqual(before);
      expect(await activateAs(state, stored)).toBe('started');
    });

    it.each(['product.sqlite', 'product.sqlite-wal'])(
      'is refused when %s has a second name elsewhere and keeps every name',
      async (name) => {
        const state = temporaryState();
        expect(await activateAs(state, stored)).toBe('started');
        const at = (entry: string) => path.join(state.stateDirectory, entry);
        fs.linkSync(at(name), at('second name'));
        const contents = () =>
          ['product.sqlite', 'product.sqlite-wal', 'second name'].map((entry) =>
            fs.readFileSync(at(entry)).toString('base64'),
          );
        const before = contents();
        const records = readStoredRecords(state.stateDirectory, state.productDatabasePath);
        expect(before).not.toContain('');

        const failure = await activateAs(state, requested);

        expect(failure).toBeInstanceOf(LineagePostureMismatch);
        expect(failure).toMatchObject({ requested, recorded: stored });
        expect(contents()).toEqual(before);
        expect(readStoredRecords(state.stateDirectory, state.productDatabasePath)).toEqual(records);
        expect(await activateAs(state, stored)).toBe('started');
      },
    );

    it('is refused with an empty database file and keeps the log beside it', async () => {
      const state = temporaryState();
      expect(await activateAs(state, stored)).toBe('started');
      fs.truncateSync(state.productDatabasePath, 0);
      const before = digestPreexistingArtifacts(state.stateDirectory);

      expect(await activateAs(state, requested)).toMatchObject({
        message: 'product database is damaged',
      });
      expect(digestPreexistingArtifacts(state.stateDirectory)).toEqual(before);
    });
  });

  describe('every layout of the database files', () => {
    const suffixes = ['', '-wal', '-shm', '-journal'] as const;
    type Suffix = (typeof suffixes)[number];
    const single = ['absent', 'regular', 'dangling link', 'link', 'directory', 'second name'];
    const states: Readonly<Record<Suffix, readonly string[]>> = {
      '': [...single, 'empty'],
      '-wal': [...single, 'same as '],
      '-shm': [...single, 'same as ', 'same as -wal'],
      '-journal': [...single, 'same as ', 'same as -wal', 'same as -shm'],
    };
    type Layout = Readonly<Record<Suffix, string>>;
    const holdsAFile = (state: string) => ['regular', 'second name', 'empty'].includes(state);
    const twinOf = (layout: Layout, suffix: Suffix) =>
      suffixes.find((other) => layout[suffix] === `same as ${other}`);
    const layoutsWith = (database: string): readonly Layout[] =>
      states['-wal'].flatMap((wal) =>
        states['-shm'].flatMap((shm) =>
          states['-journal']
            .map((journal) => ({ '': database, '-wal': wal, '-shm': shm, '-journal': journal }))
            .filter((layout) =>
              suffixes.every((suffix) => {
                const twin = twinOf(layout, suffix);
                return twin === undefined || holdsAFile(layout[twin]);
              }),
            ),
        ),
      );

    const faultOf = (layout: Layout) => {
      const misplaced = suffixes.find((suffix) =>
        ['dangling link', 'link', 'directory'].includes(layout[suffix]),
      );
      if (misplaced !== undefined) return `product.sqlite${misplaced} not_a_real_file`;
      const twin = suffixes.find((suffix) => twinOf(layout, suffix) !== undefined);
      if (twin !== undefined) return `product.sqlite${twin} same_file_as_another`;
      return layout['-shm'] === 'second name' ? 'product.sqlite-shm second_name' : undefined;
    };
    const readAnswer = (layout: Layout) => {
      const fault = faultOf(layout);
      if (fault !== undefined) return `refused ${fault}`;
      return layout[''] !== 'empty' && layout['-journal'] !== 'absent'
        ? 'SQLITE_READONLY_ROLLBACK'
        : undefined;
    };
    const createAnswer = (layout: Layout) => {
      const existing = (['', '-wal', '-journal'] as const).find(
        (suffix) => layout[suffix] !== 'absent',
      );
      if (existing !== undefined) return `already-exists product.sqlite${existing}`;
      const fault = faultOf(layout);
      return fault === undefined ? 'started' : `open-failed ${fault}`;
    };
    const startAnswer = (layout: Layout) => {
      if (layout[''] === 'absent') return createAnswer(layout);
      return readAnswer(layout) ?? (layout[''] === 'empty' ? 'damaged' : 'started');
    };

    interface FailedAnswer {
      readonly _tag?: string;
      readonly path?: string;
      readonly reason?: string;
      readonly message?: string;
      readonly fault?: string;
      readonly code?: string;
      readonly requested?: string;
      readonly recorded?: string;
      readonly cause?: FailedAnswer;
    }
    const answerOf = (failure: FailedAnswer): string => {
      const refused = failure.cause?._tag === 'SqliteFileRefused' ? failure.cause : undefined;
      const file = `${path.basename(refused?.path ?? failure.path ?? '')}${refused === undefined ? '' : ` ${refused.fault ?? ''}`}`;
      if (failure._tag === 'LineagePostureMismatch') {
        return `recorded ${failure.recorded ?? ''}, requested ${failure.requested ?? ''}`;
      }
      if (failure.reason !== undefined) return `${failure.reason} ${file}`;
      if (refused !== undefined) return `refused ${file}`;
      if (failure.message === 'product database is damaged') return 'damaged';
      if (failure.cause?.message?.startsWith('database does not exist') === true) return 'missing';
      return failure.cause?.code ?? failure._tag ?? 'unknown';
    };

    const startAs =
      (lineagePosture: LineagePosture) => (state: ReturnType<typeof temporaryState>) =>
        runScoped(
          Effect.map(
            Effect.result(
              activateLifecycle({
                ...state,
                busyTimeoutMs: 100,
                migrationDefinitions: postureMigrationDefinitions,
                authorizeMigrations: authorizationFor,
                clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
                exchangeLifecycle: { lineagePosture },
              }),
            ),
            (result) =>
              result._tag === 'Failure' ? answerOf(result.failure as FailedAnswer) : 'started',
          ),
        );
    const start = startAs('ordinary');
    const create = (state: ReturnType<typeof temporaryState>) =>
      runScoped(
        Effect.map(
          Effect.result(
            initializeFreshSqliteProductDatabase({
              databasePath: state.productDatabasePath,
              busyTimeoutMs: 100,
            }),
          ),
          (result) =>
            result._tag === 'Failure' ? answerOf(result.failure as FailedAnswer) : 'started',
        ),
      );
    const open = (state: ReturnType<typeof temporaryState>) =>
      runScoped(
        Effect.map(
          Effect.result(
            openSqliteProductDatabase({
              databasePath: state.productDatabasePath,
              busyTimeoutMs: 100,
            }),
          ),
          (result) => {
            if (result._tag === 'Failure') return answerOf(result.failure as FailedAnswer);
            return result.success.kind === 'healthy' ? 'started' : 'damaged';
          },
        ),
      );

    const contentOf = (entryPath: string): string => {
      const stats = fs.lstatSync(entryPath, { throwIfNoEntry: false });
      if (stats === undefined) return 'absent';
      if (stats.isSymbolicLink()) return `link to ${fs.readlinkSync(entryPath)}`;
      return stats.isFile() ? fs.readFileSync(entryPath).toString('base64') : 'directory';
    };

    const lay = (
      source: ReturnType<typeof temporaryState>,
      layout: Layout,
      { stateDirectory, productDatabasePath }: ReturnType<typeof temporaryState>,
    ) => {
      const kept = path.join(stateDirectory, 'kept');
      fs.mkdirSync(kept);
      const outside: string[] = [];
      for (const suffix of suffixes) {
        const entryPath = `${productDatabasePath}${suffix}`;
        const outsidePath = path.join(kept, `outside${suffix}`);
        const stored = `${source.productDatabasePath}${suffix}`;
        const place = (to: string) => {
          fs.copyFileSync(fs.existsSync(stored) ? stored : source.productDatabasePath, to);
        };
        const state = layout[suffix];
        const twin = twinOf(layout, suffix);
        if (twin !== undefined) fs.linkSync(`${productDatabasePath}${twin}`, entryPath);
        if (state === 'regular') place(entryPath);
        if (state === 'empty') fs.writeFileSync(entryPath, '');
        if (state === 'directory') fs.mkdirSync(entryPath);
        if (state === 'link' || state === 'second name') place(outsidePath);
        if (state === 'second name') fs.linkSync(outsidePath, entryPath);
        if (state === 'link' || state === 'dangling link') fs.symlinkSync(outsidePath, entryPath);
        outside.push(outsidePath);
      }
      return () =>
        Object.fromEntries(
          [...suffixes.map((suffix) => `${productDatabasePath}${suffix}`), ...outside].map(
            (entryPath) => [path.relative(stateDirectory, entryPath), contentOf(entryPath)],
          ),
        );
    };

    const withoutHelperFiles = (contents: Readonly<Record<string, string>>) => ({
      ...contents,
      'product.sqlite-shm': 'index',
      'product.sqlite-wal':
        contents['product.sqlite-wal'] === '' ? 'absent' : contents['product.sqlite-wal'],
    });

    const answers = {
      'a start': { act: start, marker: false, expected: startAnswer },
      'a start beside an old layout marker': {
        act: start,
        marker: true,
        expected: (layout: Layout) =>
          layout[''] !== 'absent' && readAnswer(layout) === 'SQLITE_READONLY_ROLLBACK'
            ? 'SQLITE_READONLY_ROLLBACK'
            : 'LegacyStateLayout',
      },
      'a start of the other lineage': {
        act: startAs('verification_fixture'),
        marker: false,
        expected: (layout: Layout) => {
          const answer = startAnswer(layout);
          return answer === 'started' && layout[''] !== 'absent'
            ? 'recorded ordinary, requested verification_fixture'
            : answer;
        },
      },
      'a create': { act: create, marker: false, expected: createAnswer },
      'a writable open': {
        act: open,
        marker: false,
        expected: (layout: Layout) => (layout[''] === 'absent' ? 'missing' : startAnswer(layout)),
      },
    };

    it.for(
      Object.entries(answers).flatMap(([entryPoint, answer]) =>
        states[''].map((database) => ({ entryPoint, database, ...answer })),
      ),
    )(
      'gives $entryPoint its one answer and keeps every file, with the database: $database',
      async ({ database, act, marker, expected }, context) => {
        requireLane(context, {
          lane: 'ubuntu-latest',
          condition: process.platform !== 'win32',
          reason: 'creating a symbolic link needs elevated privileges on Windows',
        });
        const source = temporaryState();
        expect(await start(source)).toBe('started');
        moveLogIntoDatabase(source.productDatabasePath);
        expect(await start(source)).toBe('started');
        const wrong: unknown[] = [];
        for (const layout of layoutsWith(database)) {
          const state = temporaryState();
          const contents = lay(source, layout, state);
          if (marker) fs.writeFileSync(path.join(state.stateDirectory, 'audit.v1.jsonl'), '');
          const before = contents();
          const answer = await act(state);
          const after = contents();
          const isKept =
            answer === 'started' ||
            isDeepStrictEqual(before, after) ||
            (faultOf(layout) === undefined &&
              isDeepStrictEqual(withoutHelperFiles(before), withoutHelperFiles(after)));
          if (answer !== expected(layout) || !isKept) {
            wrong.push({ layout, answer, expected: expected(layout), isKept });
          }
          fs.rmSync(state.stateDirectory, { recursive: true });
        }
        expect(wrong).toEqual([]);
      },
    );
  });

  it.each([
    { beside: 'alone', marker: undefined },
    { beside: 'beside an old layout marker', marker: 'audit.v1.jsonl' },
  ])(
    'keeps its answer for a log that is a link to nothing and has no database, $beside',
    async ({ marker }) => {
      const state = temporaryState();
      const logPath = `${state.productDatabasePath}-wal`;
      fs.symlinkSync(path.join(state.stateDirectory, 'missing'), logPath);
      if (marker !== undefined) fs.writeFileSync(path.join(state.stateDirectory, marker), '');
      const before = fs.readdirSync(state.stateDirectory);

      const failure = await activateAs(state, 'ordinary');

      if (marker === undefined) {
        expect(failure).toBeInstanceOf(StorageInitializationError);
        expect(failure).toMatchObject({ reason: 'already-exists', path: logPath });
      } else {
        expect(failure).toBeInstanceOf(LegacyStateLayout);
      }
      expect(
        fs.readdirSync(state.stateDirectory).filter((name) => !name.startsWith('occupancy.sqlite')),
      ).toEqual(before);
      expect(fs.readlinkSync(logPath)).toBe(path.join(state.stateDirectory, 'missing'));
    },
  );

  it('refuses a log index that is the database seen through a second mount, with one hard link', async () => {
    const state = temporaryState();
    expect(await activateAs(state, 'ordinary')).toBe('started');
    const indexPath = `${state.productDatabasePath}-shm`;
    const before = readStoredRecords(state.stateDirectory, state.productDatabasePath);
    const { lstatSync } = fs;
    const lstat = vi
      .spyOn(fs, 'lstatSync')
      .mockImplementation(((entryPath: fs.PathLike, options?: fs.StatOptions) =>
        lstatSync(
          entryPath === indexPath ? state.productDatabasePath : entryPath,
          options,
        )) as typeof fs.lstatSync);

    const failure = await activateAs(state, 'ordinary');
    lstat.mockRestore();

    expect(failure).toBeInstanceOf(OccupancyUnavailable);
    expect(failure).toMatchObject({
      cause: { message: matching.stringContaining(`${indexPath} must not be the same file as`) },
    });
    expect(readStoredRecords(state.stateDirectory, state.productDatabasePath)).toEqual(before);
  });

  it.for(['', '-wal', '-shm', '-journal'])(
    'refuses product.sqlite%s when another user owns it',
    (suffix, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform !== 'win32',
        reason: 'Windows has no numeric file owner',
      });
      const { productDatabasePath } = temporaryState();
      const entryPath = `${productDatabasePath}${suffix}`;
      fs.writeFileSync(entryPath, 'kept');
      vi.spyOn(process, 'getuid').mockReturnValue(fs.statSync(entryPath).uid + 1);

      expect(inspectSqliteFiles(productDatabasePath)).toMatchObject({
        refusal: { path: entryPath, fault: 'owned_by_another_user' },
      });
    },
  );

  it('records ordinary for a lineage with migration history and no posture table once the posture definition is appended', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        mintInstanceId: () => 'm2-instance',
      }),
    );
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:02:00.000Z'), 120_000),
        mintInstanceId: () => 'ordinary-instance',
        exchangeLifecycle: { lineagePosture: 'ordinary' },
      }),
    );

    expect(readPostureRows(state.productDatabasePath)).toEqual([
      { singleton: 1, posture: 'ordinary', recorded_at: '2026-09-21T00:02:00.000Z' },
    ]);
  });

  it('rejects a lineage with migration history and no posture table when activated as verification_fixture before writing the posture table', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        mintInstanceId: () => 'm2-instance',
      }),
    );
    const before = readStoredRecords(state.stateDirectory, state.productDatabasePath);
    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:02:00.000Z'), 120_000),
          mintInstanceId: () => 'verification-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture' },
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(LineagePostureMismatch);
      if (result.failure instanceof LineagePostureMismatch) {
        expect(result.failure.recorded).toBe('ordinary');
        expect(result.failure.requested).toBe('verification_fixture');
      }
    }
    expect(readStoredRecords(state.stateDirectory, state.productDatabasePath)).toEqual(before);
    const database = new Database(state.productDatabasePath, { readonly: true });
    try {
      expect(
        database
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .all(LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].tableName),
      ).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('does not inspect or create the lineage posture table when exchangeLifecycle is omitted', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        mintInstanceId: () => 'm2-instance',
        storage: {
          acquireOccupancy: acquireSqliteStateDirectoryOccupancy,
          inspectProductFiles: inspectHeldProductFiles,
          inspectLegacyLayout: () => Effect.succeed(false),
          inspectLineagePosture: () => Effect.die(new Error('lineage posture was inspected')),
          initializeProductDatabase: initializeFreshSqliteProductDatabase,
          openProductDatabase: openSqliteProductDatabase,
        },
      }),
    );
    const database = new Database(state.productDatabasePath, { readonly: true });
    try {
      expect(
        database
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .all(LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].tableName),
      ).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('fails closed with LineagePostureUnprepared and commits no admission epoch when the posture table is missing', async () => {
    const state = temporaryState();
    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
          mintInstanceId: () => 'unprepared-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture' },
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(LineagePostureUnprepared);
      if (result.failure instanceof LineagePostureUnprepared) {
        expect(result.failure.factId).toBe('lifecycle.lineage-posture');
      }
    }
    const database = new Database(state.productDatabasePath, { readonly: true });
    try {
      expect(
        database
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('stendar_lifecycle_admission_epochs', 'stendar_lifecycle_trusted_time_checkpoints')",
          )
          .all(),
      ).toEqual([]);
    } finally {
      database.close();
    }
  });

  describe('with a posture table that an earlier activation created', () => {
    const activatedAgain = async (rows: readonly StoredColumns[]) => {
      const state = temporaryState();
      const activation = {
        ...state,
        busyTimeoutMs: 100,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        exchangeLifecycle: { lineagePosture: 'ordinary' as const },
      };
      await runScoped(
        activateLifecycle({ ...activation, migrationDefinitions: postureMigrationDefinitions }),
      );
      return runScoped(
        Effect.result(
          activateLifecycle({
            ...activation,
            migrationDefinitions,
            storage: {
              acquireOccupancy: acquireSqliteStateDirectoryOccupancy,
              inspectProductFiles: inspectHeldProductFiles,
              inspectLegacyLayout: () => Effect.succeed(false),
              inspectLineagePosture: () => Effect.succeed('ordinary' as const),
              initializeProductDatabase: initializeFreshSqliteProductDatabase,
              openProductDatabase: (options) =>
                Effect.map(openSqliteProductDatabase(options), (resource) =>
                  resource.kind === 'healthy'
                    ? {
                        ...resource,
                        readTransaction: (context) => {
                          const access = resource.readTransaction(context);
                          return {
                            queryRows: access.queryRows,
                            queryValue: (sql, parameters) =>
                              parameters?.[0] ===
                              LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].tableName
                                ? new StoredRows(context, rows).only
                                : access.queryValue(sql, parameters),
                          };
                        },
                      }
                    : resource,
                ),
            },
          }),
        ),
      );
    };

    it('goes on to its migrations, which the installed version does not know, when storage counts the number 1', async () => {
      const activated = await activatedAgain([{ count: 1 }]);
      expect(activated).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'MigrationHistoryBlocker', kind: 'UnknownMigration' },
      });
    });

    it.each([
      { reported: 'no row', rows: [] },
      { reported: 'a row without a count', rows: [{}] },
      { reported: 'the text 1', rows: [{ count: '1' }] },
      { reported: 'the wide integer 1', rows: [{ count: 1n }] },
      { reported: 'true', rows: [{ count: true }] },
    ])('stops as unprepared when storage reports $reported', async ({ rows }) => {
      const activated = await activatedAgain(rows);
      expect(activated).toMatchObject({ failure: { factId: LINEAGE_POSTURE_FACT_ID } });
    });
  });

  it('does not publish migration history when a verification activation is unprepared, so a later verification activation records verification_fixture', async () => {
    const state = temporaryState();
    const failed = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
          mintInstanceId: () => 'unprepared-verification-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture' },
        }),
      ),
    );

    expect(failed._tag).toBe('Failure');
    if (failed._tag === 'Failure') {
      expect(failed.failure).toBeInstanceOf(LineagePostureUnprepared);
    }
    const historyTables = fs.existsSync(state.productDatabasePath)
      ? new Database(state.productDatabasePath, { readonly: true, fileMustExist: true })
      : undefined;
    try {
      expect(
        historyTables === undefined
          ? []
          : historyTables
              .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?")
              .all('stendar_lifecycle_migration_history'),
      ).toEqual([]);
    } finally {
      historyTables?.close();
    }

    const recordedAt = '2026-09-21T00:03:00.000Z';
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse(recordedAt), 180_000),
        mintInstanceId: () => 'verification-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );

    expect(readPostureRows(state.productDatabasePath)).toEqual([
      { singleton: 1, posture: 'verification_fixture', recorded_at: recordedAt },
    ]);
  });

  it('rolls back the admission epoch when the lineage posture insert hits a storage fault and records it on retry', async () => {
    const state = temporaryState();
    const postureTable = LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].tableName;
    const faultingDefinitions = (
      resource: SqliteProductDatabaseResource,
    ): readonly MigrationDefinition[] =>
      postureMigrationDefinitions(resource).map((definition) => {
        const persisted = definition.definition;
        const tableName =
          typeof persisted === 'object' &&
          persisted !== null &&
          'tableName' in persisted &&
          persisted.tableName === postureTable
            ? postureTable
            : undefined;
        if (tableName === undefined) return definition;
        return {
          ...definition,
          apply: (context) =>
            Effect.try({
              try: () => {
                resource
                  .writeTransaction(context)
                  .execute(LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].createStatement);
                resource
                  .writeTransaction(context)
                  .execute(
                    `CREATE TRIGGER lineage_posture_insert_fault BEFORE INSERT ON ${postureTable} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
                  );
              },
              catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
            }),
        };
      });
    const failed = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: faultingDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
          mintInstanceId: () => 'fault-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture' },
        }),
      ),
    );
    expect(failed._tag).toBe('Failure');
    const duringFault = new Database(state.productDatabasePath);
    try {
      expect(
        duringFault
          .prepare('SELECT COUNT(*) AS count FROM stendar_lifecycle_admission_epochs')
          .get(),
      ).toEqual({ count: 0 });
      expect(duringFault.prepare(`SELECT COUNT(*) AS count FROM ${postureTable}`).get()).toEqual({
        count: 0,
      });
      expect(
        duringFault
          .prepare('SELECT COUNT(*) AS count FROM stendar_lifecycle_trusted_time_checkpoints')
          .get(),
      ).toEqual({ count: 0 });
      duringFault.exec('DROP TRIGGER lineage_posture_insert_fault');
    } finally {
      duringFault.close();
    }

    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:03:00.000Z'), 180_000),
        mintInstanceId: () => 'retry-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );

    expect(readPostureRows(state.productDatabasePath)).toEqual([
      {
        singleton: 1,
        posture: 'verification_fixture',
        recorded_at: '2026-09-21T00:03:00.000Z',
      },
    ]);
    const database = new Database(state.productDatabasePath, { readonly: true });
    try {
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM stendar_lifecycle_admission_epochs').get(),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it('rejects a different posture write without changing the stored row', async () => {
    const state = temporaryState();
    const recordedAt = '2026-09-21T00:00:00.000Z';
    const scope = await Effect.runPromise(Scope.make());
    try {
      const activated = await Effect.runPromise(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse(recordedAt), 1_000),
          mintInstanceId: () => 'verification-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture' },
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      );
      const conflict = await Effect.runPromise(
        Effect.result(
          activated.resource.write((context) =>
            Effect.try({
              try: () =>
                recordLineagePosture(context, {
                  access: {
                    queryValue: (transactionContext, sql, parameters) =>
                      activated.resource
                        .writeTransaction(transactionContext)
                        .queryValue(sql, parameters),
                    queryRows: (transactionContext, sql, parameters) =>
                      activated.resource
                        .writeTransaction(transactionContext)
                        .queryRows(sql, parameters),
                    execute: (transactionContext, sql, parameters) =>
                      activated.resource
                        .writeTransaction(transactionContext)
                        .execute(sql, parameters),
                  },
                  posture: 'ordinary',
                  recordedAt: '2026-09-22T00:00:00.000Z',
                }),
              catch: (cause) => cause,
            }),
          ),
        ),
      );
      expect(conflict._tag).toBe('Failure');
      if (conflict._tag === 'Failure') {
        expect(conflict.failure).toBeInstanceOf(TypeError);
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    expect(readPostureRows(state.productDatabasePath)).toEqual([
      { singleton: 1, posture: 'verification_fixture', recorded_at: recordedAt },
    ]);
  });

  it('rejects a posture outside the closed set without changing the stored row', async () => {
    const state = temporaryState();
    const recordedAt = '2026-09-21T00:00:00.000Z';
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse(recordedAt), 1_000),
        mintInstanceId: () => 'verification-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );
    const postureTable = LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].tableName;
    const database = new Database(state.productDatabasePath);
    try {
      expect(() =>
        database.prepare(`UPDATE ${postureTable} SET posture = 'live_rail'`).run(),
      ).toThrow();
    } finally {
      database.close();
    }
    expect(readPostureRows(state.productDatabasePath)).toEqual([
      { singleton: 1, posture: 'verification_fixture', recorded_at: recordedAt },
    ]);
  });

  it('inspects lineage posture after legacy layout and does not open product state on mismatch', async () => {
    const state = temporaryState();
    const events: string[] = [];
    const result = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
          mintInstanceId: () => 'ordering-instance',
          exchangeLifecycle: { lineagePosture: 'ordinary' },
          storage: {
            acquireOccupancy: (input) =>
              Effect.tap(acquireSqliteStateDirectoryOccupancy(input), () =>
                Effect.sync(() => events.push('occupancy')),
              ),
            inspectProductFiles: (occupancy, databasePath) =>
              Effect.tap(inspectHeldProductFiles(occupancy, databasePath), () =>
                Effect.sync(() => events.push('product-look')),
              ),
            inspectLegacyLayout: () =>
              Effect.sync(() => {
                events.push('legacy');
                return false;
              }),
            inspectLineagePosture: () =>
              Effect.sync(() => {
                events.push('posture');
                return 'verification_fixture' as const;
              }),
            initializeProductDatabase: initializeFreshSqliteProductDatabase,
            openProductDatabase: (input) =>
              Effect.tap(openSqliteProductDatabase(input), () =>
                Effect.sync(() => events.push('product-open')),
              ),
          },
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(LineagePostureMismatch);
    }
    expect(events).toEqual(['occupancy', 'product-look', 'legacy', 'posture']);
    expect(fs.existsSync(state.productDatabasePath)).toBe(false);
  });

  it('holds the recorded posture against a second activation and releases it when the scope closes', async () => {
    const state = temporaryState();
    const recordedAt = '2026-09-21T00:00:00.000Z';
    const scope = await Effect.runPromise(Scope.make());
    const first = await Effect.runPromise(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse(recordedAt), 1_000),
        mintInstanceId: () => 'holder-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }).pipe(Effect.provideService(Scope.Scope, scope)),
    );
    const blocked = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 50,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:01:00.000Z'), 61_000),
          mintInstanceId: () => 'contender-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture' },
        }),
      ),
    );
    const visible = await Effect.runPromise(
      first.resource.read((context) =>
        Effect.sync(() =>
          columnsOf(
            first.resource
              .readTransaction(context)
              .queryRows(
                `SELECT posture, recorded_at FROM ${LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].tableName}`,
              ),
          ),
        ),
      ),
    );
    expect(blocked._tag).toBe('Failure');
    if (blocked._tag === 'Failure') {
      expect(blocked.failure).toBeInstanceOf(OccupancyHeld);
    }
    expect(visible).toEqual([{ posture: 'verification_fixture', recorded_at: recordedAt }]);
    await Effect.runPromise(Scope.close(scope, Exit.void));

    const released = await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:04:00.000Z'), 240_000),
        mintInstanceId: () => 'released-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );

    expect(released.admissionEpoch.epoch).toBe(2);
    expect(readPostureRows(state.productDatabasePath)).toEqual([
      { singleton: 1, posture: 'verification_fixture', recorded_at: recordedAt },
    ]);
  });

  it('releases a killed activation process and keeps the committed lineage posture', async () => {
    const state = temporaryState();
    const activationUrl = new URL('../../src/composition/lifecycle-activation.ts', import.meta.url);
    const recordedAt = '2026-09-21T00:00:00.000Z';
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `
          import { Effect, Scope } from 'effect';
          import { StorageTransactionError, monotonicEpoch } from '@stendar/control/resources';
          import { LIFECYCLE_PERSISTENCE_DEFINITIONS, LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
          import { activateLifecycle } from ${JSON.stringify(activationUrl.href)};
          const stateDirectory = ${JSON.stringify(state.stateDirectory)};
          const productDatabasePath = ${JSON.stringify(state.productDatabasePath)};
          const migrationDefinitions = (resource) => [...LIFECYCLE_PERSISTENCE_DEFINITIONS, ...LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS].map((definition, index) => ({
            kind: 'transactional',
            id: 'lifecycle-activation-' + String(index + 1),
            compatibilityClass: 'backward_compatible',
            semantics: 'lifecycle-activation-v1',
            definition,
            apply: (context) => Effect.try({
              try: () => { resource.writeTransaction(context).execute(definition.createStatement); },
              catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
            }),
          }));
          const authorizationFor = (sequence) => ({
            rules: [null, ...sequence.heads].map((sourceHead, index) => ({
              sourceHead,
              targetHeads: sequence.heads.slice(index),
              compatibilityClasses: ['backward_compatible'],
              semantics: sequence.units.slice(index).map((unit) => unit.semantics),
            })),
          });
          const clock = {
            monotonicEpoch: () => Effect.succeed(monotonicEpoch('fixture-monotonic-epoch')),
            wallClockNow: () => Effect.succeed(${JSON.stringify(Date.parse(recordedAt))}),
            monotonicNow: () => Effect.succeed(1_000),
            readCheckpoint: () => Effect.succeed(null),
          };
          const scope = await Effect.runPromise(Scope.make());
          await Effect.runPromise(activateLifecycle({
            stateDirectory,
            productDatabasePath,
            busyTimeoutMs: 100,
            migrationDefinitions,
            authorizeMigrations: authorizationFor,
            clock,
            mintInstanceId: () => 'killed-instance',
            exchangeLifecycle: { lineagePosture: 'verification_fixture' },
          }).pipe(Effect.provideService(Scope.Scope, scope)));
          process.stdout.write('ready\\n');
          await new Promise(() => {});
        `,
      ],
      {
        cwd: path.dirname(fileURLToPath(import.meta.url)),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    childProcesses.push(child);
    await new Promise<void>((resolve, reject) => {
      let stderr = '';
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.stdout?.on('data', (chunk) => {
        if (String(chunk).includes('ready')) resolve();
      });
      child.once('error', reject);
      child.once('exit', (code) =>
        reject(new Error(`activation child exited early: ${String(code)} ${stderr}`)),
      );
    });
    child.kill('SIGKILL');
    await new Promise((resolve) => {
      child.once('exit', resolve);
    });

    const restarted = await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:05:00.000Z'), 300_000),
        mintInstanceId: () => 'restarted-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );

    expect(restarted.admissionEpoch.epoch).toBe(2);
    expect(readPostureRows(state.productDatabasePath)).toEqual([
      { singleton: 1, posture: 'verification_fixture', recorded_at: recordedAt },
    ]);
  });
});

const M3_CAPABILITY_TABLE_BEFORE_EXCHANGE_EXECUTION = [
  { family: 'identity', status: 'active', restoringUnit: null },
  { family: 'authority', status: 'active', restoringUnit: null },
  { family: 'governance-acknowledgment', status: 'active', restoringUnit: null },
  { family: 'audit', status: 'active', restoringUnit: null },
  { family: 'lifecycle', status: 'active', restoringUnit: null },
  { family: 'discovery', status: 'active', restoringUnit: null },
  { family: 'actions', status: 'active', restoringUnit: null },
  { family: 'workflows', status: 'unavailable', restoringUnit: 'M6' },
  { family: 'policy', status: 'active', restoringUnit: null },
  { family: 'standing-authorizations', status: 'active', restoringUnit: null },
  { family: 'books', status: 'active', restoringUnit: null },
] as const;

const M3_CAPABILITY_TABLE_AFTER_EXCHANGE_EXECUTION = [
  { family: 'connector-sync', status: 'unavailable', restoringUnit: 'M4' },
  { family: 'provider-credentials', status: 'unavailable', restoringUnit: 'M4' },
  { family: 'agent-interfaces', status: 'active', restoringUnit: null },
  { family: 'access-review', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'holds', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'evidence-export-requests', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'wallets', status: 'unavailable', restoringUnit: 'M7' },
] as const;

const exchangeActivation = (executionBindingCount: number) => ({
  lineagePosture: 'verification_fixture' as const,
  capabilityActivations: exchangeLifecycleCapabilityActivation({ executionBindingCount }),
});

const readRows = (databasePath: string, sql: string): readonly unknown[] => {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
};

const readExecutionGenerations = (databasePath: string): readonly unknown[] =>
  readRows(
    databasePath,
    'SELECT generation, owner_id, recorded_at FROM stendar_lifecycle_execution_generations ORDER BY generation',
  );

const readAdmissionEpochs = (databasePath: string): readonly unknown[] =>
  readRows(
    databasePath,
    'SELECT epoch, instance_id, recorded_at FROM stendar_lifecycle_admission_epochs ORDER BY epoch',
  );

const readCapabilityActivations = (databasePath: string, epoch: number): readonly unknown[] =>
  readRows(
    databasePath,
    `SELECT family, status, restoring_unit FROM stendar_lifecycle_capability_activations WHERE admission_epoch = ${String(epoch)} ORDER BY family`,
  );

const durableRowsSortedByFamily = (
  table: readonly {
    readonly family: string;
    readonly status: string;
    readonly restoringUnit: string | null;
  }[],
) =>
  table
    .map((row) => ({ family: row.family, status: row.status, restoring_unit: row.restoringUnit }))
    .sort((left, right) => (left.family < right.family ? -1 : 1));

describe('exchange lifecycle activation', () => {
  it('advances the execution generation once per activation, owned by that activation instance and recorded with its admission epoch', async () => {
    const state = temporaryState();
    const activations = [
      { instanceId: 'exchange-instance-one', recordedAt: '2026-09-21T00:00:00.000Z' },
      { instanceId: 'exchange-instance-two', recordedAt: '2026-09-21T00:01:00.000Z' },
      { instanceId: 'exchange-instance-three', recordedAt: '2026-09-21T00:02:00.000Z' },
    ];
    const generations: (number | null)[] = [];
    for (const [index, activation] of activations.entries()) {
      const result = await runScoped(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse(activation.recordedAt), 1_000 + index * 60_000),
          mintInstanceId: () => activation.instanceId,
          exchangeLifecycle: exchangeActivation(0),
        }),
      );
      generations.push(result.executionGeneration);
    }

    expect(generations).toEqual([1, 2, 3]);
    expect(readExecutionGenerations(state.productDatabasePath)).toEqual([
      { generation: 1, owner_id: 'exchange-instance-one', recorded_at: '2026-09-21T00:00:00.000Z' },
      { generation: 2, owner_id: 'exchange-instance-two', recorded_at: '2026-09-21T00:01:00.000Z' },
      {
        generation: 3,
        owner_id: 'exchange-instance-three',
        recorded_at: '2026-09-21T00:02:00.000Z',
      },
    ]);
    expect(readAdmissionEpochs(state.productDatabasePath)).toEqual([
      { epoch: 1, instance_id: 'exchange-instance-one', recorded_at: '2026-09-21T00:00:00.000Z' },
      { epoch: 2, instance_id: 'exchange-instance-two', recorded_at: '2026-09-21T00:01:00.000Z' },
      { epoch: 3, instance_id: 'exchange-instance-three', recorded_at: '2026-09-21T00:02:00.000Z' },
    ]);
  });

  it('leaves neither a new admission epoch nor a new execution generation when the generation insert hits a storage fault', async () => {
    const state = temporaryState();
    await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        mintInstanceId: () => 'committed-instance',
        exchangeLifecycle: exchangeActivation(1),
      }),
    );
    await runScoped(
      Effect.flatMap(
        openSqliteProductDatabase({
          databasePath: state.productDatabasePath,
          busyTimeoutMs: 100,
        }),
        (resource) => {
          if (resource.kind !== 'healthy') {
            return Effect.fail(new Error('expected healthy product database'));
          }
          return resource.write((context) =>
            Effect.sync(() =>
              resource
                .writeTransaction(context)
                .execute(
                  "CREATE TRIGGER execution_generation_insert_fault BEFORE INSERT ON stendar_lifecycle_execution_generations BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
                ),
            ),
          );
        },
      ),
    );

    const failed = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:01:00.000Z'), 61_000),
          mintInstanceId: () => 'faulted-instance',
          exchangeLifecycle: exchangeActivation(1),
        }),
      ),
    );

    expect(failed._tag).toBe('Failure');
    expect(readAdmissionEpochs(state.productDatabasePath)).toEqual([
      { epoch: 1, instance_id: 'committed-instance', recorded_at: '2026-09-21T00:00:00.000Z' },
    ]);
    expect(readExecutionGenerations(state.productDatabasePath)).toEqual([
      { generation: 1, owner_id: 'committed-instance', recorded_at: '2026-09-21T00:00:00.000Z' },
    ]);
    expect(readCapabilityActivations(state.productDatabasePath, 2)).toEqual([]);
  });

  it.each([
    {
      executionBindingCount: 0,
      exchangeExecution: {
        family: 'exchange-execution',
        status: 'unavailable',
        restoringUnit: 'M5',
      },
    },
    {
      executionBindingCount: 1,
      exchangeExecution: { family: 'exchange-execution', status: 'active', restoringUnit: null },
    },
  ] as const)(
    'records the M3 capability table for the new epoch with exchange-execution after books when $executionBindingCount execution bindings are supplied',
    async ({ executionBindingCount, exchangeExecution }) => {
      const state = temporaryState();
      const expected = [
        ...M3_CAPABILITY_TABLE_BEFORE_EXCHANGE_EXECUTION,
        exchangeExecution,
        ...M3_CAPABILITY_TABLE_AFTER_EXCHANGE_EXECUTION,
      ];
      const capabilityActivations = exchangeLifecycleCapabilityActivation({
        executionBindingCount,
      });

      const result = await runScoped(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
          mintInstanceId: () => 'm3-table-instance',
          exchangeLifecycle: { lineagePosture: 'verification_fixture', capabilityActivations },
        }),
      );

      expect(capabilityActivations).toEqual(expected);
      expect(
        readCapabilityActivations(state.productDatabasePath, result.admissionEpoch.epoch),
      ).toEqual(durableRowsSortedByFamily(expected));
    },
  );

  it('writes no execution generation and records exactly the M2 capability rows when exchangeLifecycle is omitted', async () => {
    const state = temporaryState();
    const result = await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        mintInstanceId: () => 'm2-instance',
      }),
    );

    expect(result.executionGeneration).toBeNull();
    expect(readExecutionGenerations(state.productDatabasePath)).toEqual([]);
    expect(readCapabilityActivations(state.productDatabasePath, 1)).toEqual(
      durableRowsSortedByFamily(LIFECYCLE_CAPABILITY_ACTIVATION),
    );
  });

  it('writes no execution generation and records the M2 capability rows when exchangeLifecycle supplies lineage posture without capability activations', async () => {
    const state = temporaryState();
    const result = await runScoped(
      activateLifecycle({
        ...state,
        busyTimeoutMs: 100,
        migrationDefinitions: postureMigrationDefinitions,
        authorizeMigrations: authorizationFor,
        clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
        mintInstanceId: () => 'posture-only-instance',
        exchangeLifecycle: { lineagePosture: 'verification_fixture' },
      }),
    );

    expect(result.executionGeneration).toBeNull();
    expect(readExecutionGenerations(state.productDatabasePath)).toEqual([]);
    expect(readAdmissionEpochs(state.productDatabasePath)).toEqual([
      {
        epoch: 1,
        instance_id: 'posture-only-instance',
        recorded_at: '2026-09-21T00:00:00.000Z',
      },
    ]);
    expect(readCapabilityActivations(state.productDatabasePath, 1)).toEqual(
      durableRowsSortedByFamily(LIFECYCLE_CAPABILITY_ACTIVATION),
    );
  });

  it('rejects a capability family that the capability family schema refuses and commits neither an admission epoch nor an execution generation', async () => {
    const state = temporaryState();
    const failed = await runScoped(
      Effect.result(
        activateLifecycle({
          ...state,
          busyTimeoutMs: 100,
          migrationDefinitions: postureMigrationDefinitions,
          authorizeMigrations: authorizationFor,
          clock: clock(Date.parse('2026-09-21T00:00:00.000Z'), 1_000),
          mintInstanceId: () => 'malformed-family-instance',
          exchangeLifecycle: {
            lineagePosture: 'verification_fixture',
            capabilityActivations: [
              { family: 'Exchange Execution', status: 'active', restoringUnit: null },
            ],
          },
        }),
      ),
    );

    expect(failed._tag).toBe('Failure');
    expect(readAdmissionEpochs(state.productDatabasePath)).toEqual([]);
    expect(readExecutionGenerations(state.productDatabasePath)).toEqual([]);
  });

  it.each([-1, 0.5, Number.NaN])(
    'refuses an execution binding count of %s because the M3 table requires a nonnegative integer count',
    (executionBindingCount) => {
      expect(() => exchangeLifecycleCapabilityActivation({ executionBindingCount })).toThrow(
        TypeError,
      );
    },
  );
});
