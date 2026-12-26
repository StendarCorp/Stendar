import { storedRecord, type StoredRows } from '@stendar/control/resources';

const everyColumn = storedRecord(
  'count',
  (columns): Readonly<Record<string, unknown>> => ({
    ...columns,
  }),
);

export const columnsOf = (rows: StoredRows): readonly Readonly<Record<string, unknown>>[] =>
  rows.allOrNone(everyColumn);

export const firstValueOf = (rows: StoredRows): unknown =>
  Object.values(columnsOf(rows)[0] ?? {})[0];
