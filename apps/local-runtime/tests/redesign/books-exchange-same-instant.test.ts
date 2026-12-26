import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  StoredPlanSchema,
  type ProviderEvidence,
  type ProviderEvidenceKind,
} from '@stendar/control/actions';
import {
  BOOKS_PERSISTENCE_DEFINITIONS,
  applyExchangeConsequences,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangeEvidence,
  interpretExchangeEvidence,
  type ExchangeEnvelopeV2,
} from '@stendar/feature-exchange';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const directories: string[] = [];
const bindingId = 'coinbase-binding';
const actionId = `act_${'3'.repeat(32)}`;
const acceptedAt = '2026-11-14T12:00:00.000Z';
const sameInstant = '2026-11-14T12:00:05.000Z';
const earlierWithinTheMillisecond = '2026-11-14T12:00:05.000200Z';
const laterWithinTheMillisecond = '2026-11-14T12:00:05.000400Z';
const recordedAt = '2026-11-14T12:01:00.000Z';
const terminalRecordedAt = '2026-11-14T12:02:00.000Z';
const repeatRecordedAt = '2026-11-14T12:03:00.000Z';

const envelopeInput = {
  schemaVersion: 2,
  workspaceId: 'ws_1',
  accountId: 'venue-account-1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
  feeAsset: 'USD',
  feeSource: 'binding_schedule',
  feeBound: '0.04',
  feeRate: null,
  completion: { kind: 'exact', quantity: '10' },
  executionBinding: {
    bindingId,
    revision: 1,
    capabilityDigest: 'ab'.repeat(32),
    connectorId: null,
  },
  executionPosture: 'verification_fixture',
  requiredRecoveryStrength: 'conclusive_lookup',
  validUntil: '2026-11-14T12:15:00.000Z',
  permittedVariation: { kind: 'within_price_bound' },
  valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
};

const buyTen = ExchangeEnvelopeV2Schema.parse(envelopeInput);
const sellTen = ExchangeEnvelopeV2Schema.parse({
  ...envelopeInput,
  side: 'sell',
  sellValuationBid: '1',
});

const providerTimestamp = { ordering: 'provider_timestamp', maximumFillsPerOrder: 4 } as const;

const timed = <Kind extends ProviderEvidenceKind>(
  kind: Kind,
  observedAt: string,
  payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
): ProviderEvidence =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence: null,
    observedAt,
    executionPosture: 'verification_fixture',
  });

const accepted = (orderRef: string) =>
  timed('submission_accepted', acceptedAt, { orderRef, correlationId: actionId });

const fillOf = (orderRef: string, quantity: string, observedAt = sameInstant) =>
  timed('fill', observedAt, {
    orderRef,
    fillRef: `${orderRef}-fill-1`,
    quantity,
    price: '1',
    fee: '0.01',
    feeAsset: 'USD',
  });

const status = (
  orderRef: string,
  value: 'working' | 'filled' | 'cancelled',
  { filled = '10', remaining = '0', observedAt = sameInstant } = {},
) =>
  timed('order_status', observedAt, {
    orderRef,
    status: value,
    filledQuantity: filled,
    remainingQuantity: remaining,
  });

const orderRefWhereFirstHasGreaterDigest = (
  first: (orderRef: string) => ProviderEvidence,
  second: (orderRef: string) => ProviderEvidence,
): string => {
  const found = Array.from({ length: 64 }, (_, index) => `order-${String(index)}`).find(
    (orderRef) => first(orderRef).digest > second(orderRef).digest,
  );
  if (found === undefined) throw new Error('expected a fixture order reference');
  return found;
};

const filledStatus = (orderRef: string) => status(orderRef, 'filled');
const workingStatus = (orderRef: string) => status(orderRef, 'working');
const filledHasGreaterDigest = orderRefWhereFirstHasGreaterDigest(filledStatus, workingStatus);
const workingHasGreaterDigest = orderRefWhereFirstHasGreaterDigest(workingStatus, filledStatus);
const partial = { filled: '4', remaining: '6' };
const cancelledHasGreaterDigest = orderRefWhereFirstHasGreaterDigest(
  (orderRef) => status(orderRef, 'cancelled', partial),
  (orderRef) => status(orderRef, 'working', partial),
);

const interpret = (envelope: ExchangeEnvelopeV2, evidence: readonly ProviderEvidence[]) =>
  interpretExchangeEvidence({
    plan: StoredPlanSchema.parse({
      id: `pln_${'4'.repeat(32)}`,
      principalKind: 'agent',
      principalId: 'agent-1',
      workspaceId: envelope.workspaceId,
      effectType: 'exchange',
      envelope,
      digest: 'cd'.repeat(32),
      effectFacts: exchangeEffectFactsV2(envelope),
      preview: {},
      executionPosture: 'verification_fixture',
      validUntil: envelope.validUntil,
      createdAt: '2026-11-14T11:59:00.000Z',
    }),
    envelope,
    evidence,
    facts: providerTimestamp,
  });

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
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-same-instant-'));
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
  at: string,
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
  Effect.runPromise(
    resource.read((context) => Effect.sync(() => columnsOf(access.queryRows(context, sql)))),
  );

const tableCount = async (
  resource: SqliteProductDatabaseResource,
  access: BooksPersistenceAccess,
  table: string,
) => (await rows(resource, access, `SELECT COUNT(*) AS count FROM ${table}`))[0]?.count;

const arriveIncrementally = (envelope: ExchangeEnvelopeV2, orderRef: string) => {
  const working = [accepted(orderRef), fillOf(orderRef, '10'), status(orderRef, 'working')];
  return {
    working: interpret(envelope, working),
    terminal: interpret(envelope, [...working, filledStatus(orderRef)]),
  };
};

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('books applies the terminal status that interpretation selects at one provider timestamp', () => {
  it('closes a working buy and writes its acquisition when a filled status arrives at the same instant', async () => {
    const { working, terminal } = arriveIncrementally(buyTen, filledHasGreaterDigest);

    expect(working.status).toBe('working');
    expect(terminal.status).toBe('succeeded');
    expect(terminal.exposure).toMatchObject({ kind: 'resolved' });
    expect(terminal.books?.provenance).toStrictEqual({
      bindingId,
      sourceSequence: null,
      observedAt: sameInstant,
    });

    const result = await withBooks(async ({ resource, access }) => {
      const first = await apply(resource, access, working.books, recordedAt);
      const second = await apply(resource, access, terminal.books, terminalRecordedAt);
      return {
        first,
        second,
        orders: await rows(
          resource,
          access,
          'SELECT status, filled_quantity, remaining_quantity, gross_proceeds, source_sequence, observed_at, recorded_at FROM stendar_books_orders',
        ),
        acquisitions: await rows(
          resource,
          access,
          'SELECT acquisition_id, base_asset, quantity, execution_price FROM stendar_books_acquisitions',
        ),
        contradictions: await tableCount(resource, access, 'stendar_books_contradictions'),
        fills: await tableCount(resource, access, 'stendar_books_fills'),
      };
    });

    expect(result.first.order.kind).toBe('recorded');
    expect(result.second.order.kind).toBe('updated');
    expect(result.second.fills.map((outcome) => outcome.kind)).toStrictEqual(['duplicate']);
    expect(result.second.contradictionIds).toStrictEqual([]);
    expect(result.second.acquisitionId).toBe(result.acquisitions[0]?.acquisition_id);
    expect(result.orders).toStrictEqual([
      {
        status: 'filled',
        filled_quantity: '10',
        remaining_quantity: '0',
        gross_proceeds: null,
        source_sequence: null,
        observed_at: sameInstant,
        recorded_at: terminalRecordedAt,
      },
    ]);
    expect(result.acquisitions).toHaveLength(1);
    expect(result.acquisitions[0]).toMatchObject({
      base_asset: 'VTK',
      quantity: '10',
      execution_price: '1',
    });
    expect(result.contradictions).toBe(0);
    expect(result.fills).toBe(1);
  });

  it('closes a working sell and records its gross proceeds when a filled status arrives at the same instant', async () => {
    const { working, terminal } = arriveIncrementally(sellTen, filledHasGreaterDigest);

    expect(terminal.status).toBe('succeeded');

    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, working.books, recordedAt);
      const second = await apply(resource, access, terminal.books, terminalRecordedAt);
      return {
        second,
        orders: await rows(
          resource,
          access,
          'SELECT status, gross_proceeds FROM stendar_books_orders',
        ),
        acquisitions: await tableCount(resource, access, 'stendar_books_acquisitions'),
      };
    });

    expect(result.second.order.kind).toBe('updated');
    expect(result.second.contradictionIds).toStrictEqual([]);
    expect(result.second.acquisitionId).toBeNull();
    expect(result.orders).toStrictEqual([{ status: 'filled', gross_proceeds: '10' }]);
    expect(result.acquisitions).toBe(0);
  });

  it('leaves the closed order, its fill and its acquisition unchanged when the same terminal consequences repeat', async () => {
    const { working, terminal } = arriveIncrementally(buyTen, filledHasGreaterDigest);

    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, working.books, recordedAt);
      await apply(resource, access, terminal.books, terminalRecordedAt);
      const repeated = await apply(resource, access, terminal.books, repeatRecordedAt);
      return {
        repeated,
        orders: await rows(
          resource,
          access,
          'SELECT status, recorded_at FROM stendar_books_orders',
        ),
        acquisitions: await tableCount(resource, access, 'stendar_books_acquisitions'),
        fees: await tableCount(resource, access, 'stendar_books_fees'),
      };
    });

    expect(result.repeated.order.kind).toBe('unchanged');
    expect(result.repeated.fills.map((outcome) => outcome.kind)).toStrictEqual(['duplicate']);
    expect(result.repeated.acquisitionId).toBeNull();
    expect(result.repeated.contradictionIds).toStrictEqual([]);
    expect(result.orders).toStrictEqual([{ status: 'filled', recorded_at: terminalRecordedAt }]);
    expect(result.acquisitions).toBe(1);
    expect(result.fees).toBe(1);
  });

  it('closes the order with the action when a finished status shares its instant with a working status of greater digest', async () => {
    const { working, terminal } = arriveIncrementally(buyTen, workingHasGreaterDigest);

    expect(terminal.status).toBe('succeeded');
    expect(terminal.exposure).toMatchObject({ kind: 'resolved' });

    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, working.books, recordedAt);
      const second = await apply(resource, access, terminal.books, terminalRecordedAt);
      return {
        second,
        orders: await rows(resource, access, 'SELECT status FROM stendar_books_orders'),
        acquisitions: await tableCount(resource, access, 'stendar_books_acquisitions'),
      };
    });

    expect(result.second.contradictionIds).toStrictEqual([]);
    expect(result.orders).toStrictEqual([{ status: 'filled' }]);
    expect(result.acquisitions).toBe(1);
  });

  it('closes a working buy as partially filled when its cancellation and then its fill arrive at the same instant', async () => {
    const orderRef = cancelledHasGreaterDigest;
    const working = [accepted(orderRef), status(orderRef, 'working', partial)];
    const cancelled = [...working, status(orderRef, 'cancelled', partial)];
    const steps = [working, cancelled, [...cancelled, fillOf(orderRef, '4')]].map((evidence) =>
      interpret(buyTen, evidence),
    );
    const last = steps.at(-1);

    expect(last?.status).toBe('partially_succeeded');
    expect(last?.exposure).toMatchObject({ kind: 'resolved' });
    expect(last?.books?.order.status).toBe('partially_filled_terminal');

    const result = await withBooks(async ({ resource, access }) => {
      const applied = [];
      for (const [index, step] of steps.entries()) {
        applied.push(
          await apply(resource, access, step.books, `2026-11-14T12:0${String(index + 1)}:00.000Z`),
        );
      }
      return {
        applied,
        orders: await rows(
          resource,
          access,
          'SELECT status, filled_quantity, remaining_quantity, source_sequence FROM stendar_books_orders',
        ),
        acquisitions: await rows(
          resource,
          access,
          'SELECT quantity, execution_price FROM stendar_books_acquisitions',
        ),
        contradictions: await tableCount(resource, access, 'stendar_books_contradictions'),
      };
    });

    expect(result.applied.at(-1)?.order.kind).toBe('updated');
    expect(result.applied.flatMap((applied) => applied.contradictionIds)).toStrictEqual([]);
    expect(result.orders).toStrictEqual([
      {
        status: 'partially_filled_terminal',
        filled_quantity: '4',
        remaining_quantity: '6',
        source_sequence: null,
      },
    ]);
    expect(result.acquisitions).toStrictEqual([{ quantity: '4', execution_price: '1' }]);
    expect(result.contradictions).toBe(0);
  });

  it('closes a working buy when a filled status arrives later within the same millisecond', async () => {
    const orderRef = workingHasGreaterDigest;
    const working = [
      accepted(orderRef),
      fillOf(orderRef, '10', earlierWithinTheMillisecond),
      status(orderRef, 'working', { observedAt: earlierWithinTheMillisecond }),
    ];
    const first = interpret(buyTen, working);
    const terminal = interpret(buyTen, [
      ...working,
      status(orderRef, 'filled', { observedAt: laterWithinTheMillisecond }),
    ]);

    expect(first.status).toBe('working');
    expect(terminal.status).toBe('succeeded');
    expect(terminal.books?.provenance.observedAt).toBe(laterWithinTheMillisecond);

    const result = await withBooks(async ({ resource, access }) => {
      await apply(resource, access, first.books, recordedAt);
      const second = await apply(resource, access, terminal.books, terminalRecordedAt);
      return {
        second,
        orders: await rows(
          resource,
          access,
          'SELECT status, observed_at FROM stendar_books_orders',
        ),
        acquisitions: await tableCount(resource, access, 'stendar_books_acquisitions'),
      };
    });

    expect(result.second.order.kind).toBe('updated');
    expect(result.second.contradictionIds).toStrictEqual([]);
    expect(result.orders).toStrictEqual([
      { status: 'filled', observed_at: laterWithinTheMillisecond },
    ]);
    expect(result.acquisitions).toBe(1);
  });
});
