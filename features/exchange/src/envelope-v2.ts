import {
  DecimalSchema,
  EffectFactsSchema,
  ExecutionPostureSchema,
  ValuationBasisSchema,
  addDecimal,
  canonicalJsonSha256,
  compareDecimal,
  decimalToScaled,
  maxDecimal,
  multiplyDecimal,
  parseDecimal,
  scaledToDecimal,
  subtractDecimal,
  type Decimal,
  type EffectFacts,
} from '@stendar/control/contracts';
import { z } from 'zod';
import {
  EXCHANGE_EFFECT_TYPE,
  assetSymbol,
  exchangeCompletion,
  exchangeCompletionIssue,
  exchangeInstrumentId,
  exchangePriceBound,
  exchangeSide,
  exchangeTimeInForce,
  limitEnvelopeFields,
  marketEnvelopeFields,
  positiveDecimal,
} from './envelope.js';

const ONE_DECIMAL = parseDecimal('1');
const SCALED_ONE = decimalToScaled(ONE_DECIMAL);

const versionTwoFields = {
  schemaVersion: z.literal(2),
  valuation: z
    .object({
      quote: ValuationBasisSchema,
      fee: ValuationBasisSchema,
    })
    .strict(),
  feeRate: DecimalSchema.refine((rate) => compareDecimal(rate, ONE_DECIMAL) <= 0, {
    message: 'fee rate must be between 0 and 1',
  }).nullable(),
  executionBinding: limitEnvelopeFields.executionBinding.extend({
    connectorId: z.string().min(1).nullable(),
  }),
};

const buySide = { side: z.literal('buy') };
const sellSide = { side: z.literal('sell'), sellValuationBid: positiveDecimal };

export const ExchangeEnvelopeV2Schema = z
  .discriminatedUnion('orderType', [
    z.discriminatedUnion('side', [
      z.object({ ...limitEnvelopeFields, ...versionTwoFields, ...buySide }).strict(),
      z.object({ ...limitEnvelopeFields, ...versionTwoFields, ...sellSide }).strict(),
    ]),
    z.discriminatedUnion('side', [
      z.object({ ...marketEnvelopeFields, ...versionTwoFields, ...buySide }).strict(),
      z.object({ ...marketEnvelopeFields, ...versionTwoFields, ...sellSide }).strict(),
    ]),
  ])
  .superRefine((envelope, context) => {
    const issue = exchangeCompletionIssue(envelope);
    if (issue !== null) {
      context.addIssue({ code: 'custom', path: [...issue.path], message: issue.message });
    }
  });

export type ExchangeEnvelopeV2 = z.infer<typeof ExchangeEnvelopeV2Schema>;

const sharedInputFields = {
  accountId: EffectFactsSchema.shape.accountId,
  baseAsset: assetSymbol,
  quoteAsset: assetSymbol,
  side: exchangeSide,
  timeInForce: exchangeTimeInForce,
  completion: exchangeCompletion.optional(),
  bindingId: EffectFactsSchema.shape.bindingId,
  validityMilliseconds: z.number().int().optional(),
  executionPosture: ExecutionPostureSchema,
};

const sizedInputs = (
  sizing:
    | { readonly quantity: typeof positiveDecimal }
    | { readonly quoteNotional: typeof positiveDecimal },
) =>
  z.discriminatedUnion('orderType', [
    z
      .object({
        ...sharedInputFields,
        ...sizing,
        orderType: z.literal('limit'),
        limitPrice: positiveDecimal,
      })
      .strict(),
    z
      .object({
        ...sharedInputFields,
        ...sizing,
        orderType: z.literal('market'),
        worstPrice: positiveDecimal.optional(),
      })
      .strict(),
  ]);

export const ExchangePlanInputV2Schema = z.union([
  sizedInputs({ quantity: positiveDecimal }),
  sizedInputs({ quoteNotional: positiveDecimal }),
]);

export type ExchangePlanInputV2 = z.infer<typeof ExchangePlanInputV2Schema>;

export const exchangePlanDigestV2 = (envelope: ExchangeEnvelopeV2): string =>
  canonicalJsonSha256(envelope);

export const exchangeNotionalBound = (quantity: Decimal, priceBound: Decimal): Decimal =>
  multiplyDecimal(quantity, priceBound, 'ceiling');

export const exchangeRateFeeBound = (notionalBound: Decimal, feeRate: Decimal): Decimal =>
  multiplyDecimal(notionalBound, feeRate, 'ceiling');

const envelopeValuationPrice = (envelope: ExchangeEnvelopeV2): Decimal =>
  envelope.side === 'sell'
    ? maxDecimal(exchangePriceBound(envelope), envelope.sellValuationBid)
    : exchangePriceBound(envelope);

export const exchangeEnvelopeNotionalBound = (envelope: ExchangeEnvelopeV2): Decimal =>
  exchangeNotionalBound(envelope.quantity, envelopeValuationPrice(envelope));

export const exchangeWorstCaseNotionalV2 = (envelope: ExchangeEnvelopeV2): Decimal =>
  addDecimal(exchangeEnvelopeNotionalBound(envelope), envelope.feeBound);

export const exchangeEffectFactsV2 = (envelope: ExchangeEnvelopeV2): EffectFacts => ({
  effectType: EXCHANGE_EFFECT_TYPE,
  workspaceId: envelope.workspaceId,
  accountId: envelope.accountId,
  instrumentIds: [exchangeInstrumentId(envelope)],
  side: envelope.side,
  executionPosture: envelope.executionPosture,
  bindingId: envelope.executionBinding.bindingId,
  bindingRevision: envelope.executionBinding.revision,
  capabilityDigest: envelope.executionBinding.capabilityDigest,
  recoveryStrength: envelope.requiredRecoveryStrength,
  worstCaseNotional: exchangeWorstCaseNotionalV2(envelope),
  count: 1,
});

const roundedToIncrement = (
  value: Decimal,
  increment: Decimal,
  rounding: 'ceiling' | 'floor',
): Decimal => {
  const scaledIncrement = decimalToScaled(increment);
  if (scaledIncrement <= 0n) throw new RangeError('the price increment must be positive');
  const scaled = decimalToScaled(value);
  const whole = scaled / scaledIncrement;
  const remainder = scaled % scaledIncrement;
  const increments = rounding === 'ceiling' && remainder > 0n ? whole + 1n : whole;
  return scaledToDecimal(increments * scaledIncrement);
};

type QuotedWorstPrice =
  | { readonly kind: 'worst_price'; readonly worstPrice: Decimal }
  | { readonly kind: 'bid_below_price_increment' };

export const worstPriceFromQuote = (input: {
  readonly side: ExchangeEnvelopeV2['side'];
  readonly bid: Decimal;
  readonly ask: Decimal;
  readonly margin: Decimal;
  readonly priceIncrement: Decimal;
}): QuotedWorstPrice => {
  if (input.side === 'buy') {
    const bound = multiplyDecimal(input.ask, addDecimal(ONE_DECIMAL, input.margin), 'floor');
    return {
      kind: 'worst_price',
      worstPrice: maxDecimal(
        roundedToIncrement(bound, input.priceIncrement, 'floor'),
        roundedToIncrement(input.ask, input.priceIncrement, 'ceiling'),
      ),
    };
  }
  const bound = multiplyDecimal(input.bid, subtractDecimal(ONE_DECIMAL, input.margin), 'ceiling');
  const ceiling = roundedToIncrement(input.bid, input.priceIncrement, 'floor');
  const rounded = roundedToIncrement(bound, input.priceIncrement, 'ceiling');
  const worstPrice = compareDecimal(rounded, ceiling) > 0 ? ceiling : rounded;
  return decimalToScaled(worstPrice) > 0n
    ? { kind: 'worst_price', worstPrice }
    : { kind: 'bid_below_price_increment' };
};

export const quantityFromQuoteNotional = (input: {
  readonly quoteNotional: Decimal;
  readonly priceBound: Decimal;
  readonly baseIncrement: Decimal;
  readonly baseMinimumSize: Decimal;
}):
  | { readonly kind: 'quantity'; readonly quantity: Decimal }
  | { readonly kind: 'below_minimum' } => {
  const priceBound = decimalToScaled(input.priceBound);
  const increment = decimalToScaled(input.baseIncrement);
  if (priceBound === 0n || increment === 0n) {
    throw new RangeError('price bound and base increment must be positive');
  }
  const wholeIncrements =
    (decimalToScaled(input.quoteNotional) * SCALED_ONE) / (priceBound * increment);
  const quantity = scaledToDecimal(wholeIncrements * increment);
  return wholeIncrements === 0n || compareDecimal(quantity, input.baseMinimumSize) === -1
    ? { kind: 'below_minimum' }
    : { kind: 'quantity', quantity };
};
