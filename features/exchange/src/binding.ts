import {
  DecimalSchema,
  EffectFactsSchema,
  canonicalJsonSha256,
  type Decimal,
  type ExecutionPosture,
} from '@stendar/control/contracts';
import {
  ProviderEvidenceSchema,
  providerEvidenceDigest,
  type ActionScopedAccess,
  type ExecutionUncertain,
  type LookupMismatchField,
  type LookupRequest,
  type LookupResult,
  type ProviderEvidence,
  type ProviderEvidenceKind,
  type ReadOnlyAccess,
} from '@stendar/control/actions';
import type { ObservationBatch } from '@stendar/control/books';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  assetSymbol,
  exchangeInstrumentId,
  exchangeOrderType,
  exchangeSide,
  exchangeTimeInForce,
  positiveDecimal,
} from './envelope.js';
import type { ExchangeEnvelopeV2 } from './envelope-v2.js';

const positiveInteger = z.number().int().positive();
const nonnegativeInteger = z.number().int().nonnegative();
const timestamp = z.iso.datetime({ offset: true });
const instrumentId = z.string().regex(/^[A-Z][A-Z0-9]{1,15}-[A-Z][A-Z0-9]{1,15}$/u);
const providerToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
const reasonCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u);

const isStrictlyIncreasing = (values: readonly string[]): boolean =>
  values.every((value, index) => {
    const previous = values[index - 1];
    return previous === undefined || previous < value;
  });

const sortedUniqueList = <Item extends z.ZodType<string>>(item: Item) =>
  z
    .array(item)
    .min(1)
    .refine((values) => isStrictlyIncreasing(values), {
      message: 'values must be sorted and unique',
    });

export const ExchangeAssetSymbolSchema = assetSymbol;

const orderShape = z
  .object({
    orderType: exchangeOrderType,
    timeInForce: exchangeTimeInForce,
  })
  .strict();

type ExchangeOrderShape = z.infer<typeof orderShape>;

const orderShapePrecedes = (left: ExchangeOrderShape, right: ExchangeOrderShape): boolean =>
  left.orderType < right.orderType ||
  (left.orderType === right.orderType && left.timeInForce < right.timeInForce);

const orderShapes = z
  .array(orderShape)
  .min(1)
  .refine(
    (shapes) =>
      shapes.every((shape, index) => {
        const previous = shapes[index - 1];
        return previous === undefined || orderShapePrecedes(previous, shape);
      }),
    { message: 'order shapes must be sorted by order type, then time in force, and unique' },
  );

const feeSchedule = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('per_fill_flat'),
      feeAsset: assetSymbol,
      amountPerFill: DecimalSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('rate_of_notional'),
      feeAssetRule: z.literal('settlement_asset'),
    })
    .strict(),
]);

export const ExchangeCapabilityFactsSchema = z
  .object({
    idempotency: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('correlation_binding'),
          windowMilliseconds: positiveInteger,
        })
        .strict(),
      z.object({ kind: z.literal('none') }).strict(),
    ]),
    lookup: z.enum(['conclusive', 'none']),
    ordering: z.enum(['source_sequence', 'provider_timestamp']),
    recoveryStrength: EffectFactsSchema.shape.recoveryStrength,
    orderTypes: sortedUniqueList(exchangeOrderType),
    sides: sortedUniqueList(exchangeSide),
    timeInForce: sortedUniqueList(exchangeTimeInForce),
    orderShapes: orderShapes.optional(),
    feeSchedule,
    maximumFillsPerOrder: positiveInteger,
  })
  .strict()
  .refine(
    (facts) =>
      (facts.orderShapes ?? []).every(
        (shape) =>
          facts.orderTypes.includes(shape.orderType) &&
          facts.timeInForce.includes(shape.timeInForce),
      ),
    {
      message: 'each order shape must use a declared order type and time in force',
      path: ['orderShapes'],
    },
  );

export type ExchangeCapabilityFacts = z.infer<typeof ExchangeCapabilityFactsSchema>;

export const exchangeCapabilityDigest = (facts: ExchangeCapabilityFacts): string =>
  canonicalJsonSha256(facts);

export const exchangeFeeAssetFor = (input: {
  readonly quoteAsset: string;
  readonly settlementAsset: ExchangePlanningContext['settlementAsset'];
}): ExchangePlanningContext['settlementAsset'] =>
  input.quoteAsset === 'USDC' ? 'USDC' : input.settlementAsset;

export const exchangeOrderShapeSupported = (
  facts: ExchangeCapabilityFacts,
  orderType: ExchangeOrderShape['orderType'],
  timeInForce: ExchangeOrderShape['timeInForce'],
): boolean =>
  (facts.orderShapes ?? []).some(
    (shape) => shape.orderType === orderType && shape.timeInForce === timeInForce,
  );

export const ExchangeQuoteSchema = z
  .object({
    instrumentId,
    bid: positiveDecimal,
    ask: positiveDecimal,
    observedAt: timestamp,
    sourceSequence: nonnegativeInteger,
  })
  .strict();

export type ExchangeQuote = z.infer<typeof ExchangeQuoteSchema>;

export type ExchangeQuoteRead =
  | { readonly kind: 'quote'; readonly quote: ExchangeQuote }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'malformed' };

export const readInstrumentQuote = (
  binding: Pick<ExchangeExecutionBinding, 'quote'>,
  access: ReadOnlyAccess,
  request: { readonly accountId: string; readonly instrumentId: string },
): Effect.Effect<ExchangeQuoteRead> =>
  binding
    .quote(access, request)
    .pipe(
      Effect.map(
        (read): ExchangeQuoteRead =>
          read.kind === 'quote' && read.quote.instrumentId !== request.instrumentId
            ? { kind: 'unavailable' }
            : read,
      ),
    );

type ExchangeOrderField =
  | 'accountId'
  | 'side'
  | 'quantity'
  | 'orderType'
  | 'limitPrice'
  | 'worstPrice'
  | 'timeInForce';

type OrderRequestOf<Envelope> = Envelope extends ExchangeEnvelopeV2
  ? Readonly<Pick<Envelope, ExchangeOrderField> & { readonly instrumentId: string }>
  : never;

export type ExchangeOrderRequest = OrderRequestOf<ExchangeEnvelopeV2>;

export const exchangeOrderRequestV2 = (envelope: ExchangeEnvelopeV2): ExchangeOrderRequest => {
  const shared = {
    accountId: envelope.accountId,
    instrumentId: exchangeInstrumentId(envelope),
    side: envelope.side,
    quantity: envelope.quantity,
    timeInForce: envelope.timeInForce,
  };
  return envelope.orderType === 'limit'
    ? { ...shared, orderType: 'limit', limitPrice: envelope.limitPrice, worstPrice: null }
    : { ...shared, orderType: 'market', limitPrice: null, worstPrice: envelope.worstPrice };
};

export const EXCHANGE_EVIDENCE_PAYLOADS = {
  submission_accepted: z.object({ orderRef: providerToken, correlationId: providerToken }).strict(),
  submission_rejected: z.object({ correlationId: providerToken, reason: reasonCode }).strict(),
  fill: z
    .object({
      orderRef: providerToken,
      fillRef: providerToken,
      quantity: positiveDecimal,
      price: positiveDecimal,
      fee: DecimalSchema,
      feeAsset: assetSymbol,
    })
    .strict(),
  order_status: z
    .object({
      orderRef: providerToken,
      status: z.enum(['working', 'filled', 'partially_filled_terminal', 'cancelled']),
      filledQuantity: DecimalSchema,
      remainingQuantity: DecimalSchema,
    })
    .strict(),
  cancellation_rejected: z.object({ reason: reasonCode }).strict(),
  cancellation_pending: z.object({}).strict(),
  cancellation_confirmed: z.object({ cancelledQuantity: DecimalSchema }).strict(),
  cancellation_irreversible: z.object({}).strict(),
  lookup_not_found: z.object({ acceptanceClosed: z.boolean() }).strict(),
  uncertain: z.object({ reason: reasonCode }).strict(),
} as const satisfies { readonly [Kind in ProviderEvidenceKind]: z.ZodType };

type ExchangeEvidencePayloadSchemas = typeof EXCHANGE_EVIDENCE_PAYLOADS;

export type ExchangeEvidence = {
  readonly [Kind in ProviderEvidenceKind]: Readonly<Omit<ProviderEvidence, 'kind' | 'payload'>> & {
    readonly kind: Kind;
    readonly payload: z.output<ExchangeEvidencePayloadSchemas[Kind]>;
  };
}[ProviderEvidenceKind];

const parseOrThrow = <Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  message: string,
): z.output<Schema> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new TypeError(message, { cause: result.error });
  }
  return result.data;
};

const payloadMismatch = (kind: ProviderEvidenceKind): string =>
  `${kind} evidence payload does not match its schema`;

const parsePayload = (kind: ProviderEvidenceKind, payload: unknown) =>
  parseOrThrow(EXCHANGE_EVIDENCE_PAYLOADS[kind], payload, payloadMismatch(kind));

export const parseExchangeEvidence = (evidence: ProviderEvidence): ExchangeEvidence => {
  switch (evidence.kind) {
    case 'submission_accepted':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'submission_rejected':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'fill':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'order_status':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'cancellation_rejected':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'cancellation_pending':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'cancellation_confirmed':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'cancellation_irreversible':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'lookup_not_found':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
    case 'uncertain':
      return {
        ...evidence,
        kind: evidence.kind,
        payload: parseOrThrow(
          EXCHANGE_EVIDENCE_PAYLOADS[evidence.kind],
          evidence.payload,
          payloadMismatch(evidence.kind),
        ),
      };
  }
};

export const exchangeEvidence = <Kind extends ProviderEvidenceKind>({
  kind,
  payload,
  sourceSequence,
  observedAt,
  executionPosture,
}: {
  readonly kind: Kind;
  readonly payload: z.input<ExchangeEvidencePayloadSchemas[Kind]>;
  readonly sourceSequence: ProviderEvidence['sourceSequence'];
  readonly observedAt: string;
  readonly executionPosture: ExecutionPosture;
}): ProviderEvidence => {
  const parsedPayload = parsePayload(kind, payload);
  return parseOrThrow(
    ProviderEvidenceSchema,
    {
      kind,
      payload: parsedPayload,
      digest: providerEvidenceDigest({ kind, payload: parsedPayload, sourceSequence, observedAt }),
      sourceSequence,
      observedAt,
      executionPosture,
    },
    `${kind} evidence does not match the provider evidence contract`,
  );
};

export type ExchangeLookupResult = LookupResult;

export type ExchangeLookupResultV2 =
  | {
      readonly kind: 'found';
      readonly evidence: readonly ProviderEvidence[];
      readonly order?: {
        readonly clientOrderId: string;
        readonly instrumentId: string;
        readonly side: ExchangeEnvelopeV2['side'];
        readonly baseSize: string;
      };
    }
  | Exclude<ExchangeLookupResult, { readonly kind: 'found' }>
  | { readonly kind: 'mismatch'; readonly field: LookupMismatchField };

export interface ExchangePlanningContext {
  readonly connectorId: string;
  readonly connectorRevision: number;
  readonly accountId: string;
  readonly settlementAsset: 'USD' | 'USDC';
  readonly canTrade: boolean;
  readonly feeRate: Decimal;
  readonly baseIncrement: Decimal;
  readonly baseMinimumSize: Decimal;
  readonly priceIncrement: Decimal | null;
}

export interface ExchangeProviderPreview {
  readonly estimatedAveragePrice: Decimal | null;
  readonly estimatedFee: Decimal | null;
}

export interface ExchangeExecutionBinding {
  readonly bindingId: string;
  readonly revision: number;
  readonly capabilityFacts: ExchangeCapabilityFacts;
  readonly capabilityDigest: string;
  readonly executionPosture: ExecutionPosture;
  quote(
    access: ReadOnlyAccess,
    request: { accountId: string; instrumentId: string },
  ): Effect.Effect<ExchangeQuoteRead>;
  observe(access: ReadOnlyAccess): Effect.Effect<ObservationBatch | null>;
  submit(
    access: ActionScopedAccess,
    order: ExchangeOrderRequest,
  ): Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
  lookup(access: ReadOnlyAccess, correlationId: string): Effect.Effect<ExchangeLookupResult>;
  cancel(
    access: ActionScopedAccess,
    request: { orderCorrelationId: string },
  ): Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
  lookupWithRequest?(
    access: ReadOnlyAccess,
    request: LookupRequest & { readonly instrumentId: string },
  ): Effect.Effect<ExchangeLookupResultV2>;
  cancelWithRequest?(
    access: ActionScopedAccess,
    request: {
      orderCorrelationId: string;
      providerOrderRef: string | null;
      attemptRecordedAt: string;
      instrumentId: string;
    },
  ): Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
  planningContext?(
    access: ReadOnlyAccess,
    request: { readonly instrumentId: string },
  ): Effect.Effect<ExchangePlanningContext | null>;
  providerPreview?(
    access: ReadOnlyAccess,
    order: ExchangeOrderRequest,
  ): Effect.Effect<ExchangeProviderPreview | null>;
}
