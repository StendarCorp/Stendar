import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Deferred, Effect, Fiber } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDecimal } from '@stendar/control/contracts';
import {
  RESERVATION_PERSISTENCE_DEFINITIONS,
  applyUncertaintyAllowance,
  capacityTotals,
  chargeLateUsage,
  chargeOpenUsage,
  commitActualUsage,
  listActiveReservations,
  listActiveReservationsForCapacity,
  readClosedLimits,
  releaseReservations,
  reserveCapacity,
  type ReservationPersistenceAccess,
  type SpentAmount,
} from '@stendar/control/authority/reservations/assembly';
import {
  ReservationInputError,
  capabilityControlCapacityRef,
  reservationId,
  type Capacity,
  type ReservationRequest,
  type UncertaintyAllowance,
} from '@stendar/control/authority/reservations';
import { standingAuthorizationId } from '@stendar/control/authority/standing-authorizations';
import {
  StoredFactError,
  attemptWrite as attemptInTransaction,
  damaged,
  type TransactionContext,
} from '@stendar/control/resources';
import { whileOpen } from './support/open-limits.js';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import { columnsOf } from './support/stored-columns.js';

const directories: string[] = [];
const hex = (digit: string): string => digit.repeat(32);
const decimal = parseDecimal;

const grantId = standingAuthorizationId(`sta_${hex('1')}`);
const grant: Capacity = { kind: 'standing_authorization', ref: grantId };
const budgetRule: Capacity = { kind: 'policy_rule', ref: 'daily_budget' };
const actionA = `act_${hex('a')}`;
const actionB = `act_${hex('b')}`;
const actionC = `act_${hex('c')}`;

const start = Date.parse('2026-10-08T12:00:00.000Z');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const rollingTen = { limit: decimal('10'), windowMilliseconds: day };
const rollingThree = { limit: 3, windowMilliseconds: day };

const request = (overrides: Partial<ReservationRequest> = {}): ReservationRequest => ({
  capacity: grant,
  notional: decimal('6'),
  count: 1,
  notionalLimit: rollingTen,
  countLimit: rollingThree,
  ...overrides,
});

const limitless: ReservationRequest = { capacity: grant, notional: decimal('6'), count: 1 };

interface Harness {
  readonly databasePath: string;
  readonly resource: SqliteTestDatabase;
  readonly access: ReservationPersistenceAccess;
}

const accessFor = (resource: SqliteTestDatabase): ReservationPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withDatabase = async <A>(operation: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-authority-reservations-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
        const access = accessFor(resource);
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of RESERVATION_PERSISTENCE_DEFINITIONS) {
              access.execute(context, definition.createStatement);
            }
          }),
        );
        return yield* Effect.promise(() => operation({ databasePath, resource, access }));
      }),
    ),
  );
};

const write = <A>(harness: Harness, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(
    harness.resource.write((context) =>
      Effect.try({ try: () => operation(context), catch: (cause) => cause }),
    ),
  );

const attemptWrite = <A>(harness: Harness, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(
    Effect.result(
      harness.resource.write((context) =>
        Effect.try({ try: () => operation(context), catch: (cause) => cause }),
      ),
    ),
  );

const read = <A>(harness: Harness, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(harness.resource.read((context) => Effect.sync(() => operation(context))));

const reserve = (
  harness: Harness,
  actionId: string,
  requests: readonly ReservationRequest[],
  now: number = start,
) =>
  write(harness, (context) =>
    reserveCapacity(context, {
      access: harness.access,
      actionId,
      requests,
      now,
      recordedAt: iso(now),
    }),
  );

const commit = (
  harness: Harness,
  actionId: string,
  notional: string,
  count: number,
  at: number = start,
) =>
  write(harness, (context) =>
    commitActualUsage(context, {
      access: harness.access,
      actionId,
      actual: { notional: decimal(notional), count },
      recordedAt: iso(at),
    }),
  );

const chargeLate = (harness: Harness, actionId: string, spent: SpentAmount) =>
  write(harness, (context) =>
    chargeLateUsage(context, {
      access: harness.access,
      actionId,
      spent,
      recordedAt: iso(start + 1_000),
    }),
  );

const release = (harness: Harness, actionId: string, at: number = start) =>
  write(harness, (context) =>
    releaseReservations(context, { access: harness.access, actionId, recordedAt: iso(at) }),
  );

const totals = (
  harness: Harness,
  input: {
    readonly capacity?: Capacity;
    readonly windowMilliseconds?: number | null;
    readonly now?: number;
    readonly excludeActionId?: string;
  } = {},
) =>
  read(harness, (context) =>
    capacityTotals(context, {
      access: harness.access,
      capacity: input.capacity ?? grant,
      windowMilliseconds: input.windowMilliseconds === undefined ? day : input.windowMilliseconds,
      now: input.now ?? start,
      ...(input.excludeActionId === undefined ? {} : { excludeActionId: input.excludeActionId }),
    }),
  );

const allowance = (
  harness: Harness,
  actionId: string,
  uncertainty: UncertaintyAllowance,
  now: number,
) =>
  write(harness, (context) =>
    applyUncertaintyAllowance(context, {
      access: harness.access,
      actionId,
      grantId,
      uncertainty,
      uncertainSince: start,
      now,
    }),
  );

const reservationRows = (harness: Harness, actionId: string) =>
  read(harness, (context) =>
    columnsOf(
      harness.access.queryRows(
        context,
        'SELECT status, resolved_at, allowance_applied FROM stendar_authority_reservations WHERE action_id = ? ORDER BY rowid',
        [actionId],
      ),
    ),
  );

const activeHolds = (harness: Harness, actionId: string) =>
  read(harness, (context) =>
    whileOpen(listActiveReservations(context, { access: harness.access, actionId })),
  );

const usageRows = (harness: Harness) =>
  read(harness, (context) =>
    columnsOf(
      harness.access.queryRows(
        context,
        'SELECT action_id, capacity_kind, capacity_ref, sequence, notional, count, above_limit, source, recorded_at FROM stendar_authority_usage ORDER BY rowid',
      ),
    ),
  );

const countReservations = async (harness: Harness): Promise<unknown> =>
  (
    await read(harness, (context) =>
      columnsOf(
        harness.access.queryRows(
          context,
          'SELECT count(*) AS total FROM stendar_authority_reservations',
        ),
      ),
    )
  )[0]?.total;

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('authority reservations and usage', () => {
  it('follows the worked example: reserve, reject an overspend, commit actual usage, reserve again, and release', async () => {
    await withDatabase(async (harness) => {
      const first = await reserve(harness, actionA, [request()]);
      expect(first.kind).toBe('reserved');
      expect(await totals(harness)).toEqual({ notional: '6', count: 1 });

      const rejected = await reserve(harness, actionB, [request({ notional: decimal('5') })]);
      expect(rejected).toEqual({ kind: 'insufficient', capacity: grant });
      expect(await reservationRows(harness, actionB)).toEqual([]);
      expect(await totals(harness)).toEqual({ notional: '6', count: 1 });

      const committed = await commit(harness, actionA, '5.94', 1, start + 1_000);
      expect(committed).toEqual([
        {
          actionId: actionA,
          capacity: grant,
          sequence: 1,
          notional: '5.94',
          count: 1,
          aboveLimit: false,
          source: 'outcome',
          recordedAt: iso(start + 1_000),
        },
      ]);
      expect(await reservationRows(harness, actionA)).toEqual([
        { status: 'consumed', resolved_at: iso(start + 1_000), allowance_applied: 0 },
      ]);
      expect(await usageRows(harness)).toHaveLength(1);
      expect(await totals(harness, { now: start + 1_000 })).toEqual({
        notional: '5.94',
        count: 1,
      });

      const second = await reserve(
        harness,
        actionB,
        [request({ notional: decimal('4') })],
        start + 2_000,
      );
      expect(second.kind).toBe('reserved');
      expect(await totals(harness, { now: start + 2_000 })).toEqual({
        notional: '9.94',
        count: 2,
      });

      const released = await release(harness, actionB, start + 3_000);
      expect(released).toBe(1);
      expect(await reservationRows(harness, actionB)).toEqual([
        { status: 'released', resolved_at: iso(start + 3_000), allowance_applied: 0 },
      ]);
      expect(await totals(harness, { now: start + 3_000 })).toEqual({
        notional: '5.94',
        count: 1,
      });
    });
  });

  it('writes no reservation for any capacity when a later capacity in the request list is insufficient', async () => {
    await withDatabase(async (harness) => {
      const result = await reserve(harness, actionA, [
        request(),
        request({
          capacity: budgetRule,
          notionalLimit: { limit: decimal('5'), windowMilliseconds: day },
        }),
      ]);
      expect(result).toEqual({ kind: 'insufficient', capacity: budgetRule });
      expect(await countReservations(harness)).toBe(0);
      expect(await totals(harness)).toEqual({ notional: '0', count: 0 });
    });
  });

  it('writes no reservation for any capacity when storage fails on a later reservation insert', async () => {
    await withDatabase(async (harness) => {
      await write(harness, (context) =>
        harness.resource
          .writeTransaction(context)
          .execute(
            "CREATE TRIGGER fail_policy_rule_reservation BEFORE INSERT ON stendar_authority_reservations WHEN NEW.capacity_kind = 'policy_rule' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
          ),
      );
      const result = await attemptWrite(harness, (context) =>
        reserveCapacity(context, {
          access: harness.access,
          actionId: actionA,
          requests: [request(), request({ capacity: budgetRule })],
          now: start,
          recordedAt: iso(start),
        }),
      );
      expect(result._tag).toBe('Failure');
      expect(await countReservations(harness)).toBe(0);
    });
  });

  it.each<[string, ReservationRequest]>([
    ['limits', request()],
    ['no limits', limitless],
  ])(
    'reuses the active reservation an action already holds for a capacity with %s without writing a second one',
    async (_shape, held) => {
      await withDatabase(async (harness) => {
        const first = await reserve(harness, actionA, [held]);
        const again = await reserve(harness, actionA, [held], start + 5_000);
        if (first.kind !== 'reserved' || again.kind !== 'reserved') {
          throw new Error('expected both reservations to succeed');
        }
        expect(again.reservations.map((reservation) => reservation.id)).toEqual(
          first.reservations.map((reservation) => reservation.id),
        );
        expect(await activeHolds(harness, actionA)).toEqual(first.reservations);
        expect(await totals(harness)).toEqual({ notional: '6', count: 1 });
      });
    },
  );

  it('counts committed notional from the same action and writes nothing when a later reserve exceeds the grant', async () => {
    await withDatabase(async (harness) => {
      const notionalLimit = { limit: decimal('10'), windowMilliseconds: day };
      const reserved = await reserve(harness, actionA, [
        request({ notional: decimal('8'), notionalLimit }),
      ]);
      expect(reserved.kind).toBe('reserved');
      await commit(harness, actionA, '8', 1);

      const again = await reserve(harness, actionA, [
        request({ notional: decimal('6'), notionalLimit }),
      ]);

      expect(again).toEqual({ kind: 'insufficient', capacity: grant });
      expect(await countReservations(harness)).toBe(1);
      expect(await totals(harness)).toEqual({ notional: '8', count: 1 });
      const active = await activeHolds(harness, actionA);
      expect(active).toEqual([]);
    });
  });

  it('counts committed count from the same action and writes nothing when a later reserve exceeds that limit', async () => {
    await withDatabase(async (harness) => {
      const notionalLimit = { limit: decimal('100'), windowMilliseconds: day };
      const countLimit = { limit: 1, windowMilliseconds: day };
      const reserved = await reserve(harness, actionA, [
        request({ notional: decimal('1'), notionalLimit, countLimit }),
      ]);
      expect(reserved.kind).toBe('reserved');
      await commit(harness, actionA, '1', 1);

      const again = await reserve(harness, actionA, [
        request({ notional: decimal('1'), notionalLimit, countLimit }),
      ]);

      expect(again).toEqual({ kind: 'insufficient', capacity: grant });
      expect(await countReservations(harness)).toBe(1);
      expect(await totals(harness)).toEqual({ notional: '1', count: 1 });
    });
  });

  it('refuses an identical request on another capacity that lacks room although the action holds one on the first', async () => {
    await withDatabase(async (harness) => {
      const grantHold = await reserve(harness, actionA, [request()]);
      const budgetFiller = await reserve(harness, actionB, [request({ capacity: budgetRule })]);
      if (grantHold.kind !== 'reserved' || budgetFiller.kind !== 'reserved') {
        throw new Error('expected both setup reservations to succeed');
      }

      const refused = await reserve(
        harness,
        actionA,
        [request({ capacity: budgetRule })],
        start + 5_000,
      );

      expect(refused).toEqual({ kind: 'insufficient', capacity: budgetRule });
      expect(await activeHolds(harness, actionA)).toEqual(grantHold.reservations);
    });
  });

  it('reserves an identical request on another capacity as a separate hold', async () => {
    await withDatabase(async (harness) => {
      const grantHold = await reserve(harness, actionA, [request()]);
      if (grantHold.kind !== 'reserved') throw new Error('expected the grant reservation');

      const reserved = await reserve(
        harness,
        actionA,
        [request({ capacity: budgetRule })],
        start + 5_000,
      );

      if (reserved.kind !== 'reserved') throw new Error('expected the budget reservation');
      expect(reserved.reservations.map((reservation) => reservation.capacity)).toEqual([
        budgetRule,
      ]);
      expect(await activeHolds(harness, actionA)).toEqual([
        ...grantHold.reservations,
        ...reserved.reservations,
      ]);
      expect(await totals(harness, { capacity: budgetRule })).toEqual({ notional: '6', count: 1 });
      expect(await totals(harness)).toEqual({ notional: '6', count: 1 });
    });
  });

  it.each<[string, ReservationRequest, ReservationRequest]>([
    ['asks for a larger notional', request(), request({ notional: decimal('8') })],
    ['asks for a smaller notional', request(), request({ notional: decimal('4') })],
    ['asks for a larger count', request(), request({ count: 2 })],
    ['adds a notional limit', { ...limitless, countLimit: rollingThree }, request()],
    ['adds a count limit', { ...limitless, notionalLimit: rollingTen }, request()],
    ['drops the notional limit', request(), { ...limitless, countLimit: rollingThree }],
    ['drops the count limit', request(), { ...limitless, notionalLimit: rollingTen }],
    [
      'changes the notional limit window',
      request(),
      request({ notionalLimit: { limit: decimal('10'), windowMilliseconds: day / 2 } }),
    ],
    [
      'changes the count limit window',
      request(),
      request({ countLimit: { limit: 3, windowMilliseconds: day / 2 } }),
    ],
    [
      'changes the notional limit value',
      request(),
      request({ notionalLimit: { limit: decimal('20'), windowMilliseconds: day } }),
    ],
    [
      'changes the count limit value',
      request(),
      request({ countLimit: { limit: 5, windowMilliseconds: day } }),
    ],
  ])('refuses a retry that %s and keeps the stored hold', async (_name, held, retry) => {
    await withDatabase(async (harness) => {
      const first = await reserve(harness, actionA, [held]);
      if (first.kind !== 'reserved') throw new Error('expected the first reservation');

      const again = await reserve(harness, actionA, [retry], start + 5_000);

      expect(again).toEqual({ kind: 'insufficient', capacity: grant });
      expect(await activeHolds(harness, actionA)).toEqual(first.reservations);
      expect(await totals(harness)).toEqual({ notional: '6', count: 1 });
    });
  });

  it('keeps an unresolved reservation counted after any amount of simulated time', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request()]);
      const tenYearsLater = start + 3_650 * day;
      expect(await totals(harness, { now: tenYearsLater, windowMilliseconds: 60_000 })).toEqual({
        notional: '6',
        count: 1,
      });
      const active = await activeHolds(harness, actionA);
      expect(active.map((reservation) => reservation.status)).toEqual(['active']);
    });
  });

  it('excludes the notional of a reservation under a bounded allowance only after its grace period and only within its bound, and keeps counting its orders', async () => {
    await withDatabase(async (harness) => {
      const bounded: UncertaintyAllowance = {
        kind: 'bounded',
        notional: decimal('5'),
        graceMilliseconds: 60_000,
      };
      const generous = { limit: decimal('100'), windowMilliseconds: day };
      await reserve(harness, actionA, [
        request({ notional: decimal('4'), notionalLimit: generous }),
      ]);
      await reserve(harness, actionB, [
        request({ notional: decimal('4'), notionalLimit: generous }),
      ]);

      expect(await allowance(harness, actionA, bounded, start + 59_999)).toEqual({
        applied: false,
      });
      expect(await totals(harness, { now: start + 59_999 })).toEqual({ notional: '8', count: 2 });

      expect(await allowance(harness, actionA, bounded, start + 60_000)).toEqual({
        applied: true,
        notional: '4',
      });
      expect(await totals(harness, { now: start + 60_000 })).toEqual({ notional: '4', count: 2 });

      expect(await allowance(harness, actionB, bounded, start + 60_000)).toEqual({
        applied: false,
      });
      expect(await totals(harness, { now: start + 60_000 })).toEqual({ notional: '4', count: 2 });
      expect(await reservationRows(harness, actionB)).toEqual([
        { status: 'active', resolved_at: null, allowance_applied: 0 },
      ]);
    });
  });

  it('applies an unbounded allowance immediately because it carries no grace period, and keeps counting the order', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request()]);
      expect(await allowance(harness, actionA, { kind: 'unbounded' }, start)).toEqual({
        applied: true,
        notional: '6',
      });
      expect(await totals(harness)).toEqual({ notional: '0', count: 1 });
    });
  });

  it('reports applied only when the call itself marks a reservation', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request()]);
      const later = start + day;
      expect(await allowance(harness, actionA, { kind: 'none' }, later)).toEqual({
        applied: false,
      });
      expect(await allowance(harness, actionC, { kind: 'unbounded' }, later)).toEqual({
        applied: false,
      });
      expect(await allowance(harness, actionA, { kind: 'unbounded' }, later)).toEqual({
        applied: true,
        notional: '6',
      });
      expect(await allowance(harness, actionA, { kind: 'unbounded' }, later)).toEqual({
        applied: false,
      });
    });
  });

  it('applies a bounded allowance that lands exactly on its bound and refuses one past it', async () => {
    await withDatabase(async (harness) => {
      const bounded: UncertaintyAllowance = {
        kind: 'bounded',
        notional: decimal('5'),
        graceMilliseconds: 0,
      };
      const generous = { limit: decimal('100'), windowMilliseconds: day };
      await reserve(harness, actionA, [
        request({ notional: decimal('2'), notionalLimit: generous }),
      ]);
      await reserve(harness, actionB, [
        request({ notional: decimal('3'), notionalLimit: generous }),
      ]);
      await reserve(harness, actionC, [
        request({ notional: decimal('0.01'), notionalLimit: generous }),
      ]);

      expect(await allowance(harness, actionA, bounded, start)).toEqual({
        applied: true,
        notional: '2',
      });
      expect(await allowance(harness, actionB, bounded, start)).toEqual({
        applied: true,
        notional: '3',
      });
      expect(await allowance(harness, actionC, bounded, start)).toEqual({ applied: false });
      expect(await reservationRows(harness, actionB)).toEqual([
        { status: 'active', resolved_at: null, allowance_applied: 1 },
      ]);
      expect(await reservationRows(harness, actionC)).toEqual([
        { status: 'active', resolved_at: null, allowance_applied: 0 },
      ]);
    });
  });

  it('returns a new reservation with its allowance not yet applied', async () => {
    await withDatabase(async (harness) => {
      const reserved = await reserve(harness, actionA, [request()]);
      if (reserved.kind !== 'reserved') throw new Error('expected the reservation');

      expect(reserved.reservations.map((reservation) => reservation.allowanceApplied)).toEqual([
        false,
      ]);
    });
  });

  it("charges a late total less everything the action used under each limit, and never counts another action's usage", async () => {
    await withDatabase(async (harness) => {
      const both = [limitless, { ...limitless, capacity: budgetRule }];
      await reserve(harness, actionA, both);
      await commit(harness, actionA, '6', 1);
      await reserve(harness, actionB, [limitless]);
      await commit(harness, actionB, '9', 1);
      const added = await chargeLate(harness, actionA, { kind: 'added', notional: decimal('1.5') });
      expect(added.map(({ capacity, notional, count }) => [capacity, notional, count])).toEqual([
        [grant, '1.5', 0],
        [budgetRule, '1.5', 0],
      ]);

      const total = await chargeLate(harness, actionA, {
        kind: 'total',
        notional: decimal('7.75'),
        count: 3,
      });

      expect(total.map(({ capacity, notional, count }) => [capacity, notional, count])).toEqual([
        [grant, '0.25', 2],
        [budgetRule, '0.25', 2],
      ]);
      expect(await totals(harness, { now: start + 1_000 })).toEqual({
        notional: '16.75',
        count: 4,
      });
      expect(await totals(harness, { capacity: budgetRule, now: start + 1_000 })).toEqual({
        notional: '7.75',
        count: 3,
      });
    });
  });

  it('records contradicting usage above the limit truthfully and leaves earlier usage unchanged', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request()]);
      await commit(harness, actionA, '5.94', 1);
      await reserve(harness, actionB, [request({ notional: decimal('4') })]);
      await commit(harness, actionB, '4', 1);
      expect(await totals(harness)).toEqual({ notional: '9.94', count: 2 });
      const earlier = await usageRows(harness);

      const contradiction = await chargeLate(harness, actionA, {
        kind: 'added',
        notional: decimal('3'),
      });

      expect(contradiction).toEqual([
        {
          actionId: actionA,
          capacity: grant,
          sequence: 2,
          notional: '3',
          count: 0,
          aboveLimit: true,
          source: 'contradiction',
          recordedAt: iso(start + 1_000),
        },
      ]);
      const after = await usageRows(harness);
      expect(after.slice(0, earlier.length)).toEqual(earlier);
      expect(after[earlier.length]).toMatchObject({ above_limit: 1, source: 'contradiction' });
      expect(await totals(harness, { now: start + 1_000 })).toEqual({
        notional: '12.94',
        count: 2,
      });
    });
  });

  it('marks committed outcome usage above the limit when actual usage exceeds the stored limit', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request({ notional: decimal('4') })]);
      await commit(harness, actionA, '4', 1);
      await reserve(harness, actionB, [request()]);
      const committed = await commit(harness, actionB, '7', 1);
      expect(committed.map((usage) => usage.aboveLimit)).toEqual([true]);
      expect(await totals(harness)).toEqual({ notional: '11', count: 2 });
    });
  });

  it('excludes usage older than the rolling window and keeps usage recorded after now', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request({ notional: decimal('3') })]);
      await commit(harness, actionA, '3', 1);
      expect(await totals(harness, { windowMilliseconds: 60_000, now: start + 59_999 })).toEqual({
        notional: '3',
        count: 1,
      });
      expect(await totals(harness, { windowMilliseconds: 60_000, now: start + 70_000 })).toEqual({
        notional: '0',
        count: 0,
      });
      expect(await totals(harness, { windowMilliseconds: null, now: start + 70_000 })).toEqual({
        notional: '3',
        count: 1,
      });
      expect(await totals(harness, { windowMilliseconds: 60_000, now: start - 120_000 })).toEqual({
        notional: '3',
        count: 1,
      });
    });
  });

  it('checks each limit against the totals of its own window', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [{ capacity: grant, notional: decimal('3'), count: 1 }]);
      await commit(harness, actionA, '3', 1);
      const now = start + 70_000;
      const notionalLimit = { limit: decimal('10'), windowMilliseconds: 60_000 };
      const candidate = { capacity: grant, notional: decimal('5'), count: 1, notionalLimit };

      const tight = await reserve(
        harness,
        actionB,
        [{ ...candidate, countLimit: { limit: 1, windowMilliseconds: day } }],
        now,
      );
      expect(tight).toEqual({ kind: 'insufficient', capacity: grant });

      const loose = await reserve(
        harness,
        actionB,
        [{ ...candidate, countLimit: { limit: 2, windowMilliseconds: day } }],
        now,
      );
      expect(loose.kind).toBe('reserved');
    });
  });

  it('excludes the named action from capacity totals so its own reservation is not counted twice', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request()]);
      expect(await totals(harness, { excludeActionId: actionA })).toEqual({
        notional: '0',
        count: 0,
      });
      expect(await totals(harness)).toEqual({ notional: '6', count: 1 });
    });
  });

  it("keeps an action's committed usage in capacity totals when that action's active reservation is excluded", async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request({ notional: decimal('8') })]);
      await commit(harness, actionA, '8', 1);
      const later = await reserve(harness, actionA, [request({ notional: decimal('1') })]);
      expect(later.kind).toBe('reserved');
      expect(await totals(harness)).toEqual({ notional: '9', count: 2 });
      expect(await totals(harness, { excludeActionId: actionA })).toEqual({
        notional: '8',
        count: 1,
      });
    });
  });

  it('lists only active reservations for an action and for a capacity', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [
        request({ notional: decimal('1') }),
        request({ capacity: budgetRule, notional: decimal('1') }),
      ]);
      await reserve(harness, actionB, [request({ notional: decimal('1') })]);
      await commit(harness, actionB, '1', 1);

      const forAction = await activeHolds(harness, actionA);
      expect(forAction.map((reservation) => reservation.capacity)).toEqual([grant, budgetRule]);

      const forCapacity = await read(harness, (context) =>
        whileOpen(
          listActiveReservationsForCapacity(context, { access: harness.access, capacity: grant }),
        ),
      );
      expect(forCapacity.map((reservation) => reservation.actionId)).toEqual([actionA]);
    });
  });

  it.each<[string, string, readonly unknown[], string]>([
    ['the same capacity twice', actionA, [request(), request()], 'requests'],
    ['a non-canonical notional', actionA, [{ ...request(), notional: '6.0' }], 'requests'],
    [
      'a short standing authorization ID',
      actionA,
      [{ ...request(), capacity: { kind: 'standing_authorization', ref: 'sta_short' } }],
      'requests',
    ],
    [
      'a standing authorization ID with leading text',
      actionA,
      [{ ...request(), capacity: { kind: 'standing_authorization', ref: `x${grantId}` } }],
      'requests',
    ],
    [
      'a standing authorization ID with trailing text',
      actionA,
      [{ ...request(), capacity: { kind: 'standing_authorization', ref: `${grantId}x` } }],
      'requests',
    ],
    [
      'a zero limit window',
      actionA,
      [{ ...request(), notionalLimit: { limit: decimal('10'), windowMilliseconds: 0 } }],
      'requests',
    ],
    ['an action ID with leading text', `x${actionA}`, [request()], 'actionId'],
    ['an action ID with trailing text', `${actionA}x`, [request()], 'actionId'],
  ])(
    'rejects a reservation request with %s before writing anything',
    async (_case, actionId, requests, field) => {
      await withDatabase(async (harness) => {
        const result = await attemptWrite(harness, (context) =>
          reserveCapacity(context, {
            access: harness.access,
            actionId,
            requests: requests as readonly ReservationRequest[],
            now: start,
            recordedAt: iso(start),
          }),
        );

        if (result._tag !== 'Failure') throw new Error('expected the request to be rejected');
        expect(result.failure).toBeInstanceOf(ReservationInputError);
        expect(result.failure).toMatchObject({ field });
        expect(await countReservations(harness)).toBe(0);
      });
    },
  );

  it('accepts a recorded time with a UTC offset and stores it as given', async () => {
    await withDatabase(async (harness) => {
      const recordedAt = '2026-10-08T14:00:00.000+02:00';
      const reserved = await write(harness, (context) =>
        reserveCapacity(context, {
          access: harness.access,
          actionId: actionA,
          requests: [request()],
          now: start,
          recordedAt,
        }),
      );

      if (reserved.kind !== 'reserved') throw new Error('expected the reservation');
      expect(reserved.reservations.map((reservation) => reservation.createdAt)).toEqual([
        recordedAt,
      ]);
      expect(await activeHolds(harness, actionA)).toEqual(reserved.reservations);
    });
  });

  it.each([
    ['a short identifier', 'rsv_short'],
    ['leading text', `x rsv_${hex('1')}`],
    ['trailing text', `rsv_${hex('1')} x`],
  ])('refuses a reservation ID with %s', (_case, value) => {
    expect(() => reservationId(value)).toThrow(TypeError);
  });
});

const bindingId = `con_${hex('d')}`;
const liveNotional: Capacity = {
  kind: 'capability_control',
  ref: capabilityControlCapacityRef(bindingId, 'rollingNotional'),
};

describe('authority reservations for capability_control capacities', () => {
  it('names a capability_control capacity by its connection binding ID and limit and refuses any other binding or limit', () => {
    expect(capabilityControlCapacityRef(bindingId, 'rollingNotional')).toBe(
      `con_${hex('d')}:rollingNotional`,
    );
    expect(capabilityControlCapacityRef(bindingId, 'rollingOrderCount')).toBe(
      `con_${hex('d')}:rollingOrderCount`,
    );
    const hostile: readonly (readonly [unknown, unknown])[] = [
      [`sta_${hex('d')}`, 'rollingNotional'],
      [`con_${hex('D')}`, 'rollingNotional'],
      [`con_${hex('d')}0`, 'rollingNotional'],
      [`con_${hex('d')}:rollingNotional`, 'rollingNotional'],
      [bindingId, 'perOrderNotional'],
      [bindingId, 'rollingnotional'],
      [bindingId, ''],
    ];
    for (const [candidate, limit] of hostile) {
      expect(() =>
        capabilityControlCapacityRef(
          candidate as string,
          limit as Parameters<typeof capabilityControlCapacityRef>[1],
        ),
      ).toThrow(TypeError);
    }
  });

  it('reserves, rejects an overspend, commits actual usage, reserves again, and releases a rollingNotional capability_control capacity as the grant worked example does', async () => {
    await withDatabase(async (harness) => {
      const liveRequest = (notional: string): ReservationRequest =>
        request({ capacity: liveNotional, notional: decimal(notional), countLimit: undefined });

      const first = await reserve(harness, actionA, [liveRequest('6')]);
      expect(first.kind).toBe('reserved');
      expect(await totals(harness, { capacity: liveNotional })).toEqual({
        notional: '6',
        count: 1,
      });

      const rejected = await reserve(harness, actionB, [liveRequest('5')]);
      expect(rejected).toEqual({ kind: 'insufficient', capacity: liveNotional });
      expect(await reservationRows(harness, actionB)).toEqual([]);

      const committed = await commit(harness, actionA, '5.94', 1, start + 1_000);
      expect(committed).toEqual([
        {
          actionId: actionA,
          capacity: liveNotional,
          sequence: 1,
          notional: '5.94',
          count: 1,
          aboveLimit: false,
          source: 'outcome',
          recordedAt: iso(start + 1_000),
        },
      ]);
      expect(await reservationRows(harness, actionA)).toEqual([
        { status: 'consumed', resolved_at: iso(start + 1_000), allowance_applied: 0 },
      ]);
      expect(await usageRows(harness)).toEqual([
        {
          action_id: actionA,
          capacity_kind: 'capability_control',
          capacity_ref: `con_${hex('d')}:rollingNotional`,
          sequence: 1,
          notional: '5.94',
          count: 1,
          above_limit: 0,
          source: 'outcome',
          recorded_at: iso(start + 1_000),
        },
      ]);

      const second = await reserve(harness, actionB, [liveRequest('4')], start + 2_000);
      expect(second.kind).toBe('reserved');
      expect(await totals(harness, { capacity: liveNotional, now: start + 2_000 })).toEqual({
        notional: '9.94',
        count: 2,
      });

      const released = await release(harness, actionB, start + 3_000);
      expect(released).toBe(1);
      expect(await totals(harness, { capacity: liveNotional, now: start + 3_000 })).toEqual({
        notional: '5.94',
        count: 1,
      });
      expect(await totals(harness, { capacity: grant, now: start + 3_000 })).toEqual({
        notional: '0',
        count: 0,
      });
    });
  });

  it('admits exactly one rollingNotional capability_control reservation when separate database handles overlap writes that exceed its limit', async () => {
    await withDatabase(async (harness) => {
      const outcomes = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const other = yield* openSqliteTestDatabase(harness.databasePath, 1_000);
            const otherHarness: Harness = { ...harness, resource: other, access: accessFor(other) };
            const liveRequest = request({
              capacity: liveNotional,
              notional: decimal('6'),
              countLimit: undefined,
            });
            const held = yield* Deferred.make<void, unknown>();
            const release = yield* Deferred.make<void>();
            const first = yield* Effect.forkChild(
              harness.resource
                .write((context) =>
                  Effect.gen(function* () {
                    const reservation = yield* Effect.try({
                      try: () =>
                        reserveCapacity(context, {
                          access: harness.access,
                          actionId: actionA,
                          requests: [liveRequest],
                          now: start,
                          recordedAt: iso(start),
                        }),
                      catch: (cause) => cause,
                    });
                    yield* Deferred.succeed(held, undefined);
                    yield* Deferred.await(release);
                    return reservation;
                  }),
                )
                .pipe(Effect.onError((cause) => Deferred.failCause(held, cause))),
            );
            const second = yield* Effect.gen(function* () {
              yield* Deferred.await(held);
              return yield* Effect.result(
                otherHarness.resource.write((context) =>
                  Effect.try({
                    try: () =>
                      reserveCapacity(context, {
                        access: otherHarness.access,
                        actionId: actionB,
                        requests: [liveRequest],
                        now: start,
                        recordedAt: iso(start),
                      }),
                    catch: (cause) => cause,
                  }),
                ),
              );
            }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
            return { first: yield* Fiber.join(first), second };
          }),
        ),
      );

      expect(outcomes.first.kind).toBe('reserved');
      expect(outcomes.second).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'StorageTransactionError',
          kind: 'busy',
          cause: { code: 'SQLITE_BUSY' },
        },
      });
      expect(await countReservations(harness)).toBe(1);
      expect(await reservationRows(harness, actionB)).toEqual([]);
      expect(await totals(harness, { capacity: liveNotional })).toEqual({
        notional: '6',
        count: 1,
      });
    });
  });

  it('refuses a rollingOrderCount capability_control reservation that would exceed its count limit and writes nothing for it', async () => {
    await withDatabase(async (harness) => {
      const liveCount: Capacity = {
        kind: 'capability_control',
        ref: capabilityControlCapacityRef(bindingId, 'rollingOrderCount'),
      };
      const countRequest: ReservationRequest = {
        capacity: liveCount,
        notional: decimal('1'),
        count: 1,
        countLimit: { limit: 1, windowMilliseconds: day },
      };
      expect((await reserve(harness, actionA, [countRequest])).kind).toBe('reserved');
      await commit(harness, actionA, '1', 1);

      const second = await reserve(harness, actionB, [countRequest], start + 1_000);

      expect(second).toEqual({ kind: 'insufficient', capacity: liveCount });
      expect(await reservationRows(harness, actionB)).toEqual([]);
      expect(await totals(harness, { capacity: liveCount, now: start + day })).toEqual({
        notional: '0',
        count: 0,
      });
    });
  });

  it('writes no grant reservation when the capability_control capacity later in the same request is insufficient', async () => {
    await withDatabase(async (harness) => {
      const generous = { limit: decimal('100'), windowMilliseconds: day };
      const result = await reserve(harness, actionA, [
        request({ notionalLimit: generous }),
        request({
          capacity: liveNotional,
          countLimit: undefined,
          notionalLimit: { limit: decimal('5'), windowMilliseconds: day },
        }),
      ]);

      expect(result).toEqual({ kind: 'insufficient', capacity: liveNotional });
      expect(await countReservations(harness)).toBe(0);
    });
  });

  it('writes no reservation for any capacity when storage fails on the capability_control reservation insert', async () => {
    await withDatabase(async (harness) => {
      await write(harness, (context) =>
        harness.resource
          .writeTransaction(context)
          .execute(
            "CREATE TRIGGER fail_capability_control_reservation BEFORE INSERT ON stendar_authority_reservations WHEN NEW.capacity_kind = 'capability_control' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
          ),
      );

      const result = await attemptWrite(harness, (context) =>
        reserveCapacity(context, {
          access: harness.access,
          actionId: actionA,
          requests: [request(), request({ capacity: liveNotional, countLimit: undefined })],
          now: start,
          recordedAt: iso(start),
        }),
      );

      if (result._tag !== 'Failure')
        throw new Error('expected the storage fault to fail the write');
      expect(result.failure).toMatchObject({
        _tag: 'StorageTransactionError',
        cause: { message: 'injected storage fault' },
      });
      expect(await countReservations(harness)).toBe(0);
    });
  });

  it('commits actual usage to both the grant and the capability_control capacity an action holds and keeps both reservations when the usage write fails', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [
        request(),
        request({ capacity: liveNotional, countLimit: undefined }),
      ]);
      await write(harness, (context) =>
        harness.resource
          .writeTransaction(context)
          .execute(
            "CREATE TRIGGER fail_capability_control_usage BEFORE INSERT ON stendar_authority_usage WHEN NEW.capacity_kind = 'capability_control' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
          ),
      );

      const failed = await attemptWrite(harness, (context) =>
        commitActualUsage(context, {
          access: harness.access,
          actionId: actionA,
          actual: { notional: decimal('5'), count: 1 },
          recordedAt: iso(start + 1_000),
        }),
      );

      if (failed._tag !== 'Failure')
        throw new Error('expected the storage fault to fail the write');
      expect(failed.failure).toMatchObject({
        _tag: 'StorageTransactionError',
        cause: { message: 'injected storage fault' },
      });
      expect(await usageRows(harness)).toEqual([]);
      expect(await reservationRows(harness, actionA)).toEqual([
        { status: 'active', resolved_at: null, allowance_applied: 0 },
        { status: 'active', resolved_at: null, allowance_applied: 0 },
      ]);

      await write(harness, (context) =>
        harness.resource
          .writeTransaction(context)
          .execute('DROP TRIGGER fail_capability_control_usage'),
      );
      const committed = await commit(harness, actionA, '5', 1, start + 1_000);

      expect(committed.map((usage) => usage.capacity)).toEqual([grant, liveNotional]);
      expect(await totals(harness, { capacity: grant, now: start + 1_000 })).toEqual({
        notional: '5',
        count: 1,
      });
      expect(await totals(harness, { capacity: liveNotional, now: start + 1_000 })).toEqual({
        notional: '5',
        count: 1,
      });
    });
  });

  it('refuses a malformed capability_control capacity at the owner and at the table check before anything is written', async () => {
    await withDatabase(async (harness) => {
      const refs = [
        `con_${hex('d')}:perOrderNotional`,
        `con_${hex('D')}:rollingNotional`,
        `con_${hex('d').slice(1)}g:rollingNotional`,
        `sta_${hex('d')}:rollingNotional`,
        `con_${hex('d')}0:rollingNotional`,
        `con_${hex('d')}`,
        `con_${hex('d')}:rollingNotional:rollingNotional`,
        'daily_budget',
      ];
      for (const ref of refs) {
        const result = await attemptWrite(harness, (context) =>
          reserveCapacity(context, {
            access: harness.access,
            actionId: actionA,
            requests: [
              { ...request(), capacity: { kind: 'capability_control', ref } },
            ] as unknown as readonly ReservationRequest[],
            now: start,
            recordedAt: iso(start),
          }),
        );
        if (result._tag !== 'Failure') throw new Error(`expected ${ref} to be rejected`);
        expect(result.failure).toMatchObject({ _tag: 'ReservationInputError', field: 'requests' });

        const inserted = await attemptWrite(harness, (context) =>
          harness.access.execute(
            context,
            "INSERT INTO stendar_authority_usage (action_id, capacity_kind, capacity_ref, sequence, notional, count, above_limit, source, recorded_at) VALUES (?, 'capability_control', ?, 1, '1', 1, 0, 'outcome', ?)",
            [actionA, ref, iso(start)],
          ),
        );
        expect(inserted._tag).toBe('Failure');
      }
      const grantRefUnderLiveKind = await attemptWrite(harness, (context) =>
        harness.access.execute(
          context,
          "INSERT INTO stendar_authority_usage (action_id, capacity_kind, capacity_ref, sequence, notional, count, above_limit, source, recorded_at) VALUES (?, 'standing_authorization', ?, 1, '1', 1, 0, 'outcome', ?)",
          [actionA, `con_${hex('d')}:rollingNotional`, iso(start)],
        ),
      );
      expect(grantRefUnderLiveKind._tag).toBe('Failure');
      expect(await countReservations(harness)).toBe(0);
      expect(await usageRows(harness)).toEqual([]);
    });
  });
});

const tamper = (harness: Harness, sql: string, parameters: readonly string[]): void => {
  const database = new Database(harness.databasePath);
  try {
    database.pragma('ignore_check_constraints = ON');
    database.prepare(sql).run(...parameters);
  } finally {
    database.close();
  }
};

const columnDamages = {
  stendar_authority_reservations: {
    id: "'rsv_short'",
    action_id: "'act_short'",
    capacity_kind: "'unknown'",
    capacity_ref: "''",
    notional: "'6.0'",
    count: '-1',
    limit_notional: "'none'",
    notional_window_milliseconds: '0',
    limit_count: '-1',
    count_window_milliseconds: '0',
    status: "'unknown'",
    allowance_applied: '7',
    created_at: "'yesterday'",
    resolved_at: "'yesterday'",
  },
  stendar_authority_usage: {
    action_id: "'act_short'",
    capacity_kind: "'unknown'",
    capacity_ref: "''",
    sequence: '0',
    notional: "'6.0'",
    count: '-1',
    above_limit: '7',
    source: "'unknown'",
    recorded_at: "'yesterday'",
  },
} as const;

const damageCases = Object.entries(columnDamages).flatMap(([table, columns]) =>
  Object.entries(columns).map(([column, value]): readonly [string, string, string] => [
    table,
    column,
    value,
  ]),
);

const other: Capacity = { kind: 'policy_rule', ref: 'another_limit' };

const seedOneOfEach = async (harness: Harness): Promise<void> => {
  await reserve(harness, actionA, [request()]);
  await commit(harness, actionA, '1', 1);
  await reserve(harness, actionB, [{ ...limitless, capacity: other }]);
};

const damageOldest = (harness: Harness, table: string, column: string, value: string) =>
  tamper(
    harness,
    `UPDATE ${table} SET ${column} = ${value} WHERE rowid = (SELECT min(rowid) FROM ${table})`,
    [],
  );

describe('authority reservations while a stored amount cannot be read', () => {
  it.each(damageCases)(
    'closes every limit, holds nothing new and names the record, for a damaged %s.%s',
    async (table, column, value) => {
      await withDatabase(async (harness) => {
        await seedOneOfEach(harness);
        damageOldest(harness, table, column, value);
        const closed = {
          kind: 'limits_closed',
          unreadable: [
            {
              table,
              row: 1,
              ...(column === 'action_id' ? {} : { actionId: actionA }),
            },
          ],
        };

        expect(await totals(harness)).toEqual(closed);
        expect(await totals(harness, { capacity: other })).toEqual(closed);
        expect(await reserve(harness, actionC, [{ ...limitless, capacity: budgetRule }])).toEqual(
          closed,
        );
        expect(await countReservations(harness)).toBe(2);
        expect(await reserve(harness, actionC, [])).toEqual({ kind: 'reserved', reservations: [] });
        expect(await allowance(harness, actionB, { kind: 'unbounded' }, start)).toEqual({
          applied: false,
        });
      });
    },
  );

  it.each(damageCases)(
    'ends what another action holds, and records what it used as above the limit, for a damaged %s.%s',
    async (table, column, value) => {
      await withDatabase(async (harness) => {
        await seedOneOfEach(harness);
        await reserve(harness, actionC, [limitless]);
        damageOldest(harness, table, column, value);

        const used = await commit(harness, actionC, '2', 1);

        expect(used).toMatchObject([{ actionId: actionC, notional: '2', aboveLimit: true }]);
        expect(await release(harness, actionB)).toBe(1);
        expect(await reservationRows(harness, actionB)).toMatchObject([{ status: 'released' }]);
        expect(await reservationRows(harness, actionC)).toMatchObject([{ status: 'consumed' }]);
      });
    },
  );

  it.each(["''", "'unknown'"])(
    'ends a hold whose status reads %s, so that the limits open again',
    async (status) => {
      await withDatabase(async (harness) => {
        await reserve(harness, actionA, [request()]);
        damageOldest(harness, 'stendar_authority_reservations', 'status', status);
        expect(await totals(harness)).toMatchObject({ kind: 'limits_closed' });

        expect(await release(harness, actionA)).toBe(1);

        expect(await totals(harness)).toEqual({ notional: '0', count: 0 });
      });
    },
  );

  it('raises every limit that a row of the action names to the total spent, and leaves the unreadable row as it is', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [limitless, { ...limitless, capacity: budgetRule }]);
      damageOldest(harness, 'stendar_authority_reservations', 'notional', "'6.0'");

      const charged = await commit(harness, actionA, '5', 1);

      expect(charged).toMatchObject([
        { capacity: grant, notional: '5', count: 1, aboveLimit: true, source: 'outcome' },
        { capacity: budgetRule, notional: '5', count: 1, aboveLimit: true, source: 'outcome' },
      ]);
      expect(await reservationRows(harness, actionA)).toMatchObject([
        { status: 'active' },
        { status: 'consumed' },
      ]);
      expect(
        await chargeLate(harness, actionA, { kind: 'total', notional: decimal('7'), count: 1 }),
      ).toMatchObject([
        { capacity: grant, notional: '2', count: 0 },
        { capacity: budgetRule, notional: '2', count: 0 },
      ]);
    });
  });

  it('counts an unreadable used amount as nothing recorded, so a late total is charged whole', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [limitless]);
      await commit(harness, actionA, '5', 1);
      damageOldest(harness, 'stendar_authority_usage', 'notional', "'5.0'");

      expect(
        await chargeLate(harness, actionA, { kind: 'total', notional: decimal('7'), count: 1 }),
      ).toMatchObject([{ capacity: grant, sequence: 2, notional: '7', count: 1 }]);
    });
  });

  it.each([
    ['2', 3],
    ["'x'", 2],
    ['9007199254740993', 2],
  ])(
    'gives the next used amount a free number when the first one is stored as %s',
    async (stored, expected) => {
      await withDatabase(async (harness) => {
        await reserve(harness, actionA, [limitless]);
        await commit(harness, actionA, '5', 1);
        damageOldest(harness, 'stendar_authority_usage', 'sequence', stored);

        expect(
          await chargeLate(harness, actionA, { kind: 'added', notional: decimal('1') }),
        ).toMatchObject([{ sequence: expected }]);
      });
    },
  );

  it('tops an open order up to what it spent once its hold no longer covers it, and charges the whole amount when the hold cannot be read', async () => {
    await withDatabase(async (harness) => {
      const open = (spent: string) =>
        write(harness, (context) =>
          chargeOpenUsage(context, {
            access: harness.access,
            actionId: actionA,
            spent: decimal(spent),
            recordedAt: iso(start + 1_000),
          }),
        );
      await reserve(harness, actionA, [limitless]);
      expect(await open('6')).toEqual([]);
      expect(await open('7')).toMatchObject([{ notional: '1', count: 0, source: 'contradiction' }]);
      expect(await open('7')).toEqual([]);
      damageOldest(harness, 'stendar_authority_reservations', 'notional', "'6.0'");

      expect(await open('8')).toMatchObject([{ notional: '7', count: 0, aboveLimit: true }]);
    });
  });

  it('counts what the same transaction has just held, charged and released', async () => {
    await withDatabase(async (harness) => {
      const counted = await write(harness, (context) => {
        const { access } = harness;
        const recordedAt = iso(start);
        const after = (step: () => unknown) => {
          step();
          return capacityTotals(context, {
            access,
            capacity: grant,
            windowMilliseconds: day,
            now: start,
          });
        };
        const hold = (actionId: string) => () =>
          reserveCapacity(context, {
            access,
            actionId,
            requests: [request()],
            now: start,
            recordedAt,
          });
        const actual = { notional: decimal('2'), count: 1 };
        return [
          after(() => undefined),
          after(hold(actionA)),
          after(() =>
            commitActualUsage(context, { access, actionId: actionA, actual, recordedAt }),
          ),
          after(hold(actionB)),
          after(() => releaseReservations(context, { access, actionId: actionB, recordedAt })),
        ];
      });

      expect(counted).toEqual([
        { notional: '0', count: 0 },
        { notional: '6', count: 1 },
        { notional: '2', count: 1 },
        { notional: '8', count: 2 },
        { notional: '2', count: 1 },
      ]);
    });
  });

  it('counts a hold again when what released it is undone inside the same transaction', async () => {
    await withDatabase(async (harness) => {
      await reserve(harness, actionA, [request()]);

      const counted = await write(harness, (context) => {
        const { access } = harness;
        const heldNow = () =>
          capacityTotals(context, { access, capacity: grant, windowMilliseconds: day, now: start });
        const during = attemptInTransaction(
          context,
          (sql) => access.execute(context, sql),
          () => {
            releaseReservations(context, { access, actionId: actionA, recordedAt: iso(start) });
            expect(heldNow()).toEqual({ notional: '0', count: 0 });
            throw damaged(context, 'action', new StoredFactError({ message: 'invalid action' }));
          },
        );
        return { during: during.kind, after: heldNow() };
      });

      expect(counted).toEqual({ during: 'unreadable', after: { notional: '6', count: 1 } });
    });
  });

  it('looks again at the record it saw last, and reads everything once that record can be read', async () => {
    await withDatabase(async (harness) => {
      await seedOneOfEach(harness);
      const seen = { table: 'stendar_authority_usage', row: 1, actionId: actionA } as const;
      const closedNow = () =>
        read(harness, (context) =>
          readClosedLimits(context, { access: harness.access, lastSeen: seen }),
        );
      expect(await closedNow()).toBeNull();
      damageOldest(harness, 'stendar_authority_usage', 'notional', "'1.0'");
      expect(await closedNow()).toEqual({ kind: 'limits_closed', unreadable: [seen] });
      damageOldest(harness, 'stendar_authority_reservations', 'notional', "'6.0'");
      damageOldest(harness, 'stendar_authority_usage', 'notional', "'1'");

      expect(await closedNow()).toEqual({
        kind: 'limits_closed',
        unreadable: [{ table: 'stendar_authority_reservations', row: 1, actionId: actionA }],
      });
    });
  });
});
