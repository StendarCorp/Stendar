export type StoredColumns = Readonly<Record<string, unknown>>;

let opened: (row: StoredRow) => StoredColumns;

abstract class Sealed {
  readonly equalOnlyToItself = Symbol('sealed');

  toJSON(): never {
    throw new TypeError('a stored row is written out only through its decoder');
  }
}

export class StoredRow extends Sealed {
  readonly #columns: StoredColumns;

  static {
    opened = (row) => row.#columns;
  }

  constructor(columns: StoredColumns) {
    super();
    this.#columns = columns;
  }
}

export const storedRecord =
  <Fact>(record: string, decode: (columns: StoredColumns) => Fact): ((row: StoredRow) => Fact) =>
  (row) => {
    const columns = opened(row);
    const fact = decode(columns);
    if (Object.is(fact, columns)) throw new TypeError(`undecoded ${record}`);
    return fact;
  };

export const storedColumn = <Value>(
  record: string,
  column: string,
  decode: (value: unknown) => Value,
): ((row: StoredRow) => Value) => storedRecord(record, (columns) => decode(columns[column]));

export const countIs = (expected: number): ((row: StoredRow) => boolean) =>
  storedColumn('count', 'count', (count) => count === expected);

export class StoredRows extends Sealed {
  readonly #rows: readonly StoredRow[];

  constructor(rows: readonly StoredColumns[] | readonly StoredRow[]) {
    super();
    this.#rows = rows.map((row) => (row instanceof StoredRow ? row : new StoredRow(row)));
  }

  get length(): number {
    return this.#rows.length;
  }

  get first(): StoredRow | undefined {
    return this.#rows[0];
  }

  upTo(limit: number): StoredRows {
    return new StoredRows(this.#rows.slice(0, limit));
  }

  where(holds: (row: StoredRow) => boolean): StoredRows {
    return new StoredRows(this.#rows.filter((row) => holds(row)));
  }

  some(holds: (row: StoredRow) => boolean): boolean {
    return this.#rows.some((row) => holds(row));
  }

  only<Fact>(decode: (row: StoredRow) => Fact): Fact {
    return decode(this.#rows[0] ?? new StoredRow({}));
  }

  allOrNone<Fact>(decode: (row: StoredRow, position: number) => Fact): Fact[] {
    return this.#rows.map((row, position) => decode(row, position));
  }
}
