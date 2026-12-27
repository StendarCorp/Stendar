import type { StoredColumns, StoredRow, StoredRows } from '@stendar/control/resources';

const everyColumn = (row: StoredRow) =>
  row.decode('count', (columns): StoredColumns => ({ ...columns }));

export const columnsOf = (rows: StoredRows): readonly StoredColumns[] =>
  rows.map((row) => everyColumn(row));

export const valueOf = (row: StoredRow): unknown => Object.values(everyColumn(row))[0];
