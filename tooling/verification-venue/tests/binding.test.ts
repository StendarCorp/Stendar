import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  ActionId,
  ActionScopedAccess,
  ProviderEvidence,
  ReadOnlyAccess,
} from '@stendar/control/actions';
import type { Decimal } from '@stendar/control/contracts';
import {
  exchangeCapabilityDigest,
  parseExchangeEvidence,
  type ExchangeExecutionBinding,
  type ExchangeOrderRequest,
} from '@stendar/feature-exchange';
import {
  openVerificationVenue,
  readVenueExternalRecord,
  type VerificationVenue,
  type VerificationVenueConfigurationInput,
} from '@stendar/verification-venue';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

const bindingId = 'verification-venue';
const accountId = 'venue-account-1';
const instrumentId = 'VTK-USD';
const startedAt = Date.parse('2026-10-09T12:00:00.000Z');
const windowMilliseconds = 60_000;
const firstAction = `act_${'a'.repeat(32)}`;
const secondAction = `act_${'b'.repeat(32)}`;

const configurationWith = ({
  cash = '100',
  holdings = '20',
}: { readonly cash?: string; readonly holdings?: string } = {}) =>
  ({
    revision: 'verification-venue-config.v1',
    bindingId,
    bindingRevision: 3,
    deduplicationWindowMilliseconds: windowMilliseconds,
    accounts: [
      {
        accountId,
        cash: [{ asset: 'USD', amount: cash }],
        holdings: [{ asset: 'VTK', quantity: holdings }],
      },
    ],
    instruments: [{ baseAsset: 'VTK', quoteAsset: 'USD', bid: '1', ask: '1.01' }],
    feePerFill: '0.01',
    maximumFillsPerOrder: 4,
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
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-verification-venue-binding-'));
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
  stateDirectory = makeStateDirectory(),
  configuration = configurationWith(),
  clock = makeClock().clock,
}: {
  readonly stateDirectory?: string;
  readonly configuration?: VerificationVenueConfigurationInput;
  readonly clock?: () => Date;
} = {}) => {
  const venue = await Effect.runPromise(
    openVerificationVenue({ stateDirectory, configuration, clock }),
  );
  openVenues.push(venue);
  return { ...venue, stateDirectory };
};

const closeVenue = async (venue: VerificationVenue) => {
  openVenues.splice(openVenues.indexOf(venue), 1);
  await Effect.runPromise(venue.close());
};

const readOnly = (forBinding = bindingId) => ({ bindingId: forBinding }) as ReadOnlyAccess;

const scoped = (actionId: string, correlationId = actionId, forBinding = bindingId) =>
  ({
    actionId: actionId as ActionId,
    bindingId: forBinding,
    correlationId,
  }) as ActionScopedAccess;

const decimal = (value: string) => value as Decimal;

const marketOrder = ({
  side,
  quantity,
  worstPrice,
  account = accountId,
  instrument = instrumentId,
}: {
  readonly side: 'buy' | 'sell';
  readonly quantity: string;
  readonly worstPrice: string;
  readonly account?: string;
  readonly instrument?: string;
}): ExchangeOrderRequest => ({
  accountId: account,
  instrumentId: instrument,
  side,
  quantity: decimal(quantity),
  orderType: 'market',
  limitPrice: null,
  worstPrice: decimal(worstPrice),
  timeInForce: 'immediate_or_cancel',
});

const limitOrder = ({
  side,
  quantity,
  limitPrice,
  timeInForce,
}: {
  readonly side: 'buy' | 'sell';
  readonly quantity: string;
  readonly limitPrice: string;
  readonly timeInForce: 'good_til_cancelled' | 'immediate_or_cancel';
}): ExchangeOrderRequest => ({
  accountId,
  instrumentId,
  side,
  quantity: decimal(quantity),
  orderType: 'limit',
  limitPrice: decimal(limitPrice),
  worstPrice: null,
  timeInForce,
});

const submit = (binding: ExchangeExecutionBinding, actionId: string, order: ExchangeOrderRequest) =>
  Effect.runPromise(binding.submit(scoped(actionId), order));

const cancel = (binding: ExchangeExecutionBinding, actionId: string, ordinal: number) =>
  Effect.runPromise(
    binding.cancel(scoped(actionId, `${actionId}:${ordinal}`), { orderCorrelationId: actionId }),
  );

const lookup = (binding: ExchangeExecutionBinding, correlationId: string) =>
  Effect.runPromise(binding.lookup(readOnly(), correlationId));

const readRecord = (stateDirectory: string) =>
  Effect.runPromise(readVenueExternalRecord({ stateDirectory }));

const contents = (evidence: readonly ProviderEvidence[]) =>
  evidence.map((item) => {
    const parsed = parseExchangeEvidence(item);
    return { kind: parsed.kind, payload: parsed.payload };
  });

const digests = (evidence: readonly ProviderEvidence[]) => evidence.map(({ digest }) => digest);

const foundDigests = async (binding: ExchangeExecutionBinding, correlationId: string) => {
  const result = await lookup(binding, correlationId);
  if (result.kind !== 'found') {
    throw new Error(`expected evidence for ${correlationId}, got ${result.kind}`);
  }
  return digests(result.evidence);
};

describe('verification venue binding identity', () => {
  it('presents the configured binding identity, the venue capability facts and their digest, and the verification fixture posture', async () => {
    const { binding: venueBinding } = await openVenue();
    const binding: ExchangeExecutionBinding = venueBinding;

    expect(binding.bindingId).toBe(bindingId);
    expect(binding.revision).toBe(3);
    expect(binding.executionPosture).toBe('verification_fixture');
    expect(binding.capabilityFacts).toEqual({
      idempotency: { kind: 'correlation_binding', windowMilliseconds },
      lookup: 'conclusive',
      ordering: 'source_sequence',
      recoveryStrength: 'conclusive_lookup',
      orderTypes: ['limit', 'market'],
      sides: ['buy', 'sell'],
      timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
      feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
      maximumFillsPerOrder: 4,
    });
    expect(binding.capabilityDigest).toBe(exchangeCapabilityDigest(binding.capabilityFacts));
  });
});

describe('verification venue market fills', () => {
  it('fills a market buy at the ask in one fill with the per-fill fee, debits notional plus fee from cash, and credits the base holding', async () => {
    const { binding, stateDirectory } = await openVenue();

    const evidence = await submit(
      binding,
      firstAction,
      marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' }),
    );

    expect(contents(evidence)).toEqual([
      { kind: 'submission_accepted', payload: { orderRef: 'v-1', correlationId: firstAction } },
      {
        kind: 'fill',
        payload: {
          orderRef: 'v-1',
          fillRef: 'v-1-f1',
          quantity: '10',
          price: '1.01',
          fee: '0.01',
          feeAsset: 'USD',
        },
      },
      {
        kind: 'order_status',
        payload: {
          orderRef: 'v-1',
          status: 'filled',
          filledQuantity: '10',
          remainingQuantity: '0',
        },
      },
    ]);
    expect(evidence.map(({ sourceSequence }) => sourceSequence)).toEqual([1, 2, 3]);
    expect(
      evidence.every(({ executionPosture }) => executionPosture === 'verification_fixture'),
    ).toBe(true);
    const record = await readRecord(stateDirectory);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '89.89' }]);
    expect(record.holdings).toEqual([{ accountId, asset: 'VTK', quantity: '30' }]);
    expect(record.fills).toEqual([
      matching.objectContaining({
        fillRef: 'v-1-f1',
        orderRef: 'v-1',
        quantity: '10',
        price: '1.01',
      }),
    ]);
    expect(
      record.evidence.map(({ kind, sourceSequence, orderRef, correlationId }) => ({
        kind,
        sourceSequence,
        orderRef,
        correlationId,
      })),
    ).toEqual([
      {
        kind: 'submission_accepted',
        sourceSequence: 1,
        orderRef: 'v-1',
        correlationId: firstAction,
      },
      { kind: 'fill', sourceSequence: 2, orderRef: 'v-1', correlationId: firstAction },
      { kind: 'order_status', sourceSequence: 3, orderRef: 'v-1', correlationId: firstAction },
    ]);
  });

  it('fills a market sell at the bid, debits the base holding, and credits proceeds less the fee', async () => {
    const { binding, stateDirectory } = await openVenue();

    const evidence = await submit(
      binding,
      firstAction,
      marketOrder({ side: 'sell', quantity: '20', worstPrice: '0.95' }),
    );

    expect(contents(evidence)[1]).toEqual({
      kind: 'fill',
      payload: {
        orderRef: 'v-1',
        fillRef: 'v-1-f1',
        quantity: '20',
        price: '1',
        fee: '0.01',
        feeAsset: 'USD',
      },
    });
    const record = await readRecord(stateDirectory);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '119.99' }]);
    expect(record.holdings).toEqual([{ accountId, asset: 'VTK', quantity: '0' }]);
  });
});

describe('verification venue limit rules', () => {
  it('keeps a good-til-cancelled limit buy below the ask working with no fill', async () => {
    const { binding, stateDirectory } = await openVenue();

    const evidence = await submit(
      binding,
      firstAction,
      limitOrder({
        side: 'buy',
        quantity: '10',
        limitPrice: '1',
        timeInForce: 'good_til_cancelled',
      }),
    );

    expect(contents(evidence)).toEqual([
      { kind: 'submission_accepted', payload: { orderRef: 'v-1', correlationId: firstAction } },
      {
        kind: 'order_status',
        payload: {
          orderRef: 'v-1',
          status: 'working',
          filledQuantity: '0',
          remainingQuantity: '10',
        },
      },
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ orderRef: 'v-1', status: 'working', filledQuantity: '0' }),
    ]);
    expect(record.fills).toEqual([]);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '100' }]);
  });

  it('ends an immediate-or-cancel limit buy below the ask cancelled with no fill', async () => {
    const { binding, stateDirectory } = await openVenue();

    const evidence = await submit(
      binding,
      firstAction,
      limitOrder({
        side: 'buy',
        quantity: '10',
        limitPrice: '1',
        timeInForce: 'immediate_or_cancel',
      }),
    );

    expect(contents(evidence)).toEqual([
      { kind: 'submission_accepted', payload: { orderRef: 'v-1', correlationId: firstAction } },
      {
        kind: 'order_status',
        payload: {
          orderRef: 'v-1',
          status: 'cancelled',
          filledQuantity: '0',
          remainingQuantity: '0',
        },
      },
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.fills).toEqual([]);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '100' }]);
  });

  it('fills a limit sell below the bid fully at the bid', async () => {
    const { binding, stateDirectory } = await openVenue();

    const evidence = await submit(
      binding,
      firstAction,
      limitOrder({
        side: 'sell',
        quantity: '10',
        limitPrice: '0.99',
        timeInForce: 'good_til_cancelled',
      }),
    );

    expect(contents(evidence).slice(1)).toEqual([
      {
        kind: 'fill',
        payload: {
          orderRef: 'v-1',
          fillRef: 'v-1-f1',
          quantity: '10',
          price: '1',
          fee: '0.01',
          feeAsset: 'USD',
        },
      },
      {
        kind: 'order_status',
        payload: {
          orderRef: 'v-1',
          status: 'filled',
          filledQuantity: '10',
          remainingQuantity: '0',
        },
      },
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '109.99' }]);
    expect(record.holdings).toEqual([{ accountId, asset: 'VTK', quantity: '10' }]);
  });
});

describe('verification venue submission rejections', () => {
  it.each([
    {
      reason: 'unknown_account',
      cash: '100',
      order: marketOrder({
        side: 'buy',
        quantity: '1000',
        worstPrice: '0.5',
        account: 'venue-account-9',
        instrument: 'NOPE-USD',
      }),
    },
    {
      reason: 'unknown_instrument',
      cash: '100',
      order: marketOrder({
        side: 'buy',
        quantity: '1000',
        worstPrice: '0.5',
        instrument: 'NOPE-USD',
      }),
    },
    {
      reason: 'price_bound_exceeded',
      cash: '100',
      order: marketOrder({ side: 'buy', quantity: '1000', worstPrice: '1.009' }),
    },
    {
      reason: 'price_bound_exceeded',
      cash: '100',
      order: marketOrder({ side: 'sell', quantity: '1000', worstPrice: '1.001' }),
    },
    {
      reason: 'insufficient_cash',
      cash: '99.03',
      order: limitOrder({
        side: 'buy',
        quantity: '99',
        limitPrice: '1',
        timeInForce: 'good_til_cancelled',
      }),
    },
    {
      reason: 'insufficient_holdings',
      cash: '100',
      order: marketOrder({ side: 'sell', quantity: '20.5', worstPrice: '0.9' }),
    },
  ])(
    'rejects a $order.side $order.orderType order with $reason before any earlier-ranked check would fail, creating no order',
    async ({ reason, cash, order }) => {
      const { binding, stateDirectory } = await openVenue({
        configuration: configurationWith({ cash }),
      });

      const evidence = await submit(binding, firstAction, order);

      expect(contents(evidence)).toEqual([
        { kind: 'submission_rejected', payload: { correlationId: firstAction, reason } },
      ]);
      const record = await readRecord(stateDirectory);
      expect(record.orders).toEqual([]);
      expect(record.fills).toEqual([]);
      expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: cash }]);
      expect(record.holdings).toEqual([{ accountId, asset: 'VTK', quantity: '20' }]);
    },
  );

  it('rejects a market sell whose floored proceeds plus USD cash cannot pay the flat fee and returns that stored rejection inside the deduplication window', async () => {
    const { binding, stateDirectory } = await openVenue({
      configuration: configurationWith({ cash: '0', holdings: '20' }),
    });
    const order = marketOrder({ side: 'sell', quantity: '0.001', worstPrice: '0.5' });

    const evidence = await submit(binding, firstAction, order);

    expect(contents(evidence)).toEqual([
      {
        kind: 'submission_rejected',
        payload: { correlationId: firstAction, reason: 'insufficient_cash' },
      },
    ]);
    const rejected = await readRecord(stateDirectory);
    expect(rejected.orders).toEqual([]);
    expect(rejected.fills).toEqual([]);
    expect(rejected.evidence).toHaveLength(1);
    expect(rejected.cash).toEqual([{ accountId, asset: 'USD', amount: '0' }]);
    expect(rejected.holdings).toEqual([{ accountId, asset: 'VTK', quantity: '20' }]);

    const repeated = await submit(binding, firstAction, order);

    expect(digests(repeated)).toEqual(digests(evidence));
    const record = await readRecord(stateDirectory);
    expect(record.evidence).toHaveLength(1);
    expect(record.orders).toEqual([]);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '0' }]);
    expect(record.holdings).toEqual([{ accountId, asset: 'VTK', quantity: '20' }]);
    expect(record.requests.filter(({ kind }) => kind === 'submit')).toHaveLength(2);
  });

  it('accepts a buy whose cash equals quantity times the price bound plus the fee for the maximum fill count', async () => {
    const { binding } = await openVenue({ configuration: configurationWith({ cash: '99.04' }) });

    const evidence = await submit(
      binding,
      firstAction,
      limitOrder({
        side: 'buy',
        quantity: '99',
        limitPrice: '1',
        timeInForce: 'good_til_cancelled',
      }),
    );

    expect(contents(evidence)[0]).toEqual({
      kind: 'submission_accepted',
      payload: { orderRef: 'v-1', correlationId: firstAction },
    });
  });
});

describe('verification venue correlation deduplication', () => {
  it('returns the stored evidence for a repeated correlation through the end of the window and creates a second order once the window has passed', async () => {
    const time = makeClock();
    const { binding, stateDirectory } = await openVenue({ clock: time.clock });
    const order = marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' });

    const first = await submit(binding, firstAction, order);
    time.advance(windowMilliseconds);
    const repeated = await submit(binding, firstAction, order);

    expect(digests(repeated)).toEqual(digests(first));
    const deduplicated = await readRecord(stateDirectory);
    expect(deduplicated.orders.map(({ orderRef }) => orderRef)).toEqual(['v-1']);
    expect(deduplicated.requests.filter(({ kind }) => kind === 'submit')).toHaveLength(2);
    expect(deduplicated.cash).toEqual([{ accountId, asset: 'USD', amount: '89.89' }]);

    time.advance(1);
    const resubmitted = await submit(binding, firstAction, order);

    expect(contents(resubmitted)[0]).toEqual({
      kind: 'submission_accepted',
      payload: { orderRef: 'v-2', correlationId: firstAction },
    });
    const record = await readRecord(stateDirectory);
    expect(
      record.orders.map(({ orderRef, correlationId }) => ({ orderRef, correlationId })),
    ).toEqual([
      { orderRef: 'v-1', correlationId: firstAction },
      { orderRef: 'v-2', correlationId: firstAction },
    ]);
    expect(record.requests.filter(({ kind }) => kind === 'submit')).toHaveLength(3);
  });

  it('returns only the new order for a repeat inside the window that a post-expiry resubmission starts, without a third fill', async () => {
    const time = makeClock();
    const { binding, stateDirectory } = await openVenue({ clock: time.clock });
    const order = marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' });

    await submit(binding, firstAction, order);
    time.advance(windowMilliseconds + 1);
    const resubmitted = await submit(binding, firstAction, order);
    const repeated = await submit(binding, firstAction, order);

    expect(digests(repeated)).toEqual(digests(resubmitted));
    expect(contents(repeated)[0]).toEqual({
      kind: 'submission_accepted',
      payload: { orderRef: 'v-2', correlationId: firstAction },
    });
    const record = await readRecord(stateDirectory);
    expect(record.orders.map(({ orderRef }) => orderRef)).toEqual(['v-1', 'v-2']);
    expect(record.cash).toEqual([{ accountId, asset: 'USD', amount: '79.78' }]);
    expect(record.requests.filter(({ kind }) => kind === 'submit')).toHaveLength(3);
  });

  it('returns the stored rejection for a repeated rejected correlation inside the window', async () => {
    const { binding, stateDirectory } = await openVenue();
    const order = marketOrder({ side: 'sell', quantity: '20.5', worstPrice: '0.9' });

    const first = await submit(binding, firstAction, order);
    const repeated = await submit(binding, firstAction, order);

    expect(digests(repeated)).toEqual(digests(first));
    const record = await readRecord(stateDirectory);
    expect(record.evidence).toHaveLength(1);
  });
});

describe('verification venue lookup', () => {
  it('returns only the later order when lookup reads a correlation accepted again after the deduplication window', async () => {
    const time = makeClock();
    const { binding } = await openVenue({ clock: time.clock });
    const order = marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' });

    await submit(binding, firstAction, order);
    time.advance(windowMilliseconds + 1);
    const resubmitted = await submit(binding, firstAction, order);

    expect(await foundDigests(binding, firstAction)).toEqual(digests(resubmitted));
  });

  it('returns the later rejection when lookup reads a correlation that was accepted and then rejected after the window', async () => {
    const time = makeClock();
    const { binding } = await openVenue({ clock: time.clock });

    await submit(
      binding,
      firstAction,
      marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' }),
    );
    time.advance(windowMilliseconds + 1);
    const rejected = await submit(
      binding,
      firstAction,
      marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02', account: 'venue-account-9' }),
    );

    expect(await foundDigests(binding, firstAction)).toEqual(digests(rejected));
    expect(contents(rejected)).toEqual([
      {
        kind: 'submission_rejected',
        payload: { correlationId: firstAction, reason: 'unknown_account' },
      },
    ]);
  });

  it('finds an accepted submission correlation with the same evidence digests that submit returned', async () => {
    const { binding } = await openVenue();
    const evidence = await submit(
      binding,
      firstAction,
      marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' }),
    );

    expect(await foundDigests(binding, firstAction)).toEqual(digests(evidence));
  });

  it('finds a rejected submission correlation with its rejection', async () => {
    const { binding } = await openVenue();
    const evidence = await submit(
      binding,
      firstAction,
      marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02', account: 'venue-account-9' }),
    );

    expect(await foundDigests(binding, firstAction)).toEqual(digests(evidence));
  });

  it('reports an unseen submission or cancellation correlation as not found with acceptance still open', async () => {
    const { binding } = await openVenue();

    await expect(lookup(binding, secondAction)).resolves.toEqual({
      kind: 'not_found',
      acceptanceClosed: false,
    });
    await expect(lookup(binding, `${secondAction}:1`)).resolves.toEqual({
      kind: 'not_found',
      acceptanceClosed: false,
    });
  });

  it('logs one lookup request per call with its correlation and outcome', async () => {
    const { binding, stateDirectory } = await openVenue();

    await lookup(binding, secondAction);

    const record = await readRecord(stateDirectory);
    expect(record.requests).toEqual([
      matching.objectContaining({
        kind: 'lookup',
        correlationId: secondAction,
        request: { correlationId: secondAction },
        outcome: { kind: 'not_found', acceptanceClosed: false },
      }),
    ]);
  });
});

describe('verification venue cancellation', () => {
  it('confirms cancellation of a working order for its full remaining quantity and reports it cancelled with nothing filled', async () => {
    const { binding, stateDirectory } = await openVenue();
    const submitted = await submit(
      binding,
      firstAction,
      limitOrder({
        side: 'buy',
        quantity: '10',
        limitPrice: '1',
        timeInForce: 'good_til_cancelled',
      }),
    );

    const evidence = await cancel(binding, firstAction, 1);

    expect(contents(evidence)).toEqual([
      { kind: 'cancellation_confirmed', payload: { cancelledQuantity: '10' } },
      {
        kind: 'order_status',
        payload: {
          orderRef: 'v-1',
          status: 'cancelled',
          filledQuantity: '0',
          remainingQuantity: '0',
        },
      },
    ]);
    const record = await readRecord(stateDirectory);
    expect(record.orders).toEqual([
      matching.objectContaining({ orderRef: 'v-1', status: 'cancelled' }),
    ]);
    expect(record.cancellations).toEqual([
      matching.objectContaining({
        correlationId: `${firstAction}:1`,
        orderRef: 'v-1',
        status: 'confirmed',
        cancelledQuantity: '10',
      }),
    ]);
    expect(
      record.evidence
        .filter(({ correlationId }) => correlationId === `${firstAction}:1`)
        .map(({ orderRef }) => orderRef),
    ).toEqual(['v-1', 'v-1']);
    expect(await foundDigests(binding, `${firstAction}:1`)).toEqual(digests(evidence));
    expect(await foundDigests(binding, firstAction)).toEqual([
      ...digests(submitted),
      ...digests(evidence),
    ]);
  });

  it('answers a cancellation of a filled order as irreversible', async () => {
    const { binding } = await openVenue();
    await submit(
      binding,
      firstAction,
      marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' }),
    );

    const evidence = await cancel(binding, firstAction, 1);

    expect(contents(evidence)).toEqual([{ kind: 'cancellation_irreversible', payload: {} }]);
  });

  it('rejects a cancellation naming a correlation with no order as unknown_order', async () => {
    const { binding } = await openVenue();

    const evidence = await cancel(binding, secondAction, 1);

    expect(contents(evidence)).toEqual([
      { kind: 'cancellation_rejected', payload: { reason: 'unknown_order' } },
    ]);
  });

  it('returns the same evidence for a repeated cancellation correlation without cancelling again', async () => {
    const { binding, stateDirectory } = await openVenue();
    await submit(
      binding,
      firstAction,
      limitOrder({
        side: 'buy',
        quantity: '10',
        limitPrice: '1',
        timeInForce: 'good_til_cancelled',
      }),
    );
    const first = await cancel(binding, firstAction, 1);
    const evidenceCount = (await readRecord(stateDirectory)).evidence.length;

    const repeated = await cancel(binding, firstAction, 1);

    expect(digests(repeated)).toEqual(digests(first));
    const record = await readRecord(stateDirectory);
    expect(record.evidence).toHaveLength(evidenceCount);
    expect(record.cancellations).toHaveLength(1);
    expect(record.requests.filter(({ kind }) => kind === 'cancel')).toHaveLength(2);
  });
});

describe('verification venue quotes and observation', () => {
  it('quotes a configured instrument for a configured account and reports an unknown account or instrument as unavailable', async () => {
    const time = makeClock();
    const { binding, stateDirectory } = await openVenue({ clock: time.clock });

    const quote = await Effect.runPromise(binding.quote(readOnly(), { accountId, instrumentId }));
    const unknownAccount = await Effect.runPromise(
      binding.quote(readOnly(), { accountId: 'venue-account-9', instrumentId }),
    );
    const unknownInstrument = await Effect.runPromise(
      binding.quote(readOnly(), { accountId, instrumentId: 'NOPE-USD' }),
    );

    expect(quote).toEqual({
      kind: 'quote',
      quote: {
        instrumentId,
        bid: '1',
        ask: '1.01',
        observedAt: time.iso(),
        sourceSequence: 1,
      },
    });
    expect(unknownAccount).toEqual({ kind: 'unavailable' });
    expect(unknownInstrument).toEqual({ kind: 'unavailable' });
    const record = await readRecord(stateDirectory);
    expect(record.requests.map(({ kind }) => kind)).toEqual(['quote', 'quote', 'quote']);
  });

  it('observes every configured account and instrument and every cash and holding row under one new source sequence with the binding as provenance', async () => {
    const time = makeClock();
    const { binding, stateDirectory } = await openVenue({ clock: time.clock });
    await submit(
      binding,
      firstAction,
      marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' }),
    );

    const batch = await Effect.runPromise(binding.observe(readOnly()));

    const fact = {
      executionPosture: 'verification_fixture',
      provenance: { bindingId, sourceSequence: 4, observedAt: time.iso() },
    };
    expect(batch).toEqual({
      accounts: [{ accountId, ...fact }],
      instruments: [{ instrumentId, baseAsset: 'VTK', quoteAsset: 'USD', ...fact }],
      cash: [{ accountId, asset: 'USD', amount: '89.89', ...fact }],
      holdings: [{ accountId, instrumentId, quantity: '30', ...fact }],
    });
    const record = await readRecord(stateDirectory);
    expect(record.requests.map(({ kind }) => kind)).toEqual(['submit', 'observe']);
  });
});

describe('verification venue restart', () => {
  it('keeps orders, evidence, and counters across close and reopen on the same state directory', async () => {
    const stateDirectory = makeStateDirectory();
    const first = await openVenue({ stateDirectory });
    const submitted = await submit(
      first.binding,
      firstAction,
      limitOrder({
        side: 'buy',
        quantity: '10',
        limitPrice: '1',
        timeInForce: 'good_til_cancelled',
      }),
    );
    await closeVenue(first);

    const reopened = await openVenue({ stateDirectory });

    expect(await foundDigests(reopened.binding, firstAction)).toEqual(digests(submitted));
    const next = await submit(
      reopened.binding,
      secondAction,
      marketOrder({ side: 'buy', quantity: '1', worstPrice: '1.02' }),
    );
    expect(contents(next)[0]).toEqual({
      kind: 'submission_accepted',
      payload: { orderRef: 'v-2', correlationId: secondAction },
    });
    expect(next[0]?.sourceSequence).toBe(3);
    const record = await readRecord(stateDirectory);
    expect(record.orders.map(({ orderRef }) => orderRef)).toEqual(['v-1', 'v-2']);
  });
});

describe('verification venue access fence', () => {
  it('throws a TypeError from every method called with another binding access and records no request', async () => {
    const { binding, stateDirectory } = await openVenue();
    const otherReadOnly = readOnly('other-venue');
    const otherScoped = scoped(firstAction, firstAction, 'other-venue');
    const order = marketOrder({ side: 'buy', quantity: '10', worstPrice: '1.02' });

    expect(() => binding.quote(otherReadOnly, { accountId, instrumentId })).toThrow(TypeError);
    expect(() => binding.observe(otherReadOnly)).toThrow(TypeError);
    expect(() => binding.submit(otherScoped, order)).toThrow(TypeError);
    expect(() => binding.lookup(otherReadOnly, firstAction)).toThrow(TypeError);
    expect(() => binding.cancel(otherScoped, { orderCorrelationId: firstAction })).toThrow(
      TypeError,
    );
    const record = await readRecord(stateDirectory);
    expect(record.requests).toEqual([]);
    expect(record.orders).toEqual([]);
  });
});
