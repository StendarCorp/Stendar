import { EXECUTION_POSTURES } from '@stendar/control/contracts';
import {
  ExchangeEnvelopeV2Schema,
  exchangePlanDigestV2,
  exchangePriceBound,
  exchangeWorstCaseNotionalV2,
} from '@stendar/feature-exchange';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

const capabilityDigest = 'ab'.repeat(32);
const alternateDigest = 'cd'.repeat(32);

const parseEnvelope = (value: unknown) => ExchangeEnvelopeV2Schema.parse(value);

const controlCurrency = { kind: 'control_currency' as const };

const limitBuy = {
  schemaVersion: 2 as const,
  workspaceId: 'ws_1',
  accountId: 'acct_1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy' as const,
  quantity: '10',
  orderType: 'limit' as const,
  limitPrice: '1.05',
  worstPrice: null,
  timeInForce: 'good_til_cancelled' as const,
  feeAsset: 'USD',
  feeSource: 'binding_schedule' as const,
  feeBound: '0.25',
  feeRate: null,
  completion: { kind: 'exact' as const, quantity: '10' },
  executionBinding: {
    bindingId: 'binding_1',
    revision: 1,
    capabilityDigest,
    connectorId: null,
  },
  executionPosture: 'verification_fixture' as const,
  requiredRecoveryStrength: 'conclusive_lookup' as const,
  validUntil: '2026-10-07T17:00:00.000Z',
  permittedVariation: { kind: 'within_price_bound' as const },
  valuation: { quote: controlCurrency, fee: controlCurrency },
};

const minimumLimitBuy = {
  ...limitBuy,
  completion: { kind: 'minimum' as const, minimumQuantity: '4' },
};

describe('exchange envelope', () => {
  it('prices a limit buy of 10 at 1.05 with fee bound 0.25 as worst-case notional 10.75', () => {
    const envelope = parseEnvelope(limitBuy);

    expect(exchangePriceBound(envelope)).toBe('1.05');
    expect(exchangeWorstCaseNotionalV2(envelope)).toBe('10.75');
  });

  it('prices a market buy of 10 at worst price 1 with fee bound 0.1 as worst-case notional 10.1', () => {
    const envelope = parseEnvelope({
      ...limitBuy,
      orderType: 'market',
      limitPrice: null,
      worstPrice: '1',
      feeBound: '0.1',
    });

    expect(exchangePriceBound(envelope)).toBe('1');
    expect(exchangeWorstCaseNotionalV2(envelope)).toBe('10.1');
  });

  it('prices a limit sell of 3 at 2, above a lower bid of 1.99, with fee bound 0.1 as worst-case notional 6.1', () => {
    const envelope = parseEnvelope({
      ...limitBuy,
      side: 'sell',
      quantity: '3',
      limitPrice: '2',
      feeBound: '0.1',
      completion: { kind: 'exact', quantity: '3' },
      sellValuationBid: '1.99',
    });

    expect(exchangePriceBound(envelope)).toBe('2');
    expect(exchangeWorstCaseNotionalV2(envelope)).toBe('6.1');
  });

  it('propagates an out-of-range decimal product from worst-case notional', () => {
    const envelope = parseEnvelope({
      ...limitBuy,
      quantity: '999999999999999999.999999999999999999',
      limitPrice: '2',
      feeBound: '0',
      completion: { kind: 'exact', quantity: '999999999999999999.999999999999999999' },
    });

    expect(() => exchangeWorstCaseNotionalV2(envelope)).toThrow(
      matching.objectContaining({ code: 'OUT_OF_RANGE' }),
    );
  });

  it('changes the plan digest when any variable execution field changes to another valid value', () => {
    const baseline = parseEnvelope(minimumLimitBuy);
    const baselineDigest = exchangePlanDigestV2(baseline);
    const changes = [
      ['workspaceId', { ...minimumLimitBuy, workspaceId: 'ws_2' }],
      ['accountId', { ...minimumLimitBuy, accountId: 'acct_2' }],
      ['baseAsset', { ...minimumLimitBuy, baseAsset: 'ETH' }],
      ['quoteAsset', { ...minimumLimitBuy, quoteAsset: 'USDC' }],
      ['side', { ...minimumLimitBuy, side: 'sell', sellValuationBid: '1.05' }],
      ['quantity', { ...minimumLimitBuy, quantity: '11' }],
      ['limitPrice', { ...minimumLimitBuy, limitPrice: '1.06' }],
      [
        'orderType',
        { ...minimumLimitBuy, orderType: 'market', limitPrice: null, worstPrice: '1.05' },
      ],
      ['timeInForce', { ...minimumLimitBuy, timeInForce: 'immediate_or_cancel' }],
      ['feeAsset', { ...minimumLimitBuy, feeAsset: 'USDC' }],
      ['feeBound', { ...minimumLimitBuy, feeBound: '0.26' }],
      ['completion.kind', { ...minimumLimitBuy, completion: { kind: 'exact', quantity: '10' } }],
      [
        'completion.minimumQuantity',
        { ...minimumLimitBuy, completion: { kind: 'minimum', minimumQuantity: '6' } },
      ],
      [
        'completion.quantity',
        { ...minimumLimitBuy, quantity: '9', completion: { kind: 'exact', quantity: '9' } },
      ],
      [
        'executionBinding.bindingId',
        {
          ...minimumLimitBuy,
          executionBinding: { ...minimumLimitBuy.executionBinding, bindingId: 'binding_2' },
        },
      ],
      [
        'executionBinding.revision',
        {
          ...minimumLimitBuy,
          executionBinding: { ...minimumLimitBuy.executionBinding, revision: 2 },
        },
      ],
      [
        'executionBinding.capabilityDigest',
        {
          ...minimumLimitBuy,
          executionBinding: {
            ...minimumLimitBuy.executionBinding,
            capabilityDigest: alternateDigest,
          },
        },
      ],
      ['executionPosture', { ...minimumLimitBuy, executionPosture: 'live_rail' }],
      ['requiredRecoveryStrength', { ...minimumLimitBuy, requiredRecoveryStrength: 'none' }],
      ['validUntil', { ...minimumLimitBuy, validUntil: '2026-10-07T17:00:00Z' }],
    ] as const;

    for (const [field, value] of changes) {
      expect(exchangePlanDigestV2(parseEnvelope(value)), field).not.toBe(baselineDigest);
    }
    const marketDigest = exchangePlanDigestV2(
      parseEnvelope({
        ...minimumLimitBuy,
        orderType: 'market',
        limitPrice: null,
        worstPrice: '1',
      }),
    );
    const higherWorstPriceDigest = exchangePlanDigestV2(
      parseEnvelope({
        ...minimumLimitBuy,
        orderType: 'market',
        limitPrice: null,
        worstPrice: '1.01',
      }),
    );
    expect(higherWorstPriceDigest, 'worstPrice').not.toBe(marketDigest);
    expect(higherWorstPriceDigest, 'worstPrice').not.toBe(baselineDigest);
  });

  it('rejects a fee source other than binding_schedule and a variation other than within_price_bound', () => {
    expect(ExchangeEnvelopeV2Schema.safeParse({ ...limitBuy, feeSource: 'quoted' }).success).toBe(
      false,
    );
    expect(
      ExchangeEnvelopeV2Schema.safeParse({
        ...limitBuy,
        permittedVariation: { kind: 'display_only' },
      }).success,
    ).toBe(false);
  });

  it('rejects an envelope that carries an extra display field', () => {
    const extras = [
      { ...limitBuy, label: 'pretty' },
      { ...limitBuy, completion: { ...limitBuy.completion, label: 'pretty' } },
      {
        ...limitBuy,
        executionBinding: { ...limitBuy.executionBinding, label: 'pretty' },
      },
      {
        ...limitBuy,
        permittedVariation: { kind: 'within_price_bound', label: 'pretty' },
      },
    ];

    for (const value of extras) {
      expect(ExchangeEnvelopeV2Schema.safeParse(value).success).toBe(false);
    }
  });

  it('rejects a limit worst price, a market limit price, an exact quantity mismatch, and a minimum above the quantity', () => {
    const rejected = [
      { ...limitBuy, worstPrice: '1' },
      { ...limitBuy, orderType: 'market', worstPrice: '1' },
      { ...limitBuy, completion: { kind: 'exact', quantity: '9' } },
      { ...limitBuy, completion: { kind: 'minimum', minimumQuantity: '11' } },
    ];

    for (const value of rejected) {
      expect(ExchangeEnvelopeV2Schema.safeParse(value).success).toBe(false);
    }
  });

  it('accepts a minimum quantity equal to the envelope quantity', () => {
    expect(
      ExchangeEnvelopeV2Schema.safeParse({
        ...limitBuy,
        completion: { kind: 'minimum', minimumQuantity: '10' },
      }).success,
    ).toBe(true);
  });

  it('accepts a zero fee bound', () => {
    expect(ExchangeEnvelopeV2Schema.safeParse({ ...limitBuy, feeBound: '0' }).success).toBe(true);
  });

  it('accepts asset symbols of length 2 and 16 and rejects shorter, longer, and lowercase symbols', () => {
    const shortAsset = 'AB';
    const longAsset = `A${'B'.repeat(15)}`;
    expect(
      ExchangeEnvelopeV2Schema.safeParse({
        ...limitBuy,
        baseAsset: shortAsset,
        quoteAsset: longAsset,
        feeAsset: shortAsset,
      }).success,
    ).toBe(true);
    for (const asset of ['A', `A${'B'.repeat(16)}`, 'vtk', 'US D']) {
      expect(
        ExchangeEnvelopeV2Schema.safeParse({ ...limitBuy, baseAsset: asset }).success,
        asset,
      ).toBe(false);
    }
  });

  it('rejects empty identifiers, noncanonical decimals, uppercase digests, nonpositive revisions, and timestamps without an offset', () => {
    const rejected = [
      { ...limitBuy, workspaceId: '' },
      { ...limitBuy, accountId: '' },
      {
        ...limitBuy,
        executionBinding: { ...limitBuy.executionBinding, bindingId: '' },
      },
      { ...limitBuy, quantity: '0' },
      { ...limitBuy, quantity: '1.00', completion: { kind: 'exact', quantity: '1.00' } },
      { ...limitBuy, limitPrice: '01' },
      { ...limitBuy, feeBound: '0.250' },
      { ...limitBuy, feeBound: '-1' },
      {
        ...limitBuy,
        executionBinding: { ...limitBuy.executionBinding, capabilityDigest: 'A'.repeat(64) },
      },
      {
        ...limitBuy,
        executionBinding: { ...limitBuy.executionBinding, capabilityDigest: 'a'.repeat(63) },
      },
      {
        ...limitBuy,
        executionBinding: { ...limitBuy.executionBinding, revision: 0 },
      },
      {
        ...limitBuy,
        executionBinding: { ...limitBuy.executionBinding, revision: 1.5 },
      },
      {
        ...limitBuy,
        executionBinding: {
          ...limitBuy.executionBinding,
          revision: Number.MAX_SAFE_INTEGER + 1,
        },
      },
      { ...limitBuy, validUntil: '2026-10-07T17:00:00' },
    ];

    for (const value of rejected) {
      expect(ExchangeEnvelopeV2Schema.safeParse(value).success).toBe(false);
    }
  });

  it('rejects a side, order type, recovery strength, or posture outside the closed sets', () => {
    const rejected = [
      { ...limitBuy, side: 'hold' },
      { ...limitBuy, orderType: 'stop' },
      { ...limitBuy, requiredRecoveryStrength: 'best_effort' },
      { ...limitBuy, executionPosture: 'paper' },
    ];

    for (const value of rejected) {
      expect(ExchangeEnvelopeV2Schema.safeParse(value).success).toBe(false);
    }
  });

  it('accepts every execution posture', () => {
    for (const posture of EXECUTION_POSTURES) {
      expect(
        ExchangeEnvelopeV2Schema.safeParse({ ...limitBuy, executionPosture: posture }).success,
        posture,
      ).toBe(true);
    }
  });
});
