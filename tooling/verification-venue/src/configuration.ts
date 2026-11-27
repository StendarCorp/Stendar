import {
  CONTROL_CURRENCY,
  DecimalSchema,
  canonicalJsonSha256,
  canonicalJsonStringify,
  compareDecimal,
} from '@stendar/control/contracts';
import {
  ExchangeAssetSymbolSchema,
  ExchangeCapabilityFactsSchema,
  ExchangeQuoteSchema,
  exchangeInstrumentId,
  type ExchangeCapabilityFacts,
} from '@stendar/feature-exchange';
import { Data } from 'effect';
import { z } from 'zod';

export const VERIFICATION_VENUE_CONFIGURATION_REVISION = 'verification-venue-config.v1';
export const VERIFICATION_VENUE_DEDUPLICATION_WINDOW_DEFAULT_MILLISECONDS = 600_000;
export const VERIFICATION_VENUE_STATE_FILE = 'verification-venue.sqlite';

const defaultBindingId = 'verification-venue';
const defaultBindingRevision = 1;
const maximumAccounts = 8;
const maximumInstruments = 32;
const maximumFillsPerOrderBound = 16;
const maximumFaults = 16;
const maximumResponseDelayMilliseconds = 600_000;

const assetSymbol = ExchangeAssetSymbolSchema;
const positiveDecimal = ExchangeQuoteSchema.shape.bid;
const positiveInteger = z.number().int().positive();
const instrumentIdentifier = ExchangeQuoteSchema.shape.instrumentId;
const occurrences = positiveInteger.default(1);

const hasUniqueValues = (values: readonly string[]): boolean =>
  new Set(values).size === values.length;

const cashEntry = z.object({ asset: assetSymbol, amount: DecimalSchema }).strict();
const holdingEntry = z.object({ asset: assetSymbol, quantity: DecimalSchema }).strict();

const uniqueAssets = <Entry extends z.ZodType<{ readonly asset: string }>>(entry: Entry) =>
  z.array(entry).refine((entries) => hasUniqueValues(entries.map(({ asset }) => asset)), {
    message: 'assets must be unique within the list',
  });

const account = z
  .object({
    accountId: z.string().min(1),
    cash: uniqueAssets(cashEntry),
    holdings: uniqueAssets(holdingEntry),
  })
  .strict();

const instrument = z
  .object({
    baseAsset: assetSymbol,
    quoteAsset: assetSymbol.refine((asset) => asset === CONTROL_CURRENCY, {
      message: `quote asset must be ${CONTROL_CURRENCY}`,
    }),
    bid: positiveDecimal,
    ask: positiveDecimal,
  })
  .strict()
  .refine(({ bid, ask }) => compareDecimal(bid, ask) <= 0, {
    message: 'bid must not exceed ask',
    path: ['bid'],
  });

const faultTrigger = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('instrument'), instrumentId: instrumentIdentifier }).strict(),
  z.object({ kind: z.literal('submission_ordinal'), ordinal: positiveInteger }).strict(),
]);

const configuredFill = z.object({ quantity: positiveDecimal, price: positiveDecimal }).strict();

const faultPoint = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('failure_before_acceptance'), occurrences }).strict(),
  z.discriminatedUnion('mode', [
    z
      .object({
        kind: z.literal('lost_or_delayed_response'),
        mode: z.literal('lost'),
        occurrences,
      })
      .strict(),
    z
      .object({
        kind: z.literal('lost_or_delayed_response'),
        mode: z.literal('delayed'),
        delayMilliseconds: z.number().int().min(1).max(maximumResponseDelayMilliseconds),
        occurrences,
      })
      .strict(),
  ]),
  z
    .object({
      kind: z.literal('partial_completion'),
      fills: z.array(configuredFill).min(1).max(maximumFillsPerOrderBound),
      completion: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('none') }).strict(),
        z
          .object({
            kind: z.literal('on_lookup'),
            lookupCount: positiveInteger,
            price: positiveDecimal,
          })
          .strict(),
      ]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('late_fill_after_cancellation'),
      quantity: positiveDecimal,
      price: positiveDecimal,
    })
    .strict(),
  z.object({ kind: z.literal('cancellation_rejected') }).strict(),
  z
    .object({
      kind: z.literal('cancellation_pending_then_confirmed'),
      confirmAfterLookups: positiveInteger.default(1),
    })
    .strict(),
  z.object({ kind: z.literal('contradictory_observations') }).strict(),
  z.object({ kind: z.literal('duplicate_observations') }).strict(),
  z
    .object({
      kind: z.literal('reconciliation_unavailable'),
      occurrences: z.union([positiveInteger, z.literal('always')]).default('always'),
    })
    .strict(),
]);

const fault = z.object({ trigger: faultTrigger, point: faultPoint }).strict();

const faultSelector = ({ trigger, point }: z.output<typeof fault>): string =>
  canonicalJsonStringify({ trigger, point: point.kind });

const partialCompletionFillCount = (point: z.output<typeof faultPoint>): number =>
  point.kind === 'partial_completion'
    ? point.fills.length + (point.completion.kind === 'on_lookup' ? 1 : 0)
    : 0;

export const VerificationVenueConfigurationSchema = z
  .object({
    revision: z.literal(VERIFICATION_VENUE_CONFIGURATION_REVISION),
    bindingId: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,63}$/u)
      .default(defaultBindingId),
    bindingRevision: positiveInteger.default(defaultBindingRevision),
    deduplicationWindowMilliseconds: positiveInteger.default(
      VERIFICATION_VENUE_DEDUPLICATION_WINDOW_DEFAULT_MILLISECONDS,
    ),
    accounts: z
      .array(account)
      .min(1)
      .max(maximumAccounts)
      .refine((accounts) => hasUniqueValues(accounts.map(({ accountId }) => accountId)), {
        message: 'account IDs must be unique',
      }),
    instruments: z
      .array(instrument)
      .min(1)
      .max(maximumInstruments)
      .refine((instruments) => hasUniqueValues(instruments.map(exchangeInstrumentId)), {
        message: 'instrument IDs must be unique',
      }),
    feePerFill: DecimalSchema,
    maximumFillsPerOrder: z.number().int().min(1).max(maximumFillsPerOrderBound),
    faults: z
      .array(fault)
      .max(maximumFaults)
      .refine((faults) => hasUniqueValues(faults.map(faultSelector)), {
        message: 'faults must not repeat a point for the same trigger',
      })
      .default([]),
  })
  .strict()
  .superRefine(({ faults, maximumFillsPerOrder }, context) => {
    faults.forEach(({ point }, index) => {
      if (partialCompletionFillCount(point) > maximumFillsPerOrder) {
        context.addIssue({
          code: 'custom',
          message:
            'partial completion fills, with any completion fill, must not exceed maximumFillsPerOrder',
          path: ['faults', index, 'point', 'fills'],
        });
      }
    });
  });

export type VerificationVenueConfiguration = z.output<typeof VerificationVenueConfigurationSchema>;
export type VerificationVenueConfigurationInput = z.input<
  typeof VerificationVenueConfigurationSchema
>;
export type VerificationVenueFault = VerificationVenueConfiguration['faults'][number];

export type VenueConfigurationInvalidReason = 'missing' | 'unreadable' | 'malformed' | 'schema';

export class VenueConfigurationInvalid extends Data.TaggedError('VenueConfigurationInvalid')<{
  readonly reason: VenueConfigurationInvalidReason;
  readonly issues: z.ZodError['issues'];
}> {}

export const verificationVenueConfigurationDigest = (
  configuration: VerificationVenueConfiguration,
): string => canonicalJsonSha256(configuration);

export const venueCapabilityFacts = (
  configuration: VerificationVenueConfiguration,
): ExchangeCapabilityFacts =>
  ExchangeCapabilityFactsSchema.parse({
    idempotency: {
      kind: 'correlation_binding',
      windowMilliseconds: configuration.deduplicationWindowMilliseconds,
    },
    lookup: 'conclusive',
    ordering: 'source_sequence',
    recoveryStrength: 'conclusive_lookup',
    orderTypes: ['limit', 'market'],
    sides: ['buy', 'sell'],
    timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
    feeSchedule: {
      kind: 'per_fill_flat',
      feeAsset: CONTROL_CURRENCY,
      amountPerFill: configuration.feePerFill,
    },
    maximumFillsPerOrder: configuration.maximumFillsPerOrder,
  });
