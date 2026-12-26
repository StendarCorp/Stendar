export type StoredColumns = Readonly<Record<string, unknown>>;

abstract class Sealed {
  readonly equalOnlyToItself = Symbol('sealed');

  toJSON(): never {
    throw new TypeError('a stored row is written out only through its decoder');
  }
}

export class StoredRow extends Sealed {
  readonly #columns: StoredColumns;

  constructor(columns: StoredColumns) {
    super();
    this.#columns = columns;
  }

  decode<Fact>(record: string, decode: (columns: StoredColumns) => Fact): Fact {
    const fact = decode(this.#columns);
    if (Object.is(fact, this.#columns)) throw new TypeError(`undecoded ${record}`);
    return fact;
  }
}

export const countIs = (row: StoredRow, expected: number): boolean =>
  row.decode('count', ({ count }) => count === expected);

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

  [Symbol.iterator](): IterableIterator<StoredRow> {
    return this.#rows.values();
  }

  upTo(limit: number): StoredRows {
    return new StoredRows(this.#rows.slice(0, limit));
  }

  get only(): StoredRow {
    return this.#rows[0] ?? new StoredRow({});
  }

  filter(holds: (row: StoredRow) => boolean): StoredRows {
    return new StoredRows(this.#rows.filter((row) => holds(row)));
  }

  some(holds: (row: StoredRow) => boolean): boolean {
    return this.#rows.some((row) => holds(row));
  }

  map<Fact>(decode: (row: StoredRow, position: number) => Fact): Fact[] {
    return this.#rows.map((row, position) => decode(row, position));
  }
}
