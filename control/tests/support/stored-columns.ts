import { storedRecord, type StoredColumns, type StoredRows } from '@stendar/control/resources';

const everyColumn = (row: StoredRow) =>
  row.decode('count', (columns): StoredColumns => ({ ...columns }));

export const columnsOf = (rows: StoredRows): readonly StoredColumns[] =>
  rows.map((row) => everyColumn(row));

export const valueOf = (rows: StoredRows): unknown => Object.values(columnsOf(rows)[0] ?? {})[0];
