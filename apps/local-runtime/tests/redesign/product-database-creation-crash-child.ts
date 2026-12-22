import { readSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { initializeFreshSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';

const [databasePath, moment] = process.argv.slice(2);
if (databasePath === undefined || moment === undefined) {
  throw new TypeError('expected a database path and a moment');
}

const waitToBeKilled = (): void => {
  writeSync(1, 'reached');
  readSync(0, Buffer.alloc(1));
};

const { pragma, close } = Database.prototype;

Database.prototype.pragma = function (source, options) {
  if (moment === `before ${source.split(' ')[0]}`) waitToBeKilled();
  const result: unknown = pragma.call(this, source, options);
  if (moment === `after ${source.split(' ')[0]}`) waitToBeKilled();
  return result;
};

Database.prototype.close = function () {
  if (moment === 'before close') waitToBeKilled();
  return close.call(this);
};

await Effect.runPromise(
  initializeFreshSqliteProductDatabase({
    databasePath,
    busyTimeoutMs: 250,
    lineagePosture: 'verification_fixture',
  }),
);
