import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOOKS_PERSISTENCE_DEFINITIONS,
  applyExchangeConsequences,
  publishObservations,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import { BooksConsequencesInputError } from '@stendar/control/books';
import { addDecimal, parseDecimal } from '@stendar/control/contracts';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

const directories: string[] = [];
const bindingId = 'verification-venue';
const posture = 'verification_fixture';
const actionIdentifier = `act_${'a'.repeat(32)}`;
const orderIdentifier = `ord_${'b'.repeat(32)}`;
const fillIdentifier = (index: number) => `fil_${String(index).repeat(32)}`;
const feeIdentifier = (index: number) => `fee_${String(index).repeat(32)}`;
const observedAt = (sequence: number) => `2026-10-07T12:00:0${String(sequence)}.000Z`;
const recordedAt = '2026-10-07T12:01:00.000Z';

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
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-consequences-'));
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

const apply = (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  consequences: unknown,
  at = recordedAt,
) =>
  Effect.runPromise(
    resource.write((context) =>
      Effect.sync(() =>
        applyExchangeConsequences(context, { access, consequences, recordedAt: at }),
      ),
    ),
  );

const rows = (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  sql: string,
) =>
  Effect.runPromise(resource.read((context) => Effect.sync(() => access.queryRows(context, sql))));

const fill = (index: number, quantity: string, price: string, fee = '0.01') => ({
  id: fillIdentifier(index),
  providerFillRef: `venue-fill-${String(index)}`,
  quantity,
  price,
  fee: { id: feeIdentifier(index), amount: fee, asset: 'USD' },
});

type OrderStatus = 'working' | 'filled' | 'partially_filled_terminal' | 'cancelled' | 'rejected';

const consequences = (input: {
  readonly sequence: number;
  readonly status?: OrderStatus;
  readonly side?: 'buy' | 'sell';
  readonly quantity?: string;
  readonly limitPrice?: string;
  readonly cancellationPending?: boolean;
  readonly timestampOnly?: boolean;
  readonly fills?: readonly ReturnType<typeof fill>[];
}) => {
  const status = input.status ?? 'working';
  return {
    executionPosture: posture,
    provenance: {
      bindingId,
      sourceSequence: input.timestampOnly === true ? null : input.sequence,
      observedAt: observedAt(input.sequence),
    },
    actionId: actionIdentifier,
    proposingPrincipalKind: 'agent',
    proposingPrincipalId: 'agent-1',
    order: {
      id: orderIdentifier,
      accountId: 'venue-account-1',
      instrumentId: 'VTK-USD',
      side: input.side ?? 'buy',
      orderType: 'limit',
      quantity: input.quantity ?? '10',
      limitPrice: input.limitPrice ?? '1',
      worstPrice: null,
      timeInForce: 'good_til_cancelled',
      status,
      cancellationPending: input.cancellationPending ?? false,
    },
    fills: input.fills ?? [],
    ...(status === 'working' ? {} : { terminalSummary: { status } }),
  };
};

const sixOfTen = async (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
) => {
  await apply(resource, access, consequences({ sequence: 1, fills: [fill(1, '4', '0.98')] }));
  await apply(resource, access, consequences({ sequence: 2, fills: [fill(2, '2', '1')] }));
  return apply(
    resource,
    access,
    consequences({ sequence: 3, status: 'partially_filled_terminal' }),
  );
};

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

const tableCounts = async (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
) => {
  const counts: Record<string, unknown> = {};
  for (const table of consequenceTables) {
    const [row] = await rows(resource, access, `SELECT COUNT(*) AS count FROM ${table}`);
    counts[table] = row?.count;
  }
  return counts;
};

const orderState = (resource: SqliteProductDatabaseResource, access: BooksPersistenceAccess) =>
  rows(
    resource,
    access,
    'SELECT status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds FROM stendar_books_orders',
  );

const contradictions = (resource: SqliteProductDatabaseResource, access: BooksPersistenceAccess) =>
  rows(
    resource,
    access,
    'SELECT contradiction_id, subject_kind, subject_id FROM stendar_books_contradictions ORDER BY rowid',
  );

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('books exchange consequences', () => {
  it('records six of ten as one order, two fills, two fees, and one six-unit acquisition at the rounded-up weighted price', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const terminal = await sixOfTen(resource, access);
      return {
        terminal,
        orders: await rows(
          resource,
          access,
          'SELECT order_id, status, filled_quantity, remaining_quantity, gross_proceeds FROM stendar_books_orders',
        ),
        fills: await rows(
          resource,
          access,
          'SELECT fill_id, quantity, price FROM stendar_books_fills ORDER BY fill_id',
        ),
        fees: await rows(
          resource,
          access,
          'SELECT fee_id, fill_id, asset, amount FROM stendar_books_fees ORDER BY fee_id',
        ),
        acquisitions: await rows(
          resource,
          access,
          'SELECT acquisition_id, order_id, base_asset, quantity, execution_price, acquired_at, fill_ids, fee_ids FROM stendar_books_acquisitions',
        ),
      };
    });

    expect(result.orders).toEqual([
      {
        order_id: orderIdentifier,
        status: 'partially_filled_terminal',
        filled_quantity: '6',
        remaining_quantity: '4',
        gross_proceeds: null,
      },
    ]);
    expect(result.fills).toEqual([
      { fill_id: fillIdentifier(1), quantity: '4', price: '0.98' },
      { fill_id: fillIdentifier(2), quantity: '2', price: '1' },
    ]);
    expect(result.fees).toEqual([
      { fee_id: feeIdentifier(1), fill_id: fillIdentifier(1), asset: 'USD', amount: '0.01' },
      { fee_id: feeIdentifier(2), fill_id: fillIdentifier(2), asset: 'USD', amount: '0.01' },
    ]);
    expect(result.acquisitions).toHaveLength(1);
    const acquisition = result.acquisitions[0];
    expect(acquisition).toMatchObject({
      order_id: orderIdentifier,
      base_asset: 'VTK',
      quantity: '6',
      execution_price: '0.986666666666666667',
      acquired_at: observedAt(2),
    });
    expect(JSON.parse(String(acquisition?.fill_ids))).toEqual([
      fillIdentifier(1),
      fillIdentifier(2),
    ]);
    expect(JSON.parse(String(acquisition?.fee_ids))).toEqual([feeIdentifier(1), feeIdentifier(2)]);
    expect(result.terminal.order).toEqual({ kind: 'updated', orderId: orderIdentifier });
    expect(result.terminal.acquisitionId).toBe(acquisition?.acquisition_id);
    expect(result.terminal.contradictionIds).toEqual([]);
  });

  it('reports replayed fills as duplicates and keeps one fee per fill totalling 0.02', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await sixOfTen(resource, access);
      const replay = await apply(
        resource,
        access,
        consequences({
          sequence: 3,
          status: 'partially_filled_terminal',
          fills: [fill(1, '4', '0.98'), fill(2, '2', '1')],
        }),
      );
      const fees = await rows(resource, access, 'SELECT fill_id, amount FROM stendar_books_fees');
      return { replay, fees, counts: await tableCounts(resource, access) };
    });

    expect(result.replay.fills).toEqual([
      {
        kind: 'duplicate',
        providerFillRef: 'venue-fill-1',
        fillId: fillIdentifier(1),
        feeId: feeIdentifier(1),
      },
      {
        kind: 'duplicate',
        providerFillRef: 'venue-fill-2',
        fillId: fillIdentifier(2),
        feeId: feeIdentifier(2),
      },
    ]);
    expect(result.replay.order).toEqual({ kind: 'unchanged', orderId: orderIdentifier });
    expect(result.replay.acquisitionId).toBeNull();
    expect(result.fees).toHaveLength(2);
    const total = result.fees.reduce(
      (sum, row) => addDecimal(sum, parseDecimal(row.amount)),
      parseDecimal('0'),
    );
    expect(total).toBe('0.02');
    expect(result.counts).toMatchObject({
      stendar_books_fills: 2,
      stendar_books_fees: 2,
      stendar_books_acquisitions: 1,
    });
  });

  it('keeps the acquisition free of cost-basis and lot fields and leaves holding observations unchanged', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() =>
            publishObservations(context, {
              access,
              recordedAt,
              batch: {
                accounts: [],
                instruments: [],
                cash: [],
                holdings: [
                  {
                    accountId: 'venue-account-1',
                    instrumentId: 'VTK-USD',
                    quantity: '3',
                    executionPosture: posture,
                    provenance: { bindingId, sourceSequence: 0, observedAt: observedAt(0) },
                  },
                ],
              },
            }),
          ),
        ),
      );
      const holdingsBefore = await rows(
        resource,
        access,
        'SELECT * FROM stendar_books_holding_observations',
      );
      await sixOfTen(resource, access);
      return {
        holdingsBefore,
        holdingsAfter: await rows(
          resource,
          access,
          'SELECT * FROM stendar_books_holding_observations',
        ),
        acquisitionColumns: await rows(
          resource,
          access,
          "SELECT name FROM pragma_table_info('stendar_books_acquisitions')",
        ),
      };
    });

    expect(result.holdingsBefore).toHaveLength(1);
    expect(result.holdingsAfter).toEqual(result.holdingsBefore);
    const columns = result.acquisitionColumns.map((row) => String(row.name));
    expect(columns).toContain('quantity');
    expect(columns.filter((name) => /cost|basis|lot/u.test(name))).toEqual([]);
  });

  it('records a sell of 3 filled at 2 with gross proceeds 6 and no acquisition', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const applied = await apply(
        resource,
        access,
        consequences({
          sequence: 1,
          side: 'sell',
          quantity: '3',
          limitPrice: '2',
          status: 'filled',
          fills: [fill(1, '3', '2')],
        }),
      );
      return {
        applied,
        order: await orderState(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.order).toEqual([
      {
        status: 'filled',
        cancellation_pending: 0,
        filled_quantity: '3',
        remaining_quantity: '0',
        gross_proceeds: '6',
      },
    ]);
    expect(result.applied.order).toEqual({ kind: 'recorded', orderId: orderIdentifier });
    expect(result.applied.acquisitionId).toBeNull();
    expect(result.counts).toMatchObject({ stendar_books_acquisitions: 0, stendar_books_fees: 1 });
  });

  it('records a fill that arrives while cancellation is pending and before a terminal status', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, consequences({ sequence: 1, fills: [fill(1, '4', '0.98')] }));
      const pending = await apply(
        resource,
        access,
        consequences({ sequence: 2, cancellationPending: true }),
      );
      const late = await apply(
        resource,
        access,
        consequences({ sequence: 3, cancellationPending: true, fills: [fill(2, '2', '1')] }),
      );
      return {
        pending,
        late,
        order: await orderState(resource, access),
        fills: await rows(
          resource,
          access,
          'SELECT fill_id FROM stendar_books_fills ORDER BY fill_id',
        ),
      };
    });

    expect(result.pending.order).toEqual({ kind: 'updated', orderId: orderIdentifier });
    expect(result.late.fills).toEqual([
      {
        kind: 'recorded',
        providerFillRef: 'venue-fill-2',
        fillId: fillIdentifier(2),
        feeId: feeIdentifier(2),
      },
    ]);
    expect(result.fills).toEqual([{ fill_id: fillIdentifier(1) }, { fill_id: fillIdentifier(2) }]);
    expect(result.order).toEqual([
      {
        status: 'working',
        cancellation_pending: 1,
        filled_quantity: '6',
        remaining_quantity: '4',
        gross_proceeds: null,
      },
    ]);
  });

  it('links every order, fill, fee, and acquisition row to the action, the proposing principal, and the posture', async () => {
    const linked = await withBooks(async ({ resource, access }) => {
      await sixOfTen(resource, access);
      const all = [];
      for (const table of consequenceTables.filter(
        (name) => name !== 'stendar_books_contradictions',
      )) {
        all.push(
          ...(await rows(
            resource,
            access,
            `SELECT '${table}' AS source, action_id, proposing_principal_kind, proposing_principal_id, execution_posture FROM ${table}`,
          )),
        );
      }
      return all;
    });

    expect(linked.map((row) => row.source)).toEqual([
      'stendar_books_orders',
      'stendar_books_fills',
      'stendar_books_fills',
      'stendar_books_fees',
      'stendar_books_fees',
      'stendar_books_acquisitions',
    ]);
    for (const row of linked) {
      expect(row).toMatchObject({
        action_id: actionIdentifier,
        proposing_principal_kind: 'agent',
        proposing_principal_id: 'agent-1',
        execution_posture: posture,
      });
    }
  });

  it('returns a contradiction and records a row when a call moves a terminal order to another status', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await sixOfTen(resource, access);
      const cancelled = await apply(
        resource,
        access,
        consequences({ sequence: 4, status: 'cancelled' }),
      );
      const working = await apply(resource, access, consequences({ sequence: 5 }));
      return {
        cancelled,
        working,
        order: await orderState(resource, access),
        contradictions: await contradictions(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.contradictions).toHaveLength(2);
    const [toCancelled, toWorking] = result.contradictions;
    expect(toCancelled).toMatchObject({ subject_kind: 'order', subject_id: orderIdentifier });
    expect(toWorking).toMatchObject({ subject_kind: 'order', subject_id: orderIdentifier });
    expect(result.cancelled.order).toEqual({
      kind: 'contradiction',
      orderId: orderIdentifier,
      contradictionId: toCancelled?.contradiction_id,
    });
    expect(result.working.order).toEqual({
      kind: 'contradiction',
      orderId: orderIdentifier,
      contradictionId: toWorking?.contradiction_id,
    });
    expect(result.cancelled.acquisitionId).toBeNull();
    expect(result.order).toEqual([
      {
        status: 'partially_filled_terminal',
        cancellation_pending: 0,
        filled_quantity: '6',
        remaining_quantity: '4',
        gross_proceeds: null,
      },
    ]);
    expect(result.counts).toMatchObject({ stendar_books_acquisitions: 1 });
  });

  it('records a late fill and its fee on a finished order with one order contradiction and leaves its status, filled quantity, and acquisition unchanged', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const finished = await sixOfTen(resource, access);
      const acquisitionsBefore = await rows(
        resource,
        access,
        'SELECT acquisition_id, quantity, fill_ids FROM stendar_books_acquisitions',
      );
      const late = await apply(
        resource,
        access,
        consequences({
          sequence: 4,
          status: 'partially_filled_terminal',
          fills: [fill(3, '1', '1')],
        }),
      );
      return {
        finished,
        acquisitionsBefore,
        late,
        order: await orderState(resource, access),
        lateFill: await rows(
          resource,
          access,
          `SELECT f.quantity, f.price, e.amount FROM stendar_books_fills f JOIN stendar_books_fees e ON e.fill_id = f.fill_id WHERE f.fill_id = '${fillIdentifier(3)}'`,
        ),
        acquisitionsAfter: await rows(
          resource,
          access,
          'SELECT acquisition_id, quantity, fill_ids FROM stendar_books_acquisitions',
        ),
        contradictions: await contradictions(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    const [recorded] = result.contradictions;
    expect(result.contradictions).toHaveLength(1);
    expect(recorded).toMatchObject({ subject_kind: 'order', subject_id: orderIdentifier });
    expect(result.late).toEqual({
      order: {
        kind: 'contradiction',
        orderId: orderIdentifier,
        contradictionId: recorded?.contradiction_id,
      },
      fills: [
        {
          kind: 'recorded',
          providerFillRef: 'venue-fill-3',
          fillId: fillIdentifier(3),
          feeId: feeIdentifier(3),
        },
      ],
      acquisitionId: null,
      contradictionIds: [recorded?.contradiction_id],
    });
    expect(result.lateFill).toEqual([{ quantity: '1', price: '1', amount: '0.01' }]);
    expect(result.order).toEqual([
      {
        status: 'partially_filled_terminal',
        cancellation_pending: 0,
        filled_quantity: '6',
        remaining_quantity: '4',
        gross_proceeds: null,
      },
    ]);
    expect(result.acquisitionsAfter).toEqual(result.acquisitionsBefore);
    expect(result.acquisitionsAfter).toMatchObject([
      { acquisition_id: result.finished.acquisitionId, quantity: '6' },
    ]);
    expect(result.counts).toMatchObject({
      stendar_books_fills: 3,
      stendar_books_fees: 3,
      stendar_books_acquisitions: 1,
    });
  });

  it('records a replayed late fill on a finished order once and reuses its order contradiction', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await sixOfTen(resource, access);
      const late = consequences({
        sequence: 4,
        status: 'partially_filled_terminal',
        fills: [fill(3, '1', '1')],
      });
      const first = await apply(resource, access, late);
      const replay = await apply(resource, access, late);
      return {
        first,
        replay,
        contradictions: await contradictions(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    const [recorded] = result.contradictions;
    expect(result.contradictions).toHaveLength(1);
    expect(result.replay.fills).toEqual([
      {
        kind: 'duplicate',
        providerFillRef: 'venue-fill-3',
        fillId: fillIdentifier(3),
        feeId: feeIdentifier(3),
      },
    ]);
    expect(result.replay.contradictionIds).toEqual([recorded?.contradiction_id]);
    expect(result.counts).toMatchObject({ stendar_books_fills: 3, stendar_books_fees: 3 });
  });

  it('records a late fill beyond the order quantity on a finished order as an order contradiction without a fill', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await sixOfTen(resource, access);
      const overfill = await apply(
        resource,
        access,
        consequences({
          sequence: 4,
          status: 'partially_filled_terminal',
          fills: [fill(3, '5', '1')],
        }),
      );
      return {
        overfill,
        order: await orderState(resource, access),
        contradictions: await contradictions(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    const [recorded] = result.contradictions;
    expect(result.contradictions).toHaveLength(1);
    expect(recorded).toMatchObject({ subject_kind: 'order', subject_id: orderIdentifier });
    expect(result.overfill.fills).toEqual([
      {
        kind: 'contradiction',
        providerFillRef: 'venue-fill-3',
        contradictionId: recorded?.contradiction_id,
      },
    ]);
    expect(result.order).toMatchObject([{ filled_quantity: '6', remaining_quantity: '4' }]);
    expect(result.counts).toMatchObject({
      stendar_books_fills: 2,
      stendar_books_fees: 2,
      stendar_books_acquisitions: 1,
    });
  });

  it('records a late fill reusing a provider reference with different terms on a finished order as a contradiction without a fill', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await sixOfTen(resource, access);
      const conflicting = await apply(
        resource,
        access,
        consequences({
          sequence: 4,
          status: 'partially_filled_terminal',
          fills: [{ ...fill(9, '1', '1'), providerFillRef: 'venue-fill-1' }],
        }),
      );
      return {
        conflicting,
        fills: await rows(
          resource,
          access,
          'SELECT fill_id, quantity FROM stendar_books_fills ORDER BY fill_id',
        ),
        contradictions: await contradictions(resource, access),
      };
    });

    const [recorded] = result.contradictions;
    expect(result.contradictions).toHaveLength(1);
    expect(recorded).toMatchObject({ subject_kind: 'order', subject_id: orderIdentifier });
    expect(result.conflicting.fills).toEqual([
      {
        kind: 'contradiction',
        providerFillRef: 'venue-fill-1',
        contradictionId: recorded?.contradiction_id,
      },
    ]);
    expect(result.fills).toEqual([
      { fill_id: fillIdentifier(1), quantity: '4' },
      { fill_id: fillIdentifier(2), quantity: '2' },
    ]);
  });

  it('keeps the first fill when a repeated provider fill reference carries a different quantity', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, consequences({ sequence: 1, fills: [fill(1, '4', '0.98')] }));
      const conflicting = await apply(
        resource,
        access,
        consequences({
          sequence: 2,
          fills: [{ ...fill(9, '5', '0.98'), providerFillRef: 'venue-fill-1' }],
        }),
      );
      return {
        conflicting,
        fills: await rows(resource, access, 'SELECT fill_id, quantity FROM stendar_books_fills'),
        contradictions: await contradictions(resource, access),
      };
    });

    expect(result.fills).toEqual([{ fill_id: fillIdentifier(1), quantity: '4' }]);
    expect(result.contradictions).toHaveLength(1);
    const [recorded] = result.contradictions;
    expect(recorded).toMatchObject({ subject_kind: 'fill', subject_id: fillIdentifier(1) });
    expect(result.conflicting.fills).toEqual([
      {
        kind: 'contradiction',
        providerFillRef: 'venue-fill-1',
        contradictionId: recorded?.contradiction_id,
      },
    ]);
  });

  it('records a fill that would exceed the order quantity as a contradiction', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, consequences({ sequence: 1, fills: [fill(1, '8', '1')] }));
      const overfill = await apply(
        resource,
        access,
        consequences({ sequence: 2, fills: [fill(2, '3', '1')] }),
      );
      return {
        overfill,
        order: await orderState(resource, access),
        contradictions: await contradictions(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    const [recorded] = result.contradictions;
    expect(recorded).toMatchObject({ subject_kind: 'order', subject_id: orderIdentifier });
    expect(result.overfill.fills).toEqual([
      {
        kind: 'contradiction',
        providerFillRef: 'venue-fill-2',
        contradictionId: recorded?.contradiction_id,
      },
    ]);
    expect(result.order).toMatchObject([{ filled_quantity: '8', remaining_quantity: '2' }]);
    expect(result.counts).toMatchObject({ stendar_books_fills: 1, stendar_books_fees: 1 });
  });

  it('returns a contradiction without changing the order when a call names different order terms', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, consequences({ sequence: 1, fills: [fill(1, '4', '0.98')] }));
      const mismatch = await apply(
        resource,
        access,
        consequences({ sequence: 2, quantity: '12', fills: [fill(2, '2', '1')] }),
      );
      return {
        mismatch,
        order: await rows(
          resource,
          access,
          'SELECT quantity, filled_quantity FROM stendar_books_orders',
        ),
        contradictions: await contradictions(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    const [recorded] = result.contradictions;
    expect(result.mismatch.order).toEqual({
      kind: 'contradiction',
      orderId: orderIdentifier,
      contradictionId: recorded?.contradiction_id,
    });
    expect(result.order).toEqual([{ quantity: '10', filled_quantity: '4' }]);
    expect(result.counts).toMatchObject({
      stendar_books_fills: 1,
      stendar_books_contradictions: 1,
    });
  });

  it('keeps an order with recorded contradictory evidence working and writes no acquisition', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, consequences({ sequence: 1, fills: [fill(1, '4', '0.98')] }));
      await apply(
        resource,
        access,
        consequences({
          sequence: 2,
          fills: [{ ...fill(9, '5', '0.98'), providerFillRef: 'venue-fill-1' }],
        }),
      );
      const terminal = await apply(
        resource,
        access,
        consequences({ sequence: 3, status: 'partially_filled_terminal' }),
      );
      return {
        terminal,
        order: await orderState(resource, access),
        contradictions: await contradictions(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.terminal.order).toEqual({ kind: 'unchanged', orderId: orderIdentifier });
    expect(result.terminal.acquisitionId).toBeNull();
    expect(result.terminal.contradictionIds).toEqual(
      result.contradictions.map((row) => row.contradiction_id),
    );
    expect(result.order).toMatchObject([{ status: 'working', filled_quantity: '4' }]);
    expect(result.counts).toMatchObject({ stendar_books_acquisitions: 0 });
  });

  it('keeps a newer working order open when an earlier terminal snapshot repeats its fill', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(
        resource,
        access,
        consequences({
          sequence: 5,
          cancellationPending: true,
          fills: [fill(1, '4', '0.98')],
        }),
      );
      const earlier = await apply(
        resource,
        access,
        consequences({
          sequence: 2,
          status: 'partially_filled_terminal',
          fills: [fill(1, '4', '0.98')],
        }),
      );
      const order = await rows(
        resource,
        access,
        'SELECT status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds, source_sequence, observed_at FROM stendar_books_orders',
      );
      const counts = await tableCounts(resource, access);
      const later = await apply(
        resource,
        access,
        consequences({
          sequence: 6,
          status: 'partially_filled_terminal',
          cancellationPending: true,
          fills: [fill(1, '4', '0.98')],
        }),
      );
      const closed = await rows(
        resource,
        access,
        'SELECT status, cancellation_pending, filled_quantity, gross_proceeds, source_sequence, observed_at FROM stendar_books_orders',
      );
      const acquisitions = await rows(
        resource,
        access,
        'SELECT quantity, execution_price FROM stendar_books_acquisitions',
      );
      return { earlier, order, counts, later, closed, acquisitions };
    });

    expect(result.earlier.order).toEqual({ kind: 'unchanged', orderId: orderIdentifier });
    expect(result.earlier.fills).toEqual([
      {
        kind: 'duplicate',
        providerFillRef: 'venue-fill-1',
        fillId: fillIdentifier(1),
        feeId: feeIdentifier(1),
      },
    ]);
    expect(result.earlier.acquisitionId).toBeNull();
    expect(result.earlier.contradictionIds).toEqual([]);
    expect(result.order).toEqual([
      {
        status: 'working',
        cancellation_pending: 1,
        filled_quantity: '4',
        remaining_quantity: '6',
        gross_proceeds: null,
        source_sequence: 5,
        observed_at: observedAt(5),
      },
    ]);
    expect(result.counts).toMatchObject({
      stendar_books_acquisitions: 0,
      stendar_books_contradictions: 0,
    });
    expect(result.later.order).toEqual({ kind: 'updated', orderId: orderIdentifier });
    expect(result.later.acquisitionId).not.toBeNull();
    expect(result.later.contradictionIds).toEqual([]);
    expect(result.closed).toEqual([
      {
        status: 'partially_filled_terminal',
        cancellation_pending: 1,
        filled_quantity: '4',
        gross_proceeds: null,
        source_sequence: 6,
        observed_at: observedAt(6),
      },
    ]);
    expect(result.acquisitions).toEqual([{ quantity: '4', execution_price: '0.98' }]);
  });

  it('keeps a later working refresh ahead of an intermediate terminal snapshot', async () => {
    const refreshRecordedAt = '2026-10-07T12:06:00.000Z';
    const intermediateRecordedAt = '2026-10-07T12:07:00.000Z';
    const result = await withBooks(async ({ resource, access }) => {
      await apply(
        resource,
        access,
        consequences({
          sequence: 2,
          fills: [fill(1, '4', '0.98')],
        }),
      );
      const refresh = await apply(
        resource,
        access,
        consequences({
          sequence: 9,
          fills: [fill(1, '4', '0.98')],
        }),
        refreshRecordedAt,
      );
      const refreshed = await rows(
        resource,
        access,
        'SELECT status, cancellation_pending, gross_proceeds, source_sequence, observed_at, recorded_at FROM stendar_books_orders',
      );
      const intermediate = await apply(
        resource,
        access,
        consequences({
          sequence: 5,
          status: 'partially_filled_terminal',
          cancellationPending: true,
          fills: [fill(1, '4', '0.98')],
        }),
        intermediateRecordedAt,
      );
      return {
        refresh,
        refreshed,
        intermediate,
        order: await rows(
          resource,
          access,
          'SELECT status, cancellation_pending, gross_proceeds, source_sequence, observed_at, recorded_at FROM stendar_books_orders',
        ),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.refresh.order).toEqual({ kind: 'updated', orderId: orderIdentifier });
    expect(result.refresh.acquisitionId).toBeNull();
    expect(result.refresh.contradictionIds).toEqual([]);
    expect(result.refresh.fills).toEqual([
      {
        kind: 'duplicate',
        providerFillRef: 'venue-fill-1',
        fillId: fillIdentifier(1),
        feeId: feeIdentifier(1),
      },
    ]);
    expect(result.refreshed).toEqual([
      {
        status: 'working',
        cancellation_pending: 0,
        gross_proceeds: null,
        source_sequence: 9,
        observed_at: observedAt(9),
        recorded_at: refreshRecordedAt,
      },
    ]);
    expect(result.intermediate.order).toEqual({ kind: 'unchanged', orderId: orderIdentifier });
    expect(result.intermediate.acquisitionId).toBeNull();
    expect(result.intermediate.contradictionIds).toEqual([]);
    expect(result.order).toEqual([
      {
        status: 'working',
        cancellation_pending: 0,
        gross_proceeds: null,
        source_sequence: 9,
        observed_at: observedAt(9),
        recorded_at: refreshRecordedAt,
      },
    ]);
    expect(result.counts).toMatchObject({
      stendar_books_acquisitions: 0,
      stendar_books_contradictions: 0,
    });
  });

  it('keeps an equal-sequence later observation ahead of an intermediate terminal snapshot', async () => {
    const refreshRecordedAt = '2026-10-07T12:06:00.000Z';
    const intermediateRecordedAt = '2026-10-07T12:07:00.000Z';
    const laterObservedAt = '2026-10-07T12:00:09.000Z';
    const betweenObservedAt = '2026-10-07T12:00:06.000Z';
    const stored = consequences({
      sequence: 4,
      fills: [fill(1, '4', '0.98')],
    });
    const refreshConsequences = {
      ...stored,
      provenance: {
        bindingId,
        sourceSequence: 4,
        observedAt: laterObservedAt,
      },
    };
    const intermediateConsequences = {
      ...consequences({
        sequence: 4,
        status: 'partially_filled_terminal',
        cancellationPending: true,
        fills: [fill(1, '4', '0.98')],
      }),
      provenance: {
        bindingId,
        sourceSequence: 4,
        observedAt: betweenObservedAt,
      },
    };
    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, stored);
      const refresh = await apply(resource, access, refreshConsequences, refreshRecordedAt);
      const intermediate = await apply(
        resource,
        access,
        intermediateConsequences,
        intermediateRecordedAt,
      );
      return {
        refresh,
        intermediate,
        order: await rows(
          resource,
          access,
          'SELECT status, cancellation_pending, gross_proceeds, source_sequence, observed_at, recorded_at FROM stendar_books_orders',
        ),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.refresh.order).toEqual({ kind: 'updated', orderId: orderIdentifier });
    expect(result.refresh.acquisitionId).toBeNull();
    expect(result.refresh.contradictionIds).toEqual([]);
    expect(result.intermediate.order).toEqual({ kind: 'unchanged', orderId: orderIdentifier });
    expect(result.intermediate.acquisitionId).toBeNull();
    expect(result.intermediate.contradictionIds).toEqual([]);
    expect(result.order).toEqual([
      {
        status: 'working',
        cancellation_pending: 0,
        gross_proceeds: null,
        source_sequence: 4,
        observed_at: laterObservedAt,
        recorded_at: refreshRecordedAt,
      },
    ]);
    expect(result.counts).toMatchObject({
      stendar_books_acquisitions: 0,
      stendar_books_contradictions: 0,
    });
  });

  it('records a fill from an earlier snapshot without rewinding the newer order', async () => {
    const arrivedLater = '2026-10-07T12:05:00.000Z';
    const result = await withBooks(async ({ resource, access }) => {
      await apply(
        resource,
        access,
        consequences({
          sequence: 5,
          cancellationPending: true,
          fills: [fill(1, '4', '0.98')],
        }),
      );
      const earlier = await apply(
        resource,
        access,
        consequences({ sequence: 3, fills: [fill(2, '2', '1')] }),
        arrivedLater,
      );
      return {
        earlier,
        order: await rows(
          resource,
          access,
          'SELECT status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds, source_sequence, observed_at, recorded_at FROM stendar_books_orders',
        ),
        fills: await rows(
          resource,
          access,
          'SELECT fill_id, quantity, source_sequence FROM stendar_books_fills ORDER BY fill_id',
        ),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.earlier.order).toEqual({ kind: 'updated', orderId: orderIdentifier });
    expect(result.earlier.fills).toEqual([
      {
        kind: 'recorded',
        providerFillRef: 'venue-fill-2',
        fillId: fillIdentifier(2),
        feeId: feeIdentifier(2),
      },
    ]);
    expect(result.earlier.acquisitionId).toBeNull();
    expect(result.earlier.contradictionIds).toEqual([]);
    expect(result.order).toEqual([
      {
        status: 'working',
        cancellation_pending: 1,
        filled_quantity: '6',
        remaining_quantity: '4',
        gross_proceeds: null,
        source_sequence: 5,
        observed_at: observedAt(5),
        recorded_at: recordedAt,
      },
    ]);
    expect(result.fills).toEqual([
      { fill_id: fillIdentifier(1), quantity: '4', source_sequence: 5 },
      { fill_id: fillIdentifier(2), quantity: '2', source_sequence: 3 },
    ]);
    expect(result.counts).toMatchObject({
      stendar_books_acquisitions: 0,
      stendar_books_contradictions: 0,
      stendar_books_fees: 2,
    });
  });

  it('closes a working order and writes its acquisition when a terminal snapshot arrives at the same source position', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(
        resource,
        access,
        consequences({
          sequence: 5,
          cancellationPending: true,
          fills: [fill(1, '4', '0.98')],
        }),
      );
      const samePosition = await apply(
        resource,
        access,
        consequences({
          sequence: 5,
          status: 'partially_filled_terminal',
          fills: [fill(1, '4', '0.98')],
        }),
        '2026-10-07T12:02:00.000Z',
      );
      return {
        samePosition,
        order: await rows(
          resource,
          access,
          'SELECT status, cancellation_pending, filled_quantity, gross_proceeds, source_sequence, observed_at, recorded_at FROM stendar_books_orders',
        ),
        acquisitions: await rows(
          resource,
          access,
          'SELECT quantity, execution_price FROM stendar_books_acquisitions',
        ),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.samePosition.order).toEqual({ kind: 'updated', orderId: orderIdentifier });
    expect(result.samePosition.fills.map((outcome) => outcome.kind)).toEqual(['duplicate']);
    expect(result.samePosition.acquisitionId).not.toBeNull();
    expect(result.samePosition.contradictionIds).toEqual([]);
    expect(result.order).toEqual([
      {
        status: 'partially_filled_terminal',
        cancellation_pending: 0,
        filled_quantity: '4',
        gross_proceeds: null,
        source_sequence: 5,
        observed_at: observedAt(5),
        recorded_at: '2026-10-07T12:02:00.000Z',
      },
    ]);
    expect(result.acquisitions).toEqual([{ quantity: '4', execution_price: '0.98' }]);
    expect(result.counts).toMatchObject({
      stendar_books_acquisitions: 1,
      stendar_books_contradictions: 0,
      stendar_books_fills: 1,
    });
  });

  it('changes nothing on a working order when a working snapshot arrives at the same source position', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, consequences({ sequence: 5, fills: [fill(1, '4', '0.98')] }));
      const samePosition = await apply(
        resource,
        access,
        consequences({ sequence: 5, cancellationPending: true, fills: [fill(1, '4', '0.98')] }),
        '2026-10-07T12:02:00.000Z',
      );
      return {
        samePosition,
        order: await rows(
          resource,
          access,
          'SELECT status, cancellation_pending, recorded_at FROM stendar_books_orders',
        ),
      };
    });

    expect(result.samePosition.order).toEqual({ kind: 'unchanged', orderId: orderIdentifier });
    expect(result.order).toEqual([
      { status: 'working', cancellation_pending: 0, recorded_at: recordedAt },
    ]);
  });

  it('does not let an earlier timestamp-only terminal snapshot close a newer timestamp-only working order', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(
        resource,
        access,
        consequences({ sequence: 5, timestampOnly: true, fills: [fill(1, '4', '0.98')] }),
      );
      const earlier = await apply(
        resource,
        access,
        consequences({
          sequence: 4,
          timestampOnly: true,
          status: 'filled',
          fills: [fill(1, '4', '0.98')],
        }),
      );
      return {
        earlier,
        order: await rows(
          resource,
          access,
          'SELECT status, source_sequence, observed_at FROM stendar_books_orders',
        ),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.earlier.order).toEqual({ kind: 'unchanged', orderId: orderIdentifier });
    expect(result.earlier.acquisitionId).toBeNull();
    expect(result.earlier.contradictionIds).toEqual([]);
    expect(result.order).toEqual([
      { status: 'working', source_sequence: null, observed_at: observedAt(5) },
    ]);
    expect(result.counts).toMatchObject({
      stendar_books_acquisitions: 0,
      stendar_books_contradictions: 0,
    });
  });

  it('records a contradiction when a timestamp-only terminal order receives a different terminal status at the same instant', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(
        resource,
        access,
        consequences({ sequence: 5, timestampOnly: true, fills: [fill(1, '4', '0.98')] }),
      );
      await apply(
        resource,
        access,
        consequences({
          sequence: 5,
          timestampOnly: true,
          status: 'partially_filled_terminal',
          fills: [fill(1, '4', '0.98')],
        }),
      );
      const conflicting = await apply(
        resource,
        access,
        consequences({
          sequence: 5,
          timestampOnly: true,
          status: 'cancelled',
          fills: [fill(1, '4', '0.98')],
        }),
      );
      return {
        conflicting,
        order: await rows(resource, access, 'SELECT status FROM stendar_books_orders'),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.conflicting.contradictionIds).toHaveLength(1);
    expect(result.conflicting.acquisitionId).toBeNull();
    expect(result.order).toEqual([{ status: 'partially_filled_terminal' }]);
    expect(result.counts).toMatchObject({
      stendar_books_acquisitions: 1,
      stendar_books_contradictions: 1,
      stendar_books_fills: 1,
    });
  });

  it('keeps a newer working sell free of proceeds when an earlier filled snapshot arrives', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(
        resource,
        access,
        consequences({
          sequence: 5,
          side: 'sell',
          quantity: '3',
          limitPrice: '2',
          fills: [fill(1, '3', '2')],
        }),
      );
      const earlier = await apply(
        resource,
        access,
        consequences({
          sequence: 2,
          side: 'sell',
          quantity: '3',
          limitPrice: '2',
          status: 'filled',
          fills: [fill(1, '3', '2')],
        }),
      );
      return {
        earlier,
        order: await orderState(resource, access),
        provenance: await rows(
          resource,
          access,
          'SELECT source_sequence, observed_at FROM stendar_books_orders',
        ),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.earlier.order).toEqual({ kind: 'unchanged', orderId: orderIdentifier });
    expect(result.earlier.acquisitionId).toBeNull();
    expect(result.earlier.contradictionIds).toEqual([]);
    expect(result.order).toEqual([
      {
        status: 'working',
        cancellation_pending: 0,
        filled_quantity: '3',
        remaining_quantity: '0',
        gross_proceeds: null,
      },
    ]);
    expect(result.provenance).toEqual([{ source_sequence: 5, observed_at: observedAt(5) }]);
    expect(result.counts).toMatchObject({ stendar_books_acquisitions: 0 });
  });

  it('writes no acquisition for a rejected buy with no fills', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, consequences({ sequence: 1 }));
      const rejected = await apply(
        resource,
        access,
        consequences({ sequence: 2, status: 'rejected' }),
      );
      return {
        rejected,
        order: await orderState(resource, access),
        counts: await tableCounts(resource, access),
      };
    });

    expect(result.rejected.order).toEqual({ kind: 'updated', orderId: orderIdentifier });
    expect(result.rejected.acquisitionId).toBeNull();
    expect(result.order).toMatchObject([{ status: 'rejected', filled_quantity: '0' }]);
    expect(result.counts).toMatchObject({ stendar_books_acquisitions: 0 });
  });

  it('rejects malformed consequences or recorded time before writing any row', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const missingSummary = {
        ...consequences({ sequence: 1 }),
        order: { ...consequences({ sequence: 1 }).order, status: 'filled' },
      };
      const nonCanonicalPrice = consequences({ sequence: 1, fills: [fill(1, '4', '0.980')] });
      const failures = [
        await failureOf(apply(resource, access, missingSummary)),
        await failureOf(apply(resource, access, nonCanonicalPrice)),
        await failureOf(
          Effect.runPromise(
            resource.write((context) =>
              Effect.sync(() =>
                applyExchangeConsequences(context, {
                  access,
                  consequences: consequences({ sequence: 1 }),
                  recordedAt: 'yesterday',
                }),
              ),
            ),
          ),
        ),
      ];
      return { failures, counts: await tableCounts(resource, access) };
    });

    for (const failure of result.failures) {
      expect(failure).toBeInstanceOf(BooksConsequencesInputError);
    }
    expect(result.failures).toMatchObject([
      { reason: 'invalid_consequences' },
      { reason: 'invalid_consequences' },
      { reason: 'invalid_recorded_at' },
    ]);
    expect(Object.values(result.counts)).toEqual([0, 0, 0, 0, 0]);
  });

  it('leaves no order, fill, fee, or acquisition when a storage fault aborts the acquisition write', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() =>
            resource
              .writeTransaction(context)
              .execute(
                "CREATE TRIGGER books_acquisition_fault BEFORE INSERT ON stendar_books_acquisitions BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
              ),
          ),
        ),
      );
      const failure = await failureOf(
        apply(
          resource,
          access,
          consequences({
            sequence: 1,
            status: 'partially_filled_terminal',
            fills: [fill(1, '4', '0.98'), fill(2, '2', '1')],
          }),
        ),
      );
      return { failure, counts: await tableCounts(resource, access) };
    });

    expect(failureText(result.failure)).toContain('injected storage fault');
    expect(Object.values(result.counts)).toEqual([0, 0, 0, 0, 0]);
  });

  it('records a fill once when the same consequences are applied concurrently', async () => {
    const result = await withBooks(async ({ resource, access }) => {
      const call = consequences({ sequence: 1, fills: [fill(1, '4', '0.98')] });
      const outcomes = await Promise.all([
        apply(resource, access, call),
        apply(resource, access, call),
      ]);
      return { outcomes, counts: await tableCounts(resource, access) };
    });

    expect(result.outcomes.map((outcome) => outcome.fills[0]?.kind).sort()).toEqual([
      'duplicate',
      'recorded',
    ]);
    expect(result.counts).toMatchObject({
      stendar_books_orders: 1,
      stendar_books_fills: 1,
      stendar_books_fees: 1,
    });
  });
});
