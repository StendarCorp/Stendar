import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { StoredPlanSchema, type ProviderEvidence } from '@stendar/control/actions';
import {
  BOOKS_PERSISTENCE_DEFINITIONS,
  applyExchangeConsequences,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import { compareEvidenceSource, compareObservationInstants } from '@stendar/control/contracts';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangeEvidence,
  interpretExchangeEvidence,
} from '@stendar/feature-exchange';
import { propertyRunParameters } from '../../../../sdk/core/tests/support/property-runs.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const directory = mkdtempSync(join(tmpdir(), 'stendar-books-evidence-properties-'));
const actionId = `act_${'5'.repeat(32)}`;
const orderRef = 'order-1';

const envelope = ExchangeEnvelopeV2Schema.parse({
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
    bindingId: 'coinbase-binding',
    revision: 1,
    capabilityDigest: 'ab'.repeat(32),
    connectorId: null,
  },
  executionPosture: 'verification_fixture',
  requiredRecoveryStrength: 'conclusive_lookup',
  validUntil: '2026-11-14T12:15:00.000Z',
  permittedVariation: { kind: 'within_price_bound' },
  valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
});

const plan = StoredPlanSchema.parse({
  id: `pln_${'6'.repeat(32)}`,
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
});

const observationTimes = [
  '2026-11-14T12:00:05.000Z',
  '2026-11-14T13:00:05.000+01:00',
  '2026-11-14T12:00:05.000200Z',
  '2026-11-14T12:00:05.000400Z',
  '2026-11-14T12:00:05.001Z',
  '2026-11-14T12:00:06Z',
] as const;

type Ordering = 'provider_timestamp' | 'source_sequence';

type Step =
  | { readonly kind: 'fill'; readonly fill: number; readonly quantity: number; readonly at: number }
  | { readonly kind: 'adjusted'; readonly at: number }
  | {
      readonly kind: 'cancellation';
      readonly cancellation: 'cancellation_pending' | 'cancellation_irreversible';
      readonly at: number;
    }
  | {
      readonly kind: 'status';
      readonly status: 'working' | 'filled' | 'cancelled';
      readonly filled: number;
      readonly at: number;
    };

const fillQuantities = [2, 3, 5] as const;
const instant = fc.integer({ min: 0, max: observationTimes.length - 1 });
const fillIndex = fc.integer({ min: 0, max: fillQuantities.length - 1 });

const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .record({ fill: fillIndex, adjusted: fc.boolean(), other: fillIndex, at: instant })
      .map(({ fill, adjusted, other, at }) => ({
        kind: 'fill' as const,
        fill,
        quantity: adjusted ? other : fill,
        at,
      })),
  },
  fc.record({ kind: fc.constant('adjusted' as const), at: instant }),
  fc.record({
    kind: fc.constant('cancellation' as const),
    cancellation: fc.constantFrom(
      'cancellation_pending' as const,
      'cancellation_irreversible' as const,
    ),
    at: instant,
  }),
  fc.record({
    kind: fc.constant('status' as const),
    status: fc.constantFrom('working' as const, 'filled' as const, 'cancelled' as const),
    filled: fc.constantFrom(0, 2, 5, 10),
    at: fc.integer({ min: 0, max: observationTimes.length - 1 }),
  }),
);

const scenario = fc.record({
  ordering: fc.constantFrom<Ordering>('provider_timestamp', 'source_sequence'),
  steps: fc.array(step, { minLength: 1, maxLength: 7 }),
  sequences: fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { minLength: 8, maxLength: 8 }),
});

const arrivalKeys = fc.array(fc.integer({ min: 0, max: 63 }), { minLength: 8, maxLength: 8 });

const inArrivalOrder = <Item>(items: readonly Item[], keys: readonly number[]): readonly Item[] =>
  items
    .map((item, index) => ({ item, key: keys[index] ?? index }))
    .toSorted((left, right) => left.key - right.key)
    .map(({ item }) => item);

const evidenceOf = (
  ordering: Ordering,
  sequence: number,
  item: Step | { readonly kind: 'accepted' },
): ProviderEvidence => {
  const sourceSequence = ordering === 'source_sequence' ? sequence : null;
  const executionPosture = 'verification_fixture';
  if (item.kind === 'accepted') {
    return exchangeEvidence({
      kind: 'submission_accepted',
      payload: { orderRef, correlationId: actionId },
      sourceSequence,
      observedAt: '2026-11-14T12:00:00.000Z',
      executionPosture,
    });
  }
  const observedAt = observationTimes[item.at] ?? observationTimes[0];
  if (item.kind === 'fill') {
    return exchangeEvidence({
      kind: 'fill',
      payload: {
        orderRef,
        fillRef: `${orderRef}-fill-${String(item.fill)}`,
        quantity: String(fillQuantities[item.quantity]),
        price: '1',
        fee: '0.01',
        feeAsset: 'USD',
      },
      sourceSequence,
      observedAt,
      executionPosture,
    });
  }
  if (item.kind === 'adjusted') {
    return exchangeEvidence({
      kind: 'uncertain',
      payload: { reason: 'adjusted_fill' },
      sourceSequence,
      observedAt,
      executionPosture,
    });
  }
  if (item.kind === 'cancellation') {
    return exchangeEvidence({
      kind: item.cancellation,
      payload: {},
      sourceSequence,
      observedAt,
      executionPosture,
    });
  }
  return exchangeEvidence({
    kind: 'order_status',
    payload: {
      orderRef,
      status: item.status,
      filledQuantity: String(item.filled),
      remainingQuantity: String(10 - item.filled),
    },
    sourceSequence,
    observedAt,
    executionPosture,
  });
};

const interpret = (ordering: Ordering, evidence: readonly ProviderEvidence[]) =>
  interpretExchangeEvidence({
    plan,
    envelope,
    evidence,
    facts: { ordering, maximumFillsPerOrder: 4 },
  });

const accessFor = (resource: SqliteProductDatabaseResource): BooksPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

let runs = 0;

const withBooks = <A>(
  operation: (resource: SqliteProductDatabaseResource, access: BooksPersistenceAccess) => A,
): Promise<A> => {
  runs += 1;
  const databasePath = join(directory, `product-${String(runs)}.sqlite`);
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
      return yield* Effect.scoped(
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
          return operation(resource, accessFor(resource));
        }),
      );
    }),
  );
};

const closedStatuses: ReadonlySet<string> = new Set([
  'filled',
  'partially_filled_terminal',
  'cancelled',
]);

const positionOf =
  (ordering: Ordering) =>
  (left: ProviderEvidence, right: ProviderEvidence): number =>
    ordering === 'source_sequence'
      ? compareEvidenceSource(left, right)
      : compareObservationInstants(left.observedAt, right.observedAt);

const latestFinishedFills = (
  ordering: Ordering,
  evidence: readonly ProviderEvidence[],
): readonly number[] => {
  const finished = evidence.filter(
    (item) =>
      item.kind === 'order_status' &&
      (item.payload as { readonly status?: string }).status !== 'working',
  );
  const position = positionOf(ordering);
  return finished
    .filter((item) => finished.every((other) => position(item, other) >= 0))
    .map((item) => Number((item.payload as { readonly filledQuantity?: string }).filledQuantity));
};

const arrivalsInObservationOrder = (
  ordering: Ordering,
  evidence: readonly ProviderEvidence[],
): readonly (readonly ProviderEvidence[])[] => {
  const position = positionOf(ordering);
  const prefixes = new Map(
    evidence.map((boundary) => {
      const prefix = evidence.filter((item) => position(item, boundary) <= 0);
      return [prefix.length, prefix] as const;
    }),
  );
  return [...prefixes.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, prefix]) => prefix)
    .filter((prefix) => prefix.length > 1);
};

const adjustmentStands = (ordering: Ordering, evidence: readonly ProviderEvidence[]): boolean =>
  evidence.some(
    (uncertainty) =>
      uncertainty.kind === 'uncertain' &&
      evidence
        .filter((item) => item.kind === 'order_status' || item.kind === 'fill')
        .every((item) =>
          ordering === 'source_sequence'
            ? compareEvidenceSource(uncertainty, item) >= 0
            : compareObservationInstants(uncertainty.observedAt, item.observedAt) >= 0,
        ),
  );

const observedAgrees = (kind: string, stored: -1 | 0 | 1): boolean =>
  kind === 'unchanged' ? stored !== 1 : stored === 0;

const runSync = <A>(effect: Effect.Effect<A, unknown>): A => Effect.runSync(effect);

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('books and interpretation agree on exchange evidence', () => {
  it('records every interpretation that is not uncertain in the books at its provenance, with no contradiction and the latest finished status, as each instant of evidence arrives in observation order', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ ordering, steps, sequences }) => {
        const evidence = [
          evidenceOf(ordering, 0, { kind: 'accepted' }),
          ...steps.map((item, index) => evidenceOf(ordering, sequences[index] ?? index + 50, item)),
        ];
        const disagreements = await withBooks((resource, access) =>
          arrivalsInObservationOrder(ordering, evidence).flatMap((prefix, index) => {
            const interpretation = interpret(ordering, prefix);
            const books = interpretation.books;
            if (books === null) return [];
            const recordedAt = `2026-11-14T12:0${String(index + 1)}:00.000Z`;
            const applied = runSync(
              resource.write((context) =>
                Effect.sync(() =>
                  applyExchangeConsequences(context, { access, consequences: books, recordedAt }),
                ),
              ),
            );
            const [order] = runSync(
              resource.read((context) =>
                Effect.sync(() =>
                  columnsOf(
                    access.queryRows(
                      context,
                      'SELECT status, filled_quantity, source_sequence, observed_at FROM stendar_books_orders',
                    ),
                  ),
                ),
              ),
            );
            const recorded =
              order?.status === books.order.status &&
              Number(order.filled_quantity) ===
                books.fills.reduce((total, fill) => total + Number(fill.quantity), 0) &&
              observedAgrees(
                applied.order.kind,
                compareEvidenceSource(
                  {
                    sourceSequence:
                      order.source_sequence === null ? null : Number(order.source_sequence),
                    observedAt: String(order.observed_at),
                  },
                  books.provenance,
                ),
              );
            const statusFillsAgree =
              !closedStatuses.has(books.order.status) ||
              latestFinishedFills(ordering, prefix).every(
                (filled) => filled === Number(order?.filled_quantity),
              );
            const agrees =
              interpretation.status === 'uncertain' ||
              (recorded &&
                applied.contradictionIds.length === 0 &&
                statusFillsAgree &&
                !adjustmentStands(ordering, prefix));
            return agrees
              ? []
              : [
                  {
                    arrived: prefix.length,
                    status: interpretation.status,
                    applied,
                    order,
                    expected: books,
                  },
                ];
          }),
        );
        expect(disagreements).toStrictEqual([]);
      }),
      propertyRunParameters(process.env.STENDAR_PROPERTY_SEED),
    );
  }, 120_000);

  it('interprets the same evidence the same way in any arrival order', () => {
    fc.assert(
      fc.property(scenario, arrivalKeys, ({ ordering, steps, sequences }, keys) => {
        const evidence = [
          evidenceOf(ordering, 0, { kind: 'accepted' }),
          ...steps.map((item, index) => evidenceOf(ordering, sequences[index] ?? index + 50, item)),
        ];
        const expected = interpret(ordering, evidence);

        for (const arrival of [[...evidence].reverse(), inArrivalOrder(evidence, keys)]) {
          expect(interpret(ordering, arrival)).toStrictEqual(expected);
        }
      }),
      propertyRunParameters(process.env.STENDAR_PROPERTY_SEED),
    );
  });

  it('interprets the same way after the store drops evidence whose digest it already holds', () => {
    fc.assert(
      fc.property(scenario, ({ ordering, steps, sequences }) => {
        const evidence = [
          evidenceOf(ordering, 0, { kind: 'accepted' }),
          ...steps.map((item, index) => evidenceOf(ordering, sequences[index] ?? index + 50, item)),
        ];
        const held = new Set<string>();
        const stored = evidence.filter((item) => {
          if (held.has(item.digest)) return false;
          held.add(item.digest);
          return true;
        });
        expect(interpret(ordering, stored)).toStrictEqual(interpret(ordering, evidence));
      }),
      propertyRunParameters(process.env.STENDAR_PROPERTY_SEED),
    );
  });

  it('lets a finished status beat a working one at the same instant, and leaves a corrected finished status uncertain', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{1,12}$/u).map((suffix) => `order-${suffix}`),
        fc.constantFrom('filled' as const, 'cancelled' as const),
        fc.boolean(),
        (ref, finished, workingFirst) => {
          const at = (status: 'working' | 'filled' | 'cancelled', filled: number) =>
            exchangeEvidence({
              kind: 'order_status',
              payload: {
                orderRef: ref,
                status,
                filledQuantity: String(filled),
                remainingQuantity: String(10 - filled),
              },
              sourceSequence: null,
              observedAt: observationTimes[0],
              executionPosture: 'verification_fixture',
            });
          const acceptedRef = exchangeEvidence({
            kind: 'submission_accepted',
            payload: { orderRef: ref, correlationId: actionId },
            sourceSequence: null,
            observedAt: '2026-11-14T12:00:00.000Z',
            executionPosture: 'verification_fixture',
          });
          const fill = exchangeEvidence({
            kind: 'fill',
            payload: {
              orderRef: ref,
              fillRef: `${ref}-fill`,
              quantity: '10',
              price: '1',
              fee: '0.01',
              feeAsset: 'USD',
            },
            sourceSequence: null,
            observedAt: observationTimes[0],
            executionPosture: 'verification_fixture',
          });
          const filledQuantity = finished === 'filled' ? 10 : 0;
          const statuses = [at('working', 0), at(finished, filledQuantity)];
          const tie = interpret('provider_timestamp', [
            acceptedRef,
            ...(finished === 'filled' ? [fill] : []),
            ...(workingFirst ? statuses : [...statuses].reverse()),
          ]);
          expect(tie.books?.order.status).toBe(finished);
          const corrected = interpret('provider_timestamp', [
            acceptedRef,
            fill,
            ...(workingFirst ? [at('cancelled', 0), at('filled', 10)] : [at('filled', 10)]),
          ]);
          expect(corrected.status).toBe(workingFirst ? 'uncertain' : 'succeeded');
        },
      ),
      propertyRunParameters(process.env.STENDAR_PROPERTY_SEED),
    );
  });
});
