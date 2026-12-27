import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { RefusedValueError } from '@stendar/control/contracts';
import {
  attemptRead,
  attemptWrite,
  countIs,
  readableAmong,
  StorageTransactionError,
  type StoredRow,
  StoredRows,
  type TransactionContext,
} from '@stendar/control/resources';
import { openSqliteTestDatabase } from './support/sqlite-test-database.js';
import { columnsOf } from './support/stored-columns.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface Items {
  readonly context: TransactionContext;
  readonly rows: (sql: string) => StoredRows;
  readonly execute: (sql: string) => void;
}

const withItems = async <A>(use: (items: Items) => A): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-stored-rows-'));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openSqliteTestDatabase(join(directory, 'product.sqlite')), (resource) =>
        resource.write((context) =>
          Effect.sync(() => {
            const { execute, queryRows } = resource.writeTransaction(context);
            execute('CREATE TABLE items (name TEXT, size ANY)');
            execute("INSERT INTO items VALUES ('first', 1), ('damaged', 'large'), ('last', 3)");
            return use({ context, rows: queryRows, execute });
          }),
        ),
      ),
    ),
  );
};

const itemFromRow = (row: StoredRow) =>
  row.decode('count', ({ name, size }) => {
    if (typeof size !== 'number') throw new RefusedValueError('invalid size');
    return { name: String(name), size };
  });

const storageFailure = (cause: unknown) =>
  new StorageTransactionError({ kind: 'operation-failed', cause });

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (cause) {
    return cause;
  }
  throw new Error('expected a failure');
};

describe('stored rows', () => {
  it('shows no column to code that does not decode them', async () => {
    await withItems(({ rows }) => {
      const row = rows("SELECT name, size FROM items WHERE name = 'first'").first;
      expect(Object.values(row ?? {})).not.toContain('first');
      expect(inspect(row, { showHidden: true, depth: null })).not.toContain('first');
    });
  });

  it('refuses a decoder that hands the columns back as they are stored', async () => {
    const asStored = (row: StoredRow) => row.decode('count', (columns) => columns);
    await withItems(({ rows }) => {
      expect(() => rows('SELECT name, size FROM items').map((row) => asStored(row))).toThrow(
        new TypeError('undecoded count'),
      );
    });
  });

  it('gives every row or the error of the first row that cannot be read', async () => {
    const ordered = 'SELECT name, size FROM items ORDER BY rowid';
    await withItems(({ rows }) => {
      expect(
        rows(ordered)
          .upTo(1)
          .map((row) => itemFromRow(row)),
      ).toEqual([{ name: 'first', size: 1 }]);
      expect(() => rows(ordered).map((row) => itemFromRow(row))).toThrow(
        new RefusedValueError('invalid size'),
      );
    });
  });

  it('matches a count only by the number that storage reports', async () => {
    await withItems(({ context }) => {
      const matches = (...counts: readonly unknown[]): boolean =>
        countIs(
          new StoredRows(
            context,
            counts.map((count) => ({ count })),
          ).only,
          1,
        );
      expect(matches(1)).toBe(true);
      expect([matches(0), matches('1'), matches(1n), matches(true), matches(null)]).not.toContain(
        true,
      );
      expect([matches(), matches(1, 1)]).toEqual([false, false]);
    });
  });

  it('refuses to write out undecoded rows, so a search of the text never misses a value', async () => {
    const everyRow = "SELECT name, size FROM items WHERE name = 'first'";
    const refusal = new TypeError('a stored row is written out only through its decoder');
    await withItems(({ rows }) => {
      expect(() => JSON.stringify({ sealed: rows(everyRow) })).toThrow(refusal);
      expect(() => JSON.stringify({ sealed: rows(everyRow).first })).toThrow(refusal);
    });
  });

  it('never lets undecoded rows pass for equal', async () => {
    const everyRow = "SELECT name, size FROM items WHERE name = 'first'";
    await withItems(({ rows }) => {
      expect(rows(everyRow)).not.toEqual(rows(everyRow));
      expect(rows(everyRow).first).not.toEqual(rows(everyRow).first);
    });
  });

  it('reads the records beside a damaged one', async () => {
    const read = await withItems(({ rows }) =>
      rows('SELECT name, size FROM items ORDER BY rowid').each((row) => itemFromRow(row)),
    );

    expect(read.map(({ kind }) => kind)).toEqual(['read', 'unreadable', 'read']);
    expect(readableAmong(read)).toEqual([
      { name: 'first', size: 1 },
      { name: 'last', size: 3 },
    ]);
  });

  it('fails as a whole, and calls no record damaged, when the storage fails inside a decoder', async () => {
    const failure = storageFailure(new Error('disk I/O error'));
    const decodeWithFailingStorage = (row: StoredRow) =>
      row.decode('count', () => {
        throw failure;
      });

    const thrown = await withItems(({ rows }) =>
      thrownBy(() =>
        rows('SELECT name, size FROM items').each((row) => decodeWithFailingStorage(row)),
      ),
    );

    expect(thrown).toBe(failure);
  });

  it.each([
    ['a mistake in the program', new TypeError('cannot read properties of undefined')],
    ['a value outside its range', new RangeError('invalid time value')],
  ])(
    'fails as a whole, and calls no record damaged, on %s inside a decoder',
    async (_name, defect) => {
      const decodeWithDefect = (row: StoredRow) =>
        row.decode('count', () => {
          throw defect;
        });

      const thrown = await withItems(({ rows }) =>
        thrownBy(() => rows('SELECT name, size FROM items').each((row) => decodeWithDefect(row))),
      );

      expect(thrown).toBe(defect);
    },
  );

  it('recognises a damaged record behind the storage error that a program made of it', async () => {
    const read = await withItems(({ rows }) =>
      attemptRead(() => {
        try {
          return itemFromRow(rows("SELECT name, size FROM items WHERE name = 'damaged'").only);
        } catch (cause) {
          throw storageFailure(cause);
        }
      }),
    );

    expect(read.kind).toBe('unreadable');
  });

  it('passes on a failure that no damaged record caused', async () => {
    const defect = new TypeError('not a stored value');

    expect(
      thrownBy(() =>
        attemptRead(() => {
          throw defect;
        }),
      ),
    ).toBe(defect);
  });

  it('undoes what a damaged item wrote and keeps what the items around it wrote', async () => {
    const outcome = await withItems(({ context, rows, execute }) => {
      execute('CREATE TABLE seen (name TEXT)');
      const see = (row: StoredRow | undefined, name: string) =>
        attemptWrite(context, execute, () => {
          execute(`INSERT INTO seen VALUES ('${name}')`);
          if (row === undefined) throw new Error('expected a row');
          return itemFromRow(row).size;
        });
      const named = (name: string) =>
        rows(`SELECT name, size FROM items WHERE name = '${name}'`).first;
      const written = ['first', 'damaged', 'last'].map((name) => see(named(name), name));
      return {
        sizes: readableAmong(written),
        kinds: written.map(({ kind }) => kind),
        seen: columnsOf(rows('SELECT name FROM seen ORDER BY rowid')),
      };
    });

    expect(outcome).toEqual({
      sizes: [1, 3],
      kinds: ['read', 'unreadable', 'read'],
      seen: [{ name: 'first' }, { name: 'last' }],
    });
  });

  it.each([
    { found: 'two rows', where: "name <> 'damaged'", kind: 'unreadable' },
    { found: 'no row', where: "name = 'missing'", kind: 'unreadable' },
    { found: 'one row', where: "name = 'last'", kind: 'read' },
  ])('is $kind when storage holds $found of a record that exists once', async ({ where, kind }) => {
    const read = await withItems(({ rows }) =>
      attemptRead(() => itemFromRow(rows(`SELECT name, size FROM items WHERE ${where}`).only)),
    );

    expect(read.kind).toBe(kind);
  });
});
