import type { StoredColumns, StoredRow, StoredRows } from '@stendar/control/resources';

const everyColumn = (row: StoredRow) =>
  row.decode('row', (columns): StoredColumns => ({ ...columns }));

export const columnsOf = (rows: StoredRows): readonly StoredColumns[] =>
  rows.map((row) => everyColumn(row));

export const valueOf = (rows: StoredRows): unknown => Object.values(columnsOf(rows)[0] ?? {})[0];
