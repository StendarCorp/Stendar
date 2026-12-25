import fs from 'node:fs';
import { Effect } from 'effect';
import { assert } from 'vitest';
import { openSqliteTestDatabase } from '../../../../control/tests/support/sqlite-test-database.js';
import { describeTransactionPromises } from '../../../../control/tests/support/transaction-promises-contract.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { createRuntimeLogger, daemonLogLayer } from '../../src/composition/daemon.js';

describeTransactionPromises(
  {
    'the database that Stendar ships': (databasePath) =>
      Effect.gen(function* () {
        if (!fs.existsSync(databasePath)) {
          yield* initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        }
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        assert(resource.kind === 'healthy');
        return resource;
      }),
    'the database that the tests use': openSqliteTestDatabase,
  },
  (write) =>
    daemonLogLayer(
      createRuntimeLogger((_level, line) => {
        write(line);
      }),
      () => undefined,
    ),
);
