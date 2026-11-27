import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOOKS_PERSISTENCE_DEFINITIONS,
  publishObservations,
  readLatestObservation,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import { BooksPublicationInputError } from '@stendar/control/books';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

const directories: string[] = [];
const bindingId = 'verification-venue';
const posture = 'verification_fixture';
const observedAt = '2026-10-07T12:00:00.000Z';
const recordedAt = '2026-10-07T12:00:01.000Z';
const laterRecordedAt = '2026-10-07T12:00:02.000Z';

const accessFor = (resource: SqliteProductDatabaseResource): BooksPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withBooks = async <A>(
  operation: (input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly access: BooksPersistenceAccess;
  }) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-observations-'));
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
        return yield* Effect.promise(() => operation({ resource, access: accessFor(resource) }));
      }),
    ),
  );
};

const publish = (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  batch: unknown,
  at = recordedAt,
) =>
  Effect.runPromise(
    resource.write((context) =>
      Effect.sync(() => publishObservations(context, { access, batch, recordedAt: at })),
    ),
  );

const rows = (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  sql: string,
) =>
  Effect.runPromise(resource.read((context) => Effect.sync(() => access.queryRows(context, sql))));

const provenance = (sourceSequence: number | null, at = observedAt) => ({
  bindingId,
  sourceSequence,
  observedAt: at,
});

const cash = (amount: string, sourceSequence: number | null, at = observedAt) => ({
  accountId: 'acct-1',
  asset: 'USD',
  amount,
  executionPosture: posture,
  provenance: provenance(sourceSequence, at),
});

const holding = (quantity: string, sourceSequence: number | null, at = observedAt) => ({
  accountId: 'acct-1',
  instrumentId: 'VTK-USD',
  quantity,
  executionPosture: posture,
  provenance: provenance(sourceSequence, at),
});

const batchOf = (input: {
  readonly accounts?: readonly unknown[];
  readonly instruments?: readonly unknown[];
  readonly cash?: readonly unknown[];
  readonly holdings?: readonly unknown[];
}) => ({
  accounts: input.accounts ?? [],
  instruments: input.instruments ?? [],
  cash: input.cash ?? [],
  holdings: input.holdings ?? [],
});

const account = (
  accountId: string,
  binding: string,
  sourceSequence: number | null,
  at = observedAt,
) => ({
  accountId,
  executionPosture: posture,
  provenance: { bindingId: binding, sourceSequence, observedAt: at },
});

const instrument = (executionPosture: string) => ({
  instrumentId: 'VTK-USD',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  executionPosture,
  provenance: provenance(1),
});

const latest = (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  identity: unknown,
) =>
  Effect.runPromise(
    resource.read((context) => Effect.sync(() => readLatestObservation(context, access, identity))),
  );

const cashIdentity = { kind: 'cash', bindingId, accountId: 'acct-1', asset: 'USD' } as const;
const holdingIdentity = {
  kind: 'holding',
  bindingId,
  accountId: 'acct-1',
  instrumentId: 'VTK-USD',
} as const;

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

const bookTables = [
  'stendar_books_accounts',
  'stendar_books_instruments',
  'stendar_books_cash_observations',
  'stendar_books_holding_observations',
  'stendar_books_contradictions',
] as const;

const tableCounts = async (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
) => {
  const counts: Record<string, unknown> = {};
  for (const table of bookTables) {
    const [row] = await rows(resource, access, `SELECT COUNT(*) AS count FROM ${table}`);
    counts[table] = row?.count;
  }
  return counts;
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('books observation publication', () => {
  it('records an identical cash observation once and reports the repeat as a duplicate', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const first = await publish(resource, access, batchOf({ cash: [cash('100', 3)] }));
      const second = await publish(
        resource,
        access,
        batchOf({ cash: [cash('100', 3)] }),
        laterRecordedAt,
      );
      const stored = await rows(
        resource,
        access,
        'SELECT observation_id, amount, source_sequence FROM stendar_books_cash_observations',
      );
      return { first, second, stored };
    });

    expect(result.first.cash).toHaveLength(1);
    const recorded = result.first.cash[0];
    expect(recorded?.kind).toBe('recorded');
    if (recorded?.kind !== 'recorded') return;
    expect(result.second.cash).toEqual([
      { kind: 'duplicate', acceptedObservationId: recorded.observationId },
    ]);
    expect(result.first.contradictionIds).toEqual([]);
    expect(result.second.contradictionIds).toEqual([]);
    expect(result.stored).toEqual([
      { observation_id: recorded.observationId, amount: '100', source_sequence: 3 },
    ]);
  });

  it('reports holding sequence 4 after sequence 5 as stale and keeps sequence 5 latest', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const newer = await publish(resource, access, batchOf({ holdings: [holding('5', 5)] }));
      const older = await publish(
        resource,
        access,
        batchOf({ holdings: [holding('4', 4, '2026-10-07T12:30:00.000Z')] }),
        laterRecordedAt,
      );
      const latestHolding = await latest(resource, access, holdingIdentity);
      const counts = await tableCounts(resource, access);
      return { newer, older, latestHolding, counts };
    });

    const recorded = result.newer.holdings[0];
    expect(recorded?.kind).toBe('recorded');
    if (recorded?.kind !== 'recorded') return;
    expect(result.older.holdings).toEqual([
      { kind: 'stale', acceptedObservationId: recorded.observationId },
    ]);
    expect(result.latestHolding?.id).toBe(recorded.observationId);
    expect(result.latestHolding?.provenance.sourceSequence).toBe(5);
    expect(result.counts.stendar_books_holding_observations).toBe(1);
  });

  it('records a later source sequence as a new row that the latest read returns', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await publish(resource, access, batchOf({ cash: [cash('100', 3)] }));
      const later = await publish(
        resource,
        access,
        batchOf({ cash: [cash('80', 4)] }),
        laterRecordedAt,
      );
      const latestCash = await latest(resource, access, cashIdentity);
      const counts = await tableCounts(resource, access);
      return { later, latestCash, counts };
    });

    const recorded = result.later.cash[0];
    expect(recorded?.kind).toBe('recorded');
    if (recorded?.kind !== 'recorded') return;
    expect(result.latestCash).toMatchObject({
      id: recorded.observationId,
      amount: '80',
      provenance: { sourceSequence: 4 },
      recordedAt: laterRecordedAt,
    });
    expect(result.counts.stendar_books_cash_observations).toBe(2);
  });

  it('preserves a same-sequence cash contradiction beside the unchanged accepted row', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const accepted = await publish(resource, access, batchOf({ cash: [cash('100', 7)] }));
      const before = await rows(resource, access, 'SELECT * FROM stendar_books_cash_observations');
      const conflicting = await publish(
        resource,
        access,
        batchOf({ cash: [cash('90', 7)] }),
        laterRecordedAt,
      );
      const after = await rows(resource, access, 'SELECT * FROM stendar_books_cash_observations');
      const contradictions = await rows(
        resource,
        access,
        'SELECT contradiction_id, subject_kind, subject_id, conflicting_evidence, source_sequence, recorded_at FROM stendar_books_contradictions',
      );
      return { accepted, before, conflicting, after, contradictions };
    });

    const recorded = result.accepted.cash[0];
    expect(recorded?.kind).toBe('recorded');
    if (recorded?.kind !== 'recorded') return;
    const outcome = result.conflicting.cash[0];
    expect(outcome?.kind).toBe('contradiction');
    if (outcome?.kind !== 'contradiction') return;
    expect(outcome.acceptedObservationId).toBe(recorded.observationId);
    expect(outcome.contradictionId).toMatch(/^bcx_[0-9a-f]{32}$/u);
    expect(result.conflicting.contradictionIds).toEqual([outcome.contradictionId]);
    expect(result.after).toEqual(result.before);
    expect(result.contradictions).toHaveLength(1);
    const [stored] = result.contradictions;
    expect(stored).toMatchObject({
      contradiction_id: outcome.contradictionId,
      subject_kind: 'cash_observation',
      subject_id: recorded.observationId,
      source_sequence: 7,
      recorded_at: laterRecordedAt,
    });
    expect(JSON.parse(String(stored?.conflicting_evidence))).toMatchObject({
      accountId: 'acct-1',
      asset: 'USD',
      amount: '90',
      provenance: { sourceSequence: 7, observedAt },
    });
  });

  it('reuses the stored contradiction when the same conflicting observation arrives again', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await publish(resource, access, batchOf({ cash: [cash('100', 7)] }));
      const first = await publish(resource, access, batchOf({ cash: [cash('90', 7)] }));
      const repeated = await publish(
        resource,
        access,
        batchOf({ cash: [cash('90', 7)] }),
        laterRecordedAt,
      );
      const counts = await tableCounts(resource, access);
      return { first, repeated, counts };
    });

    const original = result.first.cash[0];
    expect(original?.kind).toBe('contradiction');
    if (original?.kind !== 'contradiction') return;
    expect(result.repeated.cash).toEqual([original]);
    expect(result.repeated.contradictionIds).toEqual([]);
    expect(result.counts.stendar_books_contradictions).toBe(1);
    expect(result.counts.stendar_books_cash_observations).toBe(1);
  });

  it('records the later equal-sequence cash amount in either arrival order', async () => {
    const earlierCash = cash('5', 5, '2026-10-07T12:00:00.000Z');
    const laterCash = cash('6', 5, '2026-10-07T12:30:00.000Z');
    const publishOrder = (first: ReturnType<typeof cash>, second: ReturnType<typeof cash>) =>
      withBooks(async ({ resource, access }) => {
        const firstOutcome = await publish(resource, access, batchOf({ cash: [first] }));
        const secondOutcome = await publish(
          resource,
          access,
          batchOf({ cash: [second] }),
          laterRecordedAt,
        );
        const latestCash = await latest(resource, access, cashIdentity);
        const counts = await tableCounts(resource, access);
        return { firstOutcome, secondOutcome, latestCash, counts };
      });

    const laterSecond = await publishOrder(earlierCash, laterCash);
    const earlierSecond = await publishOrder(laterCash, earlierCash);

    expect(laterSecond.secondOutcome.cash[0]?.kind).toBe('recorded');
    expect(laterSecond.secondOutcome.contradictionIds).toEqual([]);
    expect(laterSecond.latestCash).toMatchObject({
      amount: '6',
      provenance: { sourceSequence: 5, observedAt: '2026-10-07T12:30:00.000Z' },
    });
    expect(laterSecond.counts.stendar_books_contradictions).toBe(0);
    expect(laterSecond.counts.stendar_books_cash_observations).toBe(2);

    expect(earlierSecond.secondOutcome.cash[0]?.kind).toBe('stale');
    expect(earlierSecond.secondOutcome.contradictionIds).toEqual([]);
    expect(earlierSecond.latestCash).toMatchObject({
      amount: '6',
      provenance: { sourceSequence: 5, observedAt: '2026-10-07T12:30:00.000Z' },
    });
    expect(earlierSecond.counts.stendar_books_contradictions).toBe(0);
    expect(earlierSecond.counts.stendar_books_cash_observations).toBe(1);
    expect(earlierSecond.firstOutcome.contradictionIds).toEqual([]);
  });

  it('keeps the first same-instant cash amount when an equal sequence disagrees, in either order', async () => {
    const publishOrder = (firstAmount: string, secondAmount: string) =>
      withBooks(async ({ resource, access }) => {
        const first = await publish(resource, access, batchOf({ cash: [cash(firstAmount, 5)] }));
        const before = await rows(
          resource,
          access,
          'SELECT * FROM stendar_books_cash_observations',
        );
        const second = await publish(
          resource,
          access,
          batchOf({ cash: [cash(secondAmount, 5)] }),
          laterRecordedAt,
        );
        const after = await rows(resource, access, 'SELECT * FROM stendar_books_cash_observations');
        const counts = await tableCounts(resource, access);
        const latestCash = await latest(resource, access, cashIdentity);
        return { first, before, second, after, counts, latestCash };
      });

    const conflictingSecond = await publishOrder('100', '90');
    const acceptedSecond = await publishOrder('90', '100');

    for (const result of [conflictingSecond, acceptedSecond]) {
      const recorded = result.first.cash[0];
      expect(recorded?.kind).toBe('recorded');
      if (recorded?.kind !== 'recorded') return;
      expect(result.second.cash[0]).toMatchObject({
        kind: 'contradiction',
        acceptedObservationId: recorded.observationId,
      });
      expect(result.second.contradictionIds).toHaveLength(1);
      expect(result.after).toEqual(result.before);
      expect(result.counts.stendar_books_contradictions).toBe(1);
      expect(result.counts.stendar_books_cash_observations).toBe(1);
      expect(result.latestCash?.id).toBe(recorded.observationId);
      expect(result.latestCash).toMatchObject({
        amount: result === conflictingSecond ? '100' : '90',
      });
    }
  });

  it('returns the later equal-sequence cash observation when the amount is unchanged', async () => {
    const laterObservedAt = '2026-10-07T12:45:00.000Z';
    const result = await withBooks(async ({ resource, access }) => {
      await publish(resource, access, batchOf({ cash: [cash('100', 3)] }));
      const later = await publish(
        resource,
        access,
        batchOf({ cash: [cash('100', 3, laterObservedAt)] }),
        laterRecordedAt,
      );
      const latestCash = await latest(resource, access, cashIdentity);
      const counts = await tableCounts(resource, access);
      return { later, latestCash, counts };
    });

    const recorded = result.later.cash[0];
    expect(recorded?.kind).toBe('recorded');
    if (recorded?.kind !== 'recorded') return;
    expect(result.latestCash).toMatchObject({
      id: recorded.observationId,
      amount: '100',
      provenance: { sourceSequence: 3, observedAt: laterObservedAt },
    });
    expect(result.counts.stendar_books_contradictions).toBe(0);
    expect(result.counts.stendar_books_cash_observations).toBe(2);
  });

  it('refreshes an identical account observed later at the same source sequence', async () => {
    const laterObservedAt = '2026-10-07T12:45:00.000Z';
    const result = await withBooks(async ({ resource, access }) => {
      await publish(resource, access, batchOf({ accounts: [account('acct-1', bindingId, 4)] }));
      const earlier = await publish(
        resource,
        access,
        batchOf({
          accounts: [account('acct-1', bindingId, 4, '2026-10-07T11:00:00.000Z')],
        }),
        laterRecordedAt,
      );
      const afterEarlier = await rows(
        resource,
        access,
        'SELECT source_sequence, observed_at, recorded_at FROM stendar_books_accounts',
      );
      const later = await publish(
        resource,
        access,
        batchOf({ accounts: [account('acct-1', bindingId, 4, laterObservedAt)] }),
        laterRecordedAt,
      );
      const afterLater = await rows(
        resource,
        access,
        'SELECT source_sequence, observed_at, recorded_at FROM stendar_books_accounts',
      );
      return { earlier, afterEarlier, later, afterLater };
    });

    expect(result.earlier.accounts).toEqual([{ kind: 'stale' }]);
    expect(result.afterEarlier).toEqual([
      { source_sequence: 4, observed_at: observedAt, recorded_at: recordedAt },
    ]);
    expect(result.later.accounts).toEqual([{ kind: 'recorded' }]);
    expect(result.afterLater).toEqual([
      { source_sequence: 4, observed_at: laterObservedAt, recorded_at: laterRecordedAt },
    ]);
  });

  it('orders unsequenced observations by observed instant across offsets', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await publish(resource, access, batchOf({ cash: [cash('100', null)] }));
      const earlier = await publish(
        resource,
        access,
        batchOf({ cash: [cash('50', null, '2026-10-07T11:59:59.000Z')] }),
      );
      const sameInstant = await publish(
        resource,
        access,
        batchOf({ cash: [cash('100', null, '2026-10-07T13:00:00.000+01:00')] }),
      );
      const later = await publish(
        resource,
        access,
        batchOf({ cash: [cash('70', null, '2026-10-07T12:00:01.000Z')] }),
      );
      return { earlier, sameInstant, later };
    });

    expect(result.earlier.cash[0]?.kind).toBe('stale');
    expect(result.sameInstant.cash[0]?.kind).toBe('duplicate');
    expect(result.later.cash[0]?.kind).toBe('recorded');
  });

  it('keeps a sequenced observation ahead of a later unsequenced one, matching the latest read', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const sequenced = await publish(resource, access, batchOf({ cash: [cash('100', 5)] }));
      const unsequenced = await publish(
        resource,
        access,
        batchOf({ cash: [cash('60', null, '2026-10-07T12:30:00.000Z')] }),
      );
      const latestCash = await latest(resource, access, cashIdentity);
      return { sequenced, unsequenced, latestCash };
    });

    const recorded = result.sequenced.cash[0];
    expect(recorded?.kind).toBe('recorded');
    if (recorded?.kind !== 'recorded') return;
    expect(result.unsequenced.cash).toEqual([
      { kind: 'stale', acceptedObservationId: recorded.observationId },
    ]);
    expect(result.latestCash?.id).toBe(recorded.observationId);
  });

  it('stores the batch posture on every account, instrument, observation, and contradiction row', async () => {
    const simulated = 'local_simulation';
    const stored = await withBooks(async ({ resource, access }) => {
      await publish(resource, access, {
        accounts: [{ ...account('acct-1', bindingId, 1), executionPosture: simulated }],
        instruments: [instrument(simulated)],
        cash: [{ ...cash('100', 1), executionPosture: simulated }],
        holdings: [{ ...holding('2', 1), executionPosture: simulated }],
      });
      await publish(resource, access, {
        ...batchOf({}),
        cash: [{ ...cash('99', 1), executionPosture: simulated }],
      });
      const postures: Record<string, readonly unknown[]> = {};
      for (const table of bookTables) {
        postures[table] = (
          await rows(resource, access, `SELECT execution_posture FROM ${table}`)
        ).map((row) => row.execution_posture);
      }
      return postures;
    });

    expect(stored).toEqual({
      stendar_books_accounts: [simulated],
      stendar_books_instruments: [simulated],
      stendar_books_cash_observations: [simulated],
      stendar_books_holding_observations: [simulated],
      stendar_books_contradictions: [simulated],
    });
  });

  it('rejects a batch with mixed postures before writing any row', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const failure = await failureOf(
        publish(resource, access, {
          accounts: [account('acct-1', bindingId, 1)],
          instruments: [instrument(posture)],
          cash: [{ ...cash('100', 1), executionPosture: 'paper_mode' }],
          holdings: [holding('2', 1)],
        }),
      );
      const counts = await tableCounts(resource, access);
      return { failure, counts };
    });

    expect(result.failure).toBeInstanceOf(BooksPublicationInputError);
    expect(result.failure).toMatchObject({ reason: 'mixed_postures' });
    expect(Object.values(result.counts)).toEqual([0, 0, 0, 0, 0]);
  });

  it('rejects a malformed batch or recorded time before writing any row', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const nonCanonicalAmount = await failureOf(
        publish(resource, access, {
          ...batchOf({ accounts: [account('acct-1', bindingId, 1)] }),
          cash: [cash('1.0', 1)],
        }),
      );
      const missingHoldings = await failureOf(
        publish(resource, access, { accounts: [], instruments: [], cash: [] }),
      );
      const recordedTime = await failureOf(
        publish(resource, access, batchOf({ cash: [cash('1', 1)] }), 'yesterday'),
      );
      const counts = await tableCounts(resource, access);
      return { nonCanonicalAmount, missingHoldings, recordedTime, counts };
    });

    expect(result.nonCanonicalAmount).toMatchObject({ reason: 'invalid_batch' });
    expect(result.missingHoldings).toMatchObject({ reason: 'invalid_batch' });
    expect(result.recordedTime).toMatchObject({ reason: 'invalid_recorded_at' });
    expect(result.recordedTime).toBeInstanceOf(BooksPublicationInputError);
    expect(Object.values(result.counts)).toEqual([0, 0, 0, 0, 0]);
  });

  it('upserts an account identity and refreshes its freshness only from a later observation', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const first = await publish(
        resource,
        access,
        batchOf({ accounts: [account('acct-1', bindingId, 2)] }),
      );
      const repeat = await publish(
        resource,
        access,
        batchOf({ accounts: [account('acct-1', bindingId, 2)] }),
        laterRecordedAt,
      );
      const older = await publish(
        resource,
        access,
        batchOf({ accounts: [account('acct-1', bindingId, 1)] }),
        laterRecordedAt,
      );
      const afterOlder = await rows(
        resource,
        access,
        'SELECT source_sequence, recorded_at FROM stendar_books_accounts',
      );
      const later = await publish(
        resource,
        access,
        batchOf({ accounts: [account('acct-1', bindingId, 3)] }),
        laterRecordedAt,
      );
      const afterLater = await rows(
        resource,
        access,
        'SELECT account_id, provenance_binding_id, source_sequence, recorded_at FROM stendar_books_accounts',
      );
      return { first, repeat, older, afterOlder, later, afterLater };
    });

    expect(result.first.accounts).toEqual([{ kind: 'recorded' }]);
    expect(result.repeat.accounts).toEqual([{ kind: 'duplicate' }]);
    expect(result.older.accounts).toEqual([{ kind: 'stale' }]);
    expect(result.afterOlder).toEqual([{ source_sequence: 2, recorded_at: recordedAt }]);
    expect(result.later.accounts).toEqual([{ kind: 'recorded' }]);
    expect(result.afterLater).toEqual([
      {
        account_id: 'acct-1',
        provenance_binding_id: bindingId,
        source_sequence: 3,
        recorded_at: laterRecordedAt,
      },
    ]);
  });

  it('records a conflicting account or instrument identity as a contradiction, not an overwrite', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await publish(
        resource,
        access,
        batchOf({
          accounts: [account('acct-1', bindingId, 1)],
          instruments: [instrument(posture)],
        }),
      );
      const before = {
        accounts: await rows(resource, access, 'SELECT * FROM stendar_books_accounts'),
        instruments: await rows(resource, access, 'SELECT * FROM stendar_books_instruments'),
      };
      const otherBinding = await publish(
        resource,
        access,
        batchOf({ accounts: [account('acct-1', 'other-venue', 9)] }),
        laterRecordedAt,
      );
      const otherPosture = await publish(
        resource,
        access,
        batchOf({ instruments: [instrument('paper_mode')] }),
        laterRecordedAt,
      );
      const after = {
        accounts: await rows(resource, access, 'SELECT * FROM stendar_books_accounts'),
        instruments: await rows(resource, access, 'SELECT * FROM stendar_books_instruments'),
      };
      const contradictions = await rows(
        resource,
        access,
        'SELECT contradiction_id, subject_kind, subject_id, provenance_binding_id, execution_posture FROM stendar_books_contradictions ORDER BY subject_kind',
      );
      return { before, otherBinding, otherPosture, after, contradictions };
    });

    const accountOutcome = result.otherBinding.accounts[0];
    const instrumentOutcome = result.otherPosture.instruments[0];
    expect(accountOutcome?.kind).toBe('contradiction');
    expect(instrumentOutcome?.kind).toBe('contradiction');
    if (accountOutcome?.kind !== 'contradiction') return;
    if (instrumentOutcome?.kind !== 'contradiction') return;
    expect(result.otherBinding.contradictionIds).toEqual([accountOutcome.contradictionId]);
    expect(result.otherPosture.contradictionIds).toEqual([instrumentOutcome.contradictionId]);
    expect(result.after).toEqual(result.before);
    expect(result.contradictions).toEqual([
      {
        contradiction_id: accountOutcome.contradictionId,
        subject_kind: 'account',
        subject_id: 'acct-1',
        provenance_binding_id: 'other-venue',
        execution_posture: posture,
      },
      {
        contradiction_id: instrumentOutcome.contradictionId,
        subject_kind: 'instrument',
        subject_id: 'VTK-USD',
        provenance_binding_id: bindingId,
        execution_posture: 'paper_mode',
      },
    ]);
  });

  it('leaves the latest holding observation unchanged when a fill is recorded', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const observed = await publish(resource, access, batchOf({ holdings: [holding('0', 2)] }));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            access.execute(
              context,
              `INSERT INTO stendar_books_orders (
                order_id, account_id, instrument_id, side, order_type, quantity, limit_price,
                worst_price, time_in_force, status, cancellation_pending, filled_quantity,
                remaining_quantity, gross_proceeds, action_id, proposing_principal_kind,
                proposing_principal_id, execution_posture, provenance_binding_id, source_sequence,
                observed_at, recorded_at
              ) VALUES (?, 'acct-1', 'VTK-USD', 'buy', 'limit', '10', '1', NULL,
                'good_til_cancelled', 'working', 0, '6', '4', NULL, ?, 'agent', 'agent-1', ?, ?, 3,
                ?, ?)`,
              [
                `ord_${'a'.repeat(32)}`,
                `act_${'b'.repeat(32)}`,
                posture,
                bindingId,
                observedAt,
                laterRecordedAt,
              ],
            );
            access.execute(
              context,
              `INSERT INTO stendar_books_fills (
                fill_id, order_id, provider_fill_ref, quantity, price, action_id,
                proposing_principal_kind, proposing_principal_id, execution_posture,
                provenance_binding_id, source_sequence, observed_at, recorded_at
              ) VALUES (?, ?, 'fill-1', '6', '1', ?, 'agent', 'agent-1', ?, ?, 3, ?, ?)`,
              [
                `fil_${'c'.repeat(32)}`,
                `ord_${'a'.repeat(32)}`,
                `act_${'b'.repeat(32)}`,
                posture,
                bindingId,
                observedAt,
                laterRecordedAt,
              ],
            );
          }),
        ),
      );
      const republished = await publish(resource, access, batchOf({ holdings: [holding('0', 2)] }));
      const latestHolding = await latest(resource, access, holdingIdentity);
      return { observed, republished, latestHolding };
    });

    const recorded = result.observed.holdings[0];
    expect(recorded?.kind).toBe('recorded');
    if (recorded?.kind !== 'recorded') return;
    expect(result.republished.holdings).toEqual([
      { kind: 'duplicate', acceptedObservationId: recorded.observationId },
    ]);
    expect(result.latestHolding).toMatchObject({ id: recorded.observationId, quantity: '0' });
  });

  it('writes nothing from the batch when a storage fault stops the contradiction insert', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await publish(resource, access, batchOf({ cash: [cash('100', 7)] }));
      const before = await tableCounts(resource, access);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() =>
            resource
              .writeTransaction(context)
              .execute(
                "CREATE TRIGGER books_contradiction_fault BEFORE INSERT ON stendar_books_contradictions BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
              ),
          ),
        ),
      );
      const failure = await failureOf(
        publish(
          resource,
          access,
          batchOf({
            accounts: [account('acct-1', bindingId, 1)],
            instruments: [instrument(posture)],
            cash: [cash('90', 7)],
            holdings: [holding('2', 1)],
          }),
          laterRecordedAt,
        ),
      );
      const after = await tableCounts(resource, access);
      return { before, failure, after };
    });

    expect(failureText(result.failure)).toContain('injected storage fault');
    expect(result.after).toEqual(result.before);
    expect(result.after).toEqual({
      stendar_books_accounts: 0,
      stendar_books_instruments: 0,
      stendar_books_cash_observations: 1,
      stendar_books_holding_observations: 0,
      stendar_books_contradictions: 0,
    });
  });

  it('records one row when the same observation is published by concurrent writes', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const outcomes = await Effect.runPromise(
        Effect.all(
          [0, 1].map(() =>
            resource.write((context) =>
              Effect.sync(() =>
                publishObservations(context, {
                  access,
                  batch: batchOf({ holdings: [holding('3', 4)] }),
                  recordedAt,
                }),
              ),
            ),
          ),
          { concurrency: 2 },
        ),
      );
      const counts = await tableCounts(resource, access);
      return { outcomes, counts };
    });

    expect(result.outcomes.map((outcome) => outcome.holdings[0]?.kind).sort()).toEqual([
      'duplicate',
      'recorded',
    ]);
    expect(result.counts.stendar_books_holding_observations).toBe(1);
  });
});
