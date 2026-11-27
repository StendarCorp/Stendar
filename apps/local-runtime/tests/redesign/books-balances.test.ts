import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  BOOKS_PERSISTENCE_DEFINITIONS,
  publishObservations,
  readLatestObservation,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import { BooksPublicationInputError, BooksStoredFactError } from '@stendar/control/books';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';

const directories: string[] = [];
const bindingId = 'con_0123456789abcdef0123456789abcdef';
const accountId = 'coinbase:fixture:4f9d2c1e-8b7a-4c3d-9e2f-1a0b3c4d5e6f';
const otherBindingId = 'con_fedcba9876543210fedcba9876543210';
const otherAccountId = 'coinbase:fixture:7a1e3b5c-2d4f-4e6a-8b9c-0d1e2f3a4b5c';
const posture = 'verification_fixture';
const firstObservedAt = '2026-10-24T09:00:00.000Z';
const firstRecordedAt = '2026-10-24T09:00:01.000Z';
const secondObservedAt = '2026-10-24T10:00:00.000Z';
const secondRecordedAt = '2026-10-24T10:00:01.000Z';
const thirdObservedAt = '2026-10-24T11:00:00.000Z';
const thirdRecordedAt = '2026-10-24T11:00:01.000Z';

type Definitions = readonly { readonly createStatement: string }[];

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
  definitions: Definitions = [
    ...BOOKS_PERSISTENCE_DEFINITIONS,
    ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  ],
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-balances-'));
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
            for (const definition of definitions) {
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
  recordedAt = firstRecordedAt,
) =>
  Effect.runPromise(
    resource.write((context) =>
      Effect.sync(() => publishObservations(context, { access, batch, recordedAt })),
    ),
  );

const rows = (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  sql: string,
) =>
  Effect.runPromise(resource.read((context) => Effect.sync(() => access.queryRows(context, sql))));

const balanceRows = (resource: SqliteProductDatabaseResource, access: BooksPersistenceAccess) =>
  rows(
    resource,
    access,
    'SELECT observation_id, account_id, asset, available, held, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at FROM stendar_books_balance_observations ORDER BY recorded_at, asset',
  );

const balance = (
  asset: string,
  available: string,
  held: string,
  observedAt = firstObservedAt,
  binding = bindingId,
) => ({
  accountId,
  asset,
  available,
  held,
  executionPosture: posture,
  provenance: { bindingId: binding, sourceSequence: null, observedAt },
});

const marker = (observedAt = firstObservedAt, binding = bindingId) => ({
  accountId,
  executionPosture: posture,
  provenance: { bindingId: binding, sourceSequence: null, observedAt },
});

const latest = (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  asset: string,
  account = accountId,
  binding = bindingId,
) =>
  Effect.runPromise(
    resource.read((context) =>
      Effect.sync(() =>
        readLatestObservation(context, access, {
          kind: 'balance',
          bindingId: binding,
          accountId: account,
          asset,
        }),
      ),
    ),
  );

const batchOf = (input: {
  readonly cash?: readonly unknown[];
  readonly balances?: readonly unknown[];
  readonly completeBalanceSnapshots?: readonly unknown[];
}) => ({
  accounts: [],
  instruments: [],
  cash: [],
  holdings: [],
  ...input,
});

const recordedId = (outcome: unknown): string => {
  if (
    typeof outcome === 'object' &&
    outcome !== null &&
    'kind' in outcome &&
    outcome.kind === 'recorded' &&
    'observationId' in outcome &&
    typeof outcome.observationId === 'string'
  ) {
    return outcome.observationId;
  }
  throw new Error('expected a recorded outcome');
};

const bookTables = [...BOOKS_PERSISTENCE_DEFINITIONS, ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS].map(
  (definition) => definition.tableName,
);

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

const cashObservation = {
  accountId,
  asset: 'USD',
  amount: '10',
  executionPosture: posture,
  provenance: { bindingId, sourceSequence: null, observedAt: secondObservedAt },
};

const rejectedBatch = async (batches: readonly unknown[]) =>
  withBooks(async ({ resource, access }) => {
    await publish(
      resource,
      access,
      batchOf({ balances: [balance('BTC', '0.5', '0.25')], completeBalanceSnapshots: [marker()] }),
    );
    const before = await tableCounts(resource, access);
    const reasons: unknown[] = [];
    for (const batch of batches) {
      try {
        await publish(resource, access, batch, secondRecordedAt);
        reasons.push('published');
      } catch (cause) {
        reasons.push(cause instanceof BooksPublicationInputError ? cause.reason : cause);
      }
    }
    return { before, reasons, after: await tableCounts(resource, access) };
  });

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

const executeStatement = (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  sql: string,
) =>
  Effect.runPromise(resource.write((context) => Effect.sync(() => access.execute(context, sql))));

const publishUnderStorageFault = (trigger: string, batch: unknown) =>
  withBooks(async ({ resource, access }) => {
    await publish(
      resource,
      access,
      batchOf({
        balances: [balance('BTC', '0.5', '0'), balance('ETH', '2', '0')],
        completeBalanceSnapshots: [marker()],
      }),
    );
    const before = await tableCounts(resource, access);
    await executeStatement(resource, access, trigger);
    const failure = await failureOf(publish(resource, access, batch, secondRecordedAt));
    return { before, failure, after: await tableCounts(resource, access) };
  });

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('books balance publication', () => {
  it('records a first balance once with its available amount, held amount, posture, and provenance', async () => {
    const result = await withBooks(async ({ resource, access }) => ({
      publication: await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.25')] }),
      ),
      stored: await balanceRows(resource, access),
    }));

    expect(result.publication.balances).toEqual([
      { kind: 'recorded', observationId: matching.stringMatching(/^obs_[0-9a-f]{32}$/u) },
    ]);
    expect(result.stored).toEqual([
      {
        observation_id: recordedId(result.publication.balances[0]),
        account_id: accountId,
        asset: 'BTC',
        available: '0.5',
        held: '0.25',
        execution_posture: posture,
        provenance_binding_id: bindingId,
        source_sequence: null,
        observed_at: firstObservedAt,
        recorded_at: firstRecordedAt,
      },
    ]);
  });

  it('reports a later balance with unchanged available and held amounts as a duplicate and adds no row', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const first = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.25')] }),
      );
      const repeat = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.25', secondObservedAt)] }),
        secondRecordedAt,
      );
      return { first, repeat, stored: await balanceRows(resource, access) };
    });

    const acceptedId = recordedId(result.first.balances[0]);
    expect(result.repeat.balances).toEqual([
      { kind: 'duplicate', acceptedObservationId: acceptedId },
    ]);
    expect(result.stored.map((row) => row.observation_id)).toEqual([acceptedId]);
  });

  it('records a later balance whose held amount changed as a new accepted row', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const first = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.25')] }),
      );
      const changed = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.1', secondObservedAt)] }),
        secondRecordedAt,
      );
      return { first, changed, stored: await balanceRows(resource, access) };
    });

    const changedId = recordedId(result.changed.balances[0]);
    expect(result.stored).toEqual([
      matching.objectContaining({
        observation_id: recordedId(result.first.balances[0]),
        held: '0.25',
      }),
      matching.objectContaining({
        observation_id: changedId,
        available: '0.5',
        held: '0.1',
        observed_at: secondObservedAt,
        recorded_at: secondRecordedAt,
      }),
    ]);
  });

  it('reports an earlier balance as stale and leaves the accepted balance as the only row', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const accepted = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.25', secondObservedAt)] }),
      );
      const earlier = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.7', '0', firstObservedAt)] }),
        secondRecordedAt,
      );
      return { accepted, earlier, stored: await balanceRows(resource, access) };
    });

    const acceptedId = recordedId(result.accepted.balances[0]);
    expect(result.earlier.balances).toEqual([{ kind: 'stale', acceptedObservationId: acceptedId }]);
    expect(result.stored.map((row) => row.observation_id)).toEqual([acceptedId]);
  });

  it('records one balance contradiction for a same-time balance with different amounts', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const accepted = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.25')] }),
      );
      const conflicting = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.3')] }),
        secondRecordedAt,
      );
      return {
        accepted,
        conflicting,
        stored: await balanceRows(resource, access),
        contradictions: await rows(
          resource,
          access,
          'SELECT contradiction_id, subject_kind, subject_id, execution_posture, provenance_binding_id, observed_at, recorded_at FROM stendar_books_contradictions',
        ),
      };
    });

    const acceptedId = recordedId(result.accepted.balances[0]);
    const [contradiction] = result.contradictions;
    expect(result.contradictions).toEqual([
      {
        contradiction_id: matching.stringMatching(/^bcx_[0-9a-f]{32}$/u),
        subject_kind: 'balance_observation',
        subject_id: acceptedId,
        execution_posture: posture,
        provenance_binding_id: bindingId,
        observed_at: firstObservedAt,
        recorded_at: secondRecordedAt,
      },
    ]);
    expect(result.conflicting.balances).toEqual([
      {
        kind: 'contradiction',
        acceptedObservationId: acceptedId,
        contradictionId: contradiction?.contradiction_id,
      },
    ]);
    expect(result.conflicting.contradictionIds).toEqual([contradiction?.contradiction_id]);
    expect(result.stored.map((row) => row.observation_id)).toEqual([acceptedId]);
  });

  it('records a zero balance for an asset that a complete snapshot omits while its accepted balance is non-zero', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const first = await publish(
        resource,
        access,
        batchOf({
          balances: [balance('BTC', '0.5', '0.25'), balance('ETH', '2', '0')],
          completeBalanceSnapshots: [marker()],
        }),
      );
      const second = await publish(
        resource,
        access,
        batchOf({
          balances: [balance('BTC', '0.5', '0.25', secondObservedAt)],
          completeBalanceSnapshots: [marker(secondObservedAt)],
        }),
        secondRecordedAt,
      );
      return {
        first,
        second,
        ether: (await balanceRows(resource, access)).filter((row) => row.asset === 'ETH'),
      };
    });

    expect(result.second.balances).toEqual([
      { kind: 'duplicate', acceptedObservationId: recordedId(result.first.balances[0]) },
    ]);
    expect(result.second.snapshotZeroBalances).toEqual([
      { kind: 'recorded', observationId: matching.stringMatching(/^obs_[0-9a-f]{32}$/u) },
    ]);
    expect(result.ether).toEqual([
      matching.objectContaining({ available: '2', held: '0', observed_at: firstObservedAt }),
      {
        observation_id: recordedId(result.second.snapshotZeroBalances[0]),
        account_id: accountId,
        asset: 'ETH',
        available: '0',
        held: '0',
        execution_posture: posture,
        provenance_binding_id: bindingId,
        source_sequence: null,
        observed_at: secondObservedAt,
        recorded_at: secondRecordedAt,
      },
    ]);
  });

  it("zeroes only the marker's own binding and account when a complete snapshot omits an asset", async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const first = await publish(
        resource,
        access,
        batchOf({
          balances: [
            balance('BTC', '1', '0'),
            balance('ETH', '2', '0'),
            { ...balance('ETH', '3', '0'), accountId: otherAccountId },
            { ...balance('DOGE', '5', '0'), accountId: otherAccountId },
            balance('SOL', '4', '0', firstObservedAt, otherBindingId),
          ],
        }),
      );
      const second = await publish(
        resource,
        access,
        batchOf({
          balances: [
            balance('BTC', '1', '0', secondObservedAt),
            { ...balance('ETH', '3', '0', secondObservedAt), accountId: otherAccountId },
          ],
          completeBalanceSnapshots: [marker(secondObservedAt)],
        }),
        secondRecordedAt,
      );
      return {
        first,
        second,
        markerEther: await latest(resource, access, 'ETH'),
        markerBitcoin: await latest(resource, access, 'BTC'),
        markerDoge: await latest(resource, access, 'DOGE'),
        otherEther: await latest(resource, access, 'ETH', otherAccountId),
        otherDoge: await latest(resource, access, 'DOGE', otherAccountId),
        otherBindingSol: await latest(resource, access, 'SOL', accountId, otherBindingId),
      };
    });

    expect(result.second.snapshotZeroBalances).toEqual([
      { kind: 'recorded', observationId: matching.stringMatching(/^obs_[0-9a-f]{32}$/u) },
    ]);
    expect(result.markerEther).toEqual(
      matching.objectContaining({
        id: recordedId(result.second.snapshotZeroBalances[0]),
        accountId,
        available: '0',
        held: '0',
        provenance: { bindingId, sourceSequence: null, observedAt: secondObservedAt },
      }),
    );
    expect(result.markerBitcoin).toEqual(
      matching.objectContaining({
        id: recordedId(result.first.balances[0]),
        available: '1',
        held: '0',
      }),
    );
    expect(result.markerDoge).toBeNull();
    expect(result.otherEther).toEqual(
      matching.objectContaining({
        id: recordedId(result.first.balances[2]),
        accountId: otherAccountId,
        available: '3',
        held: '0',
      }),
    );
    expect(result.otherDoge).toEqual(
      matching.objectContaining({
        id: recordedId(result.first.balances[3]),
        accountId: otherAccountId,
        available: '5',
        held: '0',
      }),
    );
    expect(result.otherBindingSol).toEqual(
      matching.objectContaining({
        id: recordedId(result.first.balances[4]),
        available: '4',
        held: '0',
        provenance: {
          bindingId: otherBindingId,
          sourceSequence: null,
          observedAt: firstObservedAt,
        },
      }),
    );
  });

  it('keeps the accepted balance of an omitted asset when the batch carries no complete-snapshot marker', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.25'), balance('ETH', '2', '0')] }),
      );
      const second = await publish(
        resource,
        access,
        batchOf({ balances: [balance('BTC', '0.5', '0.25', secondObservedAt)] }),
        secondRecordedAt,
      );
      return { second, ether: await latest(resource, access, 'ETH') };
    });

    expect(result.second.snapshotZeroBalances).toEqual([]);
    expect(result.ether).toEqual(
      matching.objectContaining({ asset: 'ETH', available: '2', held: '0' }),
    );
  });

  it('reads the accepted balance for a balance identity, including a snapshot zero balance', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await publish(
        resource,
        access,
        batchOf({
          balances: [balance('ETH', '2', '1')],
          completeBalanceSnapshots: [marker()],
        }),
      );
      const second = await publish(
        resource,
        access,
        batchOf({ balances: [], completeBalanceSnapshots: [marker(secondObservedAt)] }),
        secondRecordedAt,
      );
      return { second, ether: await latest(resource, access, 'ETH') };
    });

    expect(result.ether).toEqual({
      id: recordedId(result.second.snapshotZeroBalances[0]),
      accountId,
      asset: 'ETH',
      available: '0',
      held: '0',
      executionPosture: posture,
      provenance: { bindingId, sourceSequence: null, observedAt: secondObservedAt },
      recordedAt: secondRecordedAt,
    });
  });

  it('adds no row for an omitted asset whose accepted balance is already zero', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await publish(
        resource,
        access,
        batchOf({
          balances: [balance('BTC', '0.5', '0'), balance('ETH', '2', '0')],
          completeBalanceSnapshots: [marker()],
        }),
      );
      await publish(
        resource,
        access,
        batchOf({
          balances: [balance('BTC', '0.5', '0', secondObservedAt)],
          completeBalanceSnapshots: [marker(secondObservedAt)],
        }),
        secondRecordedAt,
      );
      const before = await balanceRows(resource, access);
      const third = await publish(
        resource,
        access,
        batchOf({
          balances: [balance('BTC', '0.5', '0', thirdObservedAt)],
          completeBalanceSnapshots: [marker(thirdObservedAt)],
        }),
        thirdRecordedAt,
      );
      return { before, third, after: await balanceRows(resource, access) };
    });

    expect(result.third.snapshotZeroBalances).toEqual([]);
    expect(result.after).toEqual(result.before);
  });

  it('rejects a batch whose balances or snapshot markers carry another posture with mixed_postures and writes nothing', async () => {
    const result = await rejectedBatch([
      batchOf({
        cash: [cashObservation],
        balances: [
          { ...balance('ETH', '1', '0', secondObservedAt), executionPosture: 'live_rail' },
        ],
      }),
      {
        ...batchOf({
          balances: [balance('ETH', '1', '0', secondObservedAt)],
          completeBalanceSnapshots: [
            { ...marker(secondObservedAt), executionPosture: 'live_rail' },
          ],
        }),
        cash: [cashObservation],
      },
    ]);

    expect(result.reasons).toEqual(['mixed_postures', 'mixed_postures']);
    expect(result.after).toEqual(result.before);
  });

  it('rejects a batch that repeats a binding, account, and asset among its balances with duplicate_balance and writes nothing', async () => {
    const result = await rejectedBatch([
      {
        ...batchOf({
          balances: [
            balance('ETH', '1', '0', secondObservedAt),
            balance('BTC', '0.6', '0', secondObservedAt),
            balance('ETH', '1', '0', secondObservedAt),
          ],
        }),
        cash: [cashObservation],
      },
    ]);

    expect(result.reasons).toEqual(['duplicate_balance']);
    expect(result.after).toEqual(result.before);
  });

  it('rejects a complete snapshot with a balance observed at another time than its marker with invalid_snapshot and writes nothing', async () => {
    const result = await rejectedBatch([
      {
        ...batchOf({
          balances: [
            balance('BTC', '0.6', '0', secondObservedAt),
            balance('ETH', '1', '0', thirdObservedAt),
          ],
          completeBalanceSnapshots: [marker(secondObservedAt)],
        }),
        cash: [cashObservation],
      },
    ]);

    expect(result.reasons).toEqual(['invalid_snapshot']);
    expect(result.after).toEqual(result.before);
  });

  it("rejects a complete snapshot with a balance for the marker's account under another binding with invalid_snapshot and writes nothing", async () => {
    const result = await rejectedBatch([
      {
        ...batchOf({
          balances: [
            balance('BTC', '0.6', '0', secondObservedAt),
            balance('ETH', '1', '0', secondObservedAt, otherBindingId),
          ],
          completeBalanceSnapshots: [marker(secondObservedAt)],
        }),
        cash: [cashObservation],
      },
    ]);

    expect(result.reasons).toEqual(['invalid_snapshot']);
    expect(result.after).toEqual(result.before);
  });

  it('rejects a batch with two complete-snapshot markers for one account with invalid_snapshot and writes nothing', async () => {
    const result = await rejectedBatch([
      {
        ...batchOf({
          balances: [balance('BTC', '0.6', '0', secondObservedAt)],
          completeBalanceSnapshots: [marker(secondObservedAt), marker(secondObservedAt)],
        }),
        cash: [cashObservation],
      },
    ]);

    expect(result.reasons).toEqual(['invalid_snapshot']);
    expect(result.after).toEqual(result.before);
  });

  it('publishes a batch without balances or markers on a database that has no balance table', async () => {
    const result = await withBooks(
      async ({ resource, access }) => ({
        absent: await publish(resource, access, batchOf({ cash: [cashObservation] })),
        empty: await publish(
          resource,
          access,
          batchOf({
            cash: [
              {
                ...cashObservation,
                amount: '11',
                provenance: { ...cashObservation.provenance, observedAt: thirdObservedAt },
              },
            ],
            balances: [],
            completeBalanceSnapshots: [],
          }),
          thirdRecordedAt,
        ),
        tables: await rows(
          resource,
          access,
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stendar_books_balance_observations'",
        ),
      }),
      BOOKS_PERSISTENCE_DEFINITIONS,
    );

    expect(result.tables).toEqual([]);
    for (const publication of [result.absent, result.empty]) {
      expect(publication.cash).toEqual([
        { kind: 'recorded', observationId: matching.stringMatching(/^obs_[0-9a-f]{32}$/u) },
      ]);
      expect(publication.balances).toEqual([]);
      expect(publication.snapshotZeroBalances).toEqual([]);
    }
  });

  it('rejects malformed balances and snapshot markers as invalid_batch and writes nothing', async () => {
    const valid = balance('ETH', '1', '0', secondObservedAt);
    const result = await rejectedBatch(
      [
        { ...valid, asset: 'eth' },
        { ...valid, asset: 'ABCDEFGHIJKLMNOPQ' },
        { ...valid, asset: '' },
        { ...valid, available: '01.5' },
        { ...valid, held: '-1' },
        { ...valid, held: '1.50' },
        { ...valid, id: 'obs_0123456789abcdef0123456789abcdef' },
        { ...valid, recordedAt: secondRecordedAt },
        { ...valid, accountId: 'bad account' },
      ]
        .map((malformed): unknown => batchOf({ cash: [cashObservation], balances: [malformed] }))
        .concat([
          batchOf({
            balances: [valid],
            completeBalanceSnapshots: [{ ...marker(secondObservedAt), asset: 'ETH' }],
          }),
          batchOf({ balances: [valid], completeBalanceSnapshots: [{ accountId }] }),
          { ...batchOf({ balances: [valid] }), balances: 'ETH' },
        ]),
    );

    expect(result.reasons).toEqual(Array.from({ length: 12 }, () => 'invalid_batch'));
    expect(result.after).toEqual(result.before);
  });

  it('reports a stored balance row that fails the balance contract as a stored balance fact error', async () => {
    const failure = await withBooks(async ({ resource, access }) => {
      await executeStatement(
        resource,
        access,
        "INSERT INTO stendar_books_balance_observations (observation_id, account_id, asset, available, held, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at) VALUES ('obs_00000000000000000000000000000001', 'coinbase:fixture:4f9d2c1e-8b7a-4c3d-9e2f-1a0b3c4d5e6f', 'BTC', '1', '0', 'verification_fixture', 'con_0123456789abcdef0123456789abcdef', NULL, 'not a timestamp', '2026-10-24T09:00:01.000Z')",
      );
      return failureOf(
        publish(resource, access, batchOf({ balances: [balance('BTC', '2', '0')] })),
      );
    });

    expect(failure).toBeInstanceOf(BooksStoredFactError);
    expect(failure).toMatchObject({
      fact: 'balance_observation',
      id: 'obs_00000000000000000000000000000001',
    });
  });

  it('writes nothing from a batch when storage fails at a later balance in it', async () => {
    const result = await publishUnderStorageFault(
      "CREATE TRIGGER fail_later_balance BEFORE INSERT ON stendar_books_balance_observations WHEN NEW.asset = 'SOL' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      {
        ...batchOf({
          balances: [
            balance('BTC', '0.7', '0', secondObservedAt),
            balance('SOL', '3', '0', secondObservedAt),
          ],
        }),
        cash: [cashObservation],
      },
    );

    expect(failureText(result.failure)).toContain('injected storage fault');
    expect(result.after).toEqual(result.before);
  });

  it('writes nothing from a batch when storage fails at its snapshot zero balance', async () => {
    const result = await publishUnderStorageFault(
      "CREATE TRIGGER fail_zero_balance BEFORE INSERT ON stendar_books_balance_observations WHEN NEW.available = '0' AND NEW.held = '0' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      {
        ...batchOf({
          balances: [balance('BTC', '0.7', '0', secondObservedAt)],
          completeBalanceSnapshots: [marker(secondObservedAt)],
        }),
        cash: [cashObservation],
      },
    );

    expect(failureText(result.failure)).toContain('injected storage fault');
    expect(result.after).toEqual(result.before);
  });

  it('reports the zero balance of a complete snapshot older than the accepted balance as stale and keeps the accepted balance', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const accepted = await publish(
        resource,
        access,
        batchOf({ balances: [balance('ETH', '2', '0', secondObservedAt)] }),
      );
      const older = await publish(
        resource,
        access,
        batchOf({ balances: [], completeBalanceSnapshots: [marker(firstObservedAt)] }),
        secondRecordedAt,
      );
      return { accepted, older, ether: await latest(resource, access, 'ETH') };
    });

    expect(result.older.snapshotZeroBalances).toEqual([
      { kind: 'stale', acceptedObservationId: recordedId(result.accepted.balances[0]) },
    ]);
    expect(result.ether).toEqual(matching.objectContaining({ available: '2', held: '0' }));
  });

  it('records a contradiction and keeps the accepted balance when a complete snapshot omits an asset observed non-zero at the same time', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const accepted = await publish(
        resource,
        access,
        batchOf({ balances: [balance('ETH', '2', '0')] }),
      );
      const sameTime = await publish(
        resource,
        access,
        batchOf({ balances: [], completeBalanceSnapshots: [marker(firstObservedAt)] }),
        secondRecordedAt,
      );
      return {
        accepted,
        sameTime,
        ether: await latest(resource, access, 'ETH'),
        contradictions: await rows(
          resource,
          access,
          'SELECT contradiction_id, subject_kind, subject_id, execution_posture, provenance_binding_id, observed_at, recorded_at FROM stendar_books_contradictions',
        ),
      };
    });

    const acceptedId = recordedId(result.accepted.balances[0]);
    expect(result.contradictions).toEqual([
      {
        contradiction_id: matching.stringMatching(/^bcx_[0-9a-f]{32}$/u),
        subject_kind: 'balance_observation',
        subject_id: acceptedId,
        execution_posture: posture,
        provenance_binding_id: bindingId,
        observed_at: firstObservedAt,
        recorded_at: secondRecordedAt,
      },
    ]);
    const contradictionId = result.contradictions[0]?.contradiction_id;
    expect(result.sameTime.snapshotZeroBalances).toEqual([
      { kind: 'contradiction', acceptedObservationId: acceptedId, contradictionId },
    ]);
    expect(result.sameTime.contradictionIds).toEqual([contradictionId]);
    expect(result.ether).toEqual(
      matching.objectContaining({ id: acceptedId, available: '2', held: '0' }),
    );
  });
});
