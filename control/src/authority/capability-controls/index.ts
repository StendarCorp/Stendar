import { z } from 'zod';
import type { StoredPlan } from '../../actions/index.js';
import {
  DecimalSchema,
  compareDecimal,
  divideDecimal,
  multiplyDecimal,
  parseDecimal,
  type Decimal,
  type ValuationBasis,
} from '../../contracts/index.js';

export const CAPABILITY_CONTROLS_FACT_ID = 'authority.capability-controls' as const;

export const CAPABILITY_CONTROL_FIELDS = [
  'liveExecutionEnabled',
  'allowLiveTrading',
  'liveOrderTypes',
  'instruments',
  'limits.perOrderNotional',
  'limits.rollingNotional',
  'limits.rollingOrderCount',
  'weakRecovery',
] as const;

export type CapabilityControlField = (typeof CAPABILITY_CONTROL_FIELDS)[number];

export const CAPABILITY_CONTROL_PARAMETERS = ['worstPriceMargin'] as const;

export const CAPABILITY_CONTROL_DOCUMENT_FIELDS = [
  ...CAPABILITY_CONTROL_FIELDS,
  ...CAPABILITY_CONTROL_PARAMETERS,
] as const;

export type CapabilityControlDocumentField = (typeof CAPABILITY_CONTROL_DOCUMENT_FIELDS)[number];

export const WorstPriceMarginSchema = DecimalSchema.regex(/^0\./u, {
  message: 'the worst-price margin must be a decimal greater than 0 and less than 1',
});

export const DEFAULT_WORST_PRICE_MARGIN = WorstPriceMarginSchema.parse('0.01');

const HUNDRED = parseDecimal('100');

export const worstPriceMarginPercent = (margin: Decimal): Decimal =>
  multiplyDecimal(margin, HUNDRED, 'floor');

export const worstPriceMarginFromPercent = (percent: Decimal): Decimal | null => {
  const margin = divideDecimal(percent, HUNDRED, 'floor');
  return worstPriceMarginPercent(margin) === percent ? margin : null;
};

export const ConnectionBindingIdSchema = z.string().regex(/^con_[0-9a-f]{32}$/u);

export const LIVE_EXECUTION_DISCLOSURE = {
  code: 'exchange.live.v2',
  version: 2,
  text: 'Live trading can place Coinbase orders using real funds. By default, you approve each order unless a standing authorization covers it. You can set a policy to allow matching orders automatically. Your trading limits always apply.',
} as const;

export const WEAK_RECOVERY_DISCLOSURE = {
  code: 'exchange.weak-recovery.v1',
  version: 1,
  text: "If Coinbase's response to an order is lost, Stendar searches recent orders for the order's client order ID. If none is found, the order may or may not exist. Stendar never resubmits it and keeps its exposure reserved. Only provider evidence, such as the order a later search finds, or an uncertainty allowance restores capacity.",
} as const;

export interface CapabilityControlReference {
  readonly kind: 'capability_control';
  readonly bindingId: string;
  readonly field: CapabilityControlField;
}

export interface LiveControlFacts {
  readonly bindingId: string;
  readonly bindingWorkspaceId: string | null;
  readonly connectorId: string;
  readonly orderType: 'limit' | 'market';
  readonly instrumentId: string;
  readonly quoteAsset: string;
  readonly feeAsset: string;
  readonly worstCaseNotional: Decimal;
  readonly requiredRecoveryStrength: 'conclusive_lookup' | 'none';
  readonly valuation: { readonly quote: ValuationBasis; readonly fee: ValuationBasis };
}

export type LiveControlFactsReader = (plan: StoredPlan) => LiveControlFacts | null;

export const capabilityControlReference = (
  bindingId: string,
  field: CapabilityControlField,
): CapabilityControlReference => ({ kind: 'capability_control', bindingId, field });

const compareByCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const sortedAndUnique = (values: readonly string[]): boolean =>
  values.every((value, index) => index === 0 || compareByCodeUnit(values[index - 1]!, value) < 0);

const InstrumentIdSchema = z.string().regex(/^[A-Z][A-Z0-9]{1,15}-[A-Z][A-Z0-9]{1,15}$/u);
const PositiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Unset = z.object({ kind: z.literal('unset') }).strict();
const Unbounded = z.object({ kind: z.literal('unbounded') }).strict();

type ListOrder = 'canonical' | 'wire';

const listOf = <Item extends z.ZodType<string>>(item: Item, order: ListOrder) =>
  order === 'canonical' ? z.array(item).refine(sortedAndUnique) : z.array(item);

const documentSchema = (order: ListOrder) =>
  z
    .object({
      liveExecutionEnabled: z.boolean(),
      allowLiveTrading: z.boolean(),
      liveOrderTypes: listOf(z.enum(['limit', 'market']), order),
      instruments: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('any') }).strict(),
        z
          .object({ kind: z.literal('list'), instrumentIds: listOf(InstrumentIdSchema, order) })
          .strict(),
      ]),
      limits: z
        .object({
          perOrderNotional: z.union([
            Unset,
            Unbounded,
            z.object({ kind: z.literal('value'), notional: DecimalSchema }).strict(),
          ]),
          rollingNotional: z.union([
            Unset,
            Unbounded,
            z
              .object({
                kind: z.literal('value'),
                notional: DecimalSchema,
                windowMilliseconds: PositiveInteger,
              })
              .strict(),
          ]),
          rollingOrderCount: z.union([
            Unset,
            Unbounded,
            z
              .object({
                kind: z.literal('value'),
                count: PositiveInteger,
                windowMilliseconds: PositiveInteger,
              })
              .strict(),
          ]),
        })
        .strict(),
      weakRecovery: z.enum(['refused', 'accepted']),
      worstPriceMargin: WorstPriceMarginSchema,
    })
    .strict();

const changeDocumentSchema = (order: ListOrder) =>
  documentSchema(order).extend({ worstPriceMargin: WorstPriceMarginSchema.optional() });

export const CapabilityControlsDocumentSchema = documentSchema('canonical');

export const CapabilityControlsDocumentWireSchema = documentSchema('wire');

export const CapabilityControlsChangeDocumentSchema = changeDocumentSchema('canonical');

export const CapabilityControlsChangeDocumentWireSchema = changeDocumentSchema('wire');

export type CapabilityControlsDocument = z.infer<typeof CapabilityControlsDocumentSchema>;

export type CapabilityControlsChangeDocument = z.infer<
  typeof CapabilityControlsChangeDocumentSchema
>;

export const withWorstPriceMargin = (
  document: CapabilityControlsChangeDocument,
  current: Pick<CapabilityControlsDocument, 'worstPriceMargin'>,
): CapabilityControlsDocument => ({
  ...document,
  worstPriceMargin: document.worstPriceMargin ?? current.worstPriceMargin,
});

export const DEFAULT_CAPABILITY_CONTROLS: CapabilityControlsDocument = {
  liveExecutionEnabled: false,
  allowLiveTrading: false,
  liveOrderTypes: [],
  instruments: { kind: 'list', instrumentIds: [] },
  limits: {
    perOrderNotional: { kind: 'unset' },
    rollingNotional: { kind: 'unset' },
    rollingOrderCount: { kind: 'unset' },
  },
  weakRecovery: 'refused',
  worstPriceMargin: DEFAULT_WORST_PRICE_MARGIN,
};

type CapabilityControlLimits = CapabilityControlsDocument['limits'];
type LimitVariant = CapabilityControlLimits[keyof CapabilityControlLimits];

const limitIsSet = (limit: LimitVariant): boolean => limit.kind !== 'unset';

const perOrderPermits = (
  limit: CapabilityControlLimits['perOrderNotional'],
  worstCaseNotional: Decimal,
): boolean => {
  switch (limit.kind) {
    case 'unset':
      return false;
    case 'unbounded':
      return true;
    case 'value':
      return compareDecimal(limit.notional, worstCaseNotional) >= 0;
  }
};

export const evaluateCapabilityControls = (input: {
  readonly document: CapabilityControlsDocument;
  readonly orderType: 'limit' | 'market';
  readonly instrumentId: string;
  readonly worstCaseNotional: Decimal;
  readonly requiredRecoveryStrength: 'conclusive_lookup' | 'none';
}): ReadonlyArray<CapabilityControlField> => {
  const { document } = input;
  const passes: Record<CapabilityControlField, boolean> = {
    liveExecutionEnabled: document.liveExecutionEnabled,
    allowLiveTrading: document.allowLiveTrading,
    liveOrderTypes: document.liveOrderTypes.includes(input.orderType),
    instruments:
      document.instruments.kind === 'any' ||
      document.instruments.instrumentIds.includes(input.instrumentId),
    'limits.perOrderNotional': perOrderPermits(
      document.limits.perOrderNotional,
      input.worstCaseNotional,
    ),
    'limits.rollingNotional': limitIsSet(document.limits.rollingNotional),
    'limits.rollingOrderCount': limitIsSet(document.limits.rollingOrderCount),
    weakRecovery:
      document.weakRecovery === 'accepted' ||
      input.requiredRecoveryStrength === 'conclusive_lookup',
  };
  return CAPABILITY_CONTROL_FIELDS.filter((field) => !passes[field]);
};

const flagNarrower = (next: boolean, current: boolean): boolean => !next || current;

const subsetOf = (next: readonly string[], current: readonly string[]): boolean =>
  next.every((value) => current.includes(value));

const instrumentsNarrower = (
  next: CapabilityControlsDocument['instruments'],
  current: CapabilityControlsDocument['instruments'],
): boolean => {
  if (current.kind === 'any') return true;
  return next.kind === 'list' && subsetOf(next.instrumentIds, current.instrumentIds);
};

const limitRank = (limit: LimitVariant): number =>
  limit.kind === 'unset' ? 0 : limit.kind === 'value' ? 1 : 2;

const windowNarrower = (
  next: { readonly windowMilliseconds: number },
  current: { readonly windowMilliseconds: number },
): boolean => next.windowMilliseconds >= current.windowMilliseconds;

const amountNarrower = (
  next: { readonly notional: Decimal },
  current: { readonly notional: Decimal },
): boolean => compareDecimal(next.notional, current.notional) <= 0;

const perOrderNarrower = (
  next: CapabilityControlLimits['perOrderNotional'],
  current: CapabilityControlLimits['perOrderNotional'],
): boolean =>
  next.kind === 'value' && current.kind === 'value'
    ? amountNarrower(next, current)
    : limitRank(next) <= limitRank(current);

const rollingNotionalNarrower = (
  next: CapabilityControlLimits['rollingNotional'],
  current: CapabilityControlLimits['rollingNotional'],
): boolean =>
  next.kind === 'value' && current.kind === 'value'
    ? amountNarrower(next, current) && windowNarrower(next, current)
    : limitRank(next) <= limitRank(current);

const rollingOrderCountNarrower = (
  next: CapabilityControlLimits['rollingOrderCount'],
  current: CapabilityControlLimits['rollingOrderCount'],
): boolean =>
  next.kind === 'value' && current.kind === 'value'
    ? next.count <= current.count && windowNarrower(next, current)
    : limitRank(next) <= limitRank(current);

export const isNarrowerOrEqual = (
  next: CapabilityControlsDocument,
  current: CapabilityControlsDocument,
): boolean =>
  flagNarrower(next.liveExecutionEnabled, current.liveExecutionEnabled) &&
  flagNarrower(next.allowLiveTrading, current.allowLiveTrading) &&
  subsetOf(next.liveOrderTypes, current.liveOrderTypes) &&
  instrumentsNarrower(next.instruments, current.instruments) &&
  perOrderNarrower(next.limits.perOrderNotional, current.limits.perOrderNotional) &&
  rollingNotionalNarrower(next.limits.rollingNotional, current.limits.rollingNotional) &&
  rollingOrderCountNarrower(next.limits.rollingOrderCount, current.limits.rollingOrderCount) &&
  (next.weakRecovery === 'refused' || current.weakRecovery === 'accepted') &&
  compareDecimal(next.worstPriceMargin, current.worstPriceMargin) <= 0;

const fieldValue = (
  document: CapabilityControlsDocument,
  field: CapabilityControlDocumentField,
) => {
  switch (field) {
    case 'limits.perOrderNotional':
      return document.limits.perOrderNotional;
    case 'limits.rollingNotional':
      return document.limits.rollingNotional;
    case 'limits.rollingOrderCount':
      return document.limits.rollingOrderCount;
    case 'allowLiveTrading':
    case 'instruments':
    case 'liveExecutionEnabled':
    case 'liveOrderTypes':
    case 'weakRecovery':
    case 'worstPriceMargin':
    default:
      return document[field];
  }
};

export const capabilityControlsChangedFields = (
  next: CapabilityControlsDocument,
  current: CapabilityControlsDocument,
): readonly CapabilityControlDocumentField[] =>
  CAPABILITY_CONTROL_DOCUMENT_FIELDS.filter(
    (field) =>
      JSON.stringify(fieldValue(next, field)) !== JSON.stringify(fieldValue(current, field)),
  );

type ShownDisclosure = typeof LIVE_EXECUTION_DISCLOSURE | typeof WEAK_RECOVERY_DISCLOSURE;

type DisclosureSchema<Disclosure extends ShownDisclosure> = z.ZodObject<
  {
    code: z.ZodLiteral<Disclosure['code']>;
    version: z.ZodLiteral<Disclosure['version']>;
    text: z.ZodLiteral<Disclosure['text']>;
  },
  z.core.$strict
>;

const disclosureSchema = <Disclosure extends ShownDisclosure>(
  disclosure: Disclosure,
): DisclosureSchema<Disclosure> =>
  z
    .object({
      code: z.literal(disclosure.code),
      version: z.literal(disclosure.version),
      text: z.literal(disclosure.text),
    })
    .strict();

export const CapabilityControlsDecisionNotesShape = {
  changes: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('compared'),
        fields: z
          .array(z.enum(CAPABILITY_CONTROL_DOCUMENT_FIELDS))
          .max(CAPABILITY_CONTROL_DOCUMENT_FIELDS.length),
      })
      .strict(),
    z.object({ kind: z.literal('not_compared') }).strict(),
  ]),
  disclosures: z
    .array(
      z.union([
        disclosureSchema(LIVE_EXECUTION_DISCLOSURE),
        disclosureSchema(WEAK_RECOVERY_DISCLOSURE),
      ]),
    )
    .min(1)
    .max(2),
};

export const capabilityControlsDecisionNotes = (input: {
  readonly document: CapabilityControlsChangeDocument;
  readonly baseline: CapabilityControlsDocument | null;
}) => {
  const weakRecoveryBecomesAccepted =
    input.document.weakRecovery === 'accepted' && input.baseline?.weakRecovery !== 'accepted';
  return {
    changes:
      input.baseline === null
        ? { kind: 'not_compared' as const }
        : {
            kind: 'compared' as const,
            fields: [
              ...capabilityControlsChangedFields(
                withWorstPriceMargin(input.document, input.baseline),
                input.baseline,
              ),
            ],
          },
    disclosures: weakRecoveryBecomesAccepted
      ? [LIVE_EXECUTION_DISCLOSURE, WEAK_RECOVERY_DISCLOSURE]
      : [LIVE_EXECUTION_DISCLOSURE],
  };
};
