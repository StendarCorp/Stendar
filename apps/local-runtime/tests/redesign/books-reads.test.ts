import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BOOKS_PERSISTENCE_DEFINITIONS,
  applyExchangeConsequences,
  createBooksReader,
  publishObservations,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import { createBooksOperations } from '@stendar/control/books/operations';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
  type OperationDispatcher,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type InvocationDispatchResult,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import {
  alteredInTransit,
  outputsOfEveryPage,
  withQueryRoute,
} from './client-protocol-query-route.js';

const directories: string[] = [];
const bindingId = 'verification-venue';
const posture = 'verification_fixture';
const recordedAt = '2026-10-07T12:01:00.000Z';
const start = Date.parse('2026-10-07T12:30:00.000Z');
const providerSentinel = 'SENTINEL-provider-ref';

const hex = (value: number) => value.toString(16).padStart(32, '0');
const actionA = `act_${'a'.repeat(32)}`;
const actionB = `act_${'b'.repeat(32)}`;
const orderA = `ord_${'a'.repeat(32)}`;
const orderB = `ord_${'b'.repeat(32)}`;
const fillId = (value: number) => `fil_${hex(value)}`;
const feeId = (value: number) => `fee_${hex(value)}`;

const agentPrincipal = (principalId: string) =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind: 'agent',
    credentialId: `credential-${principalId}`,
    expiresAt: '2026-11-07T12:00:00.000Z',
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: ['books:read'],
  });

const agentA = agentPrincipal('agent-a');
const agentB = agentPrincipal('agent-b');

const accessFor = (resource: SqliteProductDatabaseResource): BooksPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

interface Books {
  readonly resource: SqliteProductDatabaseResource;
  readonly access: BooksPersistenceAccess;
  readonly clock: { now: number };
  readonly dispatcher: OperationDispatcher;
  readonly list: (
    principal: VerifiedPrincipalContext,
    operationId: string,
    input?: Readonly<Record<string, unknown>>,
  ) => Promise<InvocationDispatchResult>;
}

const withBooks = async <A>(operation: (books: Books) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-reads-'));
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
        const clock = { now: start };
        const operations = createBooksOperations({
          reads: createBooksReader({ resource, access }),
          now: () => clock.now,
        });
        const registry = makeOperationRegistry(operations as readonly OperationDefinition[], {
          mintCatalogRevision: () => 'catalog_books_reads',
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
        let traceNumber = 0;
        const list: Books['list'] = (principal, operationId, input = {}) => {
          const published = registry.describe(OperationIdSchema.parse(operationId));
          if (published === undefined) throw new Error(`missing operation ${operationId}`);
          traceNumber += 1;
          return Effect.runPromise(
            dispatcher.dispatch({
              principal,
              operation: OperationReferenceSchema.parse({
                revision: 'operation-reference.v1',
                kind: 'operation-reference',
                operationId: published.operationId,
                contractVersion: published.contractVersion,
                inputDigest: published.inputDigest,
                outputDigest: published.outputDigest,
                contractDigest: published.contractDigest,
              }),
              input,
              trace: TraceCorrelationSchema.parse({
                revision: 'trace-correlation.v1',
                kind: 'trace-correlation',
                traceId: `trace-books-${traceNumber}`,
                requestId: `request-books-${traceNumber}`,
              }),
            }),
          );
        };
        return yield* Effect.promise(() =>
          operation({ resource, access, clock, dispatcher, list }),
        );
      }),
    ),
  );
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const ListedSchema = z
  .object({
    kind: z.literal('listed'),
    items: z.array(z.looseObject({ id: z.string() })),
    nextCursor: z.string().nullable(),
  })
  .strict();

const outputOf = (result: InvocationDispatchResult): unknown => {
  if (result.kind !== 'normalized-result') throw new Error(JSON.stringify(result));
  return result.output;
};

const fill = (index: number, quantity: string, providerFillRef = `venue-fill-${index}`) => ({
  id: fillId(index),
  providerFillRef,
  quantity,
  price: '1',
  fee: { id: feeId(index), amount: '0.01', asset: 'USD' },
});

const exchange = (input: {
  readonly actionId: string;
  readonly orderId: string;
  readonly principalId: string;
  readonly quantity: string;
  readonly sequence: number;
  readonly status: 'working' | 'filled';
  readonly fills: readonly ReturnType<typeof fill>[];
  readonly accountId?: string;
  readonly bindingId?: string;
}) => ({
  executionPosture: posture,
  provenance: {
    bindingId: input.bindingId ?? bindingId,
    sourceSequence: input.sequence,
    observedAt: `2026-10-07T12:00:0${input.sequence}.000Z`,
  },
  actionId: input.actionId,
  proposingPrincipalKind: 'agent',
  proposingPrincipalId: input.principalId,
  order: {
    id: input.orderId,
    accountId: input.accountId ?? 'venue-account-1',
    instrumentId: 'VTK-USD',
    side: 'buy',
    orderType: 'limit',
    quantity: input.quantity,
    limitPrice: '1',
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
    status: input.status,
    cancellationPending: false,
  },
  fills: input.fills,
  ...(input.status === 'working' ? {} : { terminalSummary: { status: input.status } }),
});

const apply = (books: Books, consequences: readonly unknown[], at = recordedAt) =>
  Effect.runPromise(
    books.resource.write((context) =>
      Effect.sync(() => {
        for (const entry of consequences) {
          applyExchangeConsequences(context, {
            access: books.access,
            consequences: entry,
            recordedAt: at,
          });
        }
      }),
    ),
  );

const seedTwoAgents = async (books: Books) => {
  await apply(books, [
    exchange({
      actionId: actionA,
      orderId: orderA,
      principalId: 'agent-a',
      quantity: '10',
      sequence: 1,
      status: 'filled',
      fills: [fill(1, '4', `${providerSentinel}-1`), fill(2, '6', `${providerSentinel}-2`)],
    }),
    exchange({
      actionId: actionB,
      orderId: orderB,
      principalId: 'agent-b',
      quantity: '5',
      sequence: 2,
      status: 'filled',
      fills: [fill(3, '5', `${providerSentinel}-3`)],
    }),
  ]);
  await Effect.runPromise(
    books.resource.write((context) =>
      Effect.sync(() =>
        publishObservations(context, {
          access: books.access,
          recordedAt: '2026-10-07T12:02:00.000Z',
          batch: {
            accounts: [],
            instruments: [],
            cash: [
              {
                accountId: 'venue-account-1',
                asset: 'USD',
                amount: '989.95',
                executionPosture: posture,
                provenance: {
                  bindingId,
                  sourceSequence: 3,
                  observedAt: '2026-10-07T12:00:03.000Z',
                },
              },
            ],
            holdings: [
              {
                accountId: 'venue-account-1',
                instrumentId: 'VTK-USD',
                quantity: '15',
                executionPosture: posture,
                provenance: {
                  bindingId,
                  sourceSequence: 3,
                  observedAt: '2026-10-07T12:00:03.000Z',
                },
              },
            ],
          },
        }),
      ),
    ),
  );
};

describe('books scoped read operations over SQLite', () => {
  it('page books.fills.list with limit 1 through the client protocol query route, returning each issued cursor in the query cursor field, without gaps or repeats', async () => {
    await withBooks(async (books) => {
      const order = (sequence: number, fills: readonly ReturnType<typeof fill>[]) =>
        exchange({
          actionId: actionA,
          orderId: orderA,
          principalId: 'agent-a',
          quantity: '10',
          sequence,
          status: 'working',
          fills,
        });
      await apply(books, [order(1, [fill(1, '1')])], '2026-10-07T12:03:00.000Z');
      await apply(books, [order(2, [fill(4, '1'), fill(2, '1')])], '2026-10-07T12:02:00.000Z');
      await apply(books, [order(3, [fill(3, '1')])], '2026-10-07T12:01:00.000Z');
      const recordedOrder = [fillId(3), fillId(2), fillId(4), fillId(1)];
      const outputs = await withQueryRoute(
        { dispatcher: books.dispatcher, credentials: new Map([['agent-a-token', agentA]]) },
        (query) =>
          outputsOfEveryPage(
            query,
            { secret: 'agent-a-token', operationId: 'books.fills.list', arguments: { limit: 1 } },
            recordedOrder.length + 1,
          ),
      );
      expect(
        outputs.flatMap((output) => ListedSchema.parse(output).items.map((item) => item.id)),
      ).toEqual(recordedOrder);
    });
  });

  it('answer books.fills.list through the client protocol query route with invalid-request for a cursor field presented by another agent or altered in transit', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      const credentials = new Map([
        ['agent-a-token', agentA],
        ['agent-b-token', agentB],
      ]);
      const answers = await withQueryRoute(
        { dispatcher: books.dispatcher, credentials },
        async (query) => {
          const page = (secret: string, cursor?: string) =>
            query({
              secret,
              operationId: 'books.fills.list',
              arguments: { limit: 1 },
              ...(cursor === undefined ? {} : { cursor }),
            });
          const issued = ListedSchema.extend({ nextCursor: z.string() }).parse(
            outputOf(await page('agent-a-token')),
          ).nextCursor;
          return [
            outputOf(await page('agent-b-token', issued)),
            outputOf(await page('agent-a-token', alteredInTransit(issued))),
          ];
        },
      );
      expect(answers).toEqual([{ kind: 'invalid-request' }, { kind: 'invalid-request' }]);
    });
  });

  it('admit a 2,048-character cursor, the longest the query cursor field accepts, through the client protocol query route request limit to the books.fills.list contract and its 1,024-character cursor bound', async () => {
    await withBooks(async (books) => {
      const [longest, withinBound] = await withQueryRoute(
        { dispatcher: books.dispatcher, credentials: new Map([['agent-a-token', agentA]]) },
        async (query) => {
          const page = (cursor: string) =>
            query({
              secret: 'agent-a-token',
              operationId: 'books.fills.list',
              arguments: { limit: 1 },
              cursor,
            });
          return [await page('c'.repeat(2_048)), await page('c'.repeat(1_024))];
        },
      );
      expect(longest).toMatchObject({
        kind: 'invocation-rejected',
        code: 'INPUT_INVALID',
        fieldIssues: [{ code: 'INPUT_INVALID', path: ['arguments'] }],
      });
      expect(withinBound).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'invalid-request' },
      });
    });
  });
});
