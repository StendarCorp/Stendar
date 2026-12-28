import {
  StoredRows,
  type StoredColumns,
  type TransactionContext,
} from '@stendar/control/resources';
import type { SqliteTestDatabase } from './sqlite-test-database.js';
import { columnsOf } from './stored-columns.js';

export type Answer = (stored: readonly StoredColumns[]) => readonly StoredColumns[];
export type Answers = readonly (readonly [string, Answer])[];

export type ReadStep =
  | { readonly read: string }
  | { readonly read: string; readonly row: number; readonly column: string };

export const columnsAsked = (steps: readonly ReadStep[], read: string): readonly string[] =>
  steps.flatMap((step) => (step.read === read && 'column' in step ? [step.column] : []));

export const rowsDecoded = (steps: readonly ReadStep[]): readonly string[] =>
  steps
    .map((step) =>
      'row' in step ? `decode ${step.read} ${String(step.row)}` : `read ${step.read}`,
    )
    .filter((step, index, all) => step !== all[index - 1]);

export const withColumns =
  (columns: StoredColumns): Answer =>
  (stored) =>
    stored.map((row) => ({ ...row, ...columns }));

export const withUnreadable =
  (columns: readonly string[], answer: Answer = (stored) => stored): Answer =>
  (stored) =>
    answer(stored).map((row) =>
      Object.defineProperties(
        { ...row },
        Object.fromEntries(
          columns.map((column) => [
            column,
            {
              get: (): never => {
                throw new Error(`the column ${column} cannot be read`);
              },
            },
          ]),
        ),
      ),
    );

const watched = (
  rows: readonly StoredColumns[],
  asked: (row: number, column: string) => void,
): StoredRows =>
  new StoredRows(
    rows.map((row, index) => {
      const known = new Set<string>();
      return new Proxy(row, {
        get: (columns, column) => {
          if (typeof column !== 'string') return undefined;
          if (!known.has(column)) {
            known.add(column);
            asked(index, column);
          }
          return columns[column];
        },
      });
    }),
  );

export const watchedAccess = (
  resource: Pick<SqliteTestDatabase, 'readTransaction' | 'writeTransaction'>,
  answers: Answers = [],
  steps: ReadStep[] = [],
) => {
  const queryRows = (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ): StoredRows => {
    const rows = columnsOf(resource.readTransaction(context).queryRows(sql, parameters));
    const [read, answer] = answers.find(([start]) => sql.startsWith(start)) ?? ['other', undefined];
    steps.push({ read });
    return watched(answer === undefined ? rows : answer(rows), (row, column) => {
      steps.push({ read, row, column });
    });
  };
  return {
    execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]): void => {
      resource.writeTransaction(context).execute(sql, parameters);
    },
    queryRows,
    queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
      queryRows(context, sql, parameters).only,
  };
};
