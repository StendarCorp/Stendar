import type { Command } from 'commander';
import type { Effect } from 'effect';
import {
  listLimit,
  record,
  secretFd,
  simple,
  text,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedRuntime,
  type OutcomeContract,
} from './curated-support.js';
import {
  BOOKS_ACQUISITIONS_LIST_OPERATION,
  BOOKS_FEES_LIST_OPERATION,
  BOOKS_FILLS_LIST_OPERATION,
  BOOKS_OBSERVATIONS_LIST_OPERATION,
  BOOKS_ORDERS_LIST_OPERATION,
} from '@stendar/control/books';
import {
  booksAcquisitionsListContract,
  booksBalancesListContract,
  booksFeesListContract,
  booksFillsListContract,
  booksObservationsListContract,
  booksOrdersListContract,
} from '@stendar/control/books/operations';

const booksLists = [
  { name: 'orders', operationId: BOOKS_ORDERS_LIST_OPERATION },
  { name: 'fills', operationId: BOOKS_FILLS_LIST_OPERATION },
  { name: 'acquisitions', operationId: BOOKS_ACQUISITIONS_LIST_OPERATION },
  { name: 'fees', operationId: BOOKS_FEES_LIST_OPERATION },
  { name: 'observations', operationId: BOOKS_OBSERVATIONS_LIST_OPERATION },
] as const;

export type BooksCommand =
  | {
      readonly kind: 'books-list';
      readonly operationId: (typeof booksLists)[number]['operationId'];
      readonly limit: number | undefined;
      readonly cursor: string | undefined;
    }
  | {
      readonly kind: 'books-balances';
      readonly connectionId: string | undefined;
      readonly limit: number | undefined;
      readonly cursor: string | undefined;
    };

const booksListContracts: Readonly<
  Record<(typeof booksLists)[number]['operationId'], OutcomeContract>
> = {
  [BOOKS_ORDERS_LIST_OPERATION]: booksOrdersListContract,
  [BOOKS_FILLS_LIST_OPERATION]: booksFillsListContract,
  [BOOKS_ACQUISITIONS_LIST_OPERATION]: booksAcquisitionsListContract,
  [BOOKS_FEES_LIST_OPERATION]: booksFeesListContract,
  [BOOKS_OBSERVATIONS_LIST_OPERATION]: booksObservationsListContract,
};

export const isBooksCommand = (command: { readonly kind: string }): command is BooksCommand =>
  command.kind === 'books-list' || command.kind === 'books-balances';

export const registerBooksCommands = (
  program: Command,
  bind: CuratedBinder<BooksCommand>,
): void => {
  const books = program
    .command('books')
    .description('List orders, fills, acquisitions, fees, observations, and balances');
  for (const { name, operationId } of booksLists) {
    bind(
      books
        .command(name)
        .option('--limit <n>')
        .option('--cursor <cursor>')
        .option('--secret-fd <fd>'),
      (options) => {
        const source = record(options) ?? {};
        return {
          command: {
            kind: 'books-list',
            operationId,
            limit: listLimit(source.limit),
            cursor: text(source.cursor),
          },
          secretFd: secretFd(options),
        };
      },
    );
  }
  bind(
    books
      .command('balances')
      .option('--connection <connectionId>')
      .option('--limit <n>')
      .option('--cursor <cursor>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'books-balances',
          connectionId: typeof source.connection === 'string' ? source.connection : undefined,
          limit: listLimit(source.limit),
          cursor: text(source.cursor),
        },
        secretFd: secretFd(options),
      };
    },
  );
};

const pageInput = (command: BooksCommand) => ({
  ...(command.limit === undefined ? {} : { limit: command.limit }),
  ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
});

export const runBooksCommand = (
  command: BooksCommand,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  command.kind === 'books-balances'
    ? simple(runtime, connection, booksBalancesListContract, {
        ...(command.connectionId === undefined ? {} : { bindingId: command.connectionId }),
        ...pageInput(command),
      })
    : simple(runtime, connection, booksListContracts[command.operationId], pageInput(command));
