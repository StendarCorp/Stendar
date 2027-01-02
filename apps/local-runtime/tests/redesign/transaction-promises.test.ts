import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import Database from 'better-sqlite3-multiple-ciphers';
import { assert, expect, it } from 'vitest';
import { nothingIsStored, StorageTransactionError } from '@stendar/control/resources';
import { openSqliteTestDatabase } from '../../../../control/tests/support/sqlite-test-database.js';
import { describeTransactionPromises } from '../../../../control/tests/support/transaction-promises-contract.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';

const openShippedDatabase = (databasePath: string) =>
  Effect.gen(function* () {
    yield* initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
    const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
    assert(resource.kind === 'healthy');
    return resource;
  });

describeTransactionPromises({
  'the database that Stendar ships': openShippedDatabase,
  'the database that the tests use': openSqliteTestDatabase,
});

it('does not claim that nothing is stored once a failed end of a write has closed the database', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-closed-database-'));
  const databasePath = join(directory, 'product.sqlite');
  try {
    const said = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openShippedDatabase(databasePath);
          const writing = (statements: readonly string[]) =>
            resource.write((context) =>
              Effect.sync(() => {
                for (const sql of statements) resource.writeTransaction(context).execute(sql);
              }),
            );
          const saidBy = <A, E>(operation: Effect.Effect<A, E>) =>
            Effect.map(Effect.flip(operation), (failure) => {
              assert(failure instanceof StorageTransactionError);
              return nothingIsStored(failure) ? 'nothing' : 'unknown';
            });
          yield* writing(['CREATE TABLE kept_values (id TEXT PRIMARY KEY) STRICT']);
          const lostEnd = yield* saidBy(
            writing(['ROLLBACK', "INSERT INTO kept_values (id) VALUES ('stored')"]),
          );
          const repeated = yield* saidBy(
            writing(["INSERT INTO kept_values (id) VALUES ('stored')"]),
          );
          const read = yield* saidBy(resource.read(() => Effect.void));
          return { lostEnd, repeated, read };
        }),
      ),
    );

    expect(said).toEqual({ lostEnd: 'unknown', repeated: 'unknown', read: 'unknown' });
    const database = new Database(databasePath);
    expect(database.prepare('SELECT id FROM kept_values').pluck().all()).toEqual(['stored']);
    database.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
