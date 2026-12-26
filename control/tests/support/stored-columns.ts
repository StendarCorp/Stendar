import { storedRecord, type StoredColumns, type StoredRows } from '@stendar/control/resources';

const everyColumn = storedRecord('count', (columns): StoredColumns => ({ ...columns }));

export const columnsOf = (rows: StoredRows): readonly StoredColumns[] =>
  rows.allOrNone(everyColumn);

export const valueOf = (rows: StoredRows): unknown => Object.values(columnsOf(rows)[0] ?? {})[0];
