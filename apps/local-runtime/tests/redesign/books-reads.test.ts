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
import { matching } from '../../../../tests/matchers.js';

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

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-1',
  authenticatedAt: '2026-10-07T12:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: ['books:read'],
});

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

const listed = (result: InvocationDispatchResult) => ListedSchema.parse(outputOf(result));

const ids = (result: InvocationDispatchResult) => listed(result).items.map((item) => item.id);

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

const actionLinkedLists = [
  'books.orders.list',
  'books.fills.list',
  'books.acquisitions.list',
  'books.fees.list',
] as const;

describe('books scoped read operations over SQLite', () => {
  it('limit an agent to orders, fills, and fees linked to its own actions', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      expect(ids(await books.list(agentA, 'books.orders.list'))).toEqual([orderA]);
      expect(ids(await books.list(agentB, 'books.orders.list'))).toEqual([orderB]);
      expect(ids(await books.list(agentA, 'books.fills.list'))).toEqual([fillId(1), fillId(2)]);
      expect(ids(await books.list(agentB, 'books.fills.list'))).toEqual([fillId(3)]);
      expect(ids(await books.list(agentA, 'books.fees.list'))).toEqual([feeId(1), feeId(2)]);
      expect(ids(await books.list(agentB, 'books.fees.list'))).toEqual([feeId(3)]);
    });
  });

  it('limit an agent to acquisitions linked to its own actions', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      const own = listed(await books.list(agentA, 'books.acquisitions.list')).items;
      const other = listed(await books.list(agentB, 'books.acquisitions.list')).items;
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({ orderId: orderA, actionId: actionA, quantity: '10' });
      expect(other).toHaveLength(1);
      expect(other[0]).toMatchObject({ orderId: orderB, actionId: actionB, quantity: '5' });
    });
  });

  it('return an empty observation list to a non-human caller', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      expect(listed(await books.list(agentA, 'books.observations.list'))).toEqual({
        kind: 'listed',
        items: [],
        nextCursor: null,
      });
    });
  });

  it('let a human session read every agent fact and the observations', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      expect(ids(await books.list(humanPrincipal, 'books.orders.list'))).toEqual([orderA, orderB]);
      expect(ids(await books.list(humanPrincipal, 'books.fills.list'))).toEqual([
        fillId(1),
        fillId(2),
        fillId(3),
      ]);
      expect(ids(await books.list(humanPrincipal, 'books.fees.list'))).toEqual([
        feeId(1),
        feeId(2),
        feeId(3),
      ]);
      expect(
        listed(await books.list(humanPrincipal, 'books.acquisitions.list')).items,
      ).toHaveLength(2);
      const observations = listed(await books.list(humanPrincipal, 'books.observations.list'));
      expect(observations.items.map((item) => item.kind).sort()).toEqual(['cash', 'holding']);
      expect(observations.items).toEqual(
        matching.arrayContaining([
          matching.objectContaining({ kind: 'cash', asset: 'USD', amount: '989.95' }),
          matching.objectContaining({ kind: 'holding', instrumentId: 'VTK-USD', quantity: '15' }),
        ]),
      );
    });
  });

  it('report execution posture, provenance, and recorded time on every listed fact', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      const [first] = listed(await books.list(humanPrincipal, 'books.fills.list')).items;
      expect(first).toEqual({
        id: fillId(1),
        orderId: orderA,
        actionId: actionA,
        quantity: '4',
        price: '1',
        executionPosture: 'verification_fixture',
        provenance: { bindingId, sourceSequence: 1, observedAt: '2026-10-07T12:00:01.000Z' },
        recordedAt,
      });
    });
  });

  it('disclose no provider reference or another principal identifier in any listed item', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      for (const operationId of [...actionLinkedLists, 'books.observations.list']) {
        const ownA = JSON.stringify(outputOf(await books.list(agentA, operationId)));
        const ownB = JSON.stringify(outputOf(await books.list(agentB, operationId)));
        const human = JSON.stringify(outputOf(await books.list(humanPrincipal, operationId)));
        for (const disclosed of [ownA, ownB, human]) {
          expect(disclosed, operationId).not.toContain(providerSentinel);
          expect(disclosed, operationId).not.toContain('agent-a');
          expect(disclosed, operationId).not.toContain('agent-b');
        }
        expect(ownA, operationId).not.toContain(actionB);
        expect(ownB, operationId).not.toContain(actionA);
      }
    });
  });

  it('page by recorded time then identifier and continue by cursor without gaps or repeats', async () => {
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
      const first = listed(await books.list(agentA, 'books.fills.list', { limit: 2 }));
      expect(first.items.map((item) => item.id)).toEqual([fillId(3), fillId(2)]);
      expect(first.nextCursor).not.toBeNull();
      const second = listed(
        await books.list(agentA, 'books.fills.list', { limit: 2, cursor: first.nextCursor }),
      );
      expect(second.items.map((item) => item.id)).toEqual([fillId(4), fillId(1)]);
      expect(second.nextCursor).toBeNull();
    });
  });

  it('return fifty items per page when no limit is given', async () => {
    await withBooks(async (books) => {
      const fills = Array.from({ length: 51 }, (_, index) => fill(index + 1, '1'));
      await apply(books, [
        exchange({
          actionId: actionA,
          orderId: orderA,
          principalId: 'agent-a',
          quantity: '100',
          sequence: 1,
          status: 'working',
          fills,
        }),
      ]);
      const first = listed(await books.list(humanPrincipal, 'books.fills.list'));
      expect(first.items).toHaveLength(50);
      expect(first.nextCursor).not.toBeNull();
      const second = listed(
        await books.list(humanPrincipal, 'books.fills.list', { cursor: first.nextCursor }),
      );
      expect(second.items.map((item) => item.id)).toEqual([fillId(51)]);
      expect(second.nextCursor).toBeNull();
    });
  });

  it('reject a limit outside one to one hundred as invalid input', async () => {
    await withBooks(async (books) => {
      for (const limit of [0, 101, 1.5]) {
        expect(await books.list(humanPrincipal, 'books.orders.list', { limit })).toMatchObject({
          kind: 'invocation-rejected',
          code: 'INPUT_INVALID',
        });
      }
    });
  });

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

  it('accept a cursor only from the principal and list that issued it', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      const page = listed(await books.list(agentA, 'books.fills.list', { limit: 1 }));
      const cursor = page.nextCursor;
      if (cursor === null) throw new Error('expected a continuation cursor');
      expect(
        listed(await books.list(agentA, 'books.fills.list', { limit: 1, cursor })).items.map(
          (item) => item.id,
        ),
      ).toEqual([fillId(2)]);
      const invalid = { kind: 'invalid-request' };
      expect(outputOf(await books.list(agentB, 'books.fills.list', { cursor }))).toEqual(invalid);
      expect(outputOf(await books.list(humanPrincipal, 'books.fills.list', { cursor }))).toEqual(
        invalid,
      );
      expect(outputOf(await books.list(agentA, 'books.fees.list', { cursor }))).toEqual(invalid);
      const tampered = `${cursor.slice(0, 4)}${cursor[4] === 'A' ? 'B' : 'A'}${cursor.slice(5)}`;
      expect(outputOf(await books.list(agentA, 'books.fills.list', { cursor: tampered }))).toEqual(
        invalid,
      );
    });
  });

  it('disclose every continuation cursor, never mistaking its random seal for a recovery code', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      const cursors = new Set<string>();
      for (let listing = 0; listing < 6_000; listing += 1) {
        books.clock.now += 1;
        const cursor = listed(
          await books.list(agentA, 'books.fills.list', { limit: 1 }),
        ).nextCursor;
        if (cursor === null) throw new Error('expected a continuation cursor');
        cursors.add(cursor);
      }
      expect(cursors.size).toBe(6_000);
    });
  }, 120_000);

  it('expire a cursor ten minutes after it was issued', async () => {
    await withBooks(async (books) => {
      await seedTwoAgents(books);
      const cursor = listed(
        await books.list(humanPrincipal, 'books.fills.list', { limit: 1 }),
      ).nextCursor;
      if (cursor === null) throw new Error('expected a continuation cursor');
      books.clock.now = start + 599_999;
      expect(
        listed(await books.list(humanPrincipal, 'books.fills.list', { limit: 1, cursor })).items,
      ).toHaveLength(1);
      books.clock.now = start + 600_000;
      expect(outputOf(await books.list(humanPrincipal, 'books.fills.list', { cursor }))).toEqual({
        kind: 'invalid-request',
      });
    });
  });

  it('trim a page that exceeds the output bound and continue from the last listed item', async () => {
    await withBooks(async (books) => {
      const longToken = (prefix: string) => `${prefix}${'x'.repeat(128 - prefix.length)}`;
      const expected = Array.from({ length: 100 }, (_, index) => `ord_${hex(index + 1)}`);
      await apply(
        books,
        expected.map((orderId, index) =>
          exchange({
            actionId: `act_${hex(index + 1)}`,
            orderId,
            principalId: 'agent-a',
            quantity: '123456789012345678.123456789012345678',
            sequence: 1,
            status: 'working',
            fills: [],
            accountId: longToken('account-'),
            bindingId: longToken('binding-'),
          }),
        ),
      );
      const seen: string[] = [];
      let cursor: string | null | undefined;
      let pages = 0;
      do {
        const result = await books.list(humanPrincipal, 'books.orders.list', {
          limit: 100,
          ...(cursor === undefined || cursor === null ? {} : { cursor }),
        });
        const page = listed(result);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(65_536);
        seen.push(...page.items.map((item) => item.id));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 10);
      expect(pages).toBeGreaterThan(1);
      expect(seen).toEqual(expected);
    });
  });
});
