import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BooksReadInputError, BooksStoredFactError } from '@stendar/control/books';
import {
  BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  BOOKS_PERSISTENCE_DEFINITIONS,
  createBooksBalanceReader,
  publishObservations,
  type BooksBalanceReader,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import { createBooksBalanceOperations } from '@stendar/control/books/operations';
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
import { matching } from '../../../../tests/matchers.js';

const directories: string[] = [];
const operationId = 'books.balances.list';
const bindingA = 'con_0123456789abcdef0123456789abcdef';
const bindingB = 'con_fedcba9876543210fedcba9876543210';
const accountA = 'coinbase:fixture:4f9d2c1e-8b7a-4c3d-9e2f-1a0b3c4d5e6f';
const accountB = 'coinbase:fixture:7a1e3b5c-2d4f-4e6a-8b9c-0d1e2f3a4b5c';
const posture = 'verification_fixture';
const firstObservedAt = '2026-10-24T09:00:00.000Z';
const firstRecordedAt = '2026-10-24T09:00:01.000Z';
const secondObservedAt = '2026-10-24T10:00:00.000Z';
const secondRecordedAt = '2026-10-24T10:00:01.000Z';
const start = Date.parse('2026-10-24T10:30:00.000Z');

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-1',
  authenticatedAt: '2026-10-24T08:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const otherHuman = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-2',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-2',
  authenticatedAt: '2026-10-24T08:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const agentPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-a',
  principalKind: 'agent',
  credentialId: 'credential-agent-a',
  expiresAt: '2026-11-24T12:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['books:read'],
});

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
    input?: Readonly<Record<string, unknown>>,
  ) => Promise<InvocationDispatchResult>;
}

const withBooks = async <A>(operation: (books: Books) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-balance-reads-'));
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
            for (const definition of [
              ...BOOKS_PERSISTENCE_DEFINITIONS,
              ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
          }),
        );
        const access = accessFor(resource);
        const clock = { now: start };
        const operations = createBooksBalanceOperations({
          reads: createBooksBalanceReader({ resource, access }),
          now: () => clock.now,
        });
        const registry = makeOperationRegistry(operations as readonly OperationDefinition[], {
          mintCatalogRevision: () => 'catalog_books_balance_reads',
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
        const published = registry.describe(OperationIdSchema.parse(operationId));
        if (published === undefined) throw new Error(`missing operation ${operationId}`);
        let traceNumber = 0;
        const list: Books['list'] = (principal, input = {}) => {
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
                traceId: `trace-balances-${traceNumber}`,
                requestId: `request-balances-${traceNumber}`,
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
    items: z.array(
      z.looseObject({
        observationId: z.string(),
        accountId: z.string(),
        asset: z.string(),
        provenance: z.looseObject({ bindingId: z.string() }),
      }),
    ),
    nextCursor: z.string().nullable(),
  })
  .strict();

const outputOf = (result: InvocationDispatchResult): unknown => {
  if (result.kind !== 'normalized-result') throw new Error(JSON.stringify(result));
  return result.output;
};

const listed = (result: InvocationDispatchResult) => ListedSchema.parse(outputOf(result));

const identities = (page: z.infer<typeof ListedSchema>) =>
  page.items.map((item) => [item.provenance.bindingId, item.accountId, item.asset]);

const balance = (input: {
  readonly asset: string;
  readonly available: string;
  readonly held: string;
  readonly observedAt?: string;
  readonly bindingId?: string;
  readonly accountId?: string;
  readonly sourceSequence?: number | null;
}) => ({
  accountId: input.accountId ?? accountA,
  asset: input.asset,
  available: input.available,
  held: input.held,
  executionPosture: posture,
  provenance: {
    bindingId: input.bindingId ?? bindingA,
    sourceSequence: input.sourceSequence ?? null,
    observedAt: input.observedAt ?? firstObservedAt,
  },
});

const marker = (observedAt: string, bindingId = bindingA, accountId = accountA) => ({
  accountId,
  executionPosture: posture,
  provenance: { bindingId, sourceSequence: null, observedAt },
});

const publish = (
  books: Books,
  batch: {
    readonly balances: readonly unknown[];
    readonly completeBalanceSnapshots?: readonly unknown[];
  },
  recordedAt: string,
) =>
  Effect.runPromise(
    books.resource.write((context) =>
      Effect.sync(() =>
        publishObservations(context, {
          access: books.access,
          recordedAt,
          batch: { accounts: [], instruments: [], cash: [], holdings: [], ...batch },
        }),
      ),
    ),
  );

const observationIdPattern = /^obs_[0-9a-f]{32}$/u;

const publishFourIdentities = (books: Books) =>
  publish(
    books,
    {
      balances: [
        balance({ asset: 'BTC', available: '1', held: '0' }),
        balance({ asset: 'USDC', available: '2', held: '0' }),
        balance({ asset: 'BTC', available: '3', held: '0', accountId: accountB }),
        balance({ asset: 'BTC', available: '4', held: '0', bindingId: bindingB }),
      ],
    },
    firstRecordedAt,
  );

const failureOf = (books: Books, request: Parameters<BooksBalanceReader['listBalances']>[0]) =>
  Effect.runPromise(
    Effect.flip(
      createBooksBalanceReader({ resource: books.resource, access: books.access }).listBalances(
        request,
      ),
    ),
  );

const cursorOf = (result: InvocationDispatchResult): string => {
  const cursor = listed(result).nextCursor;
  if (cursor === null) throw new Error('expected a continuation cursor');
  return cursor;
};

describe('books.balances.list over SQLite through the dispatcher', () => {
  it('answers an agent with OPERATION_UNKNOWN and leaves the operation out of agent discovery while the human sees it', async () => {
    await withBooks(async (books) => {
      expect(books.dispatcher.describe(operationId, humanPrincipal)).toBeDefined();
      expect(books.dispatcher.describe(operationId, agentPrincipal)).toBeUndefined();
      expect(await books.list(agentPrincipal)).toMatchObject({
        kind: 'invocation-rejected',
        code: 'OPERATION_UNKNOWN',
      });
    });
  });

  it('lists one item per asset with the later snapshot values, including a zero balance for an asset the later complete snapshot omits', async () => {
    await withBooks(async (books) => {
      await publish(
        books,
        {
          balances: [
            balance({ asset: 'BTC', available: '1.5', held: '0.25' }),
            balance({ asset: 'ETH', available: '2', held: '0' }),
            balance({ asset: 'USDC', available: '100', held: '0' }),
          ],
          completeBalanceSnapshots: [marker(firstObservedAt)],
        },
        firstRecordedAt,
      );
      await publish(
        books,
        {
          balances: [
            balance({ asset: 'BTC', available: '1.75', held: '0', observedAt: secondObservedAt }),
            balance({ asset: 'USDC', available: '90', held: '10', observedAt: secondObservedAt }),
          ],
          completeBalanceSnapshots: [marker(secondObservedAt)],
        },
        secondRecordedAt,
      );
      const page = listed(await books.list(humanPrincipal));
      expect(page.nextCursor).toBeNull();
      expect(page.items.map(({ asset, available, held }) => ({ asset, available, held }))).toEqual([
        { asset: 'BTC', available: '1.75', held: '0' },
        { asset: 'ETH', available: '0', held: '0' },
        { asset: 'USDC', available: '90', held: '10' },
      ]);
    });
  });

  it('reports posture, provenance, and recorded time on each item and orders items by binding, then account, then asset', async () => {
    await withBooks(async (books) => {
      await publish(
        books,
        {
          balances: [
            balance({ asset: 'BTC', available: '3', held: '0', bindingId: bindingB }),
            balance({ asset: 'USDC', available: '5', held: '1', sourceSequence: 7 }),
            balance({ asset: 'BTC', available: '4', held: '0', accountId: accountB }),
            balance({ asset: 'BTC', available: '6', held: '0.5' }),
          ],
        },
        firstRecordedAt,
      );
      const page = listed(await books.list(humanPrincipal));
      expect(identities(page)).toEqual([
        [bindingA, accountA, 'BTC'],
        [bindingA, accountA, 'USDC'],
        [bindingA, accountB, 'BTC'],
        [bindingB, accountA, 'BTC'],
      ]);
      expect(page.items[1]).toEqual({
        kind: 'balance',
        observationId: matching.stringMatching(observationIdPattern),
        accountId: accountA,
        asset: 'USDC',
        available: '5',
        held: '1',
        executionPosture: posture,
        provenance: { bindingId: bindingA, sourceSequence: 7, observedAt: firstObservedAt },
        recordedAt: firstRecordedAt,
        contradictionIds: [],
      });
    });
  });

  it("lists every balance contradiction recorded on any observation of an item's binding, account, and asset, in the order recorded", async () => {
    await withBooks(async (books) => {
      const first = await publish(
        books,
        {
          balances: [
            balance({ asset: 'BTC', available: '1', held: '0' }),
            balance({ asset: 'ETH', available: '4', held: '0' }),
          ],
        },
        firstRecordedAt,
      );
      const sameTime = await publish(
        books,
        {
          balances: [
            balance({ asset: 'BTC', available: '2', held: '0' }),
            balance({ asset: 'ETH', available: '5', held: '0' }),
          ],
        },
        '2026-10-24T09:00:02.000Z',
      );
      await publish(
        books,
        {
          balances: [
            balance({ asset: 'BTC', available: '3', held: '0', observedAt: secondObservedAt }),
          ],
        },
        secondRecordedAt,
      );
      const laterContradiction = await publish(
        books,
        {
          balances: [
            balance({ asset: 'BTC', available: '9', held: '0', observedAt: secondObservedAt }),
          ],
        },
        '2026-10-24T10:00:02.000Z',
      );
      expect(first.contradictionIds).toEqual([]);
      const [bitcoinFirst, ether] = sameTime.contradictionIds;
      const [bitcoinLater] = laterContradiction.contradictionIds;
      const page = listed(await books.list(humanPrincipal));
      expect(
        page.items.map(({ asset, available, contradictionIds }) => ({
          asset,
          available,
          contradictionIds,
        })),
      ).toEqual([
        { asset: 'BTC', available: '3', contradictionIds: [bitcoinFirst, bitcoinLater] },
        { asset: 'ETH', available: '4', contradictionIds: [ether] },
      ]);
    });
  });

  it("lists only the given binding's items when the input names a binding ID", async () => {
    await withBooks(async (books) => {
      await publish(
        books,
        {
          balances: [
            balance({ asset: 'BTC', available: '1', held: '0' }),
            balance({ asset: 'USDC', available: '2', held: '0' }),
            balance({ asset: 'BTC', available: '3', held: '0', bindingId: bindingB }),
            balance({
              asset: 'ETH',
              available: '4',
              held: '0',
              bindingId: bindingB,
              accountId: accountB,
            }),
          ],
        },
        firstRecordedAt,
      );
      expect(identities(listed(await books.list(humanPrincipal, { bindingId: bindingB })))).toEqual(
        [
          [bindingB, accountA, 'BTC'],
          [bindingB, accountB, 'ETH'],
        ],
      );
      expect(
        identities(listed(await books.list(humanPrincipal, { bindingId: 'con_unknown' }))),
      ).toEqual([]);
    });
  });

  it('returns every item exactly once when paging with a limit of one', async () => {
    await withBooks(async (books) => {
      await publishFourIdentities(books);
      const seen: string[][] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page = listed(
          await books.list(humanPrincipal, { limit: 1, ...(cursor === null ? {} : { cursor }) }),
        );
        expect(page.items).toHaveLength(1);
        seen.push(...identities(page));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 10);
      expect(seen).toEqual([
        [bindingA, accountA, 'BTC'],
        [bindingA, accountA, 'USDC'],
        [bindingA, accountB, 'BTC'],
        [bindingB, accountA, 'BTC'],
      ]);
    });
  });

  it('refuses a cursor with invalid-request when another human session presents it', async () => {
    await withBooks(async (books) => {
      await publishFourIdentities(books);
      const cursor = cursorOf(await books.list(humanPrincipal, { limit: 1 }));
      expect(outputOf(await books.list(otherHuman, { limit: 1, cursor }))).toEqual({
        kind: 'invalid-request',
      });
      expect(identities(listed(await books.list(humanPrincipal, { limit: 1, cursor })))).toEqual([
        [bindingA, accountA, 'USDC'],
      ]);
    });
  });

  it('refuses a cursor with invalid-request once ten minutes have passed since it was issued', async () => {
    await withBooks(async (books) => {
      await publishFourIdentities(books);
      const cursor = cursorOf(await books.list(humanPrincipal, { limit: 1 }));
      books.clock.now = start + 599_999;
      expect(listed(await books.list(humanPrincipal, { limit: 1, cursor })).items).toHaveLength(1);
      books.clock.now = start + 600_000;
      expect(outputOf(await books.list(humanPrincipal, { limit: 1, cursor }))).toEqual({
        kind: 'invalid-request',
      });
    });
  });

  it('trims a page that exceeds the output bound and continues from the last listed item, with or without a binding filter', async () => {
    await withBooks(async (books) => {
      const longToken = (prefix: string) => `${prefix}${'x'.repeat(128 - prefix.length)}`;
      const longBinding = longToken('binding-');
      const longAccount = longToken('account-');
      const assets = Array.from(
        { length: 100 },
        (_, index) => `AST${String(index).padStart(3, '0')}`,
      );
      await publish(
        books,
        {
          balances: assets.map((asset) =>
            balance({
              asset,
              available: '123456789012345678.123456789012345678',
              held: '123456789012345678.123456789012345678',
              bindingId: longBinding,
              accountId: longAccount,
            }),
          ),
        },
        firstRecordedAt,
      );
      for (const filter of [{}, { bindingId: longBinding }]) {
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page = listed(
            await books.list(humanPrincipal, {
              limit: 100,
              ...filter,
              ...(cursor === null ? {} : { cursor }),
            }),
          );
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(65_536);
          seen.push(...page.items.map((item) => item.asset));
          cursor = page.nextCursor;
          pages += 1;
        } while (cursor !== null && pages < 10);
        expect(pages).toBeGreaterThan(1);
        expect(seen).toEqual(assets);
      }
    });
  });

  it('refuses with invalid-request a cursor presented under a different binding filter than the one it was issued under', async () => {
    await withBooks(async (books) => {
      await publishFourIdentities(books);
      const invalid = { kind: 'invalid-request' };
      const filtered = cursorOf(
        await books.list(humanPrincipal, { limit: 1, bindingId: bindingA }),
      );
      const unfiltered = cursorOf(await books.list(humanPrincipal, { limit: 1 }));
      expect(
        outputOf(
          await books.list(humanPrincipal, { limit: 1, bindingId: bindingB, cursor: filtered }),
        ),
      ).toEqual(invalid);
      expect(outputOf(await books.list(humanPrincipal, { limit: 1, cursor: filtered }))).toEqual(
        invalid,
      );
      expect(
        outputOf(
          await books.list(humanPrincipal, { limit: 1, bindingId: bindingA, cursor: unfiltered }),
        ),
      ).toEqual(invalid);
      expect(
        identities(
          listed(
            await books.list(humanPrincipal, { limit: 1, bindingId: bindingA, cursor: filtered }),
          ),
        ),
      ).toEqual([[bindingA, accountA, 'USDC']]);
    });
  });

  it('rejects a limit outside one to one hundred or a malformed position at the reader with BooksReadInputError', async () => {
    await withBooks(async (books) => {
      await publishFourIdentities(books);
      for (const limit of [0, 101, 1.5]) {
        expect(await failureOf(books, { bindingId: null, cursor: null, limit })).toEqual(
          new BooksReadInputError({ field: 'limit' }),
        );
      }
      expect(
        await failureOf(books, {
          bindingId: null,
          cursor: { bindingId: bindingA, accountId: '', asset: 'BTC' },
          limit: 1,
        }),
      ).toEqual(new BooksReadInputError({ field: 'cursor' }));
    });
  });

  it('reports a stored balance row that fails the balance contract as a stored balance fact error instead of listing it', async () => {
    await withBooks(async (books) => {
      await Effect.runPromise(
        books.resource.write((context) =>
          Effect.sync(() =>
            books.resource
              .writeTransaction(context)
              .execute(
                "INSERT INTO stendar_books_balance_observations (observation_id, account_id, asset, available, held, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at) VALUES ('obs_00000000000000000000000000000001', 'coinbase:fixture:4f9d2c1e-8b7a-4c3d-9e2f-1a0b3c4d5e6f', 'BTC', '1', '0', 'verification_fixture', 'con_0123456789abcdef0123456789abcdef', NULL, 'not a timestamp', '2026-10-24T09:00:01.000Z')",
              ),
          ),
        ),
      );
      const failure = await failureOf(books, { bindingId: null, cursor: null, limit: 50 });
      expect(failure).toBeInstanceOf(BooksStoredFactError);
      expect(failure).toMatchObject({
        fact: 'balance_observation',
        id: 'obs_00000000000000000000000000000001',
      });
    });
  });
});
