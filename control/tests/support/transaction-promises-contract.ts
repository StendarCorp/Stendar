import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit, Fiber, Scheduler, type Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { TransactionContext } from '@stendar/control/resources';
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

const runInterrupted = <A, E>(operation: Effect.Effect<A, E>, step: number) =>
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
      databasePath: string,
      use: (resource: SqliteTestDatabase) => Effect.Effect<A, unknown>,
    ): Promise<A> => Effect.runPromise(Effect.scoped(Effect.flatMap(open(databasePath), use)));

    it.each([
      ['write', [store('first'), store('second')], ['first', 'second']],
      ['read', [look, look], []],
    ] as const)(
      'ends a %s that is interrupted at any step, stores all of it or nothing, and lets the next write begin',
      async (mode, steps, complete) => {
        await withStored(newDatabasePath(), (resource) =>
          Effect.gen(function* () {
            yield* batchOf(resource, [createValues]);
            const { taken } = yield* runInterrupted(batchOf(resource, steps, mode), 0);
            expect(taken).toBeGreaterThan(steps.length);
            let interruptions = 0;
            for (let step = 1; step <= taken; step += 1) {
              yield* batchOf(resource, [
                (_resource, context) =>
                  resource.writeTransaction(context).execute('DELETE FROM promised_values'),
              ]);
              const { exit } = yield* runInterrupted(batchOf(resource, steps, mode), step);
              if (Exit.hasInterrupts(exit)) interruptions += 1;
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

    it.each(['write', 'read'] as const)(
      'ends a %s whose operation throws before it gives back an Effect, and lets the next write begin',
      async (mode) => {
        await withStored(newDatabasePath(), (resource) =>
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
        const outcome = await withStored(newDatabasePath(), (resource) =>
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
  });
};
