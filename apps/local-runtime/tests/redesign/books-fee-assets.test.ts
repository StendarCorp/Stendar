import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOOKS_PERSISTENCE_DEFINITIONS,
  applyExchangeConsequences,
  createBooksReader,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import { BooksConsequencesInputError } from '@stendar/control/books';
import { createBooksOperations } from '@stendar/control/books/operations';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type InvocationDispatchResult,
} from '@stendar/control/contracts/domain-envelopes';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

const directories: string[] = [];
const bindingId = 'coinbase-binding-1';
const actionIdentifier = `act_${'c'.repeat(32)}`;
const orderIdentifier = `ord_${'d'.repeat(32)}`;
const fillIdentifier = (index: number) => `fil_${String(index).repeat(32)}`;
const feeIdentifier = (index: number) => `fee_${String(index).repeat(32)}`;
const recordedAt = '2026-11-13T12:01:00.000Z';
const listedAt = Date.parse('2026-11-13T12:05:00.000Z');

const agent = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: 'credential-agent-1',
  expiresAt: '2026-12-13T12:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['books:read'],
});

interface Books {
  readonly resource: SqliteProductDatabaseResource;
  readonly access: BooksPersistenceAccess;
  readonly listFees: () => Promise<InvocationDispatchResult>;
}

const accessFor = (resource: SqliteProductDatabaseResource): BooksPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withBooks = async <A>(operation: (books: Books) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-fee-assets-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
          }),
        );
        const access = accessFor(resource);
        const operations = createBooksOperations({
          reads: createBooksReader({ resource, access }),
          now: () => listedAt,
        });
        const registry = makeOperationRegistry(operations as readonly OperationDefinition[], {
          mintCatalogRevision: () => 'catalog_books_fee_assets',
        });
        const dispatcher = makeOperationDispatcher({
          registry,
          disclosureProfiles: Object.fromEntries(
            operations.map((definition) => [
              definition.contract.access.disclosureProfile,
              (output: unknown) => output,
            ]),
          ),
          capabilityActivations: [{ family: 'books', status: 'active', restoringUnit: null }],
        });
        const listFees = () => {
          const published = registry.describe(OperationIdSchema.parse('books.fees.list'));
          if (published === undefined) throw new Error('missing books.fees.list');
          return Effect.runPromise(
            dispatcher.dispatch({
              principal: agent,
              operation: OperationReferenceSchema.parse({
                revision: 'operation-reference.v1',
                kind: 'operation-reference',
                operationId: published.operationId,
                contractVersion: published.contractVersion,
                inputDigest: published.inputDigest,
                outputDigest: published.outputDigest,
                contractDigest: published.contractDigest,
              }),
              input: {},
              trace: TraceCorrelationSchema.parse({
                revision: 'trace-correlation.v1',
                kind: 'trace-correlation',
                traceId: 'trace-books-fee-assets',
                requestId: 'request-books-fee-assets',
              }),
            }),
          );
        };
        return yield* Effect.promise(() => operation({ resource, access, listFees }));
      }),
    ),
  );
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const fill = (index: number, feeAsset: string, feeAmount = '0.024') => ({
  id: fillIdentifier(index),
  providerFillRef: `coinbase-entry-${String(index)}`,
  quantity: '0.0001',
  price: '40000',
  fee: { id: feeIdentifier(index), amount: feeAmount, asset: feeAsset },
});

const marketBuy = (input: {
  readonly sequence: number;
  readonly fills: readonly ReturnType<typeof fill>[];
}) => ({
  executionPosture: 'verification_fixture',
  provenance: {
    bindingId,
    sourceSequence: input.sequence,
    observedAt: `2026-11-13T12:00:0${String(input.sequence)}.000Z`,
  },
  actionId: actionIdentifier,
  proposingPrincipalKind: 'agent',
  proposingPrincipalId: 'agent-1',
  order: {
    id: orderIdentifier,
    accountId: 'coinbase-portfolio-1',
    instrumentId: 'BTC-USDC',
    side: 'buy',
    orderType: 'market',
    quantity: '0.0001',
    limitPrice: null,
    worstPrice: '41000',
    timeInForce: 'immediate_or_cancel',
    status: 'filled',
    cancellationPending: false,
  },
  fills: input.fills,
  terminalSummary: { status: 'filled' },
});

const apply = (books: Books, consequences: unknown) =>
  Effect.runPromise(
    books.resource.write((context) =>
      Effect.sync(() =>
        applyExchangeConsequences(context, { access: books.access, consequences, recordedAt }),
      ),
    ),
  );

const rows = (books: Books, sql: string) =>
  Effect.runPromise(
    books.resource.read((context) => Effect.sync(() => books.access.queryRows(context, sql))),
  );

const failureOf = async (operation: Promise<unknown>): Promise<unknown> => {
  try {
    await operation;
  } catch (cause) {
    return cause;
  }
  throw new Error('expected the operation to fail');
};

const failureText = (failure: unknown): string => {
  const parts: string[] = [];
  let current: unknown = failure;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join('\n');
};

const consequenceTables = [
  'stendar_books_orders',
  'stendar_books_fills',
  'stendar_books_fees',
  'stendar_books_acquisitions',
  'stendar_books_contradictions',
] as const;

const tableCounts = async (books: Books) => {
  const counts: Record<string, unknown> = {};
  for (const table of consequenceTables) {
    const [row] = await rows(books, `SELECT COUNT(*) AS count FROM ${table}`);
    counts[table] = row?.count;
  }
  return counts;
};

const listedOutput = (result: InvocationDispatchResult): unknown => {
  if (result.kind !== 'normalized-result') throw new Error(JSON.stringify(result));
  return result.output;
};

describe('books fee assets', () => {
  it('records a USDC fill fee once in its fee asset, linked to its fill, and lists it through books.fees.list', async () => {
    const result = await withBooks(async (books) => {
      const applied = await apply(books, marketBuy({ sequence: 1, fills: [fill(1, 'USDC')] }));
      return {
        applied,
        fees: await rows(books, 'SELECT fee_id, fill_id, asset, amount FROM stendar_books_fees'),
        listed: listedOutput(await books.listFees()),
      };
    });

    expect(result.applied.fills).toEqual([
      {
        kind: 'recorded',
        providerFillRef: 'coinbase-entry-1',
        fillId: fillIdentifier(1),
        feeId: feeIdentifier(1),
      },
    ]);
    expect(result.fees).toEqual([
      { fee_id: feeIdentifier(1), fill_id: fillIdentifier(1), asset: 'USDC', amount: '0.024' },
    ]);
    expect(result.listed).toMatchObject({
      kind: 'listed',
      items: [
        {
          id: feeIdentifier(1),
          fillId: fillIdentifier(1),
          asset: 'USDC',
          amount: '0.024',
          actionId: actionIdentifier,
        },
      ],
      nextCursor: null,
    });
  });

  it('records no second fee when the same USDC consequences are applied again', async () => {
    const result = await withBooks(async (books) => {
      const consequences = marketBuy({ sequence: 1, fills: [fill(1, 'USDC')] });
      await apply(books, consequences);
      const replay = await apply(books, consequences);
      return { replay, counts: await tableCounts(books) };
    });

    expect(result.replay.fills).toEqual([
      {
        kind: 'duplicate',
        providerFillRef: 'coinbase-entry-1',
        fillId: fillIdentifier(1),
        feeId: feeIdentifier(1),
      },
    ]);
    expect(result.counts).toMatchObject({
      stendar_books_fills: 1,
      stendar_books_fees: 1,
      stendar_books_contradictions: 0,
    });
  });

  it('records a replayed fill whose fee asset differs as a contradiction on the filled order and keeps the first fee', async () => {
    const result = await withBooks(async (books) => {
      await apply(books, marketBuy({ sequence: 1, fills: [fill(1, 'USDC')] }));
      const conflicting = await apply(
        books,
        marketBuy({
          sequence: 2,
          fills: [{ ...fill(9, 'USD'), providerFillRef: 'coinbase-entry-1' }],
        }),
      );
      return {
        conflicting,
        fees: await rows(books, 'SELECT fee_id, asset, amount FROM stendar_books_fees'),
        contradictions: await rows(
          books,
          'SELECT contradiction_id, subject_kind, subject_id FROM stendar_books_contradictions',
        ),
      };
    });

    expect(result.fees).toEqual([{ fee_id: feeIdentifier(1), asset: 'USDC', amount: '0.024' }]);
    expect(result.contradictions).toHaveLength(1);
    const [recorded] = result.contradictions;
    expect(recorded).toMatchObject({ subject_kind: 'order', subject_id: orderIdentifier });
    expect(result.conflicting.fills).toEqual([
      {
        kind: 'contradiction',
        providerFillRef: 'coinbase-entry-1',
        contradictionId: recorded?.contradiction_id,
      },
    ]);
  });

  it('rejects a fee asset outside the books asset-name pattern before writing any row', async () => {
    const result = await withBooks(async (books) => {
      const failures = [];
      for (const asset of ['usdc', 'U', 'USD-C', '1USDC', 'ABCDEFGHIJKLMNOPQ', '']) {
        failures.push(
          await failureOf(apply(books, marketBuy({ sequence: 1, fills: [fill(1, asset)] }))),
        );
      }
      return { failures, counts: await tableCounts(books) };
    });

    for (const failure of result.failures) {
      expect(failure).toBeInstanceOf(BooksConsequencesInputError);
      expect(failure).toMatchObject({ reason: 'invalid_consequences' });
    }
    expect(Object.values(result.counts)).toEqual([0, 0, 0, 0, 0]);
  });

  it('lets the fees table hold any books asset name and refuses a stored asset outside the pattern', async () => {
    const result = await withBooks(async (books) => {
      await apply(books, marketBuy({ sequence: 1, fills: [fill(1, 'USDC')] }));
      const update = (asset: string) =>
        Effect.runPromise(
          Effect.result(
            books.resource.write((context) =>
              Effect.sync(() =>
                books.access.execute(context, 'UPDATE stendar_books_fees SET asset = ?', [asset]),
              ),
            ),
          ),
        );
      const widened = await update('EURC');
      const refused = await update('usdc');
      return {
        widened,
        refused,
        fees: await rows(books, 'SELECT asset FROM stendar_books_fees'),
      };
    });

    expect(result.widened._tag).toBe('Success');
    expect(result.refused._tag).toBe('Failure');
    if (result.refused._tag === 'Failure') {
      expect(failureText(result.refused.failure)).toContain('CHECK constraint failed');
    }
    expect(result.fees).toEqual([{ asset: 'EURC' }]);
  });
});
