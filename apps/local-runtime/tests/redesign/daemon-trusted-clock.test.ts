import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Cause, Deferred, Effect, Exit, Fiber, type Scope } from 'effect';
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
  isObservedTrustedClockCheckpoint,
  LIFECYCLE_CAPABILITY_ACTIVATION,
  readTrustedTime,
  TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS,
} from '@stendar/control/lifecycle';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  makeLifecycleStatusOperation,
  readTrustedClockDiscontinuityCount,
  refreshTrustedTimeOnContext,
} from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  ResourceUnavailable,
  StorageTransactionError,
  type TransactionContext,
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
import { operationPause } from '../fixtures/redesign/operation-pause.js';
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
    await withCheckpointDatabase(async (database) => {
      const { readings } = controlledReadings();
      const clock = database.clocksAt(readings);
      await Effect.runPromise(clock.refresh());
      const before = await Effect.runPromise(clock.stored.readCheckpoint());
      let checkpointWriteAttempts = 0;
      const unavailable = database.clocksAt(readings, {
        checkpointReadFailure: new StorageTransactionError({ kind: 'operation-failed' }),
        onCheckpointWrite: () => {
          checkpointWriteAttempts += 1;
        },
      });

      const stored = await Effect.runPromise(Effect.exit(unavailable.stored.readCheckpoint()));
      const disclosed = await Effect.runPromise(unavailable.disclosed.readCheckpoint());
      expect(Exit.isFailure(stored) && Cause.squash(stored.cause)).toBeInstanceOf(
        ResourceUnavailable,
      );
      if (disclosed === null) throw new Error('missing synthetic checkpoint');
      expect(disclosed).toMatchObject({
        wallClockMilliseconds: 0,
        monotonicMilliseconds: 0,
        status: 'clock_uncertain',
        lastTrustedWallClockMilliseconds: 0,
      });
      expect(isObservedTrustedClockCheckpoint(disclosed)).toBe(false);
      const observed = await recordObservation(unavailable);
      expect(Exit.isFailure(observed) && Cause.squash(observed.cause)).toBeInstanceOf(
        ResourceUnavailable,
      );
      expect(checkpointWriteAttempts).toBe(0);
      expect(await Effect.runPromise(clock.stored.readCheckpoint())).toEqual(before);
      expect(await database.discontinuityCount()).toBe(0);
    });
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
              }),
            );
            yield* opened.write((context) =>
              refreshTrustedTimeOnContext(context, {
                access,
                clock: {
                  wallClockNow: () => Effect.sync(Date.now),
                  monotonicNow: () => Effect.succeed(1),
                  monotonicEpoch: () => Effect.succeed(monotonicEpoch('epoch-reentry')),
                },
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

const holdOperationIn =
  (scope: Scope.Scope) =>
  <A, E>(operation: (pause: Effect.Effect<void>) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { pause, wait, resume } = operationPause();
        const pending = yield* Effect.forkIn(operation(pause), scope);
        yield* wait(pending);
        return () => Effect.runPromise(Effect.andThen(resume, Fiber.join(pending)));
      }),
    );

const withCheckpointDatabase = async <A>(
  use: (database: {
    readonly databasePath: string;
    readonly clocksAt: (
      readings: ClockReadings,
      options?: {
        readonly beforeOperation?: Effect.Effect<void>;
        readonly afterSampling?: Effect.Effect<void>;
        readonly checkpointReadFailure?: StorageTransactionError;
        readonly onCheckpointWrite?: () => void;
      },
    ) => ReturnType<typeof createDaemonTrustedClocks> & {
      readonly refresh: () => ReturnType<typeof observeLifecycleTime>;
    };
    readonly discontinuityCount: () => Promise<number | null>;
    readonly checkpointRow: () => Promise<Readonly<Record<string, unknown>> | undefined>;
    readonly holdOperation: ReturnType<typeof holdOperationIn>;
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
          const scope = yield* Effect.scope;
          return yield* Effect.promise(() =>
            use({
              databasePath,
              holdOperation: holdOperationIn(scope),
              clocksAt: (
                readings,
                {
                  beforeOperation = Effect.void,
                  afterSampling = Effect.void,
                  checkpointReadFailure,
                  onCheckpointWrite,
                } = {},
              ) => {
                const resource: typeof opened = {
                  ...opened,
                  read: (operation) => Effect.andThen(beforeOperation, opened.read(operation)),
                  write: (operation) => Effect.andThen(beforeOperation, opened.write(operation)),
                  readTransaction: (context) => {
                    if (checkpointReadFailure !== undefined) throw checkpointReadFailure;
                    return opened.readTransaction(context);
                  },
                };
                const clocks = createDaemonTrustedClocks({ current: resource }, readings);
                return {
                  ...clocks,
                  refresh: () =>
                    observeLifecycleTime({
                      resource,
                      access: {
                        queryRows: (context, sql, parameters) =>
                          resource.readTransaction(context).queryRows(sql, parameters),
                        execute: (context, sql, parameters) => {
                          onCheckpointWrite?.();
                          access.execute(context, sql, parameters);
                        },
                      },
                      clock: {
                        ...clocks.stored,
                        monotonicNow: () =>
                          Effect.tap(clocks.stored.monotonicNow(), () => afterSampling),
                      },
                    }),
                };
              },
              discontinuityCount: () =>
                Effect.runPromise(
                  opened.read((context) =>
                    Effect.sync(() => readTrustedClockDiscontinuityCount(context, { access })),
                  ),
                ),
              checkpointRow: () =>
                Effect.runPromise(
                  opened.read((context) =>
                    Effect.sync(
                      () =>
                        access.queryRows(
                          context,
                          'SELECT * FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
                        )[0],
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

const recordObservation = (clock: {
  readonly refresh: () => ReturnType<typeof observeLifecycleTime>;
}) => Effect.runPromise(Effect.exit(clock.refresh()));

const ordinaryTrusted = {
  status: 'trusted',
  hostResumed: false,
  timeDrivenAuthorityTransitionsAllowed: true,
  sessionsAndChallengesValid: true,
  uncertainty: null,
  retryAfterMilliseconds: 0,
} as const;

const stabilizing = {
  status: 'clock_uncertain',
  hostResumed: false,
  timeDrivenAuthorityTransitionsAllowed: false,
  sessionsAndChallengesValid: false,
  uncertainty: 'stabilizing',
  retryAfterMilliseconds: TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS,
} as const;

describe('daemon trusted-time sampling', () => {
  it.each([
    { operation: 'refresh', persists: true },
    { operation: 'standalone read', persists: false },
  ])(
    'keeps an overlapping $operation trusted when a newer checkpoint commits first',
    async ({ persists }) => {
      await withCheckpointDatabase(async (database) => {
        const time = controlledReadings();
        const readings = { ...time.readings, monotonicEpoch: 'shared-epoch' };
        const clock = database.clocksAt(readings);
        await Effect.runPromise(clock.refresh());

        time.advance(100);
        const finishFirst = await database.holdOperation((beforeOperation) => {
          const delayed = database.clocksAt(readings, { beforeOperation });
          return persists ? delayed.refresh() : readTrustedTime(delayed.stored);
        });
        time.advance(100);
        await Effect.runPromise(clock.refresh());
        time.advance(100);

        const observation = await finishFirst();
        expect(observation).toMatchObject({
          status: 'trusted',
          checkpoint: { wallClockMilliseconds: controlledStartWall + 300 },
        });
        expect(await Effect.runPromise(clock.stored.readCheckpoint())).toMatchObject({
          status: 'trusted',
          wallClockMilliseconds: controlledStartWall + (persists ? 300 : 200),
        });
        expect(await database.discontinuityCount()).toBe(0);
      });
    },
  );

  it('keeps the standalone read trusted when another connection refreshes after sampling', async () => {
    await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const readings = { ...time.readings, monotonicEpoch: 'shared-epoch' };
      const reader = database.clocksAt(readings);
      await Effect.runPromise(reader.refresh());

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* openSqliteProductDatabase({
              databasePath: database.databasePath,
              busyTimeoutMs: 2_000,
            });
            if (writer.kind !== 'healthy') throw new Error('product database is damaged');
            const { pause, wait, resume } = operationPause();
            time.advance(100);
            const pending = yield* Effect.forkScoped(
              readTrustedTime({
                ...reader.stored,
                monotonicNow: () => Effect.tap(reader.stored.monotonicNow(), () => pause),
              }),
            );
            yield* wait(pending);
            time.advance(100);
            const refreshed = yield* observeLifecycleTime({
              resource: writer,
              access: {
                queryRows: (context, sql, parameters) =>
                  writer.readTransaction(context).queryRows(sql, parameters),
                execute: (context, sql, parameters) =>
                  writer.writeTransaction(context).execute(sql, parameters),
              },
              clock: reader.stored,
            });
            yield* resume;
            const observation = yield* Fiber.join(pending);

            expect(refreshed).toMatchObject({
              status: 'trusted',
              checkpoint: { wallClockMilliseconds: controlledStartWall + 200 },
            });
            expect(observation).toMatchObject({
              status: 'trusted',
              checkpoint: { wallClockMilliseconds: controlledStartWall + 100 },
            });
            expect(yield* reader.stored.readCheckpoint()).toEqual(refreshed.checkpoint);
          }),
        ),
      );
    });
  });

  it('records uncertainty when monotonic time regresses within the skew tolerance', async () => {
    await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const clock = database.clocksAt(time.readings);
      await Effect.runPromise(clock.refresh());
      time.advance(-100);
      time.shiftWall(200);

      const observation = await Effect.runPromise(clock.refresh());

      expect(observation).toMatchObject({
        status: 'clock_uncertain',
        sessionsAndChallengesValid: false,
        checkpoint: {
          monotonicMilliseconds: 4_900,
          wallClockMilliseconds: controlledStartWall + 100,
          lastTrustedWallClockMilliseconds: controlledStartWall,
        },
      });
      expect(await Effect.runPromise(clock.stored.readCheckpoint())).toEqual(
        observation.checkpoint,
      );
      expect(await database.discontinuityCount()).toBe(1);
    });
  });
});

describe('trusted-time discontinuity count in the daemon checkpoint writes', () => {
  it('counts one trusted-time discontinuity in the checkpoint write that records a host resume, and none in an ordinary checkpoint write', async () => {
    const counts = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const clock = database.clocksAt(time.readings);
      const observed = [await database.discontinuityCount()];
      await recordObservation(clock);
      observed.push(await database.discontinuityCount());
      time.advance(10_000);
      await recordObservation(clock);
      observed.push(await database.discontinuityCount());
      time.advance(61_000);
      await recordObservation(clock);
      observed.push(await database.discontinuityCount());
      return observed;
    });

    expect(counts).toEqual([null, 0, 0, 1]);
  });

  it('counts one trusted-time discontinuity in the checkpoint write that records another monotonic epoch after a restart', async () => {
    const counts = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      await recordObservation(database.clocksAt(time.readings));
      const beforeRestart = await database.discontinuityCount();
      time.advance(10_000);
      await recordObservation(database.clocksAt(time.readings));
      return [beforeRestart, await database.discontinuityCount()];
    });

    expect(counts).toEqual([0, 1]);
  });

  it('leaves the discontinuity count and the checkpoint unchanged together when the checkpoint write that records a host resume fails', async () => {
    const result = await withCheckpointDatabase(async (database) => {
      const time = controlledReadings();
      const clock = database.clocksAt(time.readings);
      await recordObservation(clock);
      time.advance(61_000);
      await recordObservation(clock);
      const before = {
        count: await database.discontinuityCount(),
        checkpoint: await database.checkpointRow(),
      };
      await database.execute(
        "CREATE TRIGGER fail_checkpoint_write BEFORE UPDATE ON stendar_lifecycle_trusted_time_checkpoints BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      time.advance(61_000);
      const failed = await recordObservation(clock);
      return {
        before,
        failed: Exit.isFailure(failed),
        after: {
          count: await database.discontinuityCount(),
          checkpoint: await database.checkpointRow(),
        },
      };
    });

    expect(result.before.count).toBe(1);
    expect(result.failed).toBe(true);
    expect(result.after).toEqual(result.before);
  });

  it.each([
    {
      scenario: 'ordinary progress',
      elapsedWhileWaiting: 10_000,
      earlierWallShift: 0,
      hostResumed: false,
      count: 0,
    },
    {
      scenario: 'a host resume',
      elapsedWhileWaiting: 61_000,
      earlierWallShift: 0,
      hostResumed: true,
      count: 1,
    },
    {
      scenario: 'a wall jump that reverted before either refresh sampled',
      elapsedWhileWaiting: 10_000,
      earlierWallShift: 5_000,
      hostResumed: false,
      count: 0,
    },
  ])(
    'keeps the same trusted checkpoint and discontinuity count when a waiting refresh samples after $scenario',
    async ({ elapsedWhileWaiting, earlierWallShift, hostResumed, count }) => {
      await withCheckpointDatabase(async (database) => {
        const time = controlledReadings();
        const readings = { ...time.readings, monotonicEpoch: 'shared-epoch' };
        const clock = database.clocksAt(readings);
        await Effect.runPromise(clock.refresh());
        time.advance(10_000);
        time.shiftWall(earlierWallShift);
        let earlierCheckpointWrites = 0;
        const finishEarlier = await database.holdOperation((beforeOperation) =>
          database
            .clocksAt(readings, {
              beforeOperation,
              onCheckpointWrite: () => {
                earlierCheckpointWrites += 1;
              },
            })
            .refresh(),
        );
        time.shiftWall(-earlierWallShift);
        time.advance(elapsedWhileWaiting);

        const newer = await Effect.runPromise(clock.refresh());
        const countAfterNewer = await database.discontinuityCount();
        const earlier = await finishEarlier();

        const wall = controlledStartWall + 10_000 + elapsedWhileWaiting;
        const checkpoint = {
          wallClockMilliseconds: wall,
          monotonicMilliseconds: 15_000 + elapsedWhileWaiting,
          monotonicEpoch: 'shared-epoch',
          status: 'trusted',
          lastTrustedWallClockMilliseconds: wall,
        };
        expect(newer).toEqual({
          ...ordinaryTrusted,
          hostResumed,
          sessionsAndChallengesValid: !hostResumed,
          wallClockMilliseconds: wall,
          checkpoint,
        });
        expect(countAfterNewer).toBe(count);
        expect(earlier).toEqual({
          ...ordinaryTrusted,
          wallClockMilliseconds: checkpoint.wallClockMilliseconds,
          checkpoint,
        });
        expect(earlierCheckpointWrites).toBe(0);
        expect(await Effect.runPromise(clock.stored.readCheckpoint())).toEqual(checkpoint);
        expect(await database.discontinuityCount()).toBe(count);
      });
    },
  );
});

describe('serialized refreshes that record clock uncertainty', () => {
  it.each([
    { scenario: 'a lasting wall jump', wallReversion: 0, expectedWallOffset: 25_000 },
    { scenario: 'a wall jump that reverts', wallReversion: -5_000, expectedWallOffset: 20_000 },
  ])(
    'resamples a waiting refresh after another refresh records $scenario',
    async ({ wallReversion, expectedWallOffset }) => {
      await withCheckpointDatabase(async (database) => {
        const time = controlledReadings();
        const readings = { ...time.readings, monotonicEpoch: 'shared-epoch' };
        const clock = database.clocksAt(readings);
        await Effect.runPromise(clock.refresh());
        time.advance(10_000);
        const finishEarlier = await database.holdOperation((beforeOperation) =>
          database.clocksAt(readings, { beforeOperation }).refresh(),
        );
        time.shiftWall(5_000);
        time.advance(10_000);

        const newer = await Effect.runPromise(clock.refresh());
        const afterJump = {
          wallClockMilliseconds: controlledStartWall + 25_000,
          monotonicMilliseconds: 25_000,
          monotonicEpoch: 'shared-epoch',
          status: 'clock_uncertain',
          lastTrustedWallClockMilliseconds: controlledStartWall,
        };
        expect(newer).toEqual({
          ...stabilizing,
          wallClockMilliseconds: afterJump.wallClockMilliseconds,
          checkpoint: afterJump,
        });
        expect(await Effect.runPromise(clock.stored.readCheckpoint())).toEqual(afterJump);
        expect(await database.discontinuityCount()).toBe(1);

        time.shiftWall(wallReversion);
        const earlier = await finishEarlier();
        const checkpoint = {
          ...afterJump,
          wallClockMilliseconds: controlledStartWall + expectedWallOffset,
        };
        expect(earlier).toEqual({
          ...stabilizing,
          wallClockMilliseconds: checkpoint.wallClockMilliseconds,
          checkpoint,
        });
        expect(await Effect.runPromise(clock.stored.readCheckpoint())).toEqual(checkpoint);
        expect(await database.discontinuityCount()).toBe(2);
      });
    },
  );

  it.each([
    {
      scenario: 'a wall jump that then reverts',
      earlierEpoch: 'initial-epoch',
      earlierShift: 5_000,
    },
    {
      scenario: 'a restarted clock in a new epoch',
      earlierEpoch: 'restarted-epoch',
      earlierShift: 0,
    },
  ])(
    'keeps a later refresh uncertain when its transaction follows $scenario',
    async ({ earlierEpoch, earlierShift }) => {
      await withCheckpointDatabase(async (database) => {
        const time = controlledReadings();
        const readings = { ...time.readings, monotonicEpoch: 'initial-epoch' };
        const clock = database.clocksAt(readings);
        await Effect.runPromise(clock.refresh());
        time.advance(10_000);
        time.shiftWall(earlierShift);
        const finishEarlier = await database.holdOperation((afterSampling) =>
          database
            .clocksAt({ ...readings, monotonicEpoch: earlierEpoch }, { afterSampling })
            .refresh(),
        );
        time.shiftWall(-earlierShift);
        time.advance(10_000);
        const finishLater = await database.holdOperation((beforeOperation) =>
          database.clocksAt(readings, { beforeOperation }).refresh(),
        );

        const earlier = await finishEarlier();
        const earlierCheckpoint = {
          wallClockMilliseconds: controlledStartWall + 10_000 + earlierShift,
          monotonicMilliseconds: 15_000,
          monotonicEpoch: earlierEpoch,
          status: 'clock_uncertain',
          lastTrustedWallClockMilliseconds: controlledStartWall,
        };
        expect(earlier).toEqual({
          ...stabilizing,
          wallClockMilliseconds: earlierCheckpoint.wallClockMilliseconds,
          checkpoint: earlierCheckpoint,
        });
        const storedEarlier = await Effect.runPromise(clock.stored.readCheckpoint());
        const countAfterEarlier = await database.discontinuityCount();
        const later = await finishLater();

        expect(storedEarlier).toEqual(earlierCheckpoint);
        expect(countAfterEarlier).toBe(1);
        const checkpoint = {
          wallClockMilliseconds: controlledStartWall + 20_000,
          monotonicMilliseconds: 25_000,
          monotonicEpoch: 'initial-epoch',
          status: 'clock_uncertain',
          lastTrustedWallClockMilliseconds: controlledStartWall,
        };
        expect(later).toEqual({
          ...stabilizing,
          wallClockMilliseconds: checkpoint.wallClockMilliseconds,
          checkpoint,
        });
        expect(await Effect.runPromise(clock.stored.readCheckpoint())).toEqual(checkpoint);
        expect(await database.discontinuityCount()).toBe(2);
      });
    },
  );
});

const anotherBootId = '00000000-0000-4000-8000-000000000000';

const observeAcrossRestart = (restarted: ClockReadings) =>
  withCheckpointDatabase(async (database) => {
    const before = await Effect.runPromise(database.clocksAt(systemClockReadings()).refresh());
    const after = await Effect.runPromise(database.clocksAt(restarted).refresh());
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
