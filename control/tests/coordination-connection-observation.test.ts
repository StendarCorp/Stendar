import { Cause, Effect, Exit } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { BooksPublicationInputError, type ObservationBatch } from '@stendar/control/books';
import {
  BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  BOOKS_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/books/assembly';
import { parseDecimal } from '@stendar/control/contracts';
import { makeConnectionObservationPublication } from '@stendar/control/coordination/connection-observation';
import { workspaceId } from '@stendar/control/identity';
import { StorageTransactionError, type TransactionContext } from '@stendar/control/resources';
import {
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { matching } from '../../tests/matchers.js';

const connectionId = 'con_0123456789abcdef0123456789abcdef';
const otherConnectionId = 'con_fedcba9876543210fedcba9876543210';
const connectorId = 'coinbase-advanced-trade';
const workspace = workspaceId('workspace-observed');
const accountId = 'coinbase:fixture:4f9d2c1e-8b7a-4c3d-9e2f-1a0b3c4d5e6f';
const posture = 'verification_fixture';
const firstObservedAt = '2026-10-08T11:00:00.000Z';
const secondObservedAt = '2026-10-08T11:30:00.000Z';
const thirdObservedAt = '2026-10-08T11:45:00.000Z';
const otherAccountId = 'coinbase:fixture:7a1e3b5c-2d4f-4e6a-8b9c-0d1e2f3a4b5c';
const recordedAt = new Date(financialStart).toISOString();

type BatchBalance = NonNullable<ObservationBatch['balances']>[number];
type SnapshotMarker = NonNullable<ObservationBatch['completeBalanceSnapshots']>[number];

const balance = (
  asset: string,
  available: string,
  held: string,
  observedAt = firstObservedAt,
  bindingId = connectionId,
): BatchBalance => ({
  accountId,
  asset,
  available: parseDecimal(available),
  held: parseDecimal(held),
  executionPosture: posture,
  provenance: { bindingId, sourceSequence: null, observedAt },
});

const marker = (observedAt = firstObservedAt, bindingId = connectionId): SnapshotMarker => ({
  accountId,
  executionPosture: posture,
  provenance: { bindingId, sourceSequence: null, observedAt },
});

const firstBalances = (): readonly BatchBalance[] => [
  balance('BTC', '0.5', '0.25'),
  balance('USDC', '100', '0'),
];

const snapshot = (
  balances: readonly BatchBalance[],
  observedAt = firstObservedAt,
): ObservationBatch => ({
  accounts: [],
  instruments: [],
  cash: [],
  holdings: [],
  balances: [...balances],
  completeBalanceSnapshots: [marker(observedAt)],
});

const withBooksDatabase = (run: (harness: FinancialHarness) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...BOOKS_PERSISTENCE_DEFINITIONS,
        ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    await run(harness);
  });

const publishCheckedExit = (
  harness: FinancialHarness,
  input: {
    readonly batch: ObservationBatch;
    readonly connectionId: string;
    readonly isBindingCurrent: (context: TransactionContext) => boolean;
  },
) =>
  Effect.runPromiseExit(
    makeConnectionObservationPublication({
      resource: harness.resource,
      access: harness.access,
      clock: harness.clock,
    })({ workspaceId: workspace, connectorId, ...input }),
  );

const alwaysCurrent = (): boolean => true;

const publishExit = (
  harness: FinancialHarness,
  batch: ObservationBatch,
  publishingConnectionId = connectionId,
) =>
  publishCheckedExit(harness, {
    batch,
    connectionId: publishingConnectionId,
    isBindingCurrent: alwaysCurrent,
  });

const settledValue = <A>(exit: Exit.Exit<A, unknown>): unknown =>
  Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause);

const makeTrustedTimeUncertain = async (harness: FinancialHarness) => {
  await harness.execute(
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
    [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
  );
  harness.readings.wallClockMilliseconds = financialStart - 600_000;
  harness.readings.monotonicMilliseconds = financialStart + 1_000;
};

const publish = async (
  harness: FinancialHarness,
  batch: ObservationBatch,
  publishingConnectionId = connectionId,
) => {
  const exit = await publishExit(harness, batch, publishingConnectionId);
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return exit.value;
};

const balanceRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT account_id, asset, available, held, execution_posture, provenance_binding_id, observed_at, recorded_at FROM stendar_books_balance_observations ORDER BY asset, observed_at',
  );

const auditRows = async (harness: FinancialHarness) =>
  (
    await harness.query(
      'SELECT id, scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records ORDER BY ordinal',
    )
  ).map(
    (row): Readonly<Record<string, unknown>> => ({
      ...row,
      evidence_json: JSON.parse(String(row.evidence_json)) as unknown,
    }),
  );

const booksTables = [
  'stendar_books_accounts',
  'stendar_books_instruments',
  'stendar_books_cash_observations',
  'stendar_books_holding_observations',
  'stendar_books_balance_observations',
  'stendar_books_contradictions',
] as const;

const booksRowCounts = async (harness: FinancialHarness) =>
  Object.fromEntries(
    await Promise.all(
      booksTables.map(
        async (table): Promise<readonly [string, unknown]> => [
          table,
          (await harness.query(`SELECT count(*) AS count FROM ${table}`))[0]?.count,
        ],
      ),
    ),
  );

const checkpointRows = (harness: FinancialHarness) =>
  harness.query('SELECT * FROM stendar_lifecycle_trusted_time_checkpoints');

afterEach(removeFinancialDatabases);

describe('connection observation publication', () => {
  it('publishes every balance of a first snapshot and appends one audit record scoped to the input workspace', async () => {
    await withBooksDatabase(async (harness) => {
      const result = await publish(harness, snapshot(firstBalances()));

      expect(result.kind).toBe('published');
      expect(await balanceRows(harness)).toEqual(
        [
          ['BTC', '0.5', '0.25'],
          ['USDC', '100', '0'],
        ].map(([asset, available, held]) => ({
          account_id: accountId,
          asset,
          available,
          held,
          execution_posture: posture,
          provenance_binding_id: connectionId,
          observed_at: firstObservedAt,
          recorded_at: recordedAt,
        })),
      );
      const audits = await auditRows(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        id: result.kind === 'published' ? result.auditRecordId : null,
        scope: workspace,
        event_type: 'books.connection-observation.published',
        actor_id: null,
        recorded_at: recordedAt,
      });
      expect(audits[0]?.id).toMatch(/^aud_[0-9a-f]{32}$/u);
    });
  });

  it('records audit evidence of the connection, connector, posture, observation time, and the four outcome counts, with no amount, asset, account, or credential', async () => {
    await withBooksDatabase(async (harness) => {
      await publish(harness, snapshot(firstBalances()));

      const [audit] = await auditRows(harness);
      expect(audit?.evidence_json).toEqual({
        connectionId,
        connectorId,
        executionPosture: posture,
        observedAt: firstObservedAt,
        recorded: 2,
        duplicates: 0,
        stale: 0,
        contradictions: 0,
        stendarAttribution: { actorId: null, subjectCredentialIds: [] },
      });
      const serialized = JSON.stringify(audit?.evidence_json);
      for (const disclosed of [accountId, 'BTC', 'USDC', '0.5', '0.25', '100']) {
        expect(serialized).not.toContain(disclosed);
      }
    });
  });

  it('returns unchanged for the same balances observed later, adding no books row and no audit record', async () => {
    await withBooksDatabase(async (harness) => {
      const balances = [balance('BTC', '0.5', '0.25'), balance('USDC', '100', '0')];
      await publish(harness, snapshot(balances));
      const booksBefore = await booksRowCounts(harness);
      const auditsBefore = await auditRows(harness);

      const result = await publish(
        harness,
        snapshot(
          balances.map((each) => ({
            ...each,
            provenance: { ...each.provenance, observedAt: secondObservedAt },
          })),
          secondObservedAt,
        ),
      );

      expect(result.kind).toBe('unchanged');
      expect(result.kind === 'unchanged' ? result.publication.balances : null).toEqual([
        { kind: 'duplicate', acceptedObservationId: matching.stringMatching(/^obs_/u) },
        { kind: 'duplicate', acceptedObservationId: matching.stringMatching(/^obs_/u) },
      ]);
      expect(await booksRowCounts(harness)).toEqual(booksBefore);
      expect(await auditRows(harness)).toEqual(auditsBefore);
    });
  });

  it('returns unchanged for an exact replay of a contradicting batch, adding no books row and no audit record', async () => {
    await withBooksDatabase(async (harness) => {
      await publish(harness, snapshot([balance('BTC', '1', '0')]));
      const contradicting = snapshot([balance('BTC', '2', '0')]);
      const first = await publish(harness, contradicting);
      const booksBefore = await booksRowCounts(harness);
      const auditsBefore = await auditRows(harness);
      expect(first.kind).toBe('published');
      expect(first.kind === 'published' ? first.publication.balances : null).toEqual([
        {
          kind: 'contradiction',
          acceptedObservationId: matching.stringMatching(/^obs_/u),
          contradictionId: matching.stringMatching(/^bcx_/u),
        },
      ]);
      expect(booksBefore.stendar_books_contradictions).toBe(1);
      expect(auditsBefore).toHaveLength(2);

      const replay = await publish(harness, contradicting);

      expect(replay.kind).toBe('unchanged');
      expect(replay.kind === 'unchanged' ? replay.publication.balances : null).toEqual(
        first.kind === 'published' ? first.publication.balances : undefined,
      );
      expect(replay.kind === 'unchanged' ? replay.publication.contradictionIds : null).toEqual([]);
      expect(await booksRowCounts(harness)).toEqual(booksBefore);
      expect(await auditRows(harness)).toEqual(auditsBefore);
    });
  });
});

describe('connection observation outcome counts', () => {
  const evidenceOf = async (harness: FinancialHarness) =>
    (await auditRows(harness)).at(-1)?.evidence_json;

  const unmarked = (balances: readonly BatchBalance[]): ObservationBatch => ({
    ...snapshot(balances),
    completeBalanceSnapshots: [],
  });

  it('counts one recorded, duplicate, stale, and contradicting balance each in the audit evidence', async () => {
    await withBooksDatabase(async (harness) => {
      await publish(
        harness,
        unmarked([
          balance('BTC', '1', '0', secondObservedAt),
          balance('SOL', '5', '0', secondObservedAt),
          balance('USDC', '100', '0', secondObservedAt),
        ]),
      );

      const result = await publish(
        harness,
        unmarked([
          balance('BTC', '2', '0', secondObservedAt),
          balance('ETH', '3', '0', secondObservedAt),
          balance('SOL', '5', '0', firstObservedAt),
          balance('USDC', '100', '0', secondObservedAt),
        ]),
      );

      expect(result.kind).toBe('published');
      expect(await evidenceOf(harness)).toMatchObject({
        recorded: 1,
        duplicates: 1,
        stale: 1,
        contradictions: 1,
      });
    });
  });

  it('publishes and audits a batch with one new contradiction beside a replayed one, counting both contradicting balances', async () => {
    await withBooksDatabase(async (harness) => {
      await publish(
        harness,
        unmarked([
          balance('BTC', '1', '0', secondObservedAt),
          balance('ETH', '3', '0', secondObservedAt),
        ]),
      );
      await publish(harness, unmarked([balance('BTC', '2', '0', secondObservedAt)]));

      const result = await publish(
        harness,
        unmarked([
          balance('BTC', '2', '0', secondObservedAt),
          balance('ETH', '4', '0', secondObservedAt),
        ]),
      );

      expect(result.kind).toBe('published');
      expect(result.kind === 'published' ? result.publication.contradictionIds : null).toHaveLength(
        1,
      );
      expect((await booksRowCounts(harness)).stendar_books_contradictions).toBe(2);
      expect(await auditRows(harness)).toHaveLength(3);
      expect(await evidenceOf(harness)).toMatchObject({
        recorded: 0,
        duplicates: 0,
        stale: 0,
        contradictions: 2,
      });
    });
  });

  it('publishes and audits a complete snapshot that only zeroes omitted assets, counting each zero balance as recorded', async () => {
    await withBooksDatabase(async (harness) => {
      await publish(harness, snapshot(firstBalances()));

      const result = await publish(harness, snapshot([], secondObservedAt));

      expect(result.kind).toBe('published');
      expect(
        (await balanceRows(harness))
          .filter((row) => row.observed_at === secondObservedAt)
          .map((row) => [row.asset, row.available, row.held]),
      ).toEqual([
        ['BTC', '0', '0'],
        ['USDC', '0', '0'],
      ]);
      expect(await auditRows(harness)).toHaveLength(2);
      expect(await evidenceOf(harness)).toMatchObject({
        observedAt: secondObservedAt,
        recorded: 2,
        duplicates: 0,
        stale: 0,
        contradictions: 0,
      });
    });
  });

  it('publishes and audits a later account observation that refreshes the stored account row', async () => {
    await withBooksDatabase(async (harness) => {
      const accountAt = (observedAt: string): ObservationBatch => ({
        ...snapshot([]),
        accounts: [
          {
            accountId,
            executionPosture: posture,
            provenance: { bindingId: connectionId, sourceSequence: null, observedAt },
          },
        ],
        completeBalanceSnapshots: [],
      });
      await publish(harness, accountAt(firstObservedAt));

      const result = await publish(harness, accountAt(secondObservedAt));

      expect(result.kind).toBe('published');
      expect(await harness.query('SELECT observed_at FROM stendar_books_accounts')).toEqual([
        { observed_at: secondObservedAt },
      ]);
      expect(await auditRows(harness)).toHaveLength(2);
      expect(await evidenceOf(harness)).toMatchObject({ recorded: 1 });
    });
  });
});

describe('connection observation evidence for a batch with mixed observation times', () => {
  const evidenceObservedAt = async (harness: FinancialHarness) => {
    const evidence = (await auditRows(harness))[0]?.evidence_json;
    return typeof evidence === 'object' && evidence !== null && 'observedAt' in evidence
      ? evidence.observedAt
      : undefined;
  };

  it('records the latest observedAt among the facts, wherever it falls in the batch', async () => {
    await withBooksDatabase(async (harness) => {
      await publish(harness, {
        ...snapshot([]),
        balances: [
          balance('BTC', '0.5', '0.25', firstObservedAt),
          balance('ETH', '2', '0', thirdObservedAt),
          balance('USDC', '100', '0', secondObservedAt),
        ],
        completeBalanceSnapshots: [],
      });

      expect(await evidenceObservedAt(harness)).toBe(thirdObservedAt);
    });
  });

  it('records a snapshot marker observedAt when it is the latest in the batch', async () => {
    await withBooksDatabase(async (harness) => {
      await publish(harness, {
        ...snapshot([balance('BTC', '0.5', '0.25', firstObservedAt)], firstObservedAt),
        completeBalanceSnapshots: [
          marker(firstObservedAt),
          { ...marker(secondObservedAt), accountId: otherAccountId },
        ],
      });

      expect(await evidenceObservedAt(harness)).toBe(secondObservedAt);
    });
  });
});

describe('connection observation publication of a batch bound elsewhere', () => {
  const withoutProvenance = (): ObservationBatch => {
    const fact = balance('BTC', '0.5', '0.25');
    Reflect.deleteProperty(fact, 'provenance');
    return snapshot([fact]);
  };

  const withNumericBinding = (): ObservationBatch => {
    const fact = balance('BTC', '0.5', '0.25');
    Reflect.set(fact.provenance, 'bindingId', 42);
    return snapshot([fact]);
  };

  const withNullFact = (): ObservationBatch => {
    const batch = snapshot([balance('BTC', '0.5', '0.25')]);
    Reflect.set(batch, 'balances', [null]);
    return batch;
  };

  const publishHostileBatches = async (
    harness: FinancialHarness,
    hostile: readonly ObservationBatch[],
  ) => {
    const before = {
      books: await booksRowCounts(harness),
      balances: await balanceRows(harness),
      audits: await auditRows(harness),
      checkpoints: await checkpointRows(harness),
    };
    const failures: unknown[] = [];
    for (const batch of hostile) {
      const exit = await publishExit(harness, batch);
      failures.push(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value);
    }
    return {
      failures,
      before,
      after: {
        books: await booksRowCounts(harness),
        balances: await balanceRows(harness),
        audits: await auditRows(harness),
        checkpoints: await checkpointRows(harness),
      },
    };
  };

  const publishOtherConnection = (harness: FinancialHarness) =>
    publish(
      harness,
      {
        ...snapshot([balance('ETH', '2', '0', firstObservedAt, otherConnectionId)]),
        completeBalanceSnapshots: [marker(firstObservedAt, otherConnectionId)],
      },
      otherConnectionId,
    );

  it('throws invalid_batch and writes nothing when a balance, cash fact, or snapshot marker names another connection, including a marker-only batch', async () => {
    await withBooksDatabase(async (harness) => {
      await publishOtherConnection(harness);

      const result = await publishHostileBatches(harness, [
        snapshot([
          balance('BTC', '0.5', '0.25'),
          balance('USDC', '1', '0', firstObservedAt, otherConnectionId),
        ]),
        {
          ...snapshot([]),
          balances: [],
          completeBalanceSnapshots: [marker(secondObservedAt, otherConnectionId)],
        },
        {
          ...snapshot([balance('BTC', '0.5', '0.25')]),
          cash: [
            {
              accountId,
              asset: 'USD',
              amount: parseDecimal('10'),
              executionPosture: posture,
              provenance: {
                bindingId: otherConnectionId,
                sourceSequence: null,
                observedAt: firstObservedAt,
              },
            },
          ],
        },
      ]);

      expect(result.failures).toHaveLength(3);
      for (const failure of result.failures) {
        expect(failure).toBeInstanceOf(BooksPublicationInputError);
        expect(failure).toMatchObject({ reason: 'invalid_batch' });
      }
      expect(result.after).toEqual(result.before);
    });
  });

  it('throws invalid_batch and writes nothing when a fact has no provenance, a non-text binding, or is not an object', async () => {
    await withBooksDatabase(async (harness) => {
      await publishOtherConnection(harness);

      const result = await publishHostileBatches(harness, [
        withoutProvenance(),
        withNumericBinding(),
        withNullFact(),
      ]);

      expect(result.failures).toHaveLength(3);
      for (const failure of result.failures) {
        expect(failure).toBeInstanceOf(BooksPublicationInputError);
        expect(failure).toMatchObject({ reason: 'invalid_batch' });
      }
      expect(result.after).toEqual(result.before);
    });
  });
});

describe('connection observation publication for a binding that is no longer current', () => {
  const withdrawn = (): boolean => false;

  it('returns binding_inactive and writes no books row or audit record', async () => {
    await withBooksDatabase(async (harness) => {
      const exit = await publishCheckedExit(harness, {
        batch: snapshot(firstBalances()),
        connectionId,
        isBindingCurrent: withdrawn,
      });

      expect(settledValue(exit)).toEqual({ kind: 'binding_inactive' });
      expect(Object.values(await booksRowCounts(harness))).toEqual([0, 0, 0, 0, 0, 0]);
      expect(await auditRows(harness)).toEqual([]);
    });
  });

  it("evaluates the binding check on the publication's own write transaction, so a write made in the check commits with a publication and rolls back with a later input error", async () => {
    await withBooksDatabase(async (harness) => {
      await harness.execute('CREATE TABLE binding_check_sentinel (label TEXT NOT NULL)');
      const writingSentinel =
        (label: string) =>
        (context: TransactionContext): boolean => {
          harness.access.execute(context, 'INSERT INTO binding_check_sentinel (label) VALUES (?)', [
            label,
          ]);
          return true;
        };

      const rejected = await publishCheckedExit(harness, {
        batch: snapshot([balance('BTC', '0.5', '0.25', firstObservedAt, otherConnectionId)]),
        connectionId,
        isBindingCurrent: writingSentinel('rejected'),
      });
      const published = await publishCheckedExit(harness, {
        batch: snapshot(firstBalances()),
        connectionId,
        isBindingCurrent: writingSentinel('published'),
      });

      expect(settledValue(rejected)).toBeInstanceOf(BooksPublicationInputError);
      expect(settledValue(published)).toMatchObject({ kind: 'published' });
      expect(await harness.query('SELECT label FROM binding_check_sentinel')).toEqual([
        { label: 'published' },
      ]);
    });
  });

  it('returns clock_uncertain without consulting the binding check when trusted time is uncertain', async () => {
    await withBooksDatabase(async (harness) => {
      await makeTrustedTimeUncertain(harness);
      let checks = 0;

      const exit = await publishCheckedExit(harness, {
        batch: snapshot(firstBalances()),
        connectionId,
        isBindingCurrent: () => {
          checks += 1;
          return false;
        },
      });

      expect(settledValue(exit)).toEqual({ kind: 'clock_uncertain' });
      expect(checks).toBe(0);
    });
  });

  it('returns binding_inactive before validating the batch, so a batch bound elsewhere from a withdrawn binding writes nothing and raises no input error', async () => {
    await withBooksDatabase(async (harness) => {
      const exit = await publishCheckedExit(harness, {
        batch: snapshot([balance('BTC', '0.5', '0.25', firstObservedAt, otherConnectionId)]),
        connectionId,
        isBindingCurrent: withdrawn,
      });

      expect(settledValue(exit)).toEqual({ kind: 'binding_inactive' });
      expect(Object.values(await booksRowCounts(harness))).toEqual([0, 0, 0, 0, 0, 0]);
      expect(await auditRows(harness)).toEqual([]);
    });
  });
});

describe('connection observation publication under clock uncertainty', () => {
  it('returns clock_uncertain and writes no books row, audit record, or clock checkpoint', async () => {
    await withBooksDatabase(async (harness) => {
      await makeTrustedTimeUncertain(harness);
      const checkpointBefore = await checkpointRows(harness);

      const result = await publish(harness, snapshot([balance('BTC', '0.5', '0.25')]));

      expect(result).toEqual({ kind: 'clock_uncertain' });
      expect(Object.values(await booksRowCounts(harness))).toEqual([0, 0, 0, 0, 0, 0]);
      expect(await auditRows(harness)).toEqual([]);
      expect(await checkpointRows(harness)).toEqual(checkpointBefore);
    });
  });
});

describe('connection observation publication under storage faults', () => {
  const faultedBatch = (): ObservationBatch => ({
    ...snapshot(firstBalances()),
    cash: [
      {
        accountId,
        asset: 'USD',
        amount: parseDecimal('10'),
        executionPosture: posture,
        provenance: { bindingId: connectionId, sourceSequence: null, observedAt: firstObservedAt },
      },
    ],
  });

  it.each([
    { participant: 'the balance insert', table: 'stendar_books_balance_observations' },
    { participant: 'the audit append', table: 'stendar_audit_records' },
  ])(
    'a fault at $participant leaves no books row and no audit record from the call',
    async ({ table }) => {
      await withBooksDatabase(async (harness) => {
        await harness.execute(
          `CREATE TRIGGER injected_fault BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );

        const exit = await publishExit(harness, faultedBatch());

        expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value).toBeInstanceOf(
          StorageTransactionError,
        );
        expect(Object.values(await booksRowCounts(harness))).toEqual([0, 0, 0, 0, 0, 0]);
        expect(await auditRows(harness)).toEqual([]);
      });
    },
  );
});
