import {
  PLAN_VALIDITY_MAXIMUM_MILLISECONDS,
  PLAN_VALIDITY_MINIMUM_MILLISECONDS,
  type PlanBlocker,
  type ReadOnlyAccess,
} from '@stendar/control/actions';
import { SECRET_MATERIAL_SHAPED_CODE } from '@stendar/control/authority/control-changes';
import {
  CAPABILITY_CONTROL_FIELDS,
  ConnectionBindingIdSchema,
  WorstPriceMarginSchema,
  capabilityControlReference,
  evaluateCapabilityControls,
  worstPriceMarginPercent,
  type CapabilityControlField,
  type CapabilityControlsDocument,
} from '@stendar/control/authority/capability-controls';
import {
  CONTROL_CURRENCY,
  DecimalSchema,
  EffectFactsSchema,
  ExecutionPostureSchema,
  STABLECOIN_PARITY_WARNING_CODE,
  addDecimal,
  decimalToScaled,
  maxDecimal,
  scaledToDecimal,
  secretMaterialPaths,
  type Decimal,
  type EffectFacts,
  type ValuationBasisReader,
} from '@stendar/control/contracts';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  ExchangeQuoteSchema,
  exchangeFeeAssetFor,
  exchangeOrderShapeSupported,
  readInstrumentQuote,
  type ExchangeExecutionBinding,
  type ExchangeOrderRequest,
  type ExchangePlanningContext,
  type ExchangeProviderPreview,
  type ExchangeQuote,
  type ExchangeQuoteRead,
} from './binding.js';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangeNotionalBound,
  exchangePlanDigestV2,
  exchangeRateFeeBound,
  quantityFromQuoteNotional,
  worstPriceFromQuote,
  type ExchangeEnvelopeV2,
  type ExchangePlanInputV2,
} from './envelope-v2.js';
import {
  EXCHANGE_PLAN_VALIDITY_DEFAULT_MILLISECONDS,
  assetSymbol,
  exchangeCompletion,
  exchangeCompletionIssue,
  exchangeInstrumentId,
  exchangeOrderType,
  exchangeSide,
  positiveDecimal,
} from './envelope.js';

export const secretShapedAccountIdBlocker = (
  input: Pick<ExchangePlanInputV2, 'accountId'>,
): PlanBlocker | null =>
  secretMaterialPaths(input.accountId).length > 0
    ? {
        code: SECRET_MATERIAL_SHAPED_CODE,
        message: 'accountId looks like a credential, key, or recovery code',
      }
    : null;

const orderCapabilityBlocker = (
  order: Pick<ExchangePlanInputV2, 'orderType' | 'side' | 'timeInForce'>,
  facts: ExchangeExecutionBinding['capabilityFacts'],
): PlanBlocker | null =>
  !facts.orderTypes.includes(order.orderType) ||
  !facts.sides.includes(order.side) ||
  !facts.timeInForce.includes(order.timeInForce) ||
  facts.recoveryStrength !== 'conclusive_lookup'
    ? {
        code: 'BINDING_CAPABILITY_UNSUPPORTED',
        message:
          'the execution binding does not support this order type, side, time in force, or recovery strength',
      }
    : null;

const planValidityBlocker = (validity: number | undefined): PlanBlocker | null =>
  validity !== undefined &&
  (validity < PLAN_VALIDITY_MINIMUM_MILLISECONDS || validity > PLAN_VALIDITY_MAXIMUM_MILLISECONDS)
    ? {
        code: 'PLAN_VALIDITY_OUT_OF_RANGE',
        message: `plan validity must be between ${PLAN_VALIDITY_MINIMUM_MILLISECONDS} and ${PLAN_VALIDITY_MAXIMUM_MILLISECONDS} milliseconds`,
      }
    : null;

const ReadinessControlSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('requested_execution_posture') }).strict(),
  z
    .object({
      kind: z.literal('capability_control'),
      bindingId: ConnectionBindingIdSchema,
      field: z.enum(CAPABILITY_CONTROL_FIELDS),
    })
    .strict(),
  z.object({ kind: z.literal('provider_permission'), permission: z.literal('can_trade') }).strict(),
  z.object({ kind: z.literal('standing_authorization') }).strict(),
  z.object({ kind: z.literal('policy_rule') }).strict(),
  z.object({ kind: z.literal('default_decision') }).strict(),
  z.object({ kind: z.literal('limit_records') }).strict(),
]);

export type ExchangeReadinessControl = z.infer<typeof ReadinessControlSchema>;

export const ExchangeReadinessEntrySchema = z
  .object({
    control: ReadinessControlSchema,
    result: z.enum(['pass', 'fail', 'informative']),
  })
  .strict();

export type ExchangeReadinessEntry = z.infer<typeof ExchangeReadinessEntrySchema>;

export const ExchangeReadinessSchema = z.array(ExchangeReadinessEntrySchema).max(16);

export const ExchangePlanBlockerControlSchema = z.union([
  ReadinessControlSchema,
  z.object({ kind: z.literal('valuation_rule'), asset: assetSymbol }).strict(),
]);

export type ExchangePlanBlockerControl = z.infer<typeof ExchangePlanBlockerControlSchema>;

export const STABLECOIN_PARITY_TURN_OFF_COMMAND = 'stendar valuation parity off';

export const ExchangePriceBoundSourceSchema = z.discriminatedUnion('priceBoundSetBy', [
  z.object({
    priceBoundSetBy: z.literal('caller'),
    priceBoundQuote: z.null(),
    priceBoundMargin: z.null(),
  }),
  z.object({
    priceBoundSetBy: z.literal('stendar'),
    priceBoundQuote: positiveDecimal,
    priceBoundMargin: WorstPriceMarginSchema,
  }),
]);

export type ExchangePriceBoundSource = z.infer<typeof ExchangePriceBoundSourceSchema>;

const CALLER_SET_PRICE_BOUND = {
  priceBoundSetBy: 'caller',
  priceBoundQuote: null,
  priceBoundMargin: null,
} as const satisfies ExchangePriceBoundSource;

const absentPriceBoundSourceField = z.never().optional();

export const StoredExchangePriceBoundSourceSchema = z.union([
  ExchangePriceBoundSourceSchema,
  z
    .object({
      priceBoundSetBy: absentPriceBoundSourceField,
      priceBoundQuote: absentPriceBoundSourceField,
      priceBoundMargin: absentPriceBoundSourceField,
    })
    .transform((): ExchangePriceBoundSource => CALLER_SET_PRICE_BOUND),
]);

const quoteSideName = { buy: 'ask', sell: 'bid' } as const;

const marginDirection = { buy: 'plus', sell: 'minus' } as const;

export const WORST_PRICE_SET_BY = 'Worst price set by';

export const exchangePriceBoundSourceText = (input: {
  readonly side: 'buy' | 'sell';
  readonly quoteAsset: string;
  readonly source: ExchangePriceBoundSource;
}): string | null => {
  if (input.source.priceBoundSetBy === 'caller') return null;
  const percent = worstPriceMarginPercent(input.source.priceBoundMargin);
  return `Stendar, from the ${quoteSideName[input.side]} of ${input.source.priceBoundQuote} ${input.quoteAsset} ${marginDirection[input.side]} a ${percent}% margin`;
};

const exchangePreviewFields = z
  .object({
    revision: z.literal('exchange-preview.v2'),
    instrumentId: ExchangeQuoteSchema.shape.instrumentId,
    side: exchangeSide,
    quantity: positiveDecimal,
    orderType: exchangeOrderType,
    priceBound: positiveDecimal,
    estimatedPrice: ExchangeQuoteSchema.shape.ask.nullable(),
    feeBound: EffectFactsSchema.shape.worstCaseNotional,
    worstCaseNotional: EffectFactsSchema.shape.worstCaseNotional,
    completion: exchangeCompletion,
    validUntil: z.iso.datetime({ offset: true }),
    executionPosture: ExecutionPostureSchema,
    bindingId: EffectFactsSchema.shape.bindingId,
    quoteObservedAt: ExchangeQuoteSchema.shape.observedAt.nullable(),
    feeAsset: assetSymbol,
    feeRate: DecimalSchema.nullable(),
    readiness: ExchangeReadinessSchema,
    warnings: z
      .array(
        z
          .object({
            code: z.literal(STABLECOIN_PARITY_WARNING_CODE),
            turnOffCommand: z.literal(STABLECOIN_PARITY_TURN_OFF_COMMAND),
          })
          .strict(),
      )
      .max(1),
    providerEstimates: z
      .object({
        source: z.literal('provider_preview'),
        estimatedAveragePrice: positiveDecimal.nullable(),
        estimatedFee: DecimalSchema.nullable(),
      })
      .strict()
      .nullable(),
    display: z.object({ requestedQuoteNotional: positiveDecimal.nullable() }).strict(),
  })
  .strict();

const [callerSetPriceBound, stendarSetPriceBound] = ExchangePriceBoundSourceSchema.options;

export const ExchangePreviewV2Schema = z.discriminatedUnion('priceBoundSetBy', [
  exchangePreviewFields.extend(callerSetPriceBound.shape),
  exchangePreviewFields.extend(stendarSetPriceBound.shape),
]);

export const exchangePreviewValidUntil = exchangePreviewFields.shape.validUntil;

export type ExchangePreviewV2 = z.infer<typeof ExchangePreviewV2Schema>;

export const ExchangePlanBlockerSchema = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
    message: z.string().min(1).max(512),
    control: ExchangePlanBlockerControlSchema.optional(),
  })
  .strict();

export type ExchangePlanV2Blocker = z.infer<typeof ExchangePlanBlockerSchema>;

export interface ExchangePlanV2Blocked {
  readonly kind: 'blocked';
  readonly blocker: ExchangePlanV2Blocker;
  readonly readiness: readonly ExchangeReadinessEntry[];
}

export type ExchangePlanV2Result =
  | {
      readonly kind: 'plan';
      readonly envelope: ExchangeEnvelopeV2;
      readonly digest: string;
      readonly effectFacts: EffectFacts;
      readonly preview: ExchangePreviewV2;
    }
  | ExchangePlanV2Blocked;

export type ExchangePlanV2Preparation =
  | ExchangePlanV2Blocked
  | {
      readonly kind: 'prepared';
      readonly readiness: readonly ExchangeReadinessEntry[];
      readonly build: (nowMilliseconds: number) => ExchangePlanV2Result;
    };

type PlanningPosture = ExchangePlanInputV2['executionPosture'];

const POSTURE_CONTROL = { kind: 'requested_execution_posture' } as const;
const CAN_TRADE_CONTROL = { kind: 'provider_permission', permission: 'can_trade' } as const;
const PARITY_WARNING = {
  code: STABLECOIN_PARITY_WARNING_CODE,
  turnOffCommand: STABLECOIN_PARITY_TURN_OFF_COMMAND,
} as const;

const QUOTE_ASSETS: readonly string[] = [CONTROL_CURRENCY, 'USDC'];

type Sizing =
  | { readonly kind: 'quantity'; readonly quantity: Decimal }
  | { readonly kind: 'below_minimum'; readonly quoteNotional: Decimal }
  | { readonly kind: 'notional_unsupported' };

type FeeTerms =
  | { readonly kind: 'flat'; readonly feeAsset: string; readonly feeBound: Decimal }
  | {
      readonly kind: 'rate';
      readonly feeAsset: string;
      readonly context: ExchangePlanningContext;
    };

const requestedPriceBoundOf = (input: ExchangePlanInputV2): Decimal | null =>
  input.orderType === 'limit' ? input.limitPrice : (input.worstPrice ?? null);

const missingControls = (binding: ExchangeExecutionBinding) =>
  Effect.die(new TypeError(`binding ${binding.bindingId} carries no capability controls`));

const SELL_QUOTE_UNAVAILABLE =
  'the venue quote could not be read, and a sell is valued at no less than the venue bid; retry planning';
const WORST_PRICE_QUOTE_UNAVAILABLE =
  'the venue quote could not be read, and Stendar sets the worst price from it; retry planning or give a worstPrice';

type PriceBoundResolution =
  | {
      readonly kind: 'resolved';
      readonly priceBound: Decimal;
      readonly priceBoundSource: ExchangePriceBoundSource;
      readonly venueQuote: ExchangeQuote | null;
    }
  | {
      readonly kind: 'blocked';
      readonly code:
        | 'QUOTE_UNAVAILABLE'
        | 'BID_BELOW_PRICE_INCREMENT'
        | 'PRICE_INCREMENT_UNKNOWN'
        | 'PLAN_INPUT_INVALID';
      readonly message: string;
    };

const resolvePriceBound = ({
  input,
  binding,
  access,
  context,
  controls,
  quoteRequest,
}: {
  readonly input: ExchangePlanInputV2;
  readonly binding: ExchangeExecutionBinding;
  readonly access: ReadOnlyAccess;
  readonly context: ExchangePlanningContext | null;
  readonly controls: CapabilityControlsDocument | null;
  readonly quoteRequest: { readonly accountId: string; readonly instrumentId: string };
}): Effect.Effect<PriceBoundResolution> =>
  Effect.gen(function* () {
    const readQuote = readInstrumentQuote(binding, access, quoteRequest).pipe(
      Effect.map((read) => (read.kind === 'quote' ? read.quote : null)),
    );
    const requested = requestedPriceBoundOf(input);
    if (requested !== null) {
      const sellQuote = input.side === 'sell' ? yield* readQuote : null;
      if (input.side === 'sell' && sellQuote === null) {
        return { kind: 'blocked', code: 'QUOTE_UNAVAILABLE', message: SELL_QUOTE_UNAVAILABLE };
      }
      return {
        kind: 'resolved',
        priceBound: requested,
        priceBoundSource: CALLER_SET_PRICE_BOUND,
        venueQuote: sellQuote,
      };
    }
    if (context === null) {
      return {
        kind: 'blocked',
        code: 'PLAN_INPUT_INVALID',
        message:
          'this execution binding declares no price increment, so give a worstPrice for a market order',
      };
    }
    const { priceIncrement } = context;
    if (priceIncrement === null) {
      return {
        kind: 'blocked',
        code: 'PRICE_INCREMENT_UNKNOWN',
        message:
          'the venue gives no price increment for this product, so Stendar cannot round a worst price for it; give an explicit worstPrice',
      };
    }
    if (controls === null) return yield* missingControls(binding);
    const quote = yield* readQuote;
    if (quote === null) {
      return {
        kind: 'blocked',
        code: 'QUOTE_UNAVAILABLE',
        message: input.side === 'sell' ? SELL_QUOTE_UNAVAILABLE : WORST_PRICE_QUOTE_UNAVAILABLE,
      };
    }
    const quoted = worstPriceFromQuote({
      side: input.side,
      bid: quote.bid,
      ask: quote.ask,
      margin: controls.worstPriceMargin,
      priceIncrement,
    });
    if (quoted.kind === 'bid_below_price_increment') {
      return {
        kind: 'blocked',
        code: 'BID_BELOW_PRICE_INCREMENT',
        message: `the venue bid of ${quote.bid} ${input.quoteAsset} is below one price increment of ${priceIncrement}, so Stendar cannot set a worst price above zero from it; give an explicit worstPrice`,
      };
    }
    return {
      kind: 'resolved',
      priceBound: quoted.worstPrice,
      priceBoundSource: {
        priceBoundSetBy: 'stendar',
        priceBoundQuote: input.side === 'buy' ? quote.ask : quote.bid,
        priceBoundMargin: controls.worstPriceMargin,
      },
      venueQuote: quote,
    };
  });

const contextSizing = (
  input: ExchangePlanInputV2,
  context: ExchangePlanningContext,
  priceBound: Decimal,
): Exclude<Sizing, { readonly kind: 'notional_unsupported' }> => {
  if ('quantity' in input) return { kind: 'quantity', quantity: input.quantity };
  const converted = quantityFromQuoteNotional({
    quoteNotional: input.quoteNotional,
    priceBound,
    baseIncrement: context.baseIncrement,
    baseMinimumSize: context.baseMinimumSize,
  });
  return converted.kind === 'quantity'
    ? converted
    : { kind: 'below_minimum', quoteNotional: input.quoteNotional };
};

const staticSizing = (input: ExchangePlanInputV2): Sizing =>
  'quantity' in input
    ? { kind: 'quantity', quantity: input.quantity }
    : { kind: 'notional_unsupported' };

const notionalBoundOf = (
  sizing: Exclude<Sizing, { readonly kind: 'notional_unsupported' }>,
  valuationPrice: Decimal,
): Decimal =>
  sizing.kind === 'quantity'
    ? exchangeNotionalBound(sizing.quantity, valuationPrice)
    : sizing.quoteNotional;

const feeBoundOf = (fee: FeeTerms, notionalBound: Decimal): Decimal =>
  fee.kind === 'flat' ? fee.feeBound : exchangeRateFeeBound(notionalBound, fee.context.feeRate);

const paperUnavailableMessage = (binding: ExchangeExecutionBinding): string =>
  binding.planningContext === undefined
    ? 'paper mode is unavailable: no_paper_venue; no paper venue exists for this binding'
    : 'paper mode is unavailable: sandbox_static_responses; the provider sandbox returns static responses and executes nothing';

const flatFeeOf = (binding: ExchangeExecutionBinding): FeeTerms | null => {
  const schedule = binding.capabilityFacts.feeSchedule;
  return schedule.kind === 'per_fill_flat'
    ? {
        kind: 'flat',
        feeAsset: schedule.feeAsset,
        feeBound: scaledToDecimal(
          decimalToScaled(schedule.amountPerFill) *
            BigInt(binding.capabilityFacts.maximumFillsPerOrder),
        ),
      }
    : null;
};

const rateFeeOf = (
  input: ExchangePlanInputV2,
  binding: ExchangeExecutionBinding,
  context: ExchangePlanningContext,
): FeeTerms | null =>
  binding.capabilityFacts.feeSchedule.kind === 'rate_of_notional'
    ? {
        kind: 'rate',
        feeAsset: exchangeFeeAssetFor({
          quoteAsset: input.quoteAsset,
          settlementAsset: context.settlementAsset,
        }),
        context,
      }
    : null;

const shapeBlocked = (
  input: ExchangePlanInputV2,
  binding: ExchangeExecutionBinding,
  connectionBacked: boolean,
): boolean => {
  const facts = binding.capabilityFacts;
  if (facts.orderShapes !== undefined) {
    return (
      !facts.sides.includes(input.side) ||
      !exchangeOrderShapeSupported(facts, input.orderType, input.timeInForce) ||
      (!connectionBacked && facts.recoveryStrength !== 'conclusive_lookup')
    );
  }
  return connectionBacked || orderCapabilityBlocker(input, facts) !== null;
};

const orderRequestFor = (
  input: ExchangePlanInputV2,
  quantity: Decimal,
  priceBound: Decimal,
): ExchangeOrderRequest => {
  const shared = {
    accountId: input.accountId,
    instrumentId: exchangeInstrumentId(input),
    side: input.side,
    quantity,
    timeInForce: input.timeInForce,
  };
  return input.orderType === 'limit'
    ? { ...shared, orderType: 'limit', limitPrice: priceBound, worstPrice: null }
    : { ...shared, orderType: 'market', limitPrice: null, worstPrice: priceBound };
};

const capabilityReadiness = (input: {
  readonly bindingId: string;
  readonly failing: ReadonlyArray<CapabilityControlField>;
}): ExchangeReadinessEntry[] =>
  CAPABILITY_CONTROL_FIELDS.map((field) => ({
    control: capabilityControlReference(input.bindingId, field),
    result: input.failing.includes(field) ? 'fail' : 'pass',
  }));

export const planExchangeV2 = ({
  input,
  workspaceId,
  binding,
  access,
  controls,
  valuation,
}: {
  readonly input: ExchangePlanInputV2;
  readonly workspaceId: string;
  readonly binding: ExchangeExecutionBinding;
  readonly access: ReadOnlyAccess;
  readonly controls: CapabilityControlsDocument | null;
  readonly valuation: ValuationBasisReader;
}): Effect.Effect<ExchangePlanV2Preparation> =>
  Effect.gen(function* () {
    const readiness: ExchangeReadinessEntry[] = [];
    const block = (
      code: string,
      message: string,
      control?: ExchangePlanBlockerControl,
    ): ExchangePlanV2Blocked => ({
      kind: 'blocked',
      blocker: control === undefined ? { code, message } : { code, message, control },
      readiness: [...readiness],
    });
    const requested: PlanningPosture = input.executionPosture;
    if (requested === 'paper_mode' && binding.executionPosture !== 'paper_mode') {
      return block('PAPER_UNAVAILABLE', paperUnavailableMessage(binding));
    }
    if (requested !== binding.executionPosture) {
      readiness.push({ control: POSTURE_CONTROL, result: 'fail' });
      return block(
        'PLAN_INPUT_INVALID',
        "the requested execution posture must equal the execution binding's posture",
        POSTURE_CONTROL,
      );
    }
    readiness.push({ control: POSTURE_CONTROL, result: 'pass' });
    const planningContext = binding.planningContext?.bind(binding);
    const connectionBacked = planningContext !== undefined;
    if (shapeBlocked(input, binding, connectionBacked)) {
      return block(
        'BINDING_CAPABILITY_UNSUPPORTED',
        'the execution binding does not support this order type, time in force, side, or recovery strength',
      );
    }
    const instrumentId = exchangeInstrumentId(input);
    const context = connectionBacked ? yield* planningContext(access, { instrumentId }) : null;
    if (connectionBacked && context === null) {
      return block(
        'BINDING_CAPABILITY_UNSUPPORTED',
        "the provider's account context could not be read; retry planning",
      );
    }
    if (context !== null && input.accountId !== context.accountId) {
      return block(
        'PLAN_INPUT_INVALID',
        "the plan's accountId must name the account the execution binding trades",
      );
    }
    const fee = context === null ? flatFeeOf(binding) : rateFeeOf(input, binding, context);
    if (fee === null) {
      return block(
        'BINDING_CAPABILITY_UNSUPPORTED',
        "the execution binding's fee schedule does not match its planning context",
      );
    }
    const connectorId = context?.connectorId ?? null;
    const quoteBasis = QUOTE_ASSETS.includes(input.quoteAsset)
      ? yield* valuation.basisFor({ asset: input.quoteAsset, connectorId })
      : null;
    if (quoteBasis === null) {
      return block(
        'VALUATION_UNAVAILABLE',
        `no valuation rule values ${input.quoteAsset} in ${CONTROL_CURRENCY}`,
        { kind: 'valuation_rule', asset: assetSymbol.parse(input.quoteAsset) },
      );
    }
    const feeBasis = yield* valuation.basisFor({ asset: fee.feeAsset, connectorId });
    if (feeBasis === null) {
      return block(
        'VALUATION_UNAVAILABLE',
        `no valuation rule values the fee asset ${fee.feeAsset} in ${CONTROL_CURRENCY}`,
        { kind: 'valuation_rule', asset: assetSymbol.parse(fee.feeAsset) },
      );
    }
    const quoteRequest = { accountId: input.accountId, instrumentId };
    const resolution = yield* resolvePriceBound({
      input,
      binding,
      access,
      context,
      controls,
      quoteRequest,
    });
    if (resolution.kind === 'blocked') return block(resolution.code, resolution.message);
    const { priceBound, priceBoundSource, venueQuote } = resolution;
    const sellQuote = input.side === 'sell' ? venueQuote : null;
    const valuationPrice = sellQuote === null ? priceBound : maxDecimal(priceBound, sellQuote.bid);
    const recoveryStrength = binding.capabilityFacts.recoveryStrength;
    let sizing: Sizing = staticSizing(input);
    if (context !== null) {
      if (controls === null) return yield* missingControls(binding);
      const contextual = contextSizing(input, context, priceBound);
      sizing = contextual;
      const notionalBound = notionalBoundOf(contextual, valuationPrice);
      const failing = evaluateCapabilityControls({
        document: controls,
        orderType: input.orderType,
        instrumentId,
        worstCaseNotional: addDecimal(notionalBound, feeBoundOf(fee, notionalBound)),
        requiredRecoveryStrength: recoveryStrength,
      });
      readiness.push(...capabilityReadiness({ bindingId: binding.bindingId, failing }));
      if (failing.includes('weakRecovery')) {
        return block(
          'WEAK_RECOVERY_NOT_ACCEPTED',
          'this binding cannot prove whether a lost order exists; accept weak recovery in its capability controls first',
          capabilityControlReference(binding.bindingId, 'weakRecovery'),
        );
      }
      readiness.push({ control: CAN_TRADE_CONTROL, result: context.canTrade ? 'pass' : 'fail' });
      if (!context.canTrade) {
        return block(
          'PROVIDER_PERMISSION_MISSING',
          "the provider key cannot trade; enable the key's trade permission",
          CAN_TRADE_CONTROL,
        );
      }
    }
    const quoteRead: ExchangeQuoteRead =
      venueQuote === null
        ? yield* readInstrumentQuote(binding, access, quoteRequest)
        : { kind: 'quote', quote: venueQuote };
    if (quoteRead.kind === 'malformed') {
      return block(
        'QUOTE_UNAVAILABLE',
        'the venue answered a quote that could not be read; retry planning',
      );
    }
    const providerPreview: ExchangeProviderPreview | null =
      sizing.kind === 'quantity' && binding.providerPreview !== undefined
        ? yield* binding.providerPreview(
            access,
            orderRequestFor(input, sizing.quantity, priceBound),
          )
        : null;
    const prepared = [...readiness];
    const blockedInBuild = (code: string, message: string): ExchangePlanV2Blocked => ({
      kind: 'blocked',
      blocker: { code, message },
      readiness: prepared,
    });
    const build = (nowMilliseconds: number): ExchangePlanV2Result => {
      const validity = planValidityBlocker(input.validityMilliseconds);
      if (validity !== null) return blockedInBuild(validity.code, validity.message);
      if (sizing.kind === 'notional_unsupported') {
        return blockedInBuild(
          'PLAN_INPUT_INVALID',
          'this execution binding declares no base increment, so plan a base quantity instead of a quote notional',
        );
      }
      if (sizing.kind === 'below_minimum') {
        return blockedInBuild(
          'PLAN_INPUT_INVALID',
          "the quote notional converts to less than the product's minimum base size",
        );
      }
      const quantity = sizing.quantity;
      const completion = input.completion ?? { kind: 'exact' as const, quantity };
      const completionIssue = exchangeCompletionIssue({ quantity, completion });
      if (completionIssue !== null) {
        return blockedInBuild('PLAN_INPUT_INVALID', completionIssue.message);
      }
      const notional = exchangeNotionalBound(quantity, valuationPrice);
      const envelope = ExchangeEnvelopeV2Schema.parse({
        schemaVersion: 2,
        workspaceId,
        accountId: input.accountId,
        baseAsset: input.baseAsset,
        quoteAsset: input.quoteAsset,
        side: input.side,
        quantity,
        orderType: input.orderType,
        limitPrice: input.orderType === 'limit' ? priceBound : null,
        worstPrice: input.orderType === 'market' ? priceBound : null,
        timeInForce: input.timeInForce,
        feeAsset: fee.feeAsset,
        feeSource: 'binding_schedule',
        feeBound: feeBoundOf(fee, notional),
        feeRate: fee.kind === 'rate' ? fee.context.feeRate : null,
        completion,
        executionBinding: {
          bindingId: binding.bindingId,
          revision: fee.kind === 'rate' ? fee.context.connectorRevision : binding.revision,
          capabilityDigest: binding.capabilityDigest,
          connectorId,
        },
        executionPosture: binding.executionPosture,
        requiredRecoveryStrength: recoveryStrength,
        validUntil: new Date(
          nowMilliseconds +
            (input.validityMilliseconds ?? EXCHANGE_PLAN_VALIDITY_DEFAULT_MILLISECONDS),
        ).toISOString(),
        permittedVariation: { kind: 'within_price_bound' },
        valuation: { quote: quoteBasis, fee: feeBasis },
        ...(sellQuote === null ? {} : { sellValuationBid: sellQuote.bid }),
      });
      const effectFacts = exchangeEffectFactsV2(envelope);
      const observed = quoteRead.kind === 'quote' ? quoteRead.quote : null;
      const preview = ExchangePreviewV2Schema.parse({
        revision: 'exchange-preview.v2',
        instrumentId,
        side: envelope.side,
        quantity: envelope.quantity,
        orderType: envelope.orderType,
        priceBound,
        ...priceBoundSource,
        estimatedPrice:
          observed === null ? null : envelope.side === 'buy' ? observed.ask : observed.bid,
        feeBound: envelope.feeBound,
        worstCaseNotional: effectFacts.worstCaseNotional,
        completion: envelope.completion,
        validUntil: envelope.validUntil,
        executionPosture: envelope.executionPosture,
        bindingId: envelope.executionBinding.bindingId,
        quoteObservedAt: observed === null ? null : observed.observedAt,
        feeAsset: envelope.feeAsset,
        feeRate: envelope.feeRate,
        readiness: prepared,
        warnings:
          quoteBasis.kind === 'stablecoin_parity' || feeBasis.kind === 'stablecoin_parity'
            ? [PARITY_WARNING]
            : [],
        providerEstimates:
          providerPreview === null ? null : { source: 'provider_preview', ...providerPreview },
        display: { requestedQuoteNotional: 'quoteNotional' in input ? input.quoteNotional : null },
      });
      return {
        kind: 'plan',
        envelope,
        digest: exchangePlanDigestV2(envelope),
        effectFacts,
        preview,
      };
    };
    return { kind: 'prepared', readiness: prepared, build };
  });
