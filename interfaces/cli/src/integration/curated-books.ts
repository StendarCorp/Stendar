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
} from './curated-support.js';

const booksLists = [
  { name: 'orders', operationId: 'books.orders.list' },
  { name: 'fills', operationId: 'books.fills.list' },
  { name: 'acquisitions', operationId: 'books.acquisitions.list' },
  { name: 'fees', operationId: 'books.fees.list' },
  { name: 'observations', operationId: 'books.observations.list' },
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

const booksSuccessKinds: ReadonlySet<string> = new Set(['listed']);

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
    ? simple(
        runtime,
        connection,
        'books.balances.list',
        {
          ...(command.connectionId === undefined ? {} : { bindingId: command.connectionId }),
          ...pageInput(command),
        },
        booksSuccessKinds,
      )
    : simple(runtime, connection, command.operationId, pageInput(command), booksSuccessKinds);
