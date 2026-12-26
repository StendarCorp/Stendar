import { Data, type Effect } from 'effect';
import { z } from 'zod';
import { DecimalSchema, ExecutionPostureSchema, RefusedValueError } from '../contracts/index.js';
import type { VerifiedPrincipalContext } from '../contracts/domain-envelopes.js';
import type { StorageTransactionError } from '../resources/index.js';

export const BOOKS_BALANCES_LIST_OPERATION = 'books.balances.list' as const;
export const BOOKS_ORDERS_LIST_OPERATION = 'books.orders.list' as const;
export const BOOKS_FILLS_LIST_OPERATION = 'books.fills.list' as const;
export const BOOKS_ACQUISITIONS_LIST_OPERATION = 'books.acquisitions.list' as const;
export const BOOKS_FEES_LIST_OPERATION = 'books.fees.list' as const;
export const BOOKS_OBSERVATIONS_LIST_OPERATION = 'books.observations.list' as const;

declare const OrderIdTypeId: unique symbol;
declare const FillIdTypeId: unique symbol;
declare const AcquisitionIdTypeId: unique symbol;
declare const FeeIdTypeId: unique symbol;
declare const ObservationIdTypeId: unique symbol;
declare const ContradictionIdTypeId: unique symbol;

const generatedId = <A extends string>(
  value: string,
  isId: (value: string) => value is A,
  name: string,
): A => {
  if (!isId(value)) {
    throw new RefusedValueError(`${name} must match the generated identifier`);
  }
  return value;
};

export type OrderId = string & { readonly [OrderIdTypeId]: typeof OrderIdTypeId };
export type FillId = string & { readonly [FillIdTypeId]: typeof FillIdTypeId };
export type AcquisitionId = string & {
  readonly [AcquisitionIdTypeId]: typeof AcquisitionIdTypeId;
};
export type FeeId = string & { readonly [FeeIdTypeId]: typeof FeeIdTypeId };
export type ObservationId = string & {
  readonly [ObservationIdTypeId]: typeof ObservationIdTypeId;
};
export type ContradictionId = string & {
  readonly [ContradictionIdTypeId]: typeof ContradictionIdTypeId;
};

const orderIdPattern = /^ord_[0-9a-f]{32}$/u;
const fillIdPattern = /^fil_[0-9a-f]{32}$/u;
const acquisitionIdPattern = /^acq_[0-9a-f]{32}$/u;
const feeIdPattern = /^fee_[0-9a-f]{32}$/u;
const observationIdPattern = /^obs_[0-9a-f]{32}$/u;
const contradictionIdPattern = /^bcx_[0-9a-f]{32}$/u;
const actionIdPattern = /^act_[0-9a-f]{32}$/u;
const assetPattern = /^[A-Z][A-Z0-9]{1,15}$/u;
const instrumentIdPattern = /^[A-Z][A-Z0-9]{1,15}-[A-Z][A-Z0-9]{1,15}$/u;
const safeTokenPattern = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;

const isOrderId = (value: string): value is OrderId => orderIdPattern.test(value);
export const orderId = (value: string): OrderId => generatedId(value, isOrderId, 'order ID');
const isFillId = (value: string): value is FillId => fillIdPattern.test(value);
export const fillId = (value: string): FillId => generatedId(value, isFillId, 'fill ID');
const isAcquisitionId = (value: string): value is AcquisitionId => acquisitionIdPattern.test(value);
export const acquisitionId = (value: string): AcquisitionId =>
  generatedId(value, isAcquisitionId, 'acquisition ID');
const isFeeId = (value: string): value is FeeId => feeIdPattern.test(value);
export const feeId = (value: string): FeeId => generatedId(value, isFeeId, 'fee ID');
const isObservationId = (value: string): value is ObservationId => observationIdPattern.test(value);
export const observationId = (value: string): ObservationId =>
  generatedId(value, isObservationId, 'observation ID');
const isContradictionId = (value: string): value is ContradictionId =>
  contradictionIdPattern.test(value);
export const contradictionId = (value: string): ContradictionId =>
  generatedId(value, isContradictionId, 'contradiction ID');

const orderIdSchema = z
  .string()
  .regex(orderIdPattern)
  .transform((value) => orderId(value));
const fillIdSchema = z
  .string()
  .regex(fillIdPattern)
  .transform((value) => fillId(value));
const acquisitionIdSchema = z
  .string()
  .regex(acquisitionIdPattern)
  .transform((value) => acquisitionId(value));
const feeIdSchema = z
  .string()
  .regex(feeIdPattern)
  .transform((value) => feeId(value));
const observationIdSchema = z
  .string()
  .regex(observationIdPattern)
  .transform((value) => observationId(value));
const contradictionIdSchema = z
  .string()
  .regex(contradictionIdPattern)
  .transform((value) => contradictionId(value));
const actionIdSchema = z.string().regex(actionIdPattern);
const assetName = z.string().regex(assetPattern);
const instrumentIdText = z.string().regex(instrumentIdPattern);
const safeToken = z.string().regex(safeTokenPattern);
const sourceSequence = z
  .number()
  .int()
  .nonnegative()
  .refine((value) => Number.isSafeInteger(value))
  .nullable();
const timestamp = z.iso.datetime({ offset: true });

export const BOOK_ORDER_STATUSES = [
  'working',
  'filled',
  'partially_filled_terminal',
  'cancelled',
  'rejected',
] as const;
export const TERMINAL_BOOK_ORDER_STATUSES = [
  'filled',
  'partially_filled_terminal',
  'cancelled',
  'rejected',
] as const;
export const BOOK_ORDER_SIDES = ['buy', 'sell'] as const;
export const BOOK_ORDER_TYPES = ['market', 'limit'] as const;
export const BOOK_TIME_IN_FORCE = ['good_til_cancelled', 'immediate_or_cancel'] as const;
export const BOOK_PROPOSING_PRINCIPAL_KINDS = ['human', 'agent', 'automation'] as const;
export const BOOK_CONTRADICTION_SUBJECTS = [
  'account',
  'instrument',
  'order',
  'fill',
  'acquisition',
  'fee',
  'cash_observation',
  'holding_observation',
  'balance_observation',
] as const;

export const BooksProvenanceSchema = z
  .object({
    bindingId: safeToken,
    sourceSequence,
    observedAt: timestamp,
  })
  .strict();

export type BooksProvenance = z.infer<typeof BooksProvenanceSchema>;

const factRecord = {
  executionPosture: ExecutionPostureSchema,
  provenance: BooksProvenanceSchema,
  recordedAt: timestamp,
};

const actionLink = {
  actionId: actionIdSchema,
  proposingPrincipalKind: z.enum(BOOK_PROPOSING_PRINCIPAL_KINDS),
  proposingPrincipalId: safeToken,
};

const grossProceedsMatchesSide = (order: {
  readonly side: (typeof BOOK_ORDER_SIDES)[number];
  readonly status: (typeof BOOK_ORDER_STATUSES)[number];
  readonly grossProceeds: string | null;
}): boolean => {
  switch (order.side) {
    case 'buy':
      return order.grossProceeds === null;
    case 'sell':
      switch (order.status) {
        case 'working':
          return order.grossProceeds === null;
        case 'filled':
        case 'partially_filled_terminal':
        case 'cancelled':
        case 'rejected':
          return order.grossProceeds !== null;
        default: {
          const unexpected: never = order.status;
          return unexpected;
        }
      }
    default: {
      const unexpected: never = order.side;
      return unexpected;
    }
  }
};

const jsonObject = z.unknown().refine((value): value is Readonly<Record<string, unknown>> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
});

export const BooksAccountSchema = z
  .object({
    accountId: safeToken,
    ...factRecord,
  })
  .strict();

const booksInstrumentObject = z
  .object({
    instrumentId: instrumentIdText,
    baseAsset: assetName,
    quoteAsset: assetName,
    ...factRecord,
  })
  .strict();

const instrumentIdentityMatches = (instrument: {
  readonly instrumentId: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
}): boolean => instrument.instrumentId === `${instrument.baseAsset}-${instrument.quoteAsset}`;

export const BooksInstrumentSchema = booksInstrumentObject.refine((instrument) =>
  instrumentIdentityMatches(instrument),
);

const orderIdentityFields = {
  id: orderIdSchema,
  accountId: safeToken,
  instrumentId: instrumentIdText,
  side: z.enum(BOOK_ORDER_SIDES),
  quantity: DecimalSchema,
  timeInForce: z.enum(BOOK_TIME_IN_FORCE),
  status: z.enum(BOOK_ORDER_STATUSES),
  cancellationPending: z.boolean(),
};

const limitPriceFields = {
  orderType: z.literal('limit'),
  limitPrice: DecimalSchema,
  worstPrice: z.null(),
};

const marketPriceFields = {
  orderType: z.literal('market'),
  limitPrice: z.null(),
  worstPrice: DecimalSchema,
};

const storedOrderFields = {
  ...orderIdentityFields,
  filledQuantity: DecimalSchema,
  remainingQuantity: DecimalSchema,
  grossProceeds: DecimalSchema.nullable(),
  ...actionLink,
  ...factRecord,
};

export const BooksOrderSchema = z
  .discriminatedUnion('orderType', [
    z.object({ ...storedOrderFields, ...limitPriceFields }).strict(),
    z.object({ ...storedOrderFields, ...marketPriceFields }).strict(),
  ])
  .refine((order) => grossProceedsMatchesSide(order));

export const BooksFillSchema = z
  .object({
    id: fillIdSchema,
    orderId: orderIdSchema,
    providerFillRef: safeToken,
    quantity: DecimalSchema,
    price: DecimalSchema,
    ...actionLink,
    ...factRecord,
  })
  .strict();

export const BooksFeeSchema = z
  .object({
    id: feeIdSchema,
    fillId: fillIdSchema,
    asset: assetName,
    amount: DecimalSchema,
    ...actionLink,
    ...factRecord,
  })
  .strict();

export const BooksAcquisitionSchema = z
  .object({
    id: acquisitionIdSchema,
    orderId: orderIdSchema,
    baseAsset: assetName,
    quantity: DecimalSchema,
    executionPrice: DecimalSchema,
    acquiredAt: timestamp,
    fillIds: z.array(fillIdSchema).min(1),
    feeIds: z.array(feeIdSchema).min(1),
    ...actionLink,
    ...factRecord,
  })
  .strict();

export const CashObservationSchema = z
  .object({
    id: observationIdSchema,
    accountId: safeToken,
    asset: assetName,
    amount: DecimalSchema,
    ...factRecord,
  })
  .strict();

export const HoldingObservationSchema = z
  .object({
    id: observationIdSchema,
    accountId: safeToken,
    instrumentId: instrumentIdText,
    quantity: DecimalSchema,
    ...factRecord,
  })
  .strict();

export const BooksContradictionSchema = z
  .object({
    id: contradictionIdSchema,
    subjectKind: z.enum(BOOK_CONTRADICTION_SUBJECTS),
    subjectId: safeToken,
    conflictingEvidence: jsonObject,
    ...factRecord,
  })
  .strict();

export type BooksAccount = z.infer<typeof BooksAccountSchema>;
export type BooksInstrument = z.infer<typeof BooksInstrumentSchema>;
export type BooksOrder = z.infer<typeof BooksOrderSchema>;
export type BooksFill = z.infer<typeof BooksFillSchema>;
export type BooksAcquisition = z.infer<typeof BooksAcquisitionSchema>;
export type BooksFee = z.infer<typeof BooksFeeSchema>;
export type CashObservation = z.infer<typeof CashObservationSchema>;
export type HoldingObservation = z.infer<typeof HoldingObservationSchema>;
export type BooksContradiction = z.infer<typeof BooksContradictionSchema>;

export const BalanceAssetSchema = z.string().regex(/^[A-Z0-9]{1,16}$/u);

export const BalanceObservationSchema = z
  .object({
    id: observationIdSchema,
    accountId: safeToken,
    asset: BalanceAssetSchema,
    available: DecimalSchema,
    held: DecimalSchema,
    ...factRecord,
  })
  .strict();

export const CompleteBalanceSnapshotSchema = z
  .object({
    accountId: safeToken,
    executionPosture: ExecutionPostureSchema,
    provenance: BooksProvenanceSchema,
  })
  .strict();

export type BalanceObservation = z.infer<typeof BalanceObservationSchema>;
export type CompleteBalanceSnapshot = z.infer<typeof CompleteBalanceSnapshotSchema>;

export const ObservationIdentitySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('cash'),
      bindingId: safeToken,
      accountId: safeToken,
      asset: assetName,
    })
    .strict(),
  z
    .object({
      kind: z.literal('holding'),
      bindingId: safeToken,
      accountId: safeToken,
      instrumentId: instrumentIdText,
    })
    .strict(),
  z
    .object({
      kind: z.literal('balance'),
      bindingId: safeToken,
      accountId: safeToken,
      asset: BalanceAssetSchema,
    })
    .strict(),
]);

export type ObservationIdentity = z.infer<typeof ObservationIdentitySchema>;

export const ObservationBatchSchema = z
  .object({
    accounts: z.array(BooksAccountSchema.omit({ recordedAt: true })),
    instruments: z.array(
      booksInstrumentObject
        .omit({ recordedAt: true })
        .refine((instrument) => instrumentIdentityMatches(instrument)),
    ),
    cash: z.array(CashObservationSchema.omit({ id: true, recordedAt: true })),
    holdings: z.array(HoldingObservationSchema.omit({ id: true, recordedAt: true })),
    balances: z.array(BalanceObservationSchema.omit({ id: true, recordedAt: true })).optional(),
    completeBalanceSnapshots: z.array(CompleteBalanceSnapshotSchema).optional(),
  })
  .strict();

export type ObservationBatch = z.infer<typeof ObservationBatchSchema>;

export type IdentityObservationOutcome =
  | { readonly kind: 'recorded' | 'duplicate' | 'stale' }
  | { readonly kind: 'contradiction'; readonly contradictionId: ContradictionId };

export type MeasuredObservationOutcome =
  | { readonly kind: 'recorded'; readonly observationId: ObservationId }
  | {
      readonly kind: 'duplicate' | 'stale';
      readonly acceptedObservationId: ObservationId;
    }
  | {
      readonly kind: 'contradiction';
      readonly acceptedObservationId: ObservationId;
      readonly contradictionId: ContradictionId;
    };

export interface ObservationPublication {
  readonly accounts: readonly IdentityObservationOutcome[];
  readonly instruments: readonly IdentityObservationOutcome[];
  readonly cash: readonly MeasuredObservationOutcome[];
  readonly holdings: readonly MeasuredObservationOutcome[];
  readonly balances: readonly MeasuredObservationOutcome[];
  readonly snapshotZeroBalances: readonly MeasuredObservationOutcome[];
  readonly contradictionIds: readonly ContradictionId[];
}

export const TerminalOrderSummarySchema = z
  .object({
    status: z.enum(TERMINAL_BOOK_ORDER_STATUSES),
  })
  .strict();

export type TerminalOrderSummary = z.infer<typeof TerminalOrderSummarySchema>;

const exchangeOrderSchema = z.discriminatedUnion('orderType', [
  z.object({ ...orderIdentityFields, ...limitPriceFields }).strict(),
  z.object({ ...orderIdentityFields, ...marketPriceFields }).strict(),
]);

const exchangeFillSchema = BooksFillSchema.omit({
  orderId: true,
  actionId: true,
  proposingPrincipalKind: true,
  proposingPrincipalId: true,
  executionPosture: true,
  provenance: true,
  recordedAt: true,
}).extend({
  fee: BooksFeeSchema.pick({ id: true, amount: true, asset: true }),
});

const uniqueValues = (values: readonly string[]): boolean => new Set(values).size === values.length;

const terminalSummaryMatchesStatus = (consequences: {
  readonly order: { readonly status: (typeof BOOK_ORDER_STATUSES)[number] };
  readonly terminalSummary?: TerminalOrderSummary | undefined;
}): boolean =>
  consequences.order.status === 'working'
    ? consequences.terminalSummary === undefined
    : consequences.terminalSummary?.status === consequences.order.status;

export const ExchangeConsequencesSchema = z
  .object({
    executionPosture: ExecutionPostureSchema,
    provenance: BooksProvenanceSchema,
    actionId: actionIdSchema,
    proposingPrincipalKind: z.enum(BOOK_PROPOSING_PRINCIPAL_KINDS),
    proposingPrincipalId: safeToken,
    order: exchangeOrderSchema,
    fills: z.array(exchangeFillSchema),
    terminalSummary: TerminalOrderSummarySchema.optional(),
  })
  .strict()
  .refine((consequences) => uniqueValues(consequences.fills.map((fill) => fill.id)))
  .refine((consequences) => uniqueValues(consequences.fills.map((fill) => fill.providerFillRef)))
  .refine((consequences) => uniqueValues(consequences.fills.map((fill) => fill.fee.id)))
  .refine((consequences) => terminalSummaryMatchesStatus(consequences));

export type ExchangeConsequences = z.infer<typeof ExchangeConsequencesSchema>;

export type ExchangeOrderOutcome =
  | { readonly kind: 'recorded' | 'updated' | 'unchanged'; readonly orderId: OrderId }
  | {
      readonly kind: 'contradiction';
      readonly orderId: OrderId;
      readonly contradictionId: ContradictionId;
    };

export type ExchangeFillOutcome =
  | {
      readonly kind: 'recorded' | 'duplicate';
      readonly providerFillRef: string;
      readonly fillId: FillId;
      readonly feeId: FeeId;
    }
  | {
      readonly kind: 'contradiction';
      readonly providerFillRef: string;
      readonly contradictionId: ContradictionId;
    };

export interface ExchangeConsequencesApplication {
  readonly order: ExchangeOrderOutcome;
  readonly fills: readonly ExchangeFillOutcome[];
  readonly acquisitionId: AcquisitionId | null;
  readonly contradictionIds: readonly ContradictionId[];
}

export class BooksReadInputError extends Data.TaggedError('BooksReadInputError')<{
  readonly field: 'orderId' | 'observationIdentity' | 'cursor' | 'limit';
}> {}

export class BooksStoredFactError extends Data.TaggedError('BooksStoredFactError')<{
  readonly fact:
    | 'account'
    | 'instrument'
    | 'order'
    | 'fill'
    | 'acquisition'
    | 'fee'
    | 'cash_observation'
    | 'holding_observation'
    | 'balance_observation'
    | 'contradiction';
  readonly id: string;
}> {}

export class BooksPublicationInputError extends Data.TaggedError('BooksPublicationInputError')<{
  readonly reason:
    | 'invalid_batch'
    | 'invalid_recorded_at'
    | 'mixed_postures'
    | 'duplicate_balance'
    | 'invalid_snapshot';
}> {}

export class BooksConsequencesInputError extends Data.TaggedError('BooksConsequencesInputError')<{
  readonly reason: 'invalid_consequences' | 'invalid_recorded_at';
}> {}

export const BOOKS_READ_SCOPE = 'books:read';
export const BOOKS_LIST_DEFAULT_LIMIT = 50;
export const BOOKS_LIST_MAXIMUM_LIMIT = 100;

const listedProvenance = z
  .object({
    bindingId: safeToken,
    sourceSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    observedAt: timestamp,
  })
  .strict();

const listedFact = {
  executionPosture: ExecutionPostureSchema,
  provenance: listedProvenance,
  recordedAt: timestamp,
};

const listedActionLink = { actionId: actionIdSchema };

const listedOrderFields = {
  id: z.string().regex(orderIdPattern),
  accountId: safeToken,
  instrumentId: instrumentIdText,
  side: z.enum(BOOK_ORDER_SIDES),
  quantity: DecimalSchema,
  timeInForce: z.enum(BOOK_TIME_IN_FORCE),
  status: z.enum(BOOK_ORDER_STATUSES),
  cancellationPending: z.boolean(),
  filledQuantity: DecimalSchema,
  remainingQuantity: DecimalSchema,
  grossProceeds: DecimalSchema.nullable(),
  ...listedActionLink,
  ...listedFact,
};

export const BooksOrderItemSchema = z.discriminatedUnion('orderType', [
  z.object({ ...listedOrderFields, ...limitPriceFields }).strict(),
  z.object({ ...listedOrderFields, ...marketPriceFields }).strict(),
]);

export const BooksFillItemSchema = z
  .object({
    id: z.string().regex(fillIdPattern),
    orderId: z.string().regex(orderIdPattern),
    quantity: DecimalSchema,
    price: DecimalSchema,
    ...listedActionLink,
    ...listedFact,
  })
  .strict();

export const BooksAcquisitionItemSchema = z
  .object({
    id: z.string().regex(acquisitionIdPattern),
    orderId: z.string().regex(orderIdPattern),
    baseAsset: assetName,
    quantity: DecimalSchema,
    executionPrice: DecimalSchema,
    acquiredAt: timestamp,
    fillIds: z.array(z.string().regex(fillIdPattern)).min(1),
    feeIds: z.array(z.string().regex(feeIdPattern)).min(1),
    ...listedActionLink,
    ...listedFact,
  })
  .strict();

export const BooksFeeItemSchema = z
  .object({
    id: z.string().regex(feeIdPattern),
    fillId: z.string().regex(fillIdPattern),
    asset: assetName,
    amount: DecimalSchema,
    ...listedActionLink,
    ...listedFact,
  })
  .strict();

export const BooksObservationItemSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('cash'),
      id: z.string().regex(observationIdPattern),
      accountId: safeToken,
      asset: assetName,
      amount: DecimalSchema,
      ...listedFact,
    })
    .strict(),
  z
    .object({
      kind: z.literal('holding'),
      id: z.string().regex(observationIdPattern),
      accountId: safeToken,
      instrumentId: instrumentIdText,
      quantity: DecimalSchema,
      ...listedFact,
    })
    .strict(),
]);

export const BooksBalanceItemSchema = z
  .object({
    kind: z.literal('balance'),
    observationId: z.string().regex(observationIdPattern),
    accountId: safeToken,
    asset: BalanceAssetSchema,
    available: DecimalSchema,
    held: DecimalSchema,
    ...listedFact,
    contradictionIds: z.array(z.string().regex(contradictionIdPattern)),
  })
  .strict();

export type BooksOrderItem = z.infer<typeof BooksOrderItemSchema>;
export type BooksFillItem = z.infer<typeof BooksFillItemSchema>;
export type BooksAcquisitionItem = z.infer<typeof BooksAcquisitionItemSchema>;
export type BooksFeeItem = z.infer<typeof BooksFeeItemSchema>;
export type BooksObservationItem = z.infer<typeof BooksObservationItemSchema>;
export type BooksBalanceItem = z.infer<typeof BooksBalanceItemSchema>;

export interface BooksPagePosition {
  readonly recordedAt: string;
  readonly id: string;
}

export interface BooksPageRequest {
  readonly principal: VerifiedPrincipalContext;
  readonly cursor: BooksPagePosition | null;
  readonly limit: number;
}

export interface BooksPage<Item> {
  readonly items: readonly Item[];
  readonly nextCursor: BooksPagePosition | null;
}

export type BooksPageRead<Item> = (
  request: BooksPageRequest,
) => Effect.Effect<
  BooksPage<Item>,
  BooksReadInputError | BooksStoredFactError | StorageTransactionError
>;

export interface BooksReader {
  readonly listOrders: BooksPageRead<BooksOrderItem>;
  readonly listFills: BooksPageRead<BooksFillItem>;
  readonly listAcquisitions: BooksPageRead<BooksAcquisitionItem>;
  readonly listFees: BooksPageRead<BooksFeeItem>;
  readonly listObservations: BooksPageRead<BooksObservationItem>;
}
