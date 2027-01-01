import {
  DecimalSchema,
  ExecutionPostureSchema,
  compareDecimal,
  type Decimal,
} from '@stendar/control/contracts';
import { z } from 'zod';
import type { ExchangeEnvelopeV2 } from './envelope-v2.js';

export const EXCHANGE_EFFECT_TYPE = 'exchange' as const;
export const EXCHANGE_PLAN_VALIDITY_DEFAULT_MILLISECONDS = 900_000;

export const positiveDecimal = DecimalSchema.regex(/[1-9]/u);
export const assetSymbol = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,15}$/u)
  .brand<'ExchangeAsset'>();
export const exchangeSide = z.enum(['buy', 'sell']);
export const exchangeTimeInForce = z.enum(['good_til_cancelled', 'immediate_or_cancel']);
const nonemptyIdentifier = z.string().min(1);
const capabilityDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const positiveInteger = z.number().int().positive();
const exactCompletion = z
  .object({
    kind: z.literal('exact'),
    quantity: positiveDecimal,
  })
  .strict();
const minimumCompletion = z
  .object({
    kind: z.literal('minimum'),
    minimumQuantity: positiveDecimal,
  })
  .strict();
export const exchangeCompletion = z.discriminatedUnion('kind', [
  exactCompletion,
  minimumCompletion,
]);

export const exchangeCompletionIssue = (order: {
  readonly quantity: Decimal;
  readonly completion: z.infer<typeof exchangeCompletion>;
}): { readonly path: readonly [string, string]; readonly message: string } | null => {
  if (order.completion.kind === 'exact') {
    return compareDecimal(order.completion.quantity, order.quantity) === 0
      ? null
      : {
          path: ['completion', 'quantity'],
          message: 'exact completion quantity must equal the envelope quantity',
        };
  }
  return compareDecimal(order.completion.minimumQuantity, order.quantity) === 1
    ? {
        path: ['completion', 'minimumQuantity'],
        message: 'minimum completion quantity must not exceed the envelope quantity',
      }
    : null;
};

const executionBinding = z
  .object({
    bindingId: nonemptyIdentifier,
    revision: positiveInteger,
    capabilityDigest,
  })
  .strict();
const permittedVariation = z
  .object({
    kind: z.literal('within_price_bound'),
  })
  .strict();

const sharedEnvelopeFields = {
  workspaceId: nonemptyIdentifier,
  accountId: nonemptyIdentifier,
  baseAsset: assetSymbol,
  quoteAsset: assetSymbol,
  side: exchangeSide,
  quantity: positiveDecimal,
  timeInForce: exchangeTimeInForce,
  feeAsset: assetSymbol,
  feeSource: z.literal('binding_schedule'),
  feeBound: DecimalSchema,
  completion: exchangeCompletion,
  executionBinding,
  executionPosture: ExecutionPostureSchema,
  requiredRecoveryStrength: z.enum(['conclusive_lookup', 'none']),
  validUntil: z.iso.datetime({ offset: true }),
  permittedVariation,
};

export const limitEnvelopeFields = {
  ...sharedEnvelopeFields,
  orderType: z.literal('limit'),
  limitPrice: positiveDecimal,
  worstPrice: z.null(),
};

export const marketEnvelopeFields = {
  ...sharedEnvelopeFields,
  orderType: z.literal('market'),
  limitPrice: z.null(),
  worstPrice: positiveDecimal,
};

export const exchangeOrderType = z.enum([
  limitEnvelopeFields.orderType.value,
  marketEnvelopeFields.orderType.value,
]);

export const exchangeInstrumentId = ({
  baseAsset,
  quoteAsset,
}: {
  readonly baseAsset: string;
  readonly quoteAsset: string;
}): string => `${baseAsset}-${quoteAsset}`;

export const exchangePriceBound = (envelope: ExchangeEnvelopeV2): Decimal =>
  envelope.orderType === 'limit' ? envelope.limitPrice : envelope.worstPrice;
