import { createHash } from 'node:crypto';
import {
  PROVIDER_EVIDENCE_KINDS,
  ProviderEvidenceSchema,
  providerEvidenceFactDigest,
  type ProviderEvidence,
  type ProviderEvidenceKind,
} from '@stendar/control/actions';
import {
  ExchangeAssetSymbolSchema,
  ExchangeCapabilityFactsSchema,
  ExchangeEnvelopeV2Schema,
  ExchangeQuoteSchema,
  exchangeCapabilityDigest,
  exchangeEvidence,
  exchangeOrderRequestV2,
  exchangeOrderShapeSupported,
  parseExchangeEvidence,
} from '@stendar/feature-exchange';
import { describe, expect, it } from 'vitest';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const observedAt = '2026-10-07T17:00:00.000Z';
const actionIdText = `act_${'1'.repeat(32)}`;

const limitBuy = {
  workspaceId: 'ws_1',
  accountId: 'acct_1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1.05',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
  feeAsset: 'USD',
  feeSource: 'binding_schedule',
  feeBound: '0.25',
  completion: { kind: 'exact', quantity: '10' },
  executionBinding: {
    bindingId: 'binding_1',
    revision: 1,
    capabilityDigest: 'ab'.repeat(32),
  },
  executionPosture: 'verification_fixture',
  requiredRecoveryStrength: 'conclusive_lookup',
  validUntil: '2026-10-07T17:15:00.000Z',
  permittedVariation: { kind: 'within_price_bound' },
};

const marketSell = {
  ...limitBuy,
  side: 'sell',
  quantity: '3',
  orderType: 'market',
  limitPrice: null,
  worstPrice: '0.95',
  timeInForce: 'immediate_or_cancel',
  completion: { kind: 'minimum', minimumQuantity: '2' },
};

const examplePayloads = {
  submission_accepted: { orderRef: 'v-1', correlationId: actionIdText },
  submission_rejected: { correlationId: actionIdText, reason: 'insufficient_cash' },
  fill: {
    orderRef: 'v-1',
    fillRef: 'v-1-f1',
    quantity: '4',
    price: '0.98',
    fee: '0.01',
    feeAsset: 'USD',
  },
  order_status: {
    orderRef: 'v-1',
    status: 'cancelled',
    filledQuantity: '6',
    remainingQuantity: '0',
  },
  cancellation_rejected: { reason: 'unknown_order' },
  cancellation_pending: {},
  cancellation_confirmed: { cancelledQuantity: '4' },
  cancellation_irreversible: {},
  lookup_not_found: { acceptanceClosed: true },
  uncertain: { reason: 'contradictory_status' },
} satisfies Record<ProviderEvidenceKind, Record<string, unknown>>;

const providerEvidence = (kind: ProviderEvidenceKind, payload: unknown): ProviderEvidence =>
  ProviderEvidenceSchema.parse({
    kind,
    payload,
    digest: 'cd'.repeat(32),
    executionPosture: 'verification_fixture',
    sourceSequence: 1,
    observedAt,
  });

const parsingPayload = (kind: ProviderEvidenceKind, payload: unknown) => {
  const evidence = providerEvidence(kind, payload);
  return () => parseExchangeEvidence(evidence).payload;
};

const baseCapabilityFacts = {
  idempotency: { kind: 'correlation_binding', windowMilliseconds: 600_000 },
  lookup: 'conclusive',
  ordering: 'source_sequence',
  recoveryStrength: 'conclusive_lookup',
  orderTypes: ['limit', 'market'],
  sides: ['buy', 'sell'],
  timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
  feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
  maximumFillsPerOrder: 4,
};

const baseCapabilityCanonicalJson =
  '{"feeSchedule":{"amountPerFill":"0.01","feeAsset":"USD","kind":"per_fill_flat"},"idempotency":{"kind":"correlation_binding","windowMilliseconds":600000},"lookup":"conclusive","maximumFillsPerOrder":4,"orderTypes":["limit","market"],"ordering":"source_sequence","recoveryStrength":"conclusive_lookup","sides":["buy","sell"],"timeInForce":["good_til_cancelled","immediate_or_cancel"]}';

const capabilityAccepts = (facts: unknown): boolean =>
  ExchangeCapabilityFactsSchema.safeParse(facts).success;

const unsequencedWorking = {
  kind: 'order_status' as const,
  payload: {
    orderRef: 'v-1',
    status: 'working' as const,
    filledQuantity: '0',
    remainingQuantity: '4',
  },
  sourceSequence: null,
  executionPosture: 'live_rail' as const,
};

describe('exchange evidence digest', () => {
  it('digests a fill as the SHA-256 of its canonical kind, payload, and source sequence', () => {
    const evidence = exchangeEvidence({
      kind: 'fill',
      payload: examplePayloads.fill,
      sourceSequence: 3,
      observedAt,
      executionPosture: 'verification_fixture',
    });

    expect(evidence).toStrictEqual({
      kind: 'fill',
      payload: examplePayloads.fill,
      digest: sha256(
        '{"kind":"fill","payload":{"fee":"0.01","feeAsset":"USD","fillRef":"v-1-f1","orderRef":"v-1","price":"0.98","quantity":"4"},"sourceSequence":3}',
      ),
      executionPosture: 'verification_fixture',
      sourceSequence: 3,
      observedAt,
    });
  });

  it('gives the same fact observed at two different times one digest', () => {
    const fact = {
      kind: 'fill' as const,
      payload: examplePayloads.fill,
      sourceSequence: 3,
      executionPosture: 'verification_fixture' as const,
    };

    const first = exchangeEvidence({ ...fact, observedAt });
    const second = exchangeEvidence({ ...fact, observedAt: '2026-10-07T17:05:00.000Z' });

    expect(second.digest).toBe(first.digest);
    expect(second.observedAt).toBe('2026-10-07T17:05:00.000Z');
  });

  it('digests an unsequenced fact as the SHA-256 of its canonical kind, observation time, payload, and null source sequence', () => {
    const evidence = exchangeEvidence({
      kind: 'fill',
      payload: examplePayloads.fill,
      sourceSequence: null,
      observedAt,
      executionPosture: 'verification_fixture',
    });

    expect(evidence.digest).toBe(
      sha256(
        `{"kind":"fill","observedAt":"${observedAt}","payload":{"fee":"0.01","feeAsset":"USD","fillRef":"v-1-f1","orderRef":"v-1","price":"0.98","quantity":"4"},"sourceSequence":null}`,
      ),
    );
  });

  it('gives an unsequenced fact observed at two different times one fact digest of its kind, payload, and null source sequence', () => {
    const later = exchangeEvidence({
      ...unsequencedWorking,
      observedAt: '2026-10-07T17:05:00.000Z',
    });

    expect(providerEvidenceFactDigest(later)).toBe(
      sha256(
        '{"kind":"order_status","payload":{"filledQuantity":"0","orderRef":"v-1","remainingQuantity":"4","status":"working"},"sourceSequence":null}',
      ),
    );
  });

  it('refuses to build evidence with a negative source sequence or a non-ISO observation time', () => {
    const fact = {
      kind: 'cancellation_pending' as const,
      payload: {},
      executionPosture: 'verification_fixture' as const,
    };

    expect(() => exchangeEvidence({ ...fact, sourceSequence: -1, observedAt })).toThrow(TypeError);
    expect(() => exchangeEvidence({ ...fact, sourceSequence: 1, observedAt: 'yesterday' })).toThrow(
      TypeError,
    );
  });
});

describe('exchange evidence payloads', () => {
  it('accepts the example payload of every evidence kind', () => {
    for (const kind of PROVIDER_EVIDENCE_KINDS) {
      expect(parsingPayload(kind, examplePayloads[kind])(), kind).toEqual(examplePayloads[kind]);
    }
  });

  it('rejects an extra payload field for every evidence kind with a TypeError', () => {
    for (const kind of PROVIDER_EVIDENCE_KINDS) {
      const payload = { ...examplePayloads[kind], unexpected: 'value' };

      expect(parsingPayload(kind, payload), kind).toThrow(TypeError);
    }
  });

  it('rejects a payload that belongs to a different evidence kind', () => {
    expect(parsingPayload('submission_accepted', examplePayloads.fill)).toThrow(TypeError);
    expect(parsingPayload('cancellation_pending', examplePayloads.cancellation_confirmed)).toThrow(
      TypeError,
    );
  });

  it('has no rejected order status because a rejection is submission_rejected evidence', () => {
    const payload = { ...examplePayloads.order_status, status: 'rejected' };

    expect(parsingPayload('order_status', payload)).toThrow(TypeError);
  });

  it('requires a positive canonical fill quantity and price while allowing a zero fee', () => {
    const fill = examplePayloads.fill;

    expect(parsingPayload('fill', { ...fill, quantity: '0' })).toThrow(TypeError);
    expect(parsingPayload('fill', { ...fill, price: '0' })).toThrow(TypeError);
    expect(parsingPayload('fill', { ...fill, quantity: '04' })).toThrow(TypeError);
    expect(parsingPayload('fill', { ...fill, fee: '0' })()).toEqual({ ...fill, fee: '0' });
  });

  it('accepts only lower snake case reason codes of at most 64 characters', () => {
    for (const kind of ['submission_rejected', 'cancellation_rejected', 'uncertain'] as const) {
      const withReason = (reason: string) => ({ ...examplePayloads[kind], reason });
      const longest = withReason('a'.repeat(64));

      expect(parsingPayload(kind, longest)(), kind).toEqual(longest);
      for (const reason of ['a'.repeat(65), 'Unknown_order', 'unknown order', '_unknown', '']) {
        expect(parsingPayload(kind, withReason(reason)), `${kind} ${reason}`).toThrow(TypeError);
      }
    }
  });
});

describe('exchange capability facts', () => {
  it('digests capability facts as the SHA-256 of their canonical JSON', () => {
    const facts = ExchangeCapabilityFactsSchema.parse(baseCapabilityFacts);

    expect(exchangeCapabilityDigest(facts)).toBe(sha256(baseCapabilityCanonicalJson));
  });

  it('changes the capability digest when any capability fact changes', () => {
    const variants = [
      {
        ...baseCapabilityFacts,
        idempotency: { kind: 'correlation_binding', windowMilliseconds: 60_000 },
      },
      { ...baseCapabilityFacts, idempotency: { kind: 'none' } },
      { ...baseCapabilityFacts, lookup: 'none' },
      { ...baseCapabilityFacts, recoveryStrength: 'none' },
      { ...baseCapabilityFacts, orderTypes: ['limit'] },
      { ...baseCapabilityFacts, sides: ['buy'] },
      { ...baseCapabilityFacts, timeInForce: ['good_til_cancelled'] },
      {
        ...baseCapabilityFacts,
        feeSchedule: { ...baseCapabilityFacts.feeSchedule, feeAsset: 'USDC' },
      },
      {
        ...baseCapabilityFacts,
        feeSchedule: { ...baseCapabilityFacts.feeSchedule, amountPerFill: '0.02' },
      },
      { ...baseCapabilityFacts, maximumFillsPerOrder: 1 },
    ];

    const digests = [baseCapabilityFacts, ...variants].map((facts) =>
      exchangeCapabilityDigest(ExchangeCapabilityFactsSchema.parse(facts)),
    );

    expect(new Set(digests).size).toBe(variants.length + 1);
  });

  it('accepts only non-empty, sorted, unique envelope values in capability lists', () => {
    const invalidLists = {
      orderTypes: [[], ['market', 'limit'], ['limit', 'limit'], ['stop']],
      sides: [[], ['sell', 'buy'], ['buy', 'buy'], ['hold']],
      timeInForce: [
        [],
        ['immediate_or_cancel', 'good_til_cancelled'],
        ['good_til_cancelled', 'good_til_cancelled'],
        ['fill_or_kill'],
      ],
    };

    for (const [field, lists] of Object.entries(invalidLists)) {
      for (const list of lists) {
        expect(capabilityAccepts({ ...baseCapabilityFacts, [field]: list }), field).toBe(false);
      }
    }
  });

  it('requires a positive integer window on a correlation binding and none otherwise', () => {
    for (const idempotency of [
      { kind: 'correlation_binding', windowMilliseconds: 0 },
      { kind: 'correlation_binding', windowMilliseconds: 1.5 },
      { kind: 'correlation_binding' },
      { kind: 'none', windowMilliseconds: 600_000 },
    ]) {
      expect(capabilityAccepts({ ...baseCapabilityFacts, idempotency })).toBe(false);
    }
  });

  it('rejects unknown fields, other orderings, non-positive fill limits, and non-decimal fees', () => {
    for (const facts of [
      { ...baseCapabilityFacts, settlement: 'instant' },
      { ...baseCapabilityFacts, ordering: 'arrival' },
      { ...baseCapabilityFacts, maximumFillsPerOrder: 0 },
      {
        ...baseCapabilityFacts,
        feeSchedule: { ...baseCapabilityFacts.feeSchedule, amountPerFill: '-0.01' },
      },
      {
        ...baseCapabilityFacts,
        feeSchedule: { ...baseCapabilityFacts.feeSchedule, kind: 'percentage' },
      },
    ]) {
      expect(capabilityAccepts(facts)).toBe(false);
    }
  });
});

const coinbaseCapabilityFacts = {
  idempotency: { kind: 'correlation_binding', windowMilliseconds: 600_000 },
  lookup: 'conclusive',
  ordering: 'provider_timestamp',
  recoveryStrength: 'conclusive_lookup',
  orderTypes: ['limit', 'market'],
  sides: ['buy', 'sell'],
  timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
  orderShapes: [
    { orderType: 'limit', timeInForce: 'good_til_cancelled' },
    { orderType: 'market', timeInForce: 'immediate_or_cancel' },
  ],
  feeSchedule: { kind: 'rate_of_notional', feeAssetRule: 'settlement_asset' },
  maximumFillsPerOrder: 64,
};

const coinbaseCapabilityCanonicalJson =
  '{"feeSchedule":{"feeAssetRule":"settlement_asset","kind":"rate_of_notional"},"idempotency":{"kind":"correlation_binding","windowMilliseconds":600000},"lookup":"conclusive","maximumFillsPerOrder":64,"orderShapes":[{"orderType":"limit","timeInForce":"good_til_cancelled"},{"orderType":"market","timeInForce":"immediate_or_cancel"}],"orderTypes":["limit","market"],"ordering":"provider_timestamp","recoveryStrength":"conclusive_lookup","sides":["buy","sell"],"timeInForce":["good_til_cancelled","immediate_or_cancel"]}';

describe('exchange capability facts for provider order shapes, timestamp ordering, and notional fees', () => {
  it('parses Coinbase-shaped facts and digests them as the SHA-256 of their canonical JSON', () => {
    const facts = ExchangeCapabilityFactsSchema.parse(coinbaseCapabilityFacts);

    expect(exchangeCapabilityDigest(facts)).toBe(sha256(coinbaseCapabilityCanonicalJson));
  });

  it('supports an order shape only when the declared order shapes contain that exact pair', () => {
    const limitGoodTilCancelledOnly = ExchangeCapabilityFactsSchema.parse({
      ...coinbaseCapabilityFacts,
      orderShapes: [{ orderType: 'limit', timeInForce: 'good_til_cancelled' }],
    });
    const coinbase = ExchangeCapabilityFactsSchema.parse(coinbaseCapabilityFacts);

    expect(
      exchangeOrderShapeSupported(limitGoodTilCancelledOnly, 'limit', 'immediate_or_cancel'),
    ).toBe(false);
    expect(
      exchangeOrderShapeSupported(limitGoodTilCancelledOnly, 'limit', 'good_til_cancelled'),
    ).toBe(true);
    expect(exchangeOrderShapeSupported(coinbase, 'market', 'immediate_or_cancel')).toBe(true);
    expect(exchangeOrderShapeSupported(coinbase, 'market', 'good_til_cancelled')).toBe(false);
  });

  it('supports no order shape when the facts declare no order shapes', () => {
    const facts = ExchangeCapabilityFactsSchema.parse(baseCapabilityFacts);

    expect(exchangeOrderShapeSupported(facts, 'limit', 'good_til_cancelled')).toBe(false);
    expect(exchangeOrderShapeSupported(facts, 'market', 'immediate_or_cancel')).toBe(false);
  });

  it('accepts only non-empty order shapes sorted by order type then time in force, unique, and drawn from the declared lists', () => {
    const limitGoodTilCancelled = { orderType: 'limit', timeInForce: 'good_til_cancelled' };
    const limitImmediate = { orderType: 'limit', timeInForce: 'immediate_or_cancel' };
    const marketImmediate = { orderType: 'market', timeInForce: 'immediate_or_cancel' };
    const invalidShapes = [
      [],
      [marketImmediate, limitGoodTilCancelled],
      [limitImmediate, limitGoodTilCancelled],
      [limitGoodTilCancelled, limitGoodTilCancelled],
      [{ orderType: 'stop', timeInForce: 'good_til_cancelled' }],
      [{ orderType: 'limit', timeInForce: 'fill_or_kill' }],
      [{ ...limitGoodTilCancelled, postOnly: true }],
      [{ orderType: 'limit' }],
    ];

    for (const orderShapes of invalidShapes) {
      expect(
        capabilityAccepts({ ...coinbaseCapabilityFacts, orderShapes }),
        JSON.stringify(orderShapes),
      ).toBe(false);
    }
    expect(
      capabilityAccepts({
        ...coinbaseCapabilityFacts,
        orderTypes: ['limit'],
        orderShapes: [limitGoodTilCancelled, marketImmediate],
      }),
    ).toBe(false);
    expect(
      capabilityAccepts({
        ...coinbaseCapabilityFacts,
        timeInForce: ['good_til_cancelled'],
        orderShapes: [limitGoodTilCancelled, marketImmediate],
      }),
    ).toBe(false);
    expect(
      capabilityAccepts({
        ...coinbaseCapabilityFacts,
        orderShapes: [limitGoodTilCancelled, limitImmediate, marketImmediate],
      }),
    ).toBe(true);
  });

  it('accepts a rate-of-notional fee only on the settlement asset and with no other fields', () => {
    for (const feeSchedule of [
      { kind: 'rate_of_notional', feeAssetRule: 'quote_asset' },
      { kind: 'rate_of_notional' },
      { kind: 'rate_of_notional', feeAssetRule: 'settlement_asset', feeAsset: 'USDC' },
      { kind: 'rate_of_notional', feeAssetRule: 'settlement_asset', amountPerFill: '0.01' },
      { kind: 'per_fill_flat', feeAssetRule: 'settlement_asset' },
    ]) {
      expect(capabilityAccepts({ ...coinbaseCapabilityFacts, feeSchedule })).toBe(false);
    }
  });

  it('changes the capability digest when the ordering, the order shapes, or the fee schedule kind changes', () => {
    const variants = [
      { ...baseCapabilityFacts, ordering: 'provider_timestamp' },
      {
        ...baseCapabilityFacts,
        orderShapes: [{ orderType: 'limit', timeInForce: 'good_til_cancelled' }],
      },
      {
        ...baseCapabilityFacts,
        feeSchedule: { kind: 'rate_of_notional', feeAssetRule: 'settlement_asset' },
      },
    ];

    const digests = [baseCapabilityFacts, ...variants].map((facts) =>
      exchangeCapabilityDigest(ExchangeCapabilityFactsSchema.parse(facts)),
    );

    expect(new Set(digests).size).toBe(variants.length + 1);
  });

  it('exports the exchange asset symbol schema, which accepts upper-case symbols of two to sixteen characters only', () => {
    for (const symbol of ['USD', 'USDC', 'VTK', 'A1']) {
      expect(ExchangeAssetSymbolSchema.safeParse(symbol).success, symbol).toBe(true);
    }
    for (const symbol of ['usd', 'U', '1USD', 'USD-C', 'A'.repeat(17), 7]) {
      expect(ExchangeAssetSymbolSchema.safeParse(symbol).success, String(symbol)).toBe(false);
    }
  });
});

describe('exchange quote', () => {
  const quote = {
    instrumentId: 'VTK-USD',
    bid: '1',
    ask: '1.01',
    observedAt,
    sourceSequence: 0,
  };

  it('accepts positive bid and ask decimals with a non-negative integer source sequence', () => {
    expect(ExchangeQuoteSchema.parse(quote)).toStrictEqual(quote);
  });

  it('rejects zero prices, negative or fractional sequences, malformed instruments, and extra fields', () => {
    for (const invalid of [
      { ...quote, bid: '0' },
      { ...quote, ask: '0' },
      { ...quote, sourceSequence: -1 },
      { ...quote, sourceSequence: 1.5 },
      { ...quote, instrumentId: 'vtk-usd' },
      { ...quote, venue: 'verification' },
    ]) {
      expect(ExchangeQuoteSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe('exchange order request for version 2 envelopes', () => {
  const versionTwo = (fields: typeof limitBuy | typeof marketSell) =>
    ExchangeEnvelopeV2Schema.parse({
      ...fields,
      ...(fields.side === 'sell' ? { sellValuationBid: '0.95' } : {}),
      schemaVersion: 2,
      feeRate: null,
      executionBinding: { ...fields.executionBinding, connectorId: null },
      valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
    });

  it('maps a version 2 limit buy to the order request shape with every order field and no valuation, fee rate, or connector', () => {
    expect(exchangeOrderRequestV2(versionTwo(limitBuy))).toStrictEqual({
      accountId: 'acct_1',
      instrumentId: 'VTK-USD',
      side: 'buy',
      quantity: '10',
      orderType: 'limit',
      limitPrice: '1.05',
      worstPrice: null,
      timeInForce: 'good_til_cancelled',
    });
  });

  it('maps a version 2 market sell to the order request shape with its worst price', () => {
    expect(exchangeOrderRequestV2(versionTwo(marketSell))).toStrictEqual({
      accountId: 'acct_1',
      instrumentId: 'VTK-USD',
      side: 'sell',
      quantity: '3',
      orderType: 'market',
      limitPrice: null,
      worstPrice: '0.95',
      timeInForce: 'immediate_or_cancel',
    });
  });
});
