import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOOKS_PERSISTENCE_DEFINITIONS,
  readOrder,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

const directories: string[] = [];
const children: ChildProcess[] = [];
const hex = (digit: string): string => digit.repeat(32);
const orderIdentifier = `ord_${hex('a')}`;
const secondOrderIdentifier = `ord_${hex('b')}`;
const actionIdentifier = `act_${hex('3')}`;
const secondActionIdentifier = `act_${hex('4')}`;
const bindingId = 'verification-venue';
const observedAt = '2026-10-07T12:00:00.000Z';
const recordedAt = '2026-10-07T12:00:01.000Z';
const laterRecordedAt = '2026-10-07T12:00:02.000Z';
const createDatabasePath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-persistence-'));
  directories.push(directory);
  return join(directory, 'product.sqlite');
};

const accessFor = (resource: SqliteProductDatabaseResource): BooksPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withDatabase = async <A>(
  databasePath: string,
  operation: (input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly access: BooksPersistenceAccess;
  }) => Promise<A>,
): Promise<A> => {
  if (!existsSync(databasePath)) {
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
    );
  }
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        return yield* Effect.promise(() => operation({ resource, access: accessFor(resource) }));
      }),
    ),
  );
};

const installSchema = (resource: SqliteProductDatabaseResource) =>
  resource.write((context) =>
    Effect.sync(() => {
      for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
        resource.writeTransaction(context).execute(definition.createStatement);
      }
    }),
  );

const orderParameters = (id: string, actionId: string, recorded: string): readonly unknown[] => [
  id,
  'acct-1',
  'VTK-USD',
  'buy',
  'limit',
  '10',
  '1',
  null,
  'good_til_cancelled',
  'working',
  0,
  '0',
  '10',
  null,
  actionId,
  'agent',
  'agent-1',
  'verification_fixture',
  bindingId,
  1,
  observedAt,
  recorded,
];

const insertOrder = (
  resource: SqliteProductDatabaseResource,
  context: Parameters<BooksPersistenceAccess['execute']>[0],
  id: string,
  actionId: string,
  recorded: string,
): void => {
  resource.writeTransaction(context).execute(
    `INSERT INTO stendar_books_orders (
      order_id, account_id, instrument_id, side, order_type, quantity, limit_price, worst_price,
      time_in_force, status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds,
      action_id, proposing_principal_kind, proposing_principal_id, execution_posture,
      provenance_binding_id, source_sequence, observed_at, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    orderParameters(id, actionId, recorded),
  );
};

const stopChild = (child: ChildProcess): void => {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
};

const waitForChildOutput = (child: ChildProcess, expected: string): Promise<void> =>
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
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onErrorData);
      child.off('exit', onExit);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onErrorData);
    child.on('exit', onExit);
  });

const spawnOrderProcess = (databasePath: string, mode: 'commit' | 'hold'): ChildProcess => {
  const adapterUrl = new URL('../../src/adapters/sqlite-product-database.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
        import { Effect, Scope } from 'effect';
        import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
        import {
          initializeFreshSqliteProductDatabase,
          openSqliteProductDatabase,
        } from ${JSON.stringify(adapterUrl)};
        const databasePath = ${JSON.stringify(databasePath)};
        const mode = ${JSON.stringify(mode)};
        await Effect.runPromise(initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }));
        const scope = await Effect.runPromise(Scope.make());
        const resource = await Effect.runPromise(
          openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }).pipe(
            Effect.provideService(Scope.Scope, scope),
          ),
        );
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        await Effect.runPromise(resource.write((context) => Effect.sync(() => {
          for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
            resource.writeTransaction(context).execute(definition.createStatement);
          }
        })));
        const insert = (context) => {
          resource.writeTransaction(context).execute(
            \`INSERT INTO stendar_books_orders (
              order_id, account_id, instrument_id, side, order_type, quantity, limit_price, worst_price,
              time_in_force, status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds,
              action_id, proposing_principal_kind, proposing_principal_id, execution_posture,
              provenance_binding_id, source_sequence, observed_at, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)\`,
            ${JSON.stringify(orderParameters(orderIdentifier, actionIdentifier, recordedAt))},
          );
        };
        if (mode === 'commit') {
          await Effect.runPromise(resource.write((context) => Effect.sync(() => insert(context))));
          process.stdout.write('committed\\n');
        } else {
          await Effect.runPromise(resource.write((context) => Effect.gen(function* () {
            insert(context);
            process.stdout.write('holding\\n');
            yield* Effect.never;
          })));
        }
        setInterval(() => {}, 1000);
      `,
    ],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  return child;
};

afterEach(() => {
  for (const child of children.splice(0)) stopChild(child);
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
describe('books persistence definitions', () => {
  it('leaves no order when the write fails after the insert', async () => {
    const databasePath = createDatabasePath();
    const stored = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      let failed = false;
      try {
        await Effect.runPromise(
          resource.write((context) =>
            Effect.sync(() => {
              insertOrder(resource, context, orderIdentifier, actionIdentifier, recordedAt);
              throw new Error('injected failure after order insert');
            }),
          ),
        );
      } catch (cause) {
        failed =
          cause instanceof Error && cause.message.includes('injected failure after order insert');
      }
      const order = await Effect.runPromise(
        resource.read((context) => Effect.sync(() => readOrder(context, access, orderIdentifier))),
      );
      return { failed, order };
    });

    expect(stored.failed).toBe(true);
    expect(stored.order).toBeNull();
  });

  it('keeps both orders when two writes commit concurrently', async () => {
    const databasePath = createDatabasePath();
    const orders = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        Effect.all(
          [
            resource.write((context) =>
              Effect.sync(() => {
                insertOrder(resource, context, orderIdentifier, actionIdentifier, recordedAt);
              }),
            ),
            resource.write((context) =>
              Effect.sync(() => {
                insertOrder(
                  resource,
                  context,
                  secondOrderIdentifier,
                  secondActionIdentifier,
                  laterRecordedAt,
                );
              }),
            ),
          ],
          { concurrency: 2 },
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            [orderIdentifier, secondOrderIdentifier].map(
              (id) => readOrder(context, access, id)?.id,
            ),
          ),
        ),
      );
    });

    expect(orders).toEqual([orderIdentifier, secondOrderIdentifier]);
  });

  it('reads an order committed before the writing process is killed', async () => {
    const databasePath = createDatabasePath();
    const child = spawnOrderProcess(databasePath, 'commit');
    try {
      await waitForChildOutput(child, 'committed');
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
    } finally {
      stopChild(child);
    }

    const stored = await withDatabase(databasePath, async ({ resource, access }) =>
      Effect.runPromise(
        resource.read((context) => Effect.sync(() => readOrder(context, access, orderIdentifier))),
      ),
    );

    expect(stored?.id).toBe(orderIdentifier);
    expect(stored?.quantity).toBe('10');
  }, 30_000);

  it('leaves no order when the writing process is killed before commit', async () => {
    const databasePath = createDatabasePath();
    const child = spawnOrderProcess(databasePath, 'hold');
    try {
      await waitForChildOutput(child, 'holding');
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
    } finally {
      stopChild(child);
    }

    const stored = await withDatabase(databasePath, async ({ resource, access }) =>
      Effect.runPromise(
        resource.read((context) => Effect.sync(() => readOrder(context, access, orderIdentifier))),
      ),
    );

    expect(stored).toBeNull();
  }, 30_000);
});
