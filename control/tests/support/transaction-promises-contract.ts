import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Cause, Deferred, Effect, Exit, Fiber, Scheduler, type Scope } from 'effect';
import { afterEach, assert, describe, expect, it } from 'vitest';
import {
  nothingIsStored,
  StorageTransactionError,
  type TransactionContext,
} from '@stendar/control/resources';
import type { SqliteTestDatabase } from './sqlite-test-database.js';
import { columnsOf } from './stored-columns.js';

type OpenResource = (
  databasePath: string,
) => Effect.Effect<SqliteTestDatabase, unknown, Scope.Scope>;

type Mode = 'read' | 'write';

type Batch = (resource: SqliteTestDatabase, context: TransactionContext) => void;

const directories: string[] = [];

const newDatabasePath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-transaction-promises-'));
  directories.push(directory);
  return join(directory, 'product.sqlite');
};

const removeDatabases = (): void => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
};

const store =
  (id: string): Batch =>
  (resource, context) =>
    resource.writeTransaction(context).execute('INSERT INTO promised_values (id) VALUES (?)', [id]);

const look: Batch = (resource, context) => {
  resource.readTransaction(context).queryRows('SELECT id FROM promised_values');
};

const batchOf = (resource: SqliteTestDatabase, steps: readonly Batch[], mode: Mode = 'write') =>
  resource[mode]((context) =>
    Effect.forEach(steps, (step) => Effect.sync(() => step(resource, context)), { discard: true }),
  );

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

const run =
  (sql: string): Batch =>
  (resource, context) =>
    resource.writeTransaction(context).execute(sql);

const refused =
  (step: Batch): Batch =>
  (resource, context) => {
    expect(() => step(resource, context)).toThrow(StorageTransactionError);
  };

const endsTheTransaction = run("INSERT OR ROLLBACK INTO promised_values (id) VALUES ('kept')");

const storedValues = (databasePath: string): readonly unknown[] => {
  const database = new Database(databasePath);
  try {
    return database.prepare('SELECT id FROM promised_values ORDER BY id').pluck().all();
  } finally {
    database.close();
  }
};

const failureOf = (operation: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.flip(operation), (failure) => {
    assert(failure instanceof StorageTransactionError);
    return nothingIsStored(failure) ? 'nothing' : 'unknown';
  });

const interruptAtStep = (wanted: number) => {
  const inner = new Scheduler.MixedScheduler();
  let taken = 0;
  const scheduler: Scheduler.Scheduler = {
    executionMode: inner.executionMode,
    makeDispatcher: () => inner.makeDispatcher(),
    shouldYield: (running) => {
      taken += 1;
      if (taken !== wanted) return inner.shouldYield(running);
      queueMicrotask(() => running.interruptUnsafe());
      return true;
    },
  };
  return { scheduler, taken: () => taken };
};

export const runInterrupted = <A, E>(operation: Effect.Effect<A, E>, step: number) =>
  Effect.gen(function* () {
    const steps = interruptAtStep(step);
    const running = yield* Effect.forkChild(
      operation.pipe(Effect.provideService(Scheduler.Scheduler, steps.scheduler)),
    );
    const exit = yield* Fiber.await(running);
    return { exit, taken: steps.taken() };
  });

export const describeTransactionPromises = (
  databases: Readonly<Record<string, OpenResource>>,
): void => {
  describe.each(Object.entries(databases))('what a transaction of %s promises', (_name, open) => {
    afterEach(removeDatabases);

    const withStored = <A>(
      use: (resource: SqliteTestDatabase) => Effect.Effect<A, unknown>,
    ): Promise<A> => Effect.runPromise(Effect.scoped(Effect.flatMap(open(newDatabasePath()), use)));

    it.each([
      ['write', [store('first'), store('second')], ['first', 'second']],
      ['read', [look, look], []],
    ] as const)(
      'ends a %s that is interrupted at any step, stores all of it or nothing, and lets the next write begin',
      async (mode, steps, complete) => {
        await withStored((resource) =>
          Effect.gen(function* () {
            yield* batchOf(resource, [createValues]);
            const whole = yield* runInterrupted(batchOf(resource, steps, mode), 0);
            expect(Exit.isSuccess(whole.exit)).toBe(true);
            expect(whole.taken).toBeGreaterThan(steps.length);
            let interruptions = 0;
            for (let step = 1; step <= whole.taken; step += 1) {
              yield* batchOf(resource, [
                (_resource, context) =>
                  resource.writeTransaction(context).execute('DELETE FROM promised_values'),
              ]);
              const { exit } = yield* runInterrupted(batchOf(resource, steps, mode), step);
              if (Exit.isFailure(exit)) {
                expect(Cause.hasInterruptsOnly(exit.cause), `step ${String(step)}`).toBe(true);
                interruptions += 1;
              }
              const next = yield* Effect.exit(batchOf(resource, [store('next')]));
              expect(Exit.isSuccess(next), `step ${String(step)}`).toBe(true);
              const all = [...complete, 'next'].sort();
              expect(Exit.isSuccess(exit) ? [all] : [['next'], all]).toContainEqual(
                yield* valuesIn(resource),
              );
            }
            expect(interruptions).toBeGreaterThan(0);
          }),
        );
      },
    );

    it.each([
      ['write', store('first'), store('second')],
      ['read', look, look],
    ] as const)(
      'interrupts a %s between two of its statements, keeps nothing of it, and lets the next write begin',
      async (mode, first, second) => {
        await withStored((resource) =>
          Effect.gen(function* () {
            yield* batchOf(resource, [createValues]);
            const between = yield* Deferred.make<void>();
            const proceed = yield* Deferred.make<void>();
            const ran: string[] = [];
            const running = yield* Effect.forkChild(
              resource[mode]((context) =>
                Effect.gen(function* () {
                  first(resource, context);
                  ran.push('first');
                  yield* Deferred.succeed(between, undefined);
                  yield* Deferred.await(proceed);
                  second(resource, context);
                  ran.push('second');
                }),
              ),
            );
            yield* Deferred.await(between);
            running.interruptUnsafe();
            yield* Deferred.succeed(proceed, undefined);
            const exit = yield* Fiber.await(running);
            const next = yield* Effect.exit(batchOf(resource, [store('next')]));
            expect({
              ran,
              interrupted: Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
              nextStored: Exit.isSuccess(next),
            }).toEqual({ ran: ['first'], interrupted: true, nextStored: true });
            expect(yield* valuesIn(resource)).toEqual(['next']);
          }),
        );
      },
    );

    it.each(['write', 'read'] as const)(
      'ends a %s whose operation throws before it gives back an Effect, and lets the next write begin',
      async (mode) => {
        await withStored((resource) =>
          Effect.gen(function* () {
            yield* batchOf(resource, [createValues]);
            const exit = yield* Effect.exit(
              resource[mode]((context): Effect.Effect<void> => {
                if (mode === 'write') store('before')(resource, context);
                throw new Error('thrown while the operation is built');
              }),
            );
            const next = yield* Effect.exit(batchOf(resource, [store('next')]));
            expect(Exit.isFailure(exit)).toBe(true);
            expect(Exit.isSuccess(next)).toBe(true);
            expect(yield* valuesIn(resource)).toEqual(['next']);
          }),
        );
      },
    );

    it.each([
      ['fails', Effect.fail('refused')],
      ['breaks', Effect.die(new Error('broken'))],
    ])(
      'stores nothing of a batch that %s between two of its statements, and stores the next one',
      async (_ending, between) => {
        const outcome = await withStored((resource) =>
          Effect.gen(function* () {
            yield* batchOf(resource, [createValues]);
            const exit = yield* Effect.exit(
              resource.write((context) =>
                Effect.gen(function* () {
                  store('before')(resource, context);
                  yield* between;
                  store('after')(resource, context);
                }),
              ),
            );
            const left = yield* valuesIn(resource);
            yield* batchOf(resource, [store('next')]);
            return { failed: Exit.isFailure(exit), left, afterwards: yield* valuesIn(resource) };
          }),
        );

        expect(outcome).toEqual({ failed: true, left: [], afterwards: ['next'] });
      },
    );

    it.each<{
      name: string;
      steps: readonly Batch[];
      stored: 'nothing' | 'unknown';
      left: string[];
    }>([
      {
        name: 'a statement fails',
        steps: [store('new'), store('kept')],
        stored: 'nothing',
        left: ['kept'],
      },
      {
        name: 'a statement fails after another failure was passed over',
        steps: [store('new'), refused(store('kept')), store('kept')],
        stored: 'nothing',
        left: ['kept'],
      },
      {
        name: 'a statement fails inside a savepoint',
        steps: [store('new'), run('SAVEPOINT part'), store('kept')],
        stored: 'nothing',
        left: ['kept'],
      },
      {
        name: 'the failing statement also ended the transaction',
        steps: [store('new'), endsTheTransaction],
        stored: 'unknown',
        left: ['kept'],
      },
      {
        name: 'the transaction ended early and a later write was stored by itself',
        steps: [refused(endsTheTransaction), store('alone'), store('kept')],
        stored: 'unknown',
        left: ['alone', 'kept'],
      },
      {
        name: 'the transaction ended early and a savepoint opened another one',
        steps: [
          refused(endsTheTransaction),
          store('alone'),
          run('SAVEPOINT part'),
          store('inside'),
          store('kept'),
        ],
        stored: 'unknown',
        left: ['alone', 'kept'],
      },
      {
        name: 'the end of the write is refused',
        steps: [run("INSERT INTO promised_links (id) VALUES ('nowhere')")],
        stored: 'unknown',
        left: ['kept'],
      },
    ])('says $stored about what is stored when $name', async ({ steps, stored, left }) => {
      const databasePath = newDatabasePath();
      const said = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const resource = yield* open(databasePath);
            yield* batchOf(resource, [
              createValues,
              run(
                'CREATE TABLE promised_links (id TEXT REFERENCES promised_values (id) DEFERRABLE INITIALLY DEFERRED) STRICT',
              ),
              store('kept'),
            ]);
            return yield* failureOf(batchOf(resource, steps));
          }),
        ),
      );

      expect({ said, left: storedValues(databasePath) }).toEqual({ said: stored, left });
    });

    it('says that nothing is stored when a write cannot begin or a read fails', async () => {
      const databasePath = newDatabasePath();
      const said = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const resource = yield* open(databasePath);
            yield* batchOf(resource, [createValues]);
            const read = yield* failureOf(
              batchOf(
                resource,
                [
                  (_resource, context) => {
                    resource.readTransaction(context).queryRows('SELECT id FROM no_such_table');
                  },
                ],
                'read',
              ),
            );
            const other = new Database(databasePath);
            other.exec('BEGIN IMMEDIATE');
            const write = yield* failureOf(batchOf(resource, [store('new')]));
            other.close();
            return { read, write };
          }),
        ),
      );

      expect({ said, left: storedValues(databasePath) }).toEqual({
        said: { read: 'nothing', write: 'nothing' },
        left: [],
      });
    });
  });
};
