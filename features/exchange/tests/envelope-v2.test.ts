import { createHash } from 'node:crypto';
import { EffectFactsSchema, canonicalJsonSha256, parseDecimal } from '@stendar/control/contracts';
import {
  ExchangeEnvelopeV2Schema,
  ExchangePlanInputV2Schema,
  exchangeEffectFactsV2,
  exchangePlanDigestV2,
  exchangeWorstCaseNotionalV2,
  quantityFromQuoteNotional,
} from '@stendar/feature-exchange';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

const parity = {
  kind: 'stablecoin_parity' as const,
  asset: 'USDC' as const,
  connectorId: 'coinbase-advanced-trade' as const,
  rate: '1' as const,
};

const limitBuy = {
  schemaVersion: 2 as const,
  workspaceId: 'ws_1',
  accountId: 'acct_1',
  baseAsset: 'BTC',
  quoteAsset: 'USDC',
  side: 'buy' as const,
  quantity: '0.01',
  orderType: 'limit' as const,
  limitPrice: '60000',
  worstPrice: null,
  timeInForce: 'good_til_cancelled' as const,
  feeAsset: 'USDC',
  feeSource: 'binding_schedule' as const,
  feeBound: '3.6',
  feeRate: '0.006',
  completion: { kind: 'exact' as const, quantity: '0.01' },
  executionBinding: {
    bindingId: 'binding_1',
    revision: 3,
    capabilityDigest: 'ab'.repeat(32),
    connectorId: 'coinbase-advanced-trade' as string | null,
  },
  executionPosture: 'live_rail' as const,
  requiredRecoveryStrength: 'none' as const,
  validUntil: '2026-11-13T20:00:00.000Z',
  permittedVariation: { kind: 'within_price_bound' as const },
  valuation: { quote: parity, fee: parity },
};

const limitBuyCanonicalJson =
  '{"accountId":"acct_1","baseAsset":"BTC","completion":{"kind":"exact","quantity":"0.01"},"executionBinding":{"bindingId":"binding_1","capabilityDigest":"abababababababababababababababababababababababababababababababab","connectorId":"coinbase-advanced-trade","revision":3},"executionPosture":"live_rail","feeAsset":"USDC","feeBound":"3.6","feeRate":"0.006","feeSource":"binding_schedule","limitPrice":"60000","orderType":"limit","permittedVariation":{"kind":"within_price_bound"},"quantity":"0.01","quoteAsset":"USDC","requiredRecoveryStrength":"none","schemaVersion":2,"side":"buy","timeInForce":"good_til_cancelled","validUntil":"2026-11-13T20:00:00.000Z","valuation":{"fee":{"asset":"USDC","connectorId":"coinbase-advanced-trade","kind":"stablecoin_parity","rate":"1"},"quote":{"asset":"USDC","connectorId":"coinbase-advanced-trade","kind":"stablecoin_parity","rate":"1"}},"workspaceId":"ws_1","worstPrice":null}';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const parseEnvelope = (value: unknown) => ExchangeEnvelopeV2Schema.parse(value);

const convert = (input: {
  readonly quoteNotional: string;
  readonly priceBound: string;
  readonly baseIncrement: string;
  readonly baseMinimumSize: string;
}) =>
  quantityFromQuoteNotional({
    quoteNotional: parseDecimal(input.quoteNotional),
    priceBound: parseDecimal(input.priceBound),
    baseIncrement: parseDecimal(input.baseIncrement),
    baseMinimumSize: parseDecimal(input.baseMinimumSize),
  });

describe('quote notional to base quantity conversion', () => {
  it('divides the notional by the price bound and rounds down to the base increment as in the worked examples', () => {
    const examples = [
      ['100', '30000', '0.00000001', '0.00000001', { kind: 'quantity', quantity: '0.00333333' }],
      ['50', '2999.99', '0.0001', '0.0001', { kind: 'quantity', quantity: '0.0166' }],
      ['10', '65000', '0.00001', '0.001', { kind: 'below_minimum' }],
      ['1000', '1', '0.01', '1', { kind: 'quantity', quantity: '1000' }],
    ] as const;

    for (const [quoteNotional, priceBound, baseIncrement, baseMinimumSize, expected] of examples) {
      expect(
        convert({ quoteNotional, priceBound, baseIncrement, baseMinimumSize }),
        `${quoteNotional} at ${priceBound}`,
      ).toEqual(expected);
    }
  });

  it('accepts a rounded quantity equal to the base minimum size', () => {
    expect(
      convert({
        quoteNotional: '65',
        priceBound: '65000',
        baseIncrement: '0.00001',
        baseMinimumSize: '0.001',
      }),
    ).toEqual({ kind: 'quantity', quantity: '0.001' });
  });

  it('returns below_minimum when the notional rounds down to zero even with a zero minimum size', () => {
    expect(
      convert({
        quoteNotional: '0.5',
        priceBound: '65000',
        baseIncrement: '0.00001',
        baseMinimumSize: '0',
      }),
    ).toEqual({ kind: 'below_minimum' });
  });

  it('returns a valid quantity when the count of base increments exceeds the decimal range', () => {
    const examples = [
      ['2', '1', { kind: 'quantity', quantity: '2' }],
      ['999999999999999999', '1', { kind: 'quantity', quantity: '999999999999999999' }],
      ['1', '3', { kind: 'quantity', quantity: '0.333333333333333333' }],
    ] as const;

    for (const [quoteNotional, priceBound, expected] of examples) {
      expect(
        convert({
          quoteNotional,
          priceBound,
          baseIncrement: '0.000000000000000001',
          baseMinimumSize: '0.000000000000000001',
        }),
        `${quoteNotional} at ${priceBound}`,
      ).toEqual(expected);
    }
  });

  it('returns a valid quantity when the unrounded quotient exceeds the decimal range but the rounded quantity fits', () => {
    expect(
      convert({
        quoteNotional: '999999999999999999',
        priceBound: '0.9',
        baseIncrement: '600000000000000000',
        baseMinimumSize: '1',
      }),
    ).toEqual({ kind: 'quantity', quantity: '600000000000000000' });
  });

  it('rejects a zero price bound instead of returning a quantity', () => {
    expect(() =>
      convert({
        quoteNotional: '100',
        priceBound: '0',
        baseIncrement: '0.01',
        baseMinimumSize: '0.01',
      }),
    ).toThrow(RangeError);
  });

  it('rejects a zero base increment instead of returning a quantity', () => {
    expect(() =>
      convert({
        quoteNotional: '100',
        priceBound: '1',
        baseIncrement: '0',
        baseMinimumSize: '0.01',
      }),
    ).toThrow(RangeError);
  });

  it('propagates an out-of-range quantity instead of returning a truncated quantity', () => {
    expect(() =>
      convert({
        quoteNotional: '999999999999999999',
        priceBound: '0.5',
        baseIncrement: '1',
        baseMinimumSize: '1',
      }),
    ).toThrow(matching.objectContaining({ code: 'OUT_OF_RANGE' }));
  });
});

describe('exchange envelope version 2', () => {
  it('digests the whole envelope as an independent sha256 of its hand-written canonical json', () => {
    const envelope = parseEnvelope(limitBuy);
    const reordered = parseEnvelope(Object.fromEntries(Object.entries(limitBuy).reverse()));

    expect(exchangePlanDigestV2(envelope)).toBe(sha256(limitBuyCanonicalJson));
    expect(exchangePlanDigestV2(reordered)).toBe(sha256(limitBuyCanonicalJson));
    expect(exchangePlanDigestV2(envelope)).toBe(canonicalJsonSha256(envelope));
  });

  it('changes the plan digest when any valuation, fee, binding, posture, or recovery field changes to another valid value', () => {
    const baselineDigest = exchangePlanDigestV2(parseEnvelope(limitBuy));
    const changes = [
      [
        'valuation.quote',
        { ...limitBuy, valuation: { ...limitBuy.valuation, quote: { kind: 'control_currency' } } },
      ],
      [
        'valuation.fee',
        { ...limitBuy, valuation: { ...limitBuy.valuation, fee: { kind: 'control_currency' } } },
      ],
      ['feeAsset', { ...limitBuy, feeAsset: 'USD' }],
      ['feeRate', { ...limitBuy, feeRate: '0.005' }],
      ['feeRate null', { ...limitBuy, feeRate: null }],
      [
        'executionBinding.revision',
        { ...limitBuy, executionBinding: { ...limitBuy.executionBinding, revision: 4 } },
      ],
      [
        'executionBinding.connectorId',
        { ...limitBuy, executionBinding: { ...limitBuy.executionBinding, connectorId: null } },
      ],
      ['executionPosture', { ...limitBuy, executionPosture: 'verification_fixture' }],
      ['requiredRecoveryStrength', { ...limitBuy, requiredRecoveryStrength: 'conclusive_lookup' }],
    ] as const;

    for (const [field, value] of changes) {
      expect(exchangePlanDigestV2(parseEnvelope(value)), field).not.toBe(baselineDigest);
    }
  });

  it('rejects an envelope that carries a display field or any extra field at any level', () => {
    const extras = [
      { ...limitBuy, display: { requestedQuoteNotional: '600' } },
      { ...limitBuy, valuation: { ...limitBuy.valuation, display: 'USDC at parity' } },
      { ...limitBuy, valuation: { ...limitBuy.valuation, quote: { ...parity, label: 'pretty' } } },
      { ...limitBuy, executionBinding: { ...limitBuy.executionBinding, label: 'pretty' } },
    ];

    for (const value of extras) {
      expect(ExchangeEnvelopeV2Schema.safeParse(value).success).toBe(false);
    }
  });

  it('accepts a null fee rate for a per-fill flat schedule and fee rates from 0 through 1', () => {
    for (const feeRate of [null, '0', '0.006', '1']) {
      expect(
        ExchangeEnvelopeV2Schema.safeParse({ ...limitBuy, feeRate }).success,
        String(feeRate),
      ).toBe(true);
    }
  });

  it('rejects a fee rate above 1, a negative fee rate, a noncanonical fee rate, and a missing fee rate', () => {
    const { feeRate: _omitted, ...withoutFeeRate } = limitBuy;
    const rejected: readonly Record<string, unknown>[] = [
      { ...limitBuy, feeRate: '1.5' },
      { ...limitBuy, feeRate: '1.000000000000000001' },
      { ...limitBuy, feeRate: '-0.1' },
      { ...limitBuy, feeRate: '0.0060' },
      { ...limitBuy, feeRate: 0.006 },
      withoutFeeRate,
    ];

    for (const value of rejected) {
      expect(ExchangeEnvelopeV2Schema.safeParse(value).success, JSON.stringify(value.feeRate)).toBe(
        false,
      );
    }
  });

  it('requires schema version 2, both valuation bases from the closed basis set, and an explicit connector id or null', () => {
    const { schemaVersion: _version, ...withoutVersion } = limitBuy;
    const { connectorId: _connector, ...bindingWithoutConnector } = limitBuy.executionBinding;
    const rejected: readonly Record<string, unknown>[] = [
      withoutVersion,
      { ...limitBuy, schemaVersion: 1 },
      { ...limitBuy, valuation: { quote: parity } },
      { ...limitBuy, valuation: { ...limitBuy.valuation, fee: { ...parity, asset: 'USDT' } } },
      { ...limitBuy, valuation: { ...limitBuy.valuation, quote: { ...parity, rate: '0.99' } } },
      { ...limitBuy, valuation: { ...limitBuy.valuation, quote: { kind: 'market_price' } } },
      { ...limitBuy, executionBinding: bindingWithoutConnector },
      { ...limitBuy, executionBinding: { ...limitBuy.executionBinding, connectorId: '' } },
    ];

    for (const value of rejected) {
      expect(ExchangeEnvelopeV2Schema.safeParse(value).success).toBe(false);
    }
    expect(
      ExchangeEnvelopeV2Schema.safeParse({
        ...limitBuy,
        executionBinding: { ...limitBuy.executionBinding, connectorId: null },
      }).success,
    ).toBe(true);
  });

  it('keeps the version 1 order-shape and completion rules for each version 2 variant', () => {
    const rejected: readonly Record<string, unknown>[] = [
      { ...limitBuy, worstPrice: '61000' },
      { ...limitBuy, orderType: 'market', worstPrice: '61000' },
      { ...limitBuy, completion: { kind: 'exact', quantity: '0.02' } },
      { ...limitBuy, completion: { kind: 'minimum', minimumQuantity: '0.02' } },
    ];

    for (const value of rejected) {
      expect(ExchangeEnvelopeV2Schema.safeParse(value).success).toBe(false);
    }
    expect(
      ExchangeEnvelopeV2Schema.safeParse({
        ...limitBuy,
        orderType: 'market',
        limitPrice: null,
        worstPrice: '61000',
        timeInForce: 'immediate_or_cancel',
        completion: { kind: 'minimum', minimumQuantity: '0.005' },
      }).success,
    ).toBe(true);
  });
});

describe('exchange version 2 worst-case notional and effect facts', () => {
  const marketSellFields = {
    ...limitBuy,
    baseAsset: 'ETH',
    side: 'sell',
    quantity: '0.5',
    orderType: 'market',
    limitPrice: null,
    worstPrice: '2999.99',
    timeInForce: 'immediate_or_cancel',
    feeBound: '9',
    completion: { kind: 'exact', quantity: '0.5' },
  };

  it('prices a market sell of 0.5 at worst price 2999.99, valued at a lower bid of 2999, with fee bound 9 as worst-case notional 1508.995', () => {
    const marketSell = parseEnvelope({ ...marketSellFields, sellValuationBid: '2999' });

    expect(exchangeWorstCaseNotionalV2(marketSell)).toBe('1508.995');
  });

  it('prices a sell at its venue bid when the bid is above its price bound, so the worst case is never less than quantity times bid', () => {
    const lowLimitSell = parseEnvelope({
      ...limitBuy,
      side: 'sell',
      quantity: '1',
      limitPrice: '0.01',
      feeBound: '359.94',
      completion: { kind: 'exact', quantity: '1' },
      sellValuationBid: '59990',
    });
    const marketSell = parseEnvelope({ ...marketSellFields, sellValuationBid: '3010.01' });

    expect(exchangeWorstCaseNotionalV2(lowLimitSell)).toBe('60349.94');
    expect(exchangeEffectFactsV2(lowLimitSell).worstCaseNotional).toBe('60349.94');
    expect(exchangeWorstCaseNotionalV2(marketSell)).toBe('1514.005');
  });

  it('requires a sell to carry the venue bid it was valued at, and refuses one on a buy', () => {
    expect(ExchangeEnvelopeV2Schema.safeParse(marketSellFields).success).toBe(false);
    expect(
      ExchangeEnvelopeV2Schema.safeParse({ ...marketSellFields, sellValuationBid: '0' }).success,
    ).toBe(false);
    expect(
      ExchangeEnvelopeV2Schema.safeParse({ ...limitBuy, sellValuationBid: '59990' }).success,
    ).toBe(false);
    expect(ExchangeEnvelopeV2Schema.safeParse(limitBuy).success).toBe(true);
  });

  it('rounds a sub-scale quantity times price bound toward positive infinity before adding the fee bound', () => {
    const envelope = parseEnvelope({
      ...limitBuy,
      quantity: '0.000000000000000002',
      limitPrice: '0.000000000000000002',
      feeBound: '0',
      completion: { kind: 'exact', quantity: '0.000000000000000002' },
    });

    expect(exchangeWorstCaseNotionalV2(envelope)).toBe('0.000000000000000001');
  });

  it('returns effect facts that parse with count 1, worst case 603.6, the connector revision, and the required recovery strength', () => {
    expect(EffectFactsSchema.parse(exchangeEffectFactsV2(parseEnvelope(limitBuy)))).toEqual({
      effectType: 'exchange',
      workspaceId: 'ws_1',
      accountId: 'acct_1',
      instrumentIds: ['BTC-USDC'],
      side: 'buy',
      executionPosture: 'live_rail',
      bindingId: 'binding_1',
      bindingRevision: 3,
      capabilityDigest: 'ab'.repeat(32),
      recoveryStrength: 'none',
      worstCaseNotional: '603.6',
      count: 1,
    });
  });
});

describe('exchange plan input version 2', () => {
  const quantityMarketBuy = {
    accountId: 'acct_1',
    baseAsset: 'BTC',
    quoteAsset: 'USDC',
    side: 'buy',
    quantity: '0.01',
    timeInForce: 'immediate_or_cancel',
    bindingId: 'binding_1',
    orderType: 'market',
    worstPrice: '61000',
    executionPosture: 'live_rail',
  };
  const { quantity: _quantity, ...unsizedMarketBuy } = quantityMarketBuy;
  const notionalMarketBuy = { ...unsizedMarketBuy, quoteNotional: '600' };

  it('accepts a base quantity or a quote notional with a named execution posture and an optional completion', () => {
    const accepted = [
      quantityMarketBuy,
      notionalMarketBuy,
      { ...quantityMarketBuy, completion: { kind: 'minimum', minimumQuantity: '0.005' } },
      {
        ...notionalMarketBuy,
        orderType: 'limit',
        worstPrice: undefined,
        limitPrice: '60000',
        timeInForce: 'good_til_cancelled',
        validityMilliseconds: 60_000,
      },
    ];

    for (const value of accepted) {
      expect(ExchangePlanInputV2Schema.safeParse(JSON.parse(JSON.stringify(value))).success).toBe(
        true,
      );
    }
  });

  it('rejects an input without an execution posture, with both sizings, with neither sizing, or with an extra field', () => {
    const { executionPosture: _posture, ...withoutPosture } = quantityMarketBuy;
    const rejected: readonly Record<string, unknown>[] = [
      withoutPosture,
      { ...notionalMarketBuy, executionPosture: 'paper' },
      { ...quantityMarketBuy, quoteNotional: '600' },
      unsizedMarketBuy,
      { ...notionalMarketBuy, quoteNotional: '0' },
      { ...notionalMarketBuy, quoteNotional: '600.00' },
      { ...quantityMarketBuy, display: { requestedQuoteNotional: '600' } },
      { ...quantityMarketBuy, limitPrice: '60000' },
    ];

    for (const value of rejected) {
      expect(ExchangePlanInputV2Schema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it.each([
    ['a market order with a limit price instead of a worst price', { limitPrice: '60000' }],
    ['a market order without a worst price', { worstPrice: undefined }],
    ['a limit order with a worst price', { orderType: 'limit', limitPrice: '60000' }],
    ['a limit order without a limit price', { orderType: 'limit', worstPrice: undefined }],
    ['a fractional validity', { validityMilliseconds: 60_000.5 }],
    ['a zero quantity', { quantity: '0' }],
    ['an empty binding id', { bindingId: '' }],
    ['a workspace field', { workspaceId: 'ws_2' }],
  ])('rejects %s', (_case, override) => {
    const value: unknown = JSON.parse(JSON.stringify({ ...quantityMarketBuy, ...override }));
    expect(ExchangePlanInputV2Schema.safeParse(value).success).toBe(false);
  });
});
