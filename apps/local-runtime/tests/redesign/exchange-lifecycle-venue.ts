import { Effect } from 'effect';
import type {
  ActionScopedAccess,
  ExecutionUncertain,
  LookupResult,
  ProviderEvidence,
} from '@stendar/control/actions';
import { ObservationBatchSchema, type ObservationBatch } from '@stendar/control/books';
import { ExchangeQuoteSchema, exchangeEvidence } from '@stendar/feature-exchange';
import type { ExchangeLifecycleInput } from '../../src/exchange-lifecycle/assembly.js';
import { testExecutionBinding } from './exchange-lifecycle-binding.js';
import { venueBindingId } from './exchange-lifecycle-flow.js';

const posture = 'verification_fixture';

export type Entry =
  | { readonly kind: 'call'; readonly method: string; readonly subject: string | null }
  | { readonly kind: 'log'; readonly message: string; readonly line: string };

type Submission = Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;

export interface VenueScript {
  readonly observe?: () => Effect.Effect<ObservationBatch | null>;
  readonly submit?: (access: ActionScopedAccess, record: (method: string) => void) => Submission;
  readonly lookup?: (correlationId: string) => LookupResult;
}

const venueProvenance = () => ({
  bindingId: venueBindingId,
  sourceSequence: 1,
  observedAt: new Date(Date.now() - 30_000).toISOString(),
});

const venueBatch = (): ObservationBatch =>
  ObservationBatchSchema.parse({
    accounts: [
      { accountId: 'venue-account-1', executionPosture: posture, provenance: venueProvenance() },
    ],
    instruments: [],
    cash: [
      {
        accountId: 'venue-account-1',
        asset: 'USD',
        amount: '1000',
        executionPosture: posture,
        provenance: venueProvenance(),
      },
    ],
    holdings: [],
  });

const evidenceItem = <Kind extends Parameters<typeof exchangeEvidence>[0]['kind']>(
  kind: Kind,
  sourceSequence: number,
  payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
) =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence,
    observedAt: new Date().toISOString(),
    executionPosture: posture,
  });

export const fullFill = (actionId: string): readonly ProviderEvidence[] => [
  evidenceItem('submission_accepted', 1, {
    orderRef: `order-${actionId}`,
    correlationId: actionId,
  }),
  evidenceItem('fill', 2, {
    orderRef: `order-${actionId}`,
    fillRef: `order-${actionId}-f1`,
    quantity: '10',
    price: '1.03',
    fee: '0.01',
    feeAsset: 'USD',
  }),
  evidenceItem('order_status', 3, {
    orderRef: `order-${actionId}`,
    status: 'filled',
    filledQuantity: '10',
    remainingQuantity: '0',
  }),
];

export const workingOrder = (actionId: string): readonly ProviderEvidence[] => [
  evidenceItem('submission_accepted', 1, {
    orderRef: `order-${actionId}`,
    correlationId: actionId,
  }),
  evidenceItem('order_status', 2, {
    orderRef: `order-${actionId}`,
    status: 'working',
    filledQuantity: '0',
    remainingQuantity: '10',
  }),
];

export const recordingVenue = (
  entries: Entry[],
  script: VenueScript = {},
): ExchangeLifecycleInput => {
  const record = (method: string, subject: string | null = null) => {
    entries.push({ kind: 'call', method, subject });
  };
  return {
    lineagePosture: posture,
    executionBindings: [
      {
        effectType: 'exchange',
        bindingId: venueBindingId,
        executionPosture: posture,
        configurationDigest: null,
        acquire: () =>
          Effect.succeed({
            binding: {
              ...testExecutionBinding({ bindingId: venueBindingId, executionPosture: posture }),
              quote: (_access, request) =>
                Effect.sync(() => {
                  record('quote');
                  return {
                    kind: 'quote' as const,
                    quote: ExchangeQuoteSchema.parse({
                      instrumentId: request.instrumentId,
                      bid: '1.01',
                      ask: '1.03',
                      observedAt: new Date().toISOString(),
                      sourceSequence: 7,
                    }),
                  };
                }),
              observe: () =>
                Effect.suspend(() => {
                  record('observe');
                  return script.observe?.() ?? Effect.succeed(venueBatch());
                }),
              submit: (access) =>
                Effect.suspend(() => {
                  record('submit', access.actionId);
                  return (
                    script.submit?.(access, (method) => {
                      record(method, access.actionId);
                    }) ?? Effect.succeed(fullFill(access.actionId))
                  );
                }),
              lookup: (_access, correlationId) =>
                Effect.sync((): LookupResult => {
                  record('lookup', correlationId);
                  return script.lookup?.(correlationId) ?? { kind: 'unavailable' };
                }),
              cancel: (access) =>
                Effect.sync(() => {
                  record('cancel', access.actionId);
                  return [];
                }),
            },
            close: () =>
              Effect.sync(() => {
                record('close');
              }),
          }),
      },
    ],
  };
};
