import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { Context, Effect, Exit, Fiber, Scheduler, Scope, type Layer } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import {
  attemptRead,
  damaged,
  StorageTransactionError,
  StoredFactError,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  newDatabasePath,
  removeFinancialDatabases,
  withFinancialResource,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import {
  claimScheduled,
  createStandingGrant,
  dependencies,
  globalScope,
  grantHumanStop,
  human,
  pendingAction,
  routedProposal,
  scheduledAction,
  startWorker,
  stop,
  stopInput,
} from './emergency-stop-fixtures.js';
import type { SqliteTestDatabase } from './sqlite-test-database.js';
import { columnsOf } from './stored-columns.js';

type OpenResource = (
  databasePath: string,
) => Effect.Effect<SqliteTestDatabase, unknown, Scope.Scope>;

type Work = readonly Readonly<Record<string, unknown>>[];

const readWork = (harness: FinancialHarness): Promise<Work> =>
  harness.query(
    `SELECT id, state, terminal_cause,
      (SELECT group_concat(status) FROM stendar_authority_reservations WHERE action_id = action.id) AS reservations,
      (SELECT group_concat(status) FROM stendar_actions_claims WHERE action_id = action.id) AS claims,
      (SELECT group_concat(status) FROM stendar_authority_proposal_assignments WHERE action_id = action.id) AS assignments,
      (SELECT COUNT(*) FROM stendar_audit_records WHERE event_type = 'action.execution.ended' AND json_extract(evidence_json, '$.actionId') = action.id) AS records
    FROM stendar_actions_records AS action ORDER BY id`,
  );

const readStops = async (harness: FinancialHarness) => {
  const rows = await harness.query(
    `SELECT (SELECT COUNT(*) FROM stendar_authority_emergency_restrictions WHERE event = 'stop') AS stops,
      (SELECT COUNT(*) FROM stendar_audit_records WHERE event_type = 'authority.emergency.stopped') AS records`,
  );
  return { stops: Number(rows[0]?.stops), records: Number(rows[0]?.records) };
};

type Target = 'the request' | 'whatever is running';

const interruptAtStep = (wanted: number, target: Target) => {
  const inner = new Scheduler.MixedScheduler();
  let taken = 0;
  let request: Fiber.Fiber<unknown, unknown> | undefined;
  const scheduler: Scheduler.Scheduler = {
    executionMode: inner.executionMode,
    makeDispatcher: () => inner.makeDispatcher(),
    shouldYield: (running) => {
      request ??= running;
      const interrupted = target === 'the request' ? request : running;
      taken += 1;
      if (taken !== wanted) return inner.shouldYield(running);
      queueMicrotask(() => interrupted.interruptUnsafe());
      return true;
    },
  };
  return { scheduler, taken: () => taken };
};

type StoredFiles = readonly (readonly [suffix: string, content: Buffer])[];

const readFiles = (databasePath: string): StoredFiles =>
  ['', '-wal']
    .filter((suffix) => existsSync(`${databasePath}${suffix}`))
    .map((suffix) => [suffix, readFileSync(`${databasePath}${suffix}`)] as const);

const writeCopy = (files: StoredFiles): string => {
  const copy = newDatabasePath();
  for (const [suffix, content] of files) {
    writeFileSync(`${copy}${suffix}`, content, { mode: 0o600 });
  }
  return copy;
};

const finishedCancelling = (harness: FinancialHarness): Promise<void> =>
  vi.waitFor(
    async () => {
      const { stops } = await readStops(harness);
      const work = await readWork(harness);
      expect(stops === 0 || work.every(({ state }) => state === 'cancelled')).toBe(true);
    },
    { timeout: 10_000, interval: 1 },
  );

const stopInterrupted = (
  harness: FinancialHarness,
  { step, target }: { readonly step: number; readonly target: Target },
) =>
  Effect.gen(function* () {
    const cancelling = yield* Scope.make();
    const steps = interruptAtStep(step, target);
    const request = yield* Effect.forkChild(
      makeEmergencyStop({
        ...dependencies(harness),
        cancelling: Context.make(Scope.Scope, cancelling),
      })
        .emergencyStop(stopInput(human, globalScope, 'interrupted'))
        .pipe(Effect.provideService(Scheduler.Scheduler, steps.scheduler)),
    );
    yield* Fiber.await(request);
    if (target === 'the request') yield* Effect.promise(() => finishedCancelling(harness));
    yield* Scope.close(cancelling, Exit.void);
    return steps.taken();
  }).pipe(Effect.runPromise);

const describeInterruptedStops = (open: OpenResource): void => {
  describe('an interrupted emergency stop', () => {
    let prepared: StoredFiles = [];
    let untouched: Work = [];
    let ended: Work = [];
    let stepCount = 0;

    const onCopy = <A>(run: (harness: FinancialHarness) => Promise<A>): Promise<A> =>
      withFinancialResource({ open: open(writeCopy(prepared)), isSeeded: true }, run);

    beforeAll(async () => {
      const databasePath = newDatabasePath();
      await withFinancialResource(
        { open: open(databasePath), isSeeded: false },
        async (harness) => {
          await grantHumanStop(harness, globalScope);
          await routedProposal(harness);
          await pendingAction(harness);
          const fence = await startWorker(harness);
          await claimScheduled(
            harness,
            fence,
            await scheduledAction(harness, await createStandingGrant(harness)),
          );
          untouched = await readWork(harness);
        },
      );
      prepared = readFiles(databasePath);
      await onCopy(async (harness) => {
        stepCount = await stopInterrupted(harness, { step: 0, target: 'the request' });
        ended = await readWork(harness);
      });
    });

    afterAll(removeFinancialDatabases);

    it.each(['the request', 'whatever is running'] as const)(
      'ends each action completely or leaves it untouched, and lets the next stop end the rest, when %s is interrupted at any step',
      async (target) => {
        expect(untouched).toHaveLength(3);
        expect(ended.map(({ state, records }) => ({ state, records }))).toEqual(
          untouched.map(() => ({ state: 'cancelled', records: 1 })),
        );
        for (let step = 1; step <= stepCount; step += 1) {
          await onCopy(async (harness) => {
            await stopInterrupted(harness, { step, target });
            const { stops, records } = await readStops(harness);
            const work = await readWork(harness);
            const where = `step ${String(step)} of ${String(stepCount)}`;
            expect(records, where).toBe(stops);
            for (const [index, action] of work.entries()) {
              const allowed =
                stops === 0
                  ? [untouched[index]]
                  : target === 'the request'
                    ? [ended[index]]
                    : [untouched[index], ended[index]];
              expect(allowed, where).toContainEqual(action);
            }
            await expect(
              stop(harness, stopInput(human, globalScope, 'next')),
              where,
            ).resolves.toMatchObject({ kind: 'stopped', replayed: false });
            expect(await readWork(harness), where).toEqual(ended);
            expect(await readStops(harness), where).toEqual({
              stops: stops + 1,
              records: stops + 1,
            });
          });
        }
      },
      300_000,
    );
  });
};

const endings = [
  ['a disk error', 'SQLITE_IOERR_WRITE'],
  ['a full disk', 'SQLITE_FULL'],
  ['no memory', 'SQLITE_NOMEM'],
  ['an interrupt', 'SQLITE_INTERRUPT'],
] as const;

const endingSql = 'SELECT COUNT(*) FROM promised_values';

const endingTheTransactionWith = async <A>(code: string, run: () => Promise<A>): Promise<A> => {
  const prepare = Database.prototype.prepare;
  const spy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    source: string,
  ) {
    if (source === endingSql && this.inTransaction) {
      this.exec('ROLLBACK');
      throw new Database.SqliteError('the transaction ended', code);
    }
    return prepare.call(this, source);
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
};

type Batch = (resource: SqliteTestDatabase, context: TransactionContext) => void;

const store =
  (id: string): Batch =>
  (resource, context) =>
    resource.writeTransaction(context).execute('INSERT INTO promised_values (id) VALUES (?)', [id]);

const createValues: Batch = (resource, context) =>
  resource
    .writeTransaction(context)
    .execute('CREATE TABLE promised_values (id TEXT PRIMARY KEY) STRICT');

const valuesIn = (resource: SqliteTestDatabase) =>
  resource.read((context) =>
    Effect.sync(() =>
      columnsOf(
        resource.readTransaction(context).queryRows('SELECT id FROM promised_values ORDER BY id'),
      ).map(({ id }) => id),
    ),
  );

const describeEndedTransactions = (open: OpenResource): void => {
  describe('a transaction that ends before its batch does', () => {
    afterAll(removeFinancialDatabases);

    const withStored = <A>(
      databasePath: string,
      use: (resource: SqliteTestDatabase) => Effect.Effect<A, unknown>,
    ): Promise<A> => Effect.runPromise(Effect.scoped(Effect.flatMap(open(databasePath), use)));

    const batchOf = (resource: SqliteTestDatabase, steps: readonly Batch[]) =>
      resource.write((context) =>
        Effect.sync(() => {
          for (const step of steps) step(resource, context);
        }),
      );

    const goingOnAfter =
      (step: Batch, caught: unknown[]): Batch =>
      (resource, context) => {
        try {
          step(resource, context);
        } catch (cause) {
          caught.push(cause);
        }
      };

    const ending: Batch = (resource, context) => {
      resource.readTransaction(context).queryRows(endingSql);
    };

    const outcomeOf = async (mode: 'read' | 'write', steps: readonly Batch[], code: string) => {
      const databasePath = newDatabasePath();
      await withStored(databasePath, (resource) => batchOf(resource, [createValues]));
      const exit = await endingTheTransactionWith(code, () =>
        withStored(databasePath, (resource) =>
          Effect.exit(
            resource[mode]((context) =>
              Effect.sync(() => {
                for (const step of steps) step(resource, context);
              }),
            ),
          ),
        ),
      );
      const left = await withStored(databasePath, valuesIn);
      await withStored(databasePath, (resource) => batchOf(resource, [store('next')]));
      return { exit, left, afterwards: await withStored(databasePath, valuesIn) };
    };

    it.each(endings)(
      'stores nothing of the batch after %s, although the code goes on, and stores the next one once it is opened again',
      async (_name, code) => {
        const caught: unknown[] = [];
        const refusals: unknown[] = [];
        const { exit, left, afterwards } = await outcomeOf(
          'write',
          [
            store('before'),
            goingOnAfter(ending, caught),
            goingOnAfter(store('after'), refusals),
            goingOnAfter((resource, context) => {
              resource.readTransaction(context).queryRows('SELECT 1');
            }, refusals),
            goingOnAfter((resource, context) => {
              resource.writeTransaction(context).queryRows('SELECT 1');
            }, refusals),
          ],
          code,
        );

        expect(caught).toMatchObject([{ cause: { code } }]);
        expect(refusals).toHaveLength(3);
        expect(refusals.every((cause) => cause instanceof StorageTransactionError)).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(left).toEqual([]);
        expect(afterwards).toEqual(['next']);
      },
    );

    it.each(endings)('fails the batch whose last statement met %s', async (_name, code) => {
      const { exit, left, afterwards } = await outcomeOf(
        'write',
        [store('before'), goingOnAfter(ending, [])],
        code,
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(left).toEqual([]);
      expect(afterwards).toEqual(['next']);
    });

    it.each(endings)('fails a read that goes on after %s', async (_name, code) => {
      const { exit } = await outcomeOf('read', [goingOnAfter(ending, [])], code);

      expect(Exit.isFailure(exit)).toBe(true);
    });

    it('stores nothing of a batch that a full disk ended, although the code goes on', async () => {
      const refusals: unknown[] = [];
      const large = 'x'.repeat(1_000_000);
      const { exit, left, afterwards } = await outcomeOf(
        'write',
        [
          store('before'),
          (resource, context) => {
            resource.writeTransaction(context).queryRows('PRAGMA max_page_count = 1');
          },
          goingOnAfter(store(large), refusals),
          goingOnAfter(store('after'), refusals),
        ],
        'SQLITE_FULL',
      );

      expect(refusals).toMatchObject([{ cause: { code: 'SQLITE_FULL' } }, {}]);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(left).toEqual([]);
      expect(afterwards).toEqual(['next']);
    });

    it.each([
      ['fails', Effect.fail('refused')],
      ['breaks', Effect.die(new Error('broken'))],
      ['is interrupted', Effect.interrupt],
    ])(
      'stores nothing of a batch that %s between two of its statements, and stores the next one',
      async (_name, ending) => {
        const databasePath = newDatabasePath();
        const left = await withStored(databasePath, (resource) =>
          Effect.gen(function* () {
            yield* batchOf(resource, [createValues]);
            const exit = yield* Effect.exit(
              resource.write((context) =>
                Effect.gen(function* () {
                  store('before')(resource, context);
                  yield* ending;
                  store('after')(resource, context);
                }),
              ),
            );
            const kept = yield* valuesIn(resource);
            yield* batchOf(resource, [store('next')]);
            return { failed: Exit.isFailure(exit), kept, afterwards: yield* valuesIn(resource) };
          }),
        );

        expect(left).toEqual({ failed: true, kept: [], afterwards: ['next'] });
      },
    );

    it('runs nothing of a batch whose transaction cannot begin', async () => {
      const databasePath = newDatabasePath();
      let ran = false;
      await withStored(databasePath, (resource) => batchOf(resource, []));
      const holder = new Database(databasePath);
      holder.exec('BEGIN IMMEDIATE');
      try {
        const exit = await withStored(databasePath, (resource) =>
          Effect.exit(
            resource.write(() =>
              Effect.sync(() => {
                ran = true;
              }),
            ),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(ran).toBe(false);
      } finally {
        holder.close();
      }
    });
  });
};

type LogTo = (write: (line: string) => void) => Layer.Layer<never>;

const WrittenLineSchema = z.object({ msg: z.string(), context: z.record(z.string(), z.unknown()) });

interface WrittenLine {
  readonly message: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly databaseIsFree: boolean;
  readonly stored: readonly unknown[];
}

const unreadableAction = `act_${'5'.repeat(32)}`;
const unreadablePlan =
  'the plan of an action cannot be read, so nothing offers to decide it and it does not start';

const meetDamage = (context: TransactionContext): void => {
  attemptRead(
    () => {
      throw damaged(context, 'plan', new StoredFactError({ message: 'damaged' }));
    },
    { actionId: unreadableAction },
  );
};

const named = {
  message: unreadablePlan,
  context: { actionId: unreadableAction, error: 'StoredFactError' },
  databaseIsFree: true,
};

const describeUnreadableRecords = (open: OpenResource, logTo: LogTo): void => {
  describe('a record that a transaction could not read', () => {
    afterAll(removeFinancialDatabases);

    const isFree = (other: Database.Database): boolean => {
      try {
        other.exec('BEGIN IMMEDIATE; ROLLBACK');
        return true;
      } catch {
        return false;
      }
    };

    const linesOf = (databasePath: string, lines: WrittenLine[] = []) => {
      const layer = logTo((line) => {
        const written = WrittenLineSchema.parse(JSON.parse(line));
        const other = new Database(databasePath, { timeout: 0 });
        try {
          lines.push({
            message: written.msg,
            context: written.context,
            databaseIsFree: isFree(other),
            stored: other.prepare('SELECT id FROM promised_values ORDER BY id').pluck().all(),
          });
        } finally {
          other.close();
        }
      });
      return { lines, layer };
    };

    const linesOfTheOpened = () => {
      const lines: WrittenLine[] = [];
      return { lines, logAt: (databasePath: string) => linesOf(databasePath, lines).layer };
    };

    const withValues = async <A>(
      logAt: (databasePath: string) => Layer.Layer<never>,
      use: (resource: SqliteTestDatabase) => Effect.Effect<A, unknown, Scope.Scope>,
    ): Promise<A> => {
      const databasePath = newDatabasePath();
      return Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const resource = yield* Effect.provide(open(databasePath), logAt(databasePath));
            yield* resource.write((context) =>
              Effect.sync(() => {
                createValues(resource, context);
              }),
            );
            return yield* use(resource);
          }),
        ),
      );
    };

    const batch = (
      resource: SqliteTestDatabase,
      ending: Effect.Effect<unknown, unknown>,
      mode: 'read' | 'write' = 'write',
    ) =>
      resource[mode]((context) =>
        Effect.gen(function* () {
          if (mode === 'write') store('written')(resource, context);
          meetDamage(context);
          return yield* ending;
        }),
      );

    it.each([
      ['a write commits', 'write', Effect.succeed('answer'), ['written']],
      ['a write fails', 'write', Effect.fail('refused'), []],
      ['a write breaks', 'write', Effect.die(new Error('broken')), []],
      ['a write is interrupted', 'write', Effect.interrupt, []],
      ['a read ends', 'read', Effect.succeed('answer'), []],
      ['a read fails', 'read', Effect.fail('refused'), []],
    ] as const)(
      'is named once in the log after %s, when the database is free again',
      async (_name, mode, ending, stored) => {
        const { lines, logAt } = linesOfTheOpened();
        await withValues(logAt, (resource) =>
          batch(resource, ending, mode).pipe(
            Effect.exit,
            Effect.andThen(Effect.exit(batch(resource, ending, 'read'))),
          ),
        );

        expect(lines).toEqual([{ ...named, stored }]);
      },
    );

    it.each(endings)('is named after %s ended the transaction early', async (_name, code) => {
      const { lines, logAt } = linesOfTheOpened();
      await withValues(logAt, (resource) => {
        const ended = resource.write((context) =>
          Effect.sync(() => {
            store('written')(resource, context);
            meetDamage(context);
            resource.readTransaction(context).queryRows(endingSql);
          }),
        );
        return Effect.promise(() =>
          endingTheTransactionWith(code, () => Effect.runPromiseExit(ended)),
        );
      });

      expect(lines).toEqual([{ ...named, stored: [] }]);
    });

    it.each([
      ['commits', Effect.succeed('answer'), ['written']],
      ['fails', Effect.fail('refused'), []],
    ] as const)(
      'leaves the result and the write as they are when the log breaks after a write that %s',
      async (_name, ending, stored) => {
        let written = 0;
        const breaking = logTo(() => {
          written += 1;
          throw new Error('the log is full');
        });

        const { exit, kept } = await withValues(
          () => breaking,
          (resource) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(batch(resource, ending));
              return { exit, kept: yield* valuesIn(resource) };
            }),
        );

        expect(written).toBe(1);
        expect(exit).toEqual(await Effect.runPromiseExit(ending));
        expect(kept).toEqual(stored);
      },
    );

    it('is named again after the next transaction when the log broke on its line', async () => {
      let written = 0;
      const breakingOnce = logTo(() => {
        written += 1;
        if (written === 1) throw new Error('the log is full');
      });

      await withValues(
        () => breakingOnce,
        (resource) => Effect.replicateEffect(batch(resource, Effect.void, 'read'), 3),
      );

      expect(written).toBe(2);
    });

    it('is named in the log of the program that opened the database, whoever asks', async () => {
      const { lines, logAt } = linesOfTheOpened();
      const asked: string[] = [];
      await withValues(logAt, (resource) =>
        batch(resource, Effect.void, 'read').pipe(
          Effect.provide(
            logTo((line) => {
              asked.push(line);
            }),
          ),
        ),
      );

      expect(lines).toEqual([{ ...named, stored: [] }]);
      expect(asked).toEqual([]);
    });

    it('is named by the next run when the process ends after the commit and before the line', async () => {
      let files: StoredFiles = [];
      await withValues(
        (databasePath) =>
          logTo(() => {
            files = readFiles(databasePath);
          }),
        (resource) => batch(resource, Effect.void),
      );
      const databasePath = writeCopy(files);
      const log = linesOf(databasePath);

      await Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(open(databasePath), (resource) => batch(resource, Effect.void, 'read')),
        ).pipe(Effect.provide(log.layer)),
      );

      expect(log.lines).toMatchObject([{ ...named, stored: ['written'] }]);
    });
  });
};

export const describeTransactionPromises = (
  databases: Readonly<Record<string, OpenResource>>,
  logTo: LogTo,
): void => {
  describe.each(Object.entries(databases))('what a transaction of %s promises', (_name, open) => {
    describeInterruptedStops(open);
    describeEndedTransactions(open);
    describeUnreadableRecords(open, logTo);
  });
};
