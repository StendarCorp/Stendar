import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  StoredPlanSchema,
  type ActionId,
  type ActionScopedAccess,
  type ProviderEvidence,
  type ReadOnlyAccess,
} from '@stendar/control/actions';
import type { Decimal } from '@stendar/control/contracts';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  interpretExchangeEvidence,
  parseExchangeEvidence,
  type ExchangeExecutionBinding,
  type ExchangeOrderRequest,
} from '@stendar/feature-exchange';
import {
  VerificationVenueConfigurationSchema,
  openVerificationVenue,
  readVenueExternalRecord,
  verificationVenueConfigurationDigest,
  type VerificationVenue,
  type VerificationVenueConfigurationInput,
} from '@stendar/verification-venue';
import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

type FaultInput = NonNullable<VerificationVenueConfigurationInput['faults']>[number];

const bindingId = 'verification-venue';
const accountId = 'venue-account-1';
const instrumentId = 'VTK-USD';
const startedAt = Date.parse('2026-10-09T12:00:00.000Z');
const firstAction = `act_${'a'.repeat(32)}`;
const secondAction = `act_${'b'.repeat(32)}`;
const onInstrument = { kind: 'instrument', instrumentId } as const;

const configurationWith = ({
  faults = [],
  deduplicationWindowMilliseconds = 60_000,
  maximumFillsPerOrder = 4,
}: {
  readonly faults?: readonly FaultInput[] | undefined;
  readonly deduplicationWindowMilliseconds?: number | undefined;
  readonly maximumFillsPerOrder?: number | undefined;
} = {}) =>
  ({
    revision: 'verification-venue-config.v1',
    bindingId,
    deduplicationWindowMilliseconds,
    accounts: [
      {
        accountId,
        cash: [{ asset: 'USD', amount: '100' }],
        holdings: [{ asset: 'VTK', quantity: '20' }],
      },
    ],
    instruments: [{ baseAsset: 'VTK', quoteAsset: 'USD', bid: '1', ask: '1.01' }],
    feePerFill: '0.01',
    maximumFillsPerOrder,
    faults: [...faults],
  }) satisfies VerificationVenueConfigurationInput;

const temporaryDirectories: string[] = [];
const openVenues: VerificationVenue[] = [];

afterEach(async () => {
  for (const venue of openVenues.splice(0)) {
    await Effect.runPromise(venue.close());
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const makeStateDirectory = () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-verification-venue-faults-'));
  temporaryDirectories.push(directory);
  return directory;
};

const makeClock = () => {
  let current = startedAt;
  return {
    clock: () => new Date(current),
    advance: (milliseconds: number) => {
      current += milliseconds;
    },
    iso: () => new Date(current).toISOString(),
  };
};

const openVenue = async ({
  faults,
  deduplicationWindowMilliseconds,
  maximumFillsPerOrder,
  stateDirectory = makeStateDirectory(),
  clock = makeClock().clock,
}: {
  readonly faults?: readonly FaultInput[];
  readonly deduplicationWindowMilliseconds?: number;
  readonly maximumFillsPerOrder?: number;
  readonly stateDirectory?: string;
  readonly clock?: () => Date;
} = {}) => {
  const venue = await Effect.runPromise(
    openVerificationVenue({
      stateDirectory,
      configuration: configurationWith({
        faults,
        deduplicationWindowMilliseconds,
        maximumFillsPerOrder,
      }),
      clock,
    }),
  );
  openVenues.push(venue);
  return { ...venue, stateDirectory };
};

const closeVenue = async (venue: VerificationVenue) => {
  openVenues.splice(openVenues.indexOf(venue), 1);
  await Effect.runPromise(venue.close());
};

const readOnly = { bindingId } as ReadOnlyAccess;

const scoped = (actionId: string, correlationId = actionId) =>
  ({ actionId: actionId as ActionId, bindingId, correlationId }) as ActionScopedAccess;

const decimal = (value: string) => value as Decimal;

const workingLimitBuy: ExchangeOrderRequest = {
  accountId,
  instrumentId,
  side: 'buy',
  quantity: decimal('10'),
  orderType: 'limit',
  limitPrice: decimal('1'),
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
};

const crossingMarketBuy: ExchangeOrderRequest = {
  accountId,
  instrumentId,
  side: 'buy',
  quantity: decimal('10'),
  orderType: 'market',
  limitPrice: null,
  worstPrice: decimal('1.02'),
  timeInForce: 'immediate_or_cancel',
};

const submit = (
  binding: ExchangeExecutionBinding,
  actionId: string,
  order: ExchangeOrderRequest = workingLimitBuy,
) => Effect.runPromise(binding.submit(scoped(actionId), order));

const submitFailure = (
  binding: ExchangeExecutionBinding,
  actionId: string,
  order: ExchangeOrderRequest = workingLimitBuy,
) => Effect.runPromise(Effect.flip(binding.submit(scoped(actionId), order)));

const cancel = (binding: ExchangeExecutionBinding, actionId: string, ordinal = 1) =>
  Effect.runPromise(
    binding.cancel(scoped(actionId, `${actionId}:${ordinal}`), { orderCorrelationId: actionId }),
  );

const lookup = (binding: ExchangeExecutionBinding, correlationId: string) =>
  Effect.runPromise(binding.lookup(readOnly, correlationId));

const foundEvidence = async (binding: ExchangeExecutionBinding, correlationId: string) => {
  const result = await lookup(binding, correlationId);
  if (result.kind !== 'found') {
    throw new Error(`expected evidence for ${correlationId}, got ${result.kind}`);
  }
  return result.evidence;
};

const readRecord = (stateDirectory: string) =>
  Effect.runPromise(readVenueExternalRecord({ stateDirectory }));

const contents = (evidence: readonly ProviderEvidence[]) =>
  evidence.map((item) => {
    const parsed = parseExchangeEvidence(item);
    return { kind: parsed.kind, payload: parsed.payload };
  });

const digests = (evidence: readonly ProviderEvidence[]) => evidence.map(({ digest }) => digest);

const orderStatuses = (evidence: readonly ProviderEvidence[]) =>
  evidence
    .map(parseExchangeEvidence)
    .flatMap((item) => (item.kind === 'order_status' ? [item.payload] : []));

const accepted = {
  kind: 'submission_accepted',
  payload: { orderRef: 'v-1', correlationId: firstAction },
};

const fillOf = (fillRef: string, quantity: string, price: string) => ({
  kind: 'fill',
  payload: { orderRef: 'v-1', fillRef, quantity, price, fee: '0.01', feeAsset: 'USD' },
});

const statusOf = (status: string, filledQuantity: string, remainingQuantity: string) => ({
  kind: 'order_status',
  payload: { orderRef: 'v-1', status, filledQuantity, remainingQuantity },
});

const exactTenEnvelope = ExchangeEnvelopeV2Schema.parse({
  schemaVersion: 2,
  workspaceId: 'ws_1',
  accountId,
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
  feeAsset: 'USD',
  feeSource: 'binding_schedule',
  feeBound: '0.04',
  feeRate: null,
  completion: { kind: 'exact', quantity: '10' },
  executionBinding: {
    bindingId,
    revision: 1,
    capabilityDigest: 'ab'.repeat(32),
    connectorId: null,
  },
  executionPosture: 'verification_fixture',
  requiredRecoveryStrength: 'conclusive_lookup',
  validUntil: '2026-10-09T12:15:00.000Z',
  permittedVariation: { kind: 'within_price_bound' },
  valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
});

const interpret = (evidence: readonly ProviderEvidence[]) =>
  interpretExchangeEvidence({
    plan: StoredPlanSchema.parse({
      id: `pln_${'2'.repeat(32)}`,
      principalKind: 'agent',
      principalId: 'agent-1',
      workspaceId: exactTenEnvelope.workspaceId,
      effectType: 'exchange',
      envelope: exactTenEnvelope,
      digest: 'cd'.repeat(32),
      effectFacts: exchangeEffectFactsV2(exactTenEnvelope),
      preview: {},
      executionPosture: 'verification_fixture',
      validUntil: exactTenEnvelope.validUntil,
      createdAt: '2026-10-09T11:59:00.000Z',
    }),
    envelope: exactTenEnvelope,
    evidence,
    facts: { ordering: 'source_sequence', maximumFillsPerOrder: 4 },
  });

describe('verification venue fault configuration', () => {
  const fault = (point: FaultInput['point'], trigger: FaultInput['trigger'] = onInstrument) => ({
    trigger,
    point,
  });

  it.each([
    [
      'an unknown point',
      { faults: [{ trigger: onInstrument, point: { kind: 'venue_offline' } }] },
      ['faults', 0, 'point', 'kind'],
    ],
    [
      'the same point twice for one trigger',
      {
        faults: [
          fault({ kind: 'cancellation_rejected' }),
          fault({ kind: 'cancellation_rejected' }),
        ],
      },
      ['faults'],
    ],
    [
      'seventeen faults',
      {
        faults: Array.from({ length: 17 }, (_, index) =>
          fault(
            { kind: 'cancellation_rejected' },
            { kind: 'submission_ordinal', ordinal: index + 1 },
          ),
        ),
      },
      ['faults'],
    ],
    [
      'a zero submission ordinal',
      {
        faults: [
          fault({ kind: 'duplicate_observations' }, { kind: 'submission_ordinal', ordinal: 0 }),
        ],
      },
      ['faults', 0, 'trigger', 'ordinal'],
    ],
    [
      'a response delay above ten minutes',
      {
        faults: [
          fault({ kind: 'lost_or_delayed_response', mode: 'delayed', delayMilliseconds: 600_001 }),
        ],
      },
      ['faults', 0, 'point', 'delayMilliseconds'],
    ],
    [
      'partial fills plus an on-lookup completion above the fill bound',
      {
        maximumFillsPerOrder: 2,
        faults: [
          fault({
            kind: 'partial_completion',
            fills: [
              { quantity: '1', price: '1' },
              { quantity: '1', price: '1' },
            ],
            completion: { kind: 'on_lookup', lookupCount: 1, price: '1' },
          }),
        ],
      },
      ['faults', 0, 'point', 'fills'],
    ],
  ])(
    'rejects a fault configuration with %s at its declared path',
    (_case, overrides, faultPath) => {
      const result = VerificationVenueConfigurationSchema.safeParse({
        ...configurationWith(),
        ...overrides,
      });

      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(faultPath);
    },
  );

  it('accepts one point under an instrument trigger and an ordinal trigger and applies the declared defaults', () => {
    const parsed = VerificationVenueConfigurationSchema.parse(
      configurationWith({
        faults: [
          fault({ kind: 'failure_before_acceptance' }),
          fault({ kind: 'failure_before_acceptance' }, { kind: 'submission_ordinal', ordinal: 3 }),
          fault({ kind: 'reconciliation_unavailable' }),
          fault({ kind: 'cancellation_pending_then_confirmed' }),
        ],
      }),
    );

    expect(parsed.faults.map(({ point }) => point)).toEqual([
      { kind: 'failure_before_acceptance', occurrences: 1 },
      { kind: 'failure_before_acceptance', occurrences: 1 },
      { kind: 'reconciliation_unavailable', occurrences: 'always' },
      { kind: 'cancellation_pending_then_confirmed', confirmAfterLookups: 1 },
    ]);
    expect(VerificationVenueConfigurationSchema.parse(configurationWith()).faults).toEqual([]);
  });

  it('gives a configuration with a fault a different digest from the same configuration without it', () => {
    const digestOf = (faults: readonly FaultInput[]) =>
      verificationVenueConfigurationDigest(
        VerificationVenueConfigurationSchema.parse(configurationWith({ faults })),
      );

    expect(digestOf([fault({ kind: 'cancellation_rejected' })])).not.toBe(digestOf([]));
  });
});

describe('verification venue failure before acceptance', () => {
  const failOnce = [
    { trigger: onInstrument, point: { kind: 'failure_before_acceptance' } },
  ] as const;

  it('fails the first submit as uncertain with no order or evidence, answers lookup inside the window, and lets one retry create exactly one order', async () => {
    const { binding, stateDirectory } = await openVenue({ faults: failOnce });

    const failure = await submitFailure(binding, firstAction);

    expect(failure).toMatchObject({
      _tag: 'ExecutionUncertain',
      reason: 'venue_failure_before_acceptance',
    });
    const failed = await readRecord(stateDirectory);
    expect(failed.orders).toEqual([]);
    expect(failed.evidence).toEqual([]);
    expect(failed.requests).toEqual([
      matching.objectContaining({ kind: 'submit', correlationId: firstAction }),
    ]);
    await expect(lookup(binding, firstAction)).resolves.toEqual({
      kind: 'not_found',
      acceptanceClosed: false,
    });

    const retried = await submit(binding, firstAction);

    expect(contents(retried)[0]).toEqual(accepted);
    const record = await readRecord(stateDirectory);
    expect(record.orders.map(({ orderRef }) => orderRef)).toEqual(['v-1']);
  });

  it('never reports acceptance closed for a failed correlation, even after its window has passed, because the venue does not reject late requests', async () => {
    const time = makeClock();
    const { binding } = await openVenue({
      faults: failOnce,
      deduplicationWindowMilliseconds: 1_000,
      clock: time.clock,
    });
    await submitFailure(binding, firstAction);

    time.advance(1_001);

    await expect(lookup(binding, firstAction)).resolves.toEqual({
      kind: 'not_found',
      acceptanceClosed: false,
    });
  });

  it('selects by the ordinal a submission would have received, so the failed second submission keeps ordinal two on retry', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        {
          trigger: { kind: 'submission_ordinal', ordinal: 2 },
          point: { kind: 'failure_before_acceptance' },
        },
      ],
    });
    await submit(binding, firstAction);

    const failure = await submitFailure(binding, secondAction);
    const retried = await submit(binding, secondAction);

    expect(failure.reason).toBe('venue_failure_before_acceptance');
    expect(contents(retried)[0]).toEqual({
      kind: 'submission_accepted',
      payload: { orderRef: 'v-2', correlationId: secondAction },
    });
    const record = await readRecord(stateDirectory);
    expect(record.orders.map(({ submissionOrdinal }) => submissionOrdinal)).toEqual([1, 2]);
  });

  it('returns the accepted order from lookup after a later attempt on that correlation fails before acceptance', async () => {
    const time = makeClock();
    const { binding, stateDirectory } = await openVenue({
      faults: [
        {
          trigger: { kind: 'submission_ordinal', ordinal: 2 },
          point: { kind: 'failure_before_acceptance' },
        },
      ],
      deduplicationWindowMilliseconds: 1_000,
      clock: time.clock,
    });
    const submitted = await submit(binding, firstAction);
    time.advance(1_001);

    const failure = await submitFailure(binding, firstAction);
    const found = await lookup(binding, firstAction);

    expect(failure.reason).toBe('venue_failure_before_acceptance');
    expect(found).toEqual({ kind: 'found', evidence: submitted });
    const record = await readRecord(stateDirectory);
    expect(record.orders.map(({ orderRef }) => orderRef)).toEqual(['v-1']);
  });

  it('does not fire again after a restart once its single occurrence fired before the restart', async () => {
    const stateDirectory = makeStateDirectory();
    const first = await openVenue({ faults: failOnce, stateDirectory });
    await submitFailure(first.binding, firstAction);
    await closeVenue(first);

    const reopened = await openVenue({ faults: failOnce, stateDirectory });
    const evidence = await submit(reopened.binding, firstAction);

    expect(contents(evidence)[0]).toEqual(accepted);
    const record = await readRecord(stateDirectory);
    expect(record.faultUses).toEqual([{ faultIndex: 0, uses: 1 }]);
    expect(record.orders.map(({ orderRef }) => orderRef)).toEqual(['v-1']);
  });
});

describe('verification venue lost and delayed responses', () => {
  it('stores the accepted order and its fill before failing the submit as a lost response, and a lookup and a retry return that one order', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        { trigger: onInstrument, point: { kind: 'lost_or_delayed_response', mode: 'lost' } },
      ],
    });

    const failure = await submitFailure(binding, firstAction, crossingMarketBuy);

    expect(failure).toMatchObject({ _tag: 'ExecutionUncertain', reason: 'venue_response_lost' });
    const found = await foundEvidence(binding, firstAction);
    expect(contents(found)).toEqual([
      accepted,
      fillOf('v-1-f1', '10', '1.01'),
      statusOf('filled', '10', '0'),
    ]);
    const retried = await submit(binding, firstAction, crossingMarketBuy);
    expect(digests(retried)).toEqual(digests(found));
    const record = await readRecord(stateDirectory);
    expect(record.orders.map(({ orderRef }) => orderRef)).toEqual(['v-1']);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '89.89' }]);
  });

  const delayedFault = [
    {
      trigger: onInstrument,
      point: { kind: 'lost_or_delayed_response', mode: 'delayed', delayMilliseconds: 5_000 },
    },
  ] as const;

  it('returns the stored evidence of a delayed submit only after the configured delay elapses on the test clock', async () => {
    const { binding } = await openVenue({ faults: delayedFault });

    const { early, evidence } = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            binding.submit(scoped(firstAction), workingLimitBuy),
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust(4_999);
          const pending = fiber.pollUnsafe();
          yield* TestClock.adjust(1);
          return { early: pending, evidence: yield* Fiber.join(fiber) };
        }),
        TestClock.layer(),
      ),
    );

    expect(early).toBeUndefined();
    expect(contents(evidence)).toEqual([accepted, statusOf('working', '0', '10')]);
  });

  it('leaves the order accepted and readable by lookup when a delayed submit is interrupted during its delay', async () => {
    const { binding, stateDirectory } = await openVenue({ faults: delayedFault });

    const interrupted = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            binding.submit(scoped(firstAction), workingLimitBuy),
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust(2_500);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
        TestClock.layer(),
      ),
    );

    expect(interrupted._tag).toBe('Failure');
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ orderRef: 'v-1', correlationId: firstAction, status: 'working' }),
    ]);
    expect(contents(await foundEvidence(binding, firstAction))).toEqual([
      accepted,
      statusOf('working', '0', '10'),
    ]);
  });
});

describe('verification venue partial completion', () => {
  it('fills six of ten under the configured fills, confirms cancellation of four, and interprets to the six-of-ten worked example', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        {
          trigger: onInstrument,
          point: {
            kind: 'partial_completion',
            fills: [
              { quantity: '4', price: '0.98' },
              { quantity: '2', price: '1' },
            ],
            completion: { kind: 'none' },
          },
        },
      ],
    });

    const submitted = await submit(binding, firstAction);

    expect(contents(submitted)).toEqual([
      accepted,
      fillOf('v-1-f1', '4', '0.98'),
      fillOf('v-1-f2', '2', '1'),
      statusOf('working', '6', '4'),
    ]);

    const cancelled = await cancel(binding, firstAction);

    expect(contents(cancelled)).toEqual([
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '4' } },
      statusOf('cancelled', '6', '0'),
    ]);
    const interpretation = interpret([...submitted, ...cancelled]);
    expect(interpretation).toMatchObject({
      status: 'partially_succeeded',
      financialResult: { filledQuantity: '6', unfilledQuantity: '4', incurredFees: '0.02' },
      objectiveMet: false,
      exposure: { kind: 'resolved', actualNotional: '5.94', actualCount: 1 },
      cancellation: 'confirmed',
      books: {
        order: { status: 'partially_filled_terminal' },
        terminalSummary: { status: 'partially_filled_terminal' },
      },
    });
    expect(interpretation.books?.fills.map(({ providerFillRef }) => providerFillRef)).toEqual([
      'v-1-f1',
      'v-1-f2',
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '94.06' }]);
    expect(record.holdings).toEqual([{ accountId, asset: 'VTK', quantity: '26' }]);
  });

  it('keeps the order working through lookup one and fills the remainder at the completion price during lookup two', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        {
          trigger: onInstrument,
          point: {
            kind: 'partial_completion',
            fills: [{ quantity: '4', price: '0.98' }],
            completion: { kind: 'on_lookup', lookupCount: 2, price: '1' },
          },
        },
      ],
    });
    await submit(binding, firstAction);

    const first = await foundEvidence(binding, firstAction);
    const second = await foundEvidence(binding, firstAction);

    expect(orderStatuses(first)).toEqual([statusOf('working', '4', '6').payload]);
    expect(contents(second).slice(-2)).toEqual([
      fillOf('v-1-f2', '6', '1'),
      statusOf('filled', '10', '0'),
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ orderRef: 'v-1', status: 'filled', filledQuantity: '10' }),
    ]);
  });
});

describe('verification venue cancellation faults', () => {
  it('applies a late fill under the submission correlation before confirming cancellation of what remains', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        {
          trigger: onInstrument,
          point: { kind: 'late_fill_after_cancellation', quantity: '1', price: '1' },
        },
      ],
    });
    await submit(binding, firstAction);

    const cancelled = await cancel(binding, firstAction);

    expect(contents(cancelled)).toEqual([
      fillOf('v-1-f1', '1', '1'),
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '9' } },
      statusOf('cancelled', '1', '0'),
    ]);
    const record = await readRecord(stateDirectory);
    expect(
      record.evidence.map(({ kind, correlationId }) => ({ kind, correlationId })).slice(-3),
    ).toEqual([
      { kind: 'fill', correlationId: firstAction },
      { kind: 'cancellation_confirmed', correlationId: `${firstAction}:1` },
      { kind: 'order_status', correlationId: `${firstAction}:1` },
    ]);
    expect(contents(await foundEvidence(binding, firstAction))).toContainEqual(
      fillOf('v-1-f1', '1', '1'),
    );
    expect(digests(await cancel(binding, firstAction))).toEqual(digests(cancelled));
  });

  it('returns the same digests from cancellation lookup as from the cancel that recorded a late fill, including after close and reopen', async () => {
    const stateDirectory = makeStateDirectory();
    const faults: readonly FaultInput[] = [
      {
        trigger: onInstrument,
        point: { kind: 'late_fill_after_cancellation', quantity: '1', price: '1' },
      },
    ];
    const opened = await openVenue({ faults, stateDirectory });
    await submit(opened.binding, firstAction);

    const cancelled = await cancel(opened.binding, firstAction);

    expect(digests(await foundEvidence(opened.binding, `${firstAction}:1`))).toEqual(
      digests(cancelled),
    );
    await closeVenue(opened);

    const reopened = await openVenue({ faults, stateDirectory });
    expect(digests(await foundEvidence(reopened.binding, `${firstAction}:1`))).toEqual(
      digests(cancelled),
    );
  });

  it('rejects a cancellation with venue_rejected and keeps the order working', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [{ trigger: onInstrument, point: { kind: 'cancellation_rejected' } }],
    });
    await submit(binding, firstAction);

    const cancelled = await cancel(binding, firstAction);

    expect(contents(cancelled)).toEqual([
      { kind: 'cancellation_rejected', payload: { reason: 'venue_rejected' } },
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ orderRef: 'v-1', status: 'working' }),
    ]);
    expect(orderStatuses(await foundEvidence(binding, firstAction)).at(-1)?.status).toBe('working');
  });

  it('rejects cancellation only for the order at the configured submission ordinal', async () => {
    const { binding } = await openVenue({
      faults: [
        {
          trigger: { kind: 'submission_ordinal', ordinal: 2 },
          point: { kind: 'cancellation_rejected' },
        },
      ],
    });
    await submit(binding, firstAction);
    await submit(binding, secondAction);

    const firstCancelled = await cancel(binding, firstAction);
    const secondCancelled = await cancel(binding, secondAction);

    expect(contents(firstCancelled)[0]?.kind).toBe('cancellation_confirmed');
    expect(contents(secondCancelled)).toEqual([
      { kind: 'cancellation_rejected', payload: { reason: 'venue_rejected' } },
    ]);
  });

  it('answers the first cancellation as pending and confirms it during the first lookup of that cancellation correlation', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [{ trigger: onInstrument, point: { kind: 'cancellation_pending_then_confirmed' } }],
    });
    await submit(binding, firstAction);

    const cancelled = await cancel(binding, firstAction);

    expect(contents(cancelled)).toEqual([{ kind: 'cancellation_pending', payload: {} }]);
    const pending = await readRecord(stateDirectory);
    expect(pending.orders).toEqual([matching.objectContaining({ status: 'working' })]);
    expect(pending.cancellations).toEqual([
      matching.objectContaining({ status: 'pending', resolvedAt: null }),
    ]);

    const found = await foundEvidence(binding, `${firstAction}:1`);

    expect(contents(found)).toEqual([
      { kind: 'cancellation_pending', payload: {} },
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '10' } },
      statusOf('cancelled', '0', '0'),
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([matching.objectContaining({ status: 'cancelled' })]);
    expect(record.cancellations).toEqual([
      matching.objectContaining({ status: 'confirmed', cancelledQuantity: '10' }),
    ]);
  });

  it('keeps a pending cancellation pending until the lookup numbered by confirmAfterLookups', async () => {
    const { binding } = await openVenue({
      faults: [
        {
          trigger: onInstrument,
          point: { kind: 'cancellation_pending_then_confirmed', confirmAfterLookups: 2 },
        },
      ],
    });
    await submit(binding, firstAction);
    await cancel(binding, firstAction);

    const first = await foundEvidence(binding, `${firstAction}:1`);
    const second = await foundEvidence(binding, `${firstAction}:1`);

    expect(contents(first)).toEqual([{ kind: 'cancellation_pending', payload: {} }]);
    expect(contents(second).map(({ kind }) => kind)).toEqual([
      'cancellation_pending',
      'cancellation_confirmed',
      'order_status',
    ]);
  });

  it('rejects a second cancellation correlation while an earlier cancellation is still pending, then lets the original lookup confirm', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [{ trigger: onInstrument, point: { kind: 'cancellation_pending_then_confirmed' } }],
    });
    await submit(binding, firstAction);
    await cancel(binding, firstAction, 1);

    const second = await cancel(binding, firstAction, 2);

    expect(contents(second)).toEqual([
      { kind: 'cancellation_rejected', payload: { reason: 'cancellation_already_pending' } },
    ]);
    const whilePending = await readRecord(stateDirectory);
    expect(whilePending.orders).toEqual([matching.objectContaining({ status: 'working' })]);
    expect(whilePending.cancellations).toEqual([
      matching.objectContaining({
        correlationId: `${firstAction}:1`,
        status: 'pending',
        resolvedAt: null,
      }),
      matching.objectContaining({
        correlationId: `${firstAction}:2`,
        status: 'rejected',
        orderRef: 'v-1',
      }),
    ]);

    const found = await foundEvidence(binding, `${firstAction}:1`);

    expect(contents(found)).toEqual([
      { kind: 'cancellation_pending', payload: {} },
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '10' } },
      statusOf('cancelled', '0', '0'),
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ orderRef: 'v-1', status: 'cancelled' }),
    ]);
    expect(record.cancellations.map(({ status }) => status)).toEqual(['confirmed', 'rejected']);
  });

  it('applies a configured late fill when a pending cancellation confirms, and that lookup shows the fill and the remaining cancelled quantity', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        { trigger: onInstrument, point: { kind: 'cancellation_pending_then_confirmed' } },
        {
          trigger: onInstrument,
          point: { kind: 'late_fill_after_cancellation', quantity: '1', price: '1' },
        },
      ],
    });
    await submit(binding, firstAction);

    const cancelled = await cancel(binding, firstAction);

    expect(contents(cancelled)).toEqual([{ kind: 'cancellation_pending', payload: {} }]);
    const found = await foundEvidence(binding, `${firstAction}:1`);
    expect(contents(found)).toEqual([
      fillOf('v-1-f1', '1', '1'),
      { kind: 'cancellation_pending', payload: {} },
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '9' } },
      statusOf('cancelled', '1', '0'),
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ status: 'cancelled', filledQuantity: '1' }),
    ]);
    expect(record.fills).toEqual([
      matching.objectContaining({ fillRef: 'v-1-f1', quantity: '1', price: '1' }),
    ]);
    expect(
      record.evidence
        .filter(({ kind }) => kind === 'fill')
        .map(({ correlationId }) => correlationId),
    ).toEqual([firstAction]);
    expect(record.cancellations).toEqual([
      matching.objectContaining({ status: 'confirmed', cancelledQuantity: '9' }),
    ]);
    expect(digests(await cancel(binding, firstAction))).toEqual(digests(found));
  });

  it('leaves the partially filled order working when the completion lookup runs during a pending cancellation, then confirms that cancellation for the unfilled quantity', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        {
          trigger: onInstrument,
          point: {
            kind: 'partial_completion',
            fills: [{ quantity: '4', price: '1' }],
            completion: { kind: 'on_lookup', lookupCount: 1, price: '1' },
          },
        },
        { trigger: onInstrument, point: { kind: 'cancellation_pending_then_confirmed' } },
      ],
    });
    await submit(binding, firstAction);
    await cancel(binding, firstAction);

    const orderLookup = await foundEvidence(binding, firstAction);

    expect(contents(orderLookup).filter(({ kind }) => kind === 'fill')).toEqual([
      fillOf('v-1-f1', '4', '1'),
    ]);
    expect(orderStatuses(orderLookup).at(-1)).toEqual(statusOf('working', '4', '6').payload);
    const whilePending = await readRecord(stateDirectory);
    expect(whilePending.orders).toEqual([
      matching.objectContaining({ orderRef: 'v-1', status: 'working', filledQuantity: '4' }),
    ]);
    expect(whilePending.cancellations).toEqual([
      matching.objectContaining({ status: 'pending', resolvedAt: null, cancelledQuantity: null }),
    ]);

    const found = await foundEvidence(binding, `${firstAction}:1`);

    expect(contents(found)).toEqual([
      { kind: 'cancellation_pending', payload: {} },
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '6' } },
      statusOf('cancelled', '4', '0'),
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ status: 'cancelled', filledQuantity: '4' }),
    ]);
    expect(record.cancellations.map(({ status }) => status)).toEqual(['confirmed']);
  });

  it('records a configured late fill and cancels the quantity still open when a pending cancellation confirms after the completion lookup was skipped', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        {
          trigger: onInstrument,
          point: {
            kind: 'partial_completion',
            fills: [{ quantity: '4', price: '1' }],
            completion: { kind: 'on_lookup', lookupCount: 1, price: '1' },
          },
        },
        { trigger: onInstrument, point: { kind: 'cancellation_pending_then_confirmed' } },
        {
          trigger: onInstrument,
          point: { kind: 'late_fill_after_cancellation', quantity: '1', price: '1' },
        },
      ],
    });
    await submit(binding, firstAction);
    await cancel(binding, firstAction);
    await foundEvidence(binding, firstAction);

    const found = await foundEvidence(binding, `${firstAction}:1`);

    expect(contents(found)).toEqual([
      fillOf('v-1-f2', '1', '1'),
      { kind: 'cancellation_pending', payload: {} },
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '5' } },
      statusOf('cancelled', '5', '0'),
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ status: 'cancelled', filledQuantity: '5' }),
    ]);
    expect(record.fills).toEqual([
      matching.objectContaining({ fillRef: 'v-1-f1', quantity: '4', price: '1' }),
      matching.objectContaining({ fillRef: 'v-1-f2', quantity: '1', price: '1' }),
    ]);
    expect(
      record.evidence
        .filter(({ kind }) => kind === 'fill')
        .map(({ correlationId }) => correlationId),
    ).toEqual([firstAction, firstAction]);
    expect(record.cancellations.map(({ status }) => status)).toEqual(['confirmed']);
  });
});

describe('verification venue observation faults', () => {
  it('stores one working and one filled order status under one new source sequence during the first lookup, which interpretation reports as uncertain', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [{ trigger: onInstrument, point: { kind: 'contradictory_observations' } }],
    });
    const submitted = await submit(binding, firstAction);

    const found = await foundEvidence(binding, firstAction);

    const added = found.slice(submitted.length);
    expect(contents(added)).toEqual([
      statusOf('working', '0', '10'),
      statusOf('filled', '10', '0'),
    ]);
    expect(new Set(added.map(({ sourceSequence }) => sourceSequence)).size).toBe(1);
    expect(added[0]?.sourceSequence).toBeGreaterThan(submitted.at(-1)?.sourceSequence ?? 0);
    expect(interpret(found).status).toBe('uncertain');
    await lookup(binding, firstAction);
    const record = await readRecord(stateDirectory);
    expect(record.evidence.filter(({ kind }) => kind === 'order_status')).toHaveLength(3);
  });

  it('returns every evidence item for the order and every observation twice with identical digests while storing each once', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [{ trigger: onInstrument, point: { kind: 'duplicate_observations' } }],
    });

    const submitted = await submit(binding, firstAction);
    const found = await foundEvidence(binding, firstAction);
    const cancelled = await cancel(binding, firstAction);
    const batch = await Effect.runPromise(binding.observe(readOnly));

    const record = await readRecord(stateDirectory);
    const stored = record.evidence.filter(({ correlationId }) => correlationId === firstAction);
    expect(stored).toHaveLength(2);
    expect(digests(submitted)).toHaveLength(4);
    for (const evidence of [submitted, found, cancelled]) {
      const list = digests(evidence);
      expect(list.filter((_, index) => index % 2 === 0)).toEqual(
        list.filter((_, index) => index % 2 === 1),
      );
    }
    expect(digests(found)).toEqual(digests(submitted));
    expect(record.evidence).toHaveLength(4);
    expect(batch?.accounts).toHaveLength(2);
    expect(batch?.accounts[0]).toEqual(batch?.accounts[1]);
    expect(batch?.cash).toHaveLength(2);
    expect(batch?.holdings).toHaveLength(2);
    expect(batch?.instruments).toHaveLength(2);
  });

  it('answers a cancellation lookup as unavailable and leaves the pending cancellation unresolved until reconciliation is available', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        { trigger: onInstrument, point: { kind: 'reconciliation_unavailable', occurrences: 1 } },
        { trigger: onInstrument, point: { kind: 'cancellation_pending_then_confirmed' } },
      ],
    });
    await submit(binding, firstAction);
    const pending = await cancel(binding, firstAction);

    const blocked = await lookup(binding, `${firstAction}:1`);

    expect(contents(pending)).toEqual([{ kind: 'cancellation_pending', payload: {} }]);
    expect(blocked).toEqual({ kind: 'unavailable' });
    const whileBlocked = await readRecord(stateDirectory);
    expect(whileBlocked.orders).toEqual([matching.objectContaining({ status: 'working' })]);
    expect(whileBlocked.cancellations).toEqual([
      matching.objectContaining({ status: 'pending', resolvedAt: null }),
    ]);

    const found = await foundEvidence(binding, `${firstAction}:1`);

    expect(contents(found)).toEqual([
      { kind: 'cancellation_pending', payload: {} },
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '10' } },
      statusOf('cancelled', '0', '0'),
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.cancellations).toEqual([
      matching.objectContaining({ status: 'confirmed', cancelledQuantity: '10' }),
    ]);
  });

  it('answers the configured number of submission lookups as unavailable, logs each, and then answers found', async () => {
    const { binding, stateDirectory } = await openVenue({
      faults: [
        { trigger: onInstrument, point: { kind: 'reconciliation_unavailable', occurrences: 2 } },
      ],
    });
    const submitted = await submit(binding, firstAction);

    const results = [
      await lookup(binding, firstAction),
      await lookup(binding, firstAction),
      await lookup(binding, firstAction),
    ];

    expect(results.map(({ kind }) => kind)).toEqual(['unavailable', 'unavailable', 'found']);
    expect(results[2]).toEqual({ kind: 'found', evidence: submitted });
    const record = await readRecord(stateDirectory);
    expect(
      record.requests.filter(({ kind }) => kind === 'lookup').map(({ outcome }) => outcome),
    ).toEqual([
      { kind: 'unavailable' },
      { kind: 'unavailable' },
      { kind: 'found', evidenceDigests: digests(submitted) },
    ]);
  });
});

describe('verification venue fault source', () => {
  it('ignores fault-shaped fields in submit and cancel requests and applies only the launch configuration', async () => {
    const { binding, stateDirectory } = await openVenue();
    const orderWithFault = {
      ...workingLimitBuy,
      faults: [{ trigger: onInstrument, point: { kind: 'failure_before_acceptance' } }],
      point: { kind: 'failure_before_acceptance' },
    } as unknown as ExchangeOrderRequest;
    const cancelWithFault = {
      orderCorrelationId: firstAction,
      point: { kind: 'cancellation_rejected' },
    } as unknown as { orderCorrelationId: string };

    const submitted = await submit(binding, firstAction, orderWithFault);
    const cancelled = await Effect.runPromise(
      binding.cancel(scoped(firstAction, `${firstAction}:1`), cancelWithFault),
    );

    expect(contents(submitted)[0]).toEqual(accepted);
    expect(contents(cancelled)[0]).toEqual({
      kind: 'cancellation_confirmed',
      payload: { cancelledQuantity: '10' },
    });
    const record = await readRecord(stateDirectory);
    expect(record.faultUses).toEqual([]);
  });
});
