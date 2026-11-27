import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Cause, Deferred, Effect, Exit, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import { createEnrollmentService } from '@stendar/control/identity/enrollment/assembly';
import { ENROLLMENT_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/enrollment/assembly';
import { acquireHumanSessions } from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  LIFECYCLE_CAPABILITY_ACTIVATION,
  observeTrustedTime,
  TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS,
} from '@stendar/control/lifecycle';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  makeLifecycleStatusOperation,
  readTrustedClockDiscontinuityCount,
  writeTrustedClockCheckpoint,
} from '@stendar/control/lifecycle/assembly';
import {
  isObservedTrustedClockCheckpoint,
  monotonicEpoch,
  ResourceUnavailable,
  StorageTransactionError,
  type TransactionContext,
  type TrustedClockCheckpoint,
} from '@stendar/control/resources';
import {
  createDaemonTrustedClocks,
  createProductionStatusReads,
} from '../../src/composition/daemon.js';
import { observeLifecycleTime } from '../../src/composition/lifecycle-activation.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { systemClockReadings, type ClockReadings } from '../../src/adapters/trusted-clock.js';
import { matching } from '../../../../tests/matchers.js';

const statusPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-09-24T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: [],
});

const failingCheckpointDatabase = () => {
  let writes = 0;
  const database = {
    read: () =>
      Effect.fail(
        new StorageTransactionError({
          kind: 'operation-failed',
          cause: 'checkpoint read failed',
        }),
      ),
    write: () => {
      writes += 1;
      return Effect.fail(
        new StorageTransactionError({
          kind: 'operation-failed',
          cause: 'checkpoint write failed',
        }),
      );
    },
    readTransaction: () => ({
      queryRows: () => [],
      queryValue: () => undefined,
    }),
    writeTransaction: () => ({
      queryRows: () => [],
      queryValue: () => undefined,
      execute: () => {
        writes += 1;
      },
    }),
  };
  return {
    database,
    writes: () => writes,
  };
};

describe('daemon trusted clock', () => {
  it('gives every daemon clock the monotonic epoch that its clock readings name', async () => {
    const readings = {
      monotonicEpoch: 'named-epoch',
      monotonicNow: () => 1_000,
      wallClockNow: () => 1_700_000_000_000,
    };
    const first = createDaemonTrustedClocks({ current: undefined }, readings);
    const second = createDaemonTrustedClocks({ current: undefined }, readings);

    const epochs = await Effect.runPromise(
      Effect.all([first.stored.monotonicEpoch(), second.stored.monotonicEpoch()]),
    );

    expect(epochs).toEqual([monotonicEpoch('named-epoch'), monotonicEpoch('named-epoch')]);
  });

  it('gives each daemon clock a new monotonic epoch when its clock readings name none', async () => {
    const readings = { monotonicNow: () => 1_000, wallClockNow: () => 1_700_000_000_000 };
    const first = createDaemonTrustedClocks({ current: undefined }, readings);
    const second = createDaemonTrustedClocks({ current: undefined }, readings);

    const [firstEpoch, secondEpoch] = await Effect.runPromise(
      Effect.all([first.stored.monotonicEpoch(), second.stored.monotonicEpoch()]),
    );

    expect(firstEpoch).not.toBe(secondEpoch);
  });

  it('gives every daemon clock on this boot the boot clock epoch by default', async () => {
    const first = createDaemonTrustedClocks({ current: undefined });
    const second = createDaemonTrustedClocks({ current: undefined });

    const [firstEpoch, secondEpoch] = await Effect.runPromise(
      Effect.all([first.stored.monotonicEpoch(), second.stored.monotonicEpoch()]),
    );

    expect(firstEpoch).toMatch(/^boot-monotonic:/u);
    expect(secondEpoch).toBe(firstEpoch);
  });

  it('does not persist the synthetic uncertain checkpoint from a failed checkpoint read', async () => {
    const checkpoint = failingCheckpointDatabase();
    const clocks = createDaemonTrustedClocks({ current: checkpoint.database });
    const stored = await Effect.runPromise(Effect.exit(clocks.stored.readCheckpoint()));
    const disclosed = await Effect.runPromise(Effect.exit(clocks.disclosed.readCheckpoint()));
    if (Exit.isSuccess(stored) || Exit.isFailure(disclosed) || disclosed.value === null) {
      throw new Error(
        'a failed checkpoint read did not stay stored-failed and disclosed-uncertain',
      );
    }
    expect(Cause.squash(stored.cause)).toBeInstanceOf(ResourceUnavailable);
    expect(disclosed.value).toMatchObject({
      wallClockMilliseconds: 0,
      monotonicMilliseconds: 0,
      status: 'clock_uncertain',
      lastTrustedWallClockMilliseconds: 0,
    });
    expect(isObservedTrustedClockCheckpoint(disclosed.value)).toBe(false);
    const observed = await Effect.runPromise(
      Effect.exit(observeLifecycleTime({ clock: clocks.stored })),
    );
    if (Exit.isSuccess(observed)) {
      throw new Error('the synthetic checkpoint was accepted for persistence');
    }
    expect(checkpoint.writes()).toBe(0);
  });

  it('finishes a session write that samples the disclosed clock on the open transaction', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stendar-clock-reentry-'));
    const databasePath = path.join(directory, 'product.sqlite');
    try {
      await Effect.runPromise(
        initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 }),
      );
      const completed = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* openSqliteProductDatabase({
              databasePath,
              busyTimeoutMs: 2_000,
            });
            if (opened.kind !== 'healthy') throw new Error('product database is damaged');
            const clocks = createDaemonTrustedClocks({ current: opened });
            const access = {
              queryRows: (
                context: TransactionContext,
                sql: string,
                parameters?: readonly unknown[],
              ) => opened.readTransaction(context).queryRows(sql, parameters),
              execute: (
                context: TransactionContext,
                sql: string,
                parameters?: readonly unknown[],
              ) => opened.writeTransaction(context).execute(sql, parameters),
            };
            yield* opened.write((context) =>
              Effect.sync(() => {
                for (const definition of LIFECYCLE_PERSISTENCE_DEFINITIONS) {
                  access.execute(context, definition.createStatement);
                }
                writeTrustedClockCheckpoint(context, {
                  access,
                  checkpoint: observeTrustedTime({
                    previous: null,
                    wallClockMilliseconds: Date.now(),
                    monotonicMilliseconds: 1,
                    monotonicEpoch: monotonicEpoch('epoch-reentry'),
                  }).checkpoint,
                });
              }),
            );
            const sessions = yield* acquireHumanSessions({
              resource: opened,
              access,
              verifyPassphrase: () =>
                Effect.fail(new StorageTransactionError({ kind: 'operation-failed', cause: null })),
              clock: clocks.disclosed,
              admissionEpoch: { epoch: 1, instanceId: 'clock-reentry' },
              permittedScopes: ['audit:read', 'audit:verify'],
              appendAudit: () => {
                throw new Error('this harness never changes the session lifetime');
              },
            });
            return yield* sessions.resource.write(() => Effect.succeed('completed'));
          }),
        ),
      );
      expect(completed).toBe('completed');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reports lifecycle enrollment while another fiber holds the product-database permit', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stendar-clock-status-permit-'));
    const databasePath = path.join(directory, 'product.sqlite');
    try {
      await Effect.runPromise(
        initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 }),
      );
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* openSqliteProductDatabase({
              databasePath,
              busyTimeoutMs: 2_000,
            });
            if (opened.kind !== 'healthy') throw new Error('product database is damaged');
            const clocks = createDaemonTrustedClocks({ current: opened });
            const access = {
              queryRows: (
                context: TransactionContext,
                sql: string,
                parameters?: readonly unknown[],
              ) => opened.readTransaction(context).queryRows(sql, parameters),
              execute: (
                context: TransactionContext,
                sql: string,
                parameters?: readonly unknown[],
              ) => opened.writeTransaction(context).execute(sql, parameters),
            };
            yield* opened.write((context) =>
              Effect.sync(() => {
                for (const definition of [
                  ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
                  ...IDENTITY_PERSISTENCE_DEFINITIONS,
                  ...ENROLLMENT_PERSISTENCE_DEFINITIONS,
                ]) {
                  access.execute(context, definition.createStatement);
                }
              }),
            );
            const admission = yield* acquireAuthenticationAdmissionController();
            const enrollment = createEnrollmentService({
              resource: opened,
              access,
              derivation: {
                derive: () =>
                  Effect.succeed({ kind: 'derived' as const, verifier: new Uint8Array(32) }),
              },
              clock: clocks.disclosed,
              admission,
            });
            const statusReads = createProductionStatusReads({
              clock: clocks.stored,
              readEnrollmentState: () => enrollment.readState(),
            });
            const started = Deferred.makeUnsafe<void>();
            const registry = makeOperationRegistry([
              makeLifecycleStatusOperation({
                readEnrollment: async () => {
                  const pending = statusReads.readEnrollment();
                  await Effect.runPromise(Deferred.succeed(started, undefined));
                  return pending;
                },
                readClock: statusReads.readClock,
                occupancyHeld: () => true,
                activations: LIFECYCLE_CAPABILITY_ACTIVATION,
              }),
            ] as readonly OperationDefinition[]);
            const dispatcher = makeOperationDispatcher({
              capabilityActivations: LIFECYCLE_CAPABILITY_ACTIVATION,
              disclosureProfiles: { 'lifecycle.status.summary': (output) => output },
              registry,
            });
            const operation = registry.snapshot.operations.find(
              (entry) => entry.operationId === 'lifecycle.status',
            );
            if (operation === undefined) throw new Error('lifecycle.status is missing');
            const held = Deferred.makeUnsafe<void>();
            const release = Deferred.makeUnsafe<void>();
            yield* Effect.forkChild(
              opened.write(() =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(held, undefined);
                  yield* Deferred.await(release);
                }),
              ),
            );
            yield* Deferred.await(held);
            const pending = yield* Effect.forkChild(
              dispatcher.dispatch({
                input: {},
                operation: OperationReferenceSchema.parse({
                  contractDigest: operation.contractDigest,
                  contractVersion: operation.contractVersion,
                  inputDigest: operation.inputDigest,
                  kind: 'operation-reference',
                  operationId: operation.operationId,
                  outputDigest: operation.outputDigest,
                  revision: 'operation-reference.v1',
                }),
                principal: statusPrincipal,
                trace: TraceCorrelationSchema.parse({
                  kind: 'trace-correlation',
                  requestId: 'request_status_permit',
                  revision: 'trace-correlation.v1',
                  traceId: 'trace_status_permit',
                }),
              }),
            );
            yield* Deferred.await(started);
            yield* Deferred.succeed(release, undefined);
            return yield* Fiber.join(pending);
          }),
        ),
      );
      expect(result).toMatchObject({
        kind: 'normalized-result',
        output: {
          enrollment: 'uninitialized',
          occupancyHeld: true,
          clock: matching.stringMatching(/^(trusted|clock_uncertain)$/),
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

const withCheckpointDatabase = async <A>(
  use: (database: {
    readonly clocksAt: (readings: ClockReadings) => ReturnType<typeof createDaemonTrustedClocks>;
    readonly discontinuityCount: () => Promise<number | null>;
    readonly checkpointWallClock: () => Promise<unknown>;
    readonly execute: (sql: string) => Promise<void>;
  }) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-clock-discontinuity-'));
  const databasePath = path.join(directory, 'product.sqlite');
  try {
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 }),
    );
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
          if (opened.kind !== 'healthy') throw new Error('product database is damaged');
          const access = {
            queryRows: (
              context: TransactionContext,
              sql: string,
              parameters?: readonly unknown[],
            ) => opened.readTransaction(context).queryRows(sql, parameters),
            execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
              opened.writeTransaction(context).execute(sql, parameters),
          };
          const execute = (sql: string) =>
            Effect.runPromise(
              opened.write((context) =>
                Effect.sync(() => {
                  access.execute(context, sql);
                }),
              ),
            );
          for (const definition of LIFECYCLE_PERSISTENCE_DEFINITIONS) {
            yield* Effect.promise(() => execute(definition.createStatement));
          }
          return yield* Effect.promise(() =>
            use({
              clocksAt: (readings) => createDaemonTrustedClocks({ current: opened }, readings),
              discontinuityCount: () =>
                Effect.runPromise(
                  opened.read((context) =>
                    Effect.sync(() => readTrustedClockDiscontinuityCount(context, { access })),
                  ),
                ),
              checkpointWallClock: () =>
                Effect.runPromise(
                  opened.read((context) =>
                    Effect.sync(
                      () =>
                        access.queryRows(
                          context,
                          'SELECT wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
                        )[0]?.wall_clock_milliseconds,
                    ),
                  ),
                ),
              execute,
            }),
          );
        }),
      ),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const controlledStartWall = Date.UTC(2026, 10, 3, 12);

const controlledReadings = () => {
  let elapsed = 0;
  let wallOffset = 0;
  return {
    readings: {
      wallClockNow: () => controlledStartWall + elapsed + wallOffset,
      monotonicNow: () => 5_000 + elapsed,
    },
    advance: (milliseconds: number) => {
      elapsed += milliseconds;
    },
    shiftWall: (milliseconds: number) => {
      wallOffset += milliseconds;
    },
  };
};

type StoredClock = ReturnType<typeof createDaemonTrustedClocks>['stored'];

const recordObservation = (clock: StoredClock) =>
  Effect.runPromise(Effect.exit(observeLifecycleTime({ clock })));

const holdRefreshBeforeItsWrite = async (clock: StoredClock) => {
  const reachedWrite = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const outcome = recordObservation({
    ...clock,
    writeCheckpoint: (checkpoint) =>
      Deferred.succeed(reachedWrite, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(clock.writeCheckpoint(checkpoint)),
      ),
  });
  await Effect.runPromise(Deferred.await(reachedWrite));
  return {
    commit: async () => {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      return Exit.isSuccess(await outcome);
    },
  };
};

describe('trusted-time discontinuity count in the daemon checkpoint writes', () => {
  it('counts one trusted-time discontinuity in the checkpoint write that records a host resume, and none in an ordinary checkpoint write', async () => {
    const counts = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const { stored } = database.clocksAt(time.readings);
      const observed = [await database.discontinuityCount()];
      await recordObservation(stored);
      observed.push(await database.discontinuityCount());
      time.advance(10_000);
      await recordObservation(stored);
      observed.push(await database.discontinuityCount());
      time.advance(61_000);
      await recordObservation(stored);
      observed.push(await database.discontinuityCount());
      return observed;
    });

    expect(counts).toEqual([null, 0, 0, 1]);
  });

  it('counts one trusted-time discontinuity in the checkpoint write that records another monotonic epoch after a restart', async () => {
    const counts = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      await recordObservation(database.clocksAt(time.readings).stored);
      const beforeRestart = await database.discontinuityCount();
      time.advance(10_000);
      await recordObservation(database.clocksAt(time.readings).stored);
      return [beforeRestart, await database.discontinuityCount()];
    });

    expect(counts).toEqual([0, 1]);
  });

  it('leaves the discontinuity count and the checkpoint unchanged together when the checkpoint write that records a host resume fails', async () => {
    const result = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const { stored } = database.clocksAt(time.readings);
      await recordObservation(stored);
      time.advance(61_000);
      await recordObservation(stored);
      const before = {
        count: await database.discontinuityCount(),
        wall: await database.checkpointWallClock(),
      };
      await database.execute(
        "CREATE TRIGGER fail_checkpoint_write BEFORE UPDATE ON stendar_lifecycle_trusted_time_checkpoints BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      time.advance(61_000);
      const failed = await recordObservation(stored);
      return {
        before,
        failed: Exit.isFailure(failed),
        after: {
          count: await database.discontinuityCount(),
          wall: await database.checkpointWallClock(),
        },
      };
    });

    expect(result.before.count).toBe(1);
    expect(result.failed).toBe(true);
    expect(result.after).toEqual(result.before);
  });

  it('adds no trusted-time discontinuity and keeps the newer checkpoint when an older overlapping refresh commits after a newer one', async () => {
    const result = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const { stored } = database.clocksAt(time.readings);
      await recordObservation(stored);
      time.advance(10_000);
      const older = await holdRefreshBeforeItsWrite(stored);
      time.advance(10_000);
      await recordObservation(stored);
      const committed = await older.commit();
      return {
        committed,
        count: await database.discontinuityCount(),
        wall: await database.checkpointWallClock(),
      };
    });

    expect(result).toEqual({ committed: true, count: 0, wall: controlledStartWall + 20_000 });
  });

  it('counts a host resume once when an older overlapping refresh that read the clock before the resume commits after the refresh that recorded it', async () => {
    const result = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const { stored } = database.clocksAt(time.readings);
      await recordObservation(stored);
      time.advance(10_000);
      const older = await holdRefreshBeforeItsWrite(stored);
      time.advance(61_000);
      await recordObservation(stored);
      const afterResume = await database.discontinuityCount();
      const committed = await older.commit();
      return { afterResume, committed, count: await database.discontinuityCount() };
    });

    expect(result).toEqual({ afterResume: 1, committed: true, count: 1 });
  });

  it('counts a wall clock jump that only an older overlapping refresh observed when it commits after a newer refresh', async () => {
    const result = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const { stored } = database.clocksAt(time.readings);
      await recordObservation(stored);
      time.advance(10_000);
      time.shiftWall(5_000);
      const older = await holdRefreshBeforeItsWrite(stored);
      time.shiftWall(-5_000);
      time.advance(10_000);
      await recordObservation(stored);
      const beforeOlderCommit = await database.discontinuityCount();
      const committed = await older.commit();
      return { beforeOlderCommit, committed, count: await database.discontinuityCount() };
    });

    expect(result).toEqual({ beforeOlderCommit: 0, committed: true, count: 1 });
  });
});

const staleTrustedRefreshRaces: ReadonlyArray<{
  readonly race: string;
  readonly expected: Pick<
    TrustedClockCheckpoint,
    'wallClockMilliseconds' | 'monotonicMilliseconds' | 'lastTrustedWallClockMilliseconds'
  >;
  readonly arrange: (
    time: ReturnType<typeof controlledReadings>,
    stored: StoredClock,
    restart: () => StoredClock,
  ) => Promise<Awaited<ReturnType<typeof holdRefreshBeforeItsWrite>>['commit']>;
}> = [
  {
    race: 'an older trusted refresh commits after a newer refresh recorded a lasting wall clock jump',
    expected: {
      wallClockMilliseconds: controlledStartWall + 25_000,
      monotonicMilliseconds: 25_000,
      lastTrustedWallClockMilliseconds: controlledStartWall + 10_000,
    },
    arrange: async (time, stored) => {
      time.advance(10_000);
      const older = await holdRefreshBeforeItsWrite(stored);
      time.shiftWall(5_000);
      time.advance(10_000);
      await recordObservation(stored);
      return older.commit;
    },
  },
  {
    race: 'an older trusted refresh commits after a newer refresh recorded a wall clock jump that has since reverted',
    expected: {
      wallClockMilliseconds: controlledStartWall + 25_000,
      monotonicMilliseconds: 25_000,
      lastTrustedWallClockMilliseconds: controlledStartWall + 10_000,
    },
    arrange: async (time, stored) => {
      time.advance(10_000);
      const older = await holdRefreshBeforeItsWrite(stored);
      time.shiftWall(5_000);
      time.advance(10_000);
      await recordObservation(stored);
      time.shiftWall(-5_000);
      return older.commit;
    },
  },
  {
    race: 'a newer trusted refresh observed against the earlier trusted checkpoint commits after an uncertain refresh it never saw',
    expected: {
      wallClockMilliseconds: controlledStartWall + 20_000,
      monotonicMilliseconds: 25_000,
      lastTrustedWallClockMilliseconds: controlledStartWall + 20_000,
    },
    arrange: async (time, stored) => {
      time.advance(10_000);
      time.shiftWall(5_000);
      const uncertain = await holdRefreshBeforeItsWrite(stored);
      time.shiftWall(-5_000);
      time.advance(10_000);
      const newer = await holdRefreshBeforeItsWrite(stored);
      await uncertain.commit();
      return newer.commit;
    },
  },
  {
    race: 'a later trusted refresh from the earlier monotonic epoch commits after a restarted runtime recorded its new epoch',
    expected: {
      wallClockMilliseconds: controlledStartWall + 10_000,
      monotonicMilliseconds: 15_000,
      lastTrustedWallClockMilliseconds: controlledStartWall + 20_000,
    },
    arrange: async (time, stored, restart) => {
      time.advance(10_000);
      const restarted = await holdRefreshBeforeItsWrite(restart());
      time.advance(10_000);
      const earlierEpoch = await holdRefreshBeforeItsWrite(stored);
      await restarted.commit();
      return earlierEpoch.commit;
    },
  },
];

describe('temporary race regression, removed once the messaging-state formal model covers uncertain-exits-only-by-stability', () => {
  it.each(staleTrustedRefreshRaces)(
    'keeps the checkpoint clock_uncertain, moves its anchor only to a later reading in the stored monotonic epoch, raises its high-water mark to the trusted reading and counts one discontinuity when $race',
    async ({ arrange, expected }) => {
      const result = await withCheckpointDatabase(async (database) => {
        const time = controlledReadings();
        const { stored } = database.clocksAt(time.readings);
        await recordObservation(stored);
        const commitStale = await arrange(
          time,
          stored,
          () => database.clocksAt(time.readings).stored,
        );
        const uncertain = await Effect.runPromise(stored.readCheckpoint());
        const countBefore = await database.discontinuityCount();
        const committed = await commitStale();
        return {
          uncertain,
          countBefore,
          committed,
          after: await Effect.runPromise(stored.readCheckpoint()),
          count: await database.discontinuityCount(),
        };
      });

      expect(result.uncertain).toMatchObject({ status: 'clock_uncertain' });
      expect(result).toMatchObject({ countBefore: 1, committed: true, count: 2 });
      expect(result.after).toEqual({ ...result.uncertain, ...expected });
    },
  );
});

const anotherBootId = '00000000-0000-4000-8000-000000000000';

const observeAcrossRestart = (restarted: ClockReadings) =>
  withCheckpointDatabase(async (database) => {
    const before = await Effect.runPromise(
      observeLifecycleTime({ clock: database.clocksAt(systemClockReadings()).stored }),
    );
    const after = await Effect.runPromise(
      observeLifecycleTime({ clock: database.clocksAt(restarted).stored }),
    );
    return { before, after };
  });

const wallShiftedBy = (milliseconds: number): ClockReadings => {
  const readings = systemClockReadings();
  return { ...readings, wallClockNow: () => readings.wallClockNow() + milliseconds };
};

describe('daemon restart trusted time', () => {
  it('trusts time at once after a restart on the same boot when wall and monotonic progress agree', async () => {
    const { before, after } = await observeAcrossRestart(systemClockReadings());

    expect(before.status).toBe('trusted');
    expect(after).toMatchObject({
      status: 'trusted',
      timeDrivenAuthorityTransitionsAllowed: true,
      uncertainty: null,
      retryAfterMilliseconds: 0,
    });
  });

  it.each([
    ['forward', 5_000, 'stabilizing'],
    ['backward', -5_000, 'behind-last-trusted'],
  ] as const)(
    'waits the stability window after a restart on the same boot when the wall clock moved %s while the daemon was down',
    async (_direction, shift, uncertainty) => {
      const { after } = await observeAcrossRestart(wallShiftedBy(shift));

      expect(after).toMatchObject({
        status: 'clock_uncertain',
        timeDrivenAuthorityTransitionsAllowed: false,
        uncertainty,
      });
      expect(after.retryAfterMilliseconds).toBeGreaterThanOrEqual(
        TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS,
      );
    },
  );

  it('waits the stability window after a restart on another boot', async () => {
    const { after } = await observeAcrossRestart(systemClockReadings(() => anotherBootId));

    expect(after).toMatchObject({
      status: 'clock_uncertain',
      uncertainty: 'stabilizing',
      retryAfterMilliseconds: TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS,
    });
  });
});
