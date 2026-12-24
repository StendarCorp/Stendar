import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openSqliteTestDatabase } from './support/sqlite-test-database.js';
import { describeTransactionPromises } from './support/transaction-promises-contract.js';

describeTransactionPromises('the database that these tests use', openSqliteTestDatabase);

const root = fileURLToPath(new URL('../../', import.meta.url));

const sourcesWith = (pattern: string): readonly string[] =>
  execFileSync('git', ['grep', '-l', '--untracked', '-E', pattern, '--', '*.ts'], {
    cwd: root,
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .sort();

const givesWriteAccess = String.raw`writeTransaction(: )?\([A-Za-z]+\) (=>|\{)`;

describe('the databases that keep what a transaction promises', () => {
  it('are all the ones that give write access to the records of Stendar', () => {
    expect(sourcesWith(givesWriteAccess)).toEqual([
      'apps/local-runtime/src/adapters/sqlite-product-database.ts',
      'control/tests/support/sqlite-test-database.ts',
    ]);
    expect(sourcesWith(String.raw`^describeTransactionPromises\(`)).toEqual([
      'apps/local-runtime/tests/redesign/sqlite-product-database.test.ts',
      'control/tests/transaction-promises.test.ts',
    ]);
  });
});
