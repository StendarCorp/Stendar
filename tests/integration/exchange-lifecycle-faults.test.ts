import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { CANCELLATION_REQUEST_STATES } from '@stendar/control/actions';
import { delay } from '../../tooling/verify-stendar/src/wait.ts';
import {
  baseVenueConfiguration,
  cancelAsAgent,
  invokeOperation,
  invokeSecret,
  listAgentGrants,
  outputOf,
  proposeBuy,
  readVenueRecord,
  recordOf,
  removeTemporaryLayouts,
  startFaultCase,
  stopDaemon,
  textField,
  waitForAction,
  waitForCancellationState,
  type FaultCase,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';

const testTimeoutMilliseconds = 180_000;
const firstSubmission = { kind: 'submission_ordinal', ordinal: 1 } as const;
const filling = { quantity: '10', limitPrice: '1' } as const;
const resting = { quantity: '10', limitPrice: '0.9' } as const;
type Order = typeof filling | typeof resting;

type VenueConfiguration = ReturnType<typeof baseVenueConfiguration>;
type FaultPoint = NonNullable<VenueConfiguration['faults']>[number]['point'];

const venueWith = (
  points: readonly FaultPoint[],
  changes: Partial<VenueConfiguration> = {},
): VenueConfiguration => ({
  ...baseVenueConfiguration(),
  ...changes,
  faults: points.map((point) => ({ trigger: firstSubmission, point })),
});

const requestsFor = async (daemon: VerificationDaemon, kind: string, correlationId: string) =>
  (await readVenueRecord(daemon)).requests.filter(
    (request) => request.kind === kind && request.correlationId === correlationId,
  );

const reconciliationHoldMilliseconds = 5000;

const readAction = async (faultCase: FaultCase & { readonly actionId: string }) => {
  const read = await invokeSecret(faultCase.daemon, faultCase.secret, 'action.read', {
    actionId: faultCase.actionId,
  });
  const action = recordOf(outputOf(read)?.action);
  if (action === undefined) throw new Error(`expected an action ${JSON.stringify(read)}`);
  return action;
};

const staysReconciliationRequired = async (
  faultCase: FaultCase & { readonly actionId: string },
) => {
  await waitForAction({ ...faultCase, states: ['reconciliation_required'] });
  await delay(reconciliationHoldMilliseconds);
  return readAction(faultCase);
};

const reservedNotionalsFor = async (faultCase: FaultCase & { readonly actionId: string }) =>
  (await listAgentGrants(faultCase))
    .flatMap((grant): readonly unknown[] =>
      Array.isArray(grant.reservations) ? grant.reservations : [],
    )
    .map((reservation) => recordOf(reservation))
    .filter((reservation) => reservation?.actionId === faultCase.actionId)
    .map((reservation) => reservation?.notional);

const remainingNotionalFor = async (faultCase: FaultCase) => {
  const grants = await listAgentGrants(faultCase);
  return grants.map((grant) => recordOf(recordOf(grant.remaining)?.notional)?.amount);
};

const listBooks = async (faultCase: FaultCase, book: string) => {
  const listed = outputOf(
    await invokeOperation(
      faultCase.daemon,
      faultCase.human.privateKey,
      faultCase.human.session,
      `books.${book}.list`,
      {},
      `fault-books-${book}`,
    ),
  );
  if (listed?.kind !== 'listed' || !Array.isArray(listed.items)) {
    throw new Error(`expected a listed book ${JSON.stringify(listed)}`);
  }
  return listed.items.map((item) => recordOf(item) ?? {});
};

const fillTerms = (fills: readonly Readonly<Record<string, unknown>>[]) =>
  fills
    .map((fill) => ({ quantity: fill.quantity, price: fill.price }))
    .toSorted((left, right) => String(left.quantity).localeCompare(String(right.quantity)));

const observationIdentity = (observation: Readonly<Record<string, unknown>>) =>
  JSON.stringify([
    observation.kind,
    observation.accountId,
    observation.asset ?? observation.instrumentId,
    recordOf(observation.provenance)?.sourceSequence,
  ]);

const venueOrderOf = async (daemon: VerificationDaemon, actionId: string) => {
  const record = await readVenueRecord(daemon);
  const order = record.orders.find((entry) => entry.correlationId === actionId);
  if (order === undefined) throw new Error(`expected a venue order for ${actionId}`);
  return {
    status: order.status,
    filledQuantity: order.filledQuantity,
    cancelledQuantities: record.cancellations
      .filter((cancellation) => cancellation.orderRef === order.orderRef)
      .map((cancellation) => cancellation.cancelledQuantity),
  };
};

const cancelOnceExecuting = async (faultCase: FaultCase & { readonly actionId: string }) => {
  await waitForAction({ ...faultCase, states: ['executing'] });
  const idempotencyKey = `cancel-${randomUUID()}`;
  expect(outputOf(await cancelAsAgent({ ...faultCase, idempotencyKey }))).toMatchObject({
    kind: 'requested',
  });
  return idempotencyKey;
};

const unsettledCancellationStates = new Set(['awaiting_attempt', 'attempt_recorded']);

describe('the verification daemon turns each named venue fault point into its contract outcome', () => {
  const startedDaemons: VerificationDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  const start = async (venueConfiguration: VenueConfiguration, order: Order = filling) => {
    const faultCase = await startFaultCase(venueConfiguration);
    startedDaemons.push(faultCase.daemon);
    const proposed = await proposeBuy({ ...faultCase, ...order });
    return { ...faultCase, actionId: textField(proposed.action, 'id') };
  };

  it(
    'a failure before acceptance leaves the action reconciliation required with its worst case reserved and sends no second order',
    async () => {
      const faultCase = await start(
        venueWith([{ kind: 'failure_before_acceptance', occurrences: 1 }]),
      );
      const { daemon, actionId } = faultCase;
      expect((await staysReconciliationRequired(faultCase)).state).toBe('reconciliation_required');
      expect(await requestsFor(daemon, 'submit', actionId)).toHaveLength(1);
      expect((await readVenueRecord(daemon)).orders).toEqual([]);
      expect((await requestsFor(daemon, 'lookup', actionId)).length).toBeGreaterThanOrEqual(3);
      expect(await reservedNotionalsFor(faultCase)).toEqual(['10.04']);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a lost submission response is recovered by lookup and records the single venue order once',
    async () => {
      const faultCase = await start(
        venueWith([{ kind: 'lost_or_delayed_response', mode: 'lost' }]),
      );
      const { daemon, secret, actionId } = faultCase;
      expect(
        await waitForAction({ daemon, secret, actionId, states: ['succeeded'] }),
      ).toMatchObject({ financialResult: { filledQuantity: '10' } });
      expect(await requestsFor(daemon, 'submit', actionId)).toHaveLength(1);
      expect((await requestsFor(daemon, 'lookup', actionId)).length).toBeGreaterThanOrEqual(1);
      expect((await readVenueRecord(daemon)).orders).toHaveLength(1);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a partial completion that completes on lookup records both fills and commits the actual cost as usage',
    async () => {
      const faultCase = await start(
        venueWith([
          {
            kind: 'partial_completion',
            fills: [{ quantity: '4', price: '0.98' }],
            completion: { kind: 'on_lookup', lookupCount: 1, price: '1' },
          },
        ]),
      );
      const { daemon, secret, actionId } = faultCase;
      expect(
        await waitForAction({ daemon, secret, actionId, states: ['succeeded'] }),
      ).toMatchObject({
        financialResult: { filledQuantity: '10', incurredFees: '0.02' },
        objectiveMet: true,
      });
      expect(fillTerms(await listBooks(faultCase, 'fills'))).toEqual([
        { quantity: '4', price: '0.98' },
        { quantity: '6', price: '1' },
      ]);
      expect(await remainingNotionalFor(faultCase)).toEqual(['90.06']);
    },
    testTimeoutMilliseconds,
  );

  it(
    'duplicate venue observations deduplicate into one order, one fill, one fee, and one acquisition',
    async () => {
      const faultCase = await start(venueWith([{ kind: 'duplicate_observations' }]));
      const { daemon, secret, actionId } = faultCase;
      expect(
        await waitForAction({ daemon, secret, actionId, states: ['succeeded'] }),
      ).toMatchObject({ financialResult: { filledQuantity: '10' } });
      expect(await listBooks(faultCase, 'orders')).toHaveLength(1);
      expect(fillTerms(await listBooks(faultCase, 'fills'))).toEqual([
        { quantity: '10', price: '1' },
      ]);
      expect((await listBooks(faultCase, 'fees')).map((fee) => fee.amount)).toEqual(['0.01']);
      expect(
        (await listBooks(faultCase, 'acquisitions')).map((acquisition) => acquisition.quantity),
      ).toEqual(['10']);
      const identities = (await listBooks(faultCase, 'observations')).map(observationIdentity);
      expect(new Set(identities).size).toBe(identities.length);
    },
    testTimeoutMilliseconds,
  );

  it(
    'unavailable reconciliation after a lost response leaves the action reconciliation required with its worst case reserved',
    async () => {
      const faultCase = await start(
        venueWith([
          { kind: 'lost_or_delayed_response', mode: 'lost' },
          { kind: 'reconciliation_unavailable' },
        ]),
      );
      const { daemon, actionId } = faultCase;
      expect((await staysReconciliationRequired(faultCase)).state).toBe('reconciliation_required');
      expect(await requestsFor(daemon, 'submit', actionId)).toHaveLength(1);
      expect((await readVenueRecord(daemon)).orders).toHaveLength(1);
      expect((await requestsFor(daemon, 'lookup', actionId)).length).toBeGreaterThanOrEqual(3);
      expect(await reservedNotionalsFor(faultCase)).toEqual(['10.04']);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a late fill after a cancellation request is recorded like any other fill and only the remainder is cancelled',
    async () => {
      const faultCase = await start(
        venueWith([{ kind: 'late_fill_after_cancellation', quantity: '1', price: '0.9' }]),
        resting,
      );
      const { daemon, secret, actionId } = faultCase;
      await cancelOnceExecuting(faultCase);
      expect(
        await waitForAction({ daemon, secret, actionId, states: ['partially_succeeded'] }),
      ).toMatchObject({
        financialResult: { filledQuantity: '1', unfilledQuantity: '9', incurredFees: '0.01' },
        objectiveMet: false,
      });
      expect(fillTerms(await listBooks(faultCase, 'fills'))).toEqual([
        { quantity: '1', price: '0.9' },
      ]);
      expect(await venueOrderOf(daemon, actionId)).toEqual({
        status: 'cancelled',
        filledQuantity: '1',
        cancelledQuantities: ['9'],
      });
    },
    testTimeoutMilliseconds,
  );

  it(
    'a rejected provider cancellation keeps the order working and its worst case reserved',
    async () => {
      const faultCase = await start(venueWith([{ kind: 'cancellation_rejected' }]), resting);
      const { daemon, actionId } = faultCase;
      const idempotencyKey = await cancelOnceExecuting(faultCase);
      expect(
        await waitForCancellationState({ ...faultCase, idempotencyKey, states: ['rejected'] }),
      ).toMatchObject({ request: { state: 'rejected' } });
      expect(await readAction(faultCase)).toMatchObject({
        state: 'executing',
        financialResult: { filledQuantity: '0' },
      });
      expect(await reservedNotionalsFor(faultCase)).toEqual(['9.04']);
      expect((await venueOrderOf(daemon, actionId)).status).toBe('working');
    },
    testTimeoutMilliseconds,
  );

  it(
    'a pending provider cancellation stays pending until the venue confirms it on the third lookup',
    async () => {
      const faultCase = await start(
        venueWith([{ kind: 'cancellation_pending_then_confirmed', confirmAfterLookups: 3 }]),
        resting,
      );
      const { daemon, secret, actionId } = faultCase;
      const idempotencyKey = await cancelOnceExecuting(faultCase);
      expect(
        await waitForCancellationState({
          ...faultCase,
          idempotencyKey,
          states: CANCELLATION_REQUEST_STATES.filter(
            (state) => !unsettledCancellationStates.has(state),
          ),
        }),
      ).toMatchObject({ request: { state: 'pending' } });
      expect((await readAction(faultCase)).state).toBe('executing');
      expect(
        await waitForAction({ daemon, secret, actionId, states: ['cancelled'] }),
      ).toMatchObject({ terminalCause: 'cancellation_requested' });
      expect(outputOf(await cancelAsAgent({ ...faultCase, idempotencyKey }))).toMatchObject({
        replayed: true,
        request: { state: 'confirmed' },
      });
      expect(await requestsFor(daemon, 'lookup', `${actionId}:1`)).toHaveLength(3);
    },
    testTimeoutMilliseconds,
  );

  it(
    'contradictory venue observations block the action in reconciliation required with its worst case reserved',
    async () => {
      const faultCase = await start(venueWith([{ kind: 'contradictory_observations' }]), resting);
      expect((await staysReconciliationRequired(faultCase)).state).toBe('reconciliation_required');
      expect(await reservedNotionalsFor(faultCase)).toEqual(['9.04']);
    },
    testTimeoutMilliseconds,
  );
});
