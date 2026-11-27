import { afterAll, describe, expect, it } from 'vitest';
import {
  capabilityControlUsage,
  coinbaseProductId,
  decimalDifference,
  earlierMarketBuyFills,
  fillCost,
  fixtureLog,
  fixtureRequestsTo,
  humanInvoke,
  lateFill,
  limitBuy,
  lostRequestSearches,
  lostResponseSearchMisses,
  marketBuy,
  marketBuyFills,
  readFixtureOrders,
  restingFills,
  runDisconnectWithOpenAction,
  runHeldCancellation,
  runLateFillAfterCancel,
  runLostCreateRequest,
  runLostCreateResponse,
  runParityOffNewPlan,
  runParityWithdrawnBeforeStart,
  runReplayedProposal,
  settlementAsset,
  stopCoinbaseExchangeDaemon,
  type CoinbaseExchangeDaemon,
} from './coinbase-exchange-harness.ts';
import { recordOf, removeTemporaryLayouts } from './exchange-lifecycle-harness.ts';

const caseTimeoutMilliseconds = 420_000;

const startedDaemons: CoinbaseExchangeDaemon[] = [];
const onStarted = (daemon: CoinbaseExchangeDaemon) => {
  startedDaemons.push(daemon);
};

const marketCost = fillCost(marketBuyFills);
const restingCost = fillCost(restingFills);
const restingAndLateCost = fillCost([...restingFills, lateFill]);

type Item = Readonly<Record<string, unknown>>;

const listedItems = (listed: Item): readonly Item[] => {
  if (listed.kind !== 'listed' || !Array.isArray(listed.items)) {
    throw new Error(`expected a listed book ${JSON.stringify(listed)}`);
  }
  return listed.items.map((item) => {
    const record = recordOf(item);
    if (record === undefined) throw new Error(`expected a book item ${JSON.stringify(item)}`);
    return record;
  });
};

const humanBook = async (daemon: CoinbaseExchangeDaemon, book: string) =>
  listedItems(await humanInvoke(daemon, `books.${book}.list`, {}));

const sortedTerms = (pairs: readonly (readonly [unknown, unknown])[]) =>
  pairs
    .map(([quantity, price]) => `${String(quantity)}@${String(price)}`)
    .toSorted((left, right) => left.localeCompare(right));

const bookFillTerms = (fills: readonly Item[]) =>
  sortedTerms(fills.map((fill) => [fill.quantity, fill.price]));

const fixtureFillTerms = (fills: readonly { readonly size: string; readonly price: string }[]) =>
  sortedTerms(fills.map((fill) => [fill.size, fill.price]));

const expectOneFixtureOrderFor = async (daemon: CoinbaseExchangeDaemon, actionId: string) => {
  const record = await readFixtureOrders(daemon);
  expect(record.createRequests).toBe(1);
  expect(record.orders.map((order) => order.clientOrderId)).toEqual([actionId]);
  expect(record.orders[0]).toMatchObject({ productId: coinbaseProductId, side: 'BUY' });
};

describe.concurrent('Coinbase recovery, cancellation truth, valuation withdrawal, disconnection, and proposal replay over the built verification entry with the Coinbase fixture, each case in a fresh daemon', () => {
  afterAll(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopCoinbaseExchangeDaemon(daemon)));
    removeTemporaryLayouts();
  }, caseTimeoutMilliseconds);

  it(
    'a create whose response is lost requires reconciliation with exposure reserved, then reconciliation picks its own order out of a search that also returns an earlier order by client order ID and records it once, with one create per action',
    async () => {
      const evidence = await runLostCreateResponse(onStarted);
      const { daemon, actionId, earlierActionId } = evidence;

      expect(evidence.reconciling).toMatchObject({
        state: 'reconciliation_required',
        financialResult: null,
        attempts: [{ kind: 'submission', status: 'open' }],
      });
      expect(evidence.usageWhileReconciling.activeReservations).toBeGreaterThan(0);
      expect(evidence.recorded).toMatchObject({
        state: 'succeeded',
        financialResult: {
          filledQuantity: marketBuy.quantity,
          unfilledQuantity: '0',
          incurredFees: marketCost.fees,
        },
        objectiveMet: true,
        attempts: [{ kind: 'submission', status: 'resolved' }],
      });

      const [orders, fills] = await Promise.all([
        humanBook(daemon, 'orders'),
        humanBook(daemon, 'fills'),
      ]);
      expect(orders.map((order) => order.actionId).toSorted()).toEqual(
        [actionId, earlierActionId].toSorted(),
      );
      expect(bookFillTerms(fills.filter((fill) => fill.actionId === actionId))).toEqual(
        fixtureFillTerms(marketBuyFills),
      );
      expect(bookFillTerms(fills.filter((fill) => fill.actionId === earlierActionId))).toEqual(
        fixtureFillTerms(earlierMarketBuyFills),
      );
      expect(await capabilityControlUsage(daemon, actionId)).toEqual({
        rollingNotional: { notional: marketCost.parityValuedCost, count: 1 },
        rollingOrderCount: { notional: marketCost.parityValuedCost, count: 1 },
        activeReservations: 0,
      });

      const record = await readFixtureOrders(daemon);
      expect(record.createRequests).toBe(2);
      expect(record.orders.map((order) => order.clientOrderId)).toEqual([
        earlierActionId,
        actionId,
      ]);
      expect(
        (await fixtureRequestsTo(daemon, 'create_order')).map((request) => request.fault),
      ).toEqual([null, 'drop_response']);
      const searches = await fixtureRequestsTo(daemon, 'search_orders');
      expect(searches.length).toBeGreaterThan(lostResponseSearchMisses);
      const searchStart = searches.at(-1)?.query.find(([name]) => name === 'start_date')?.[1];
      expect(Date.parse(String(searchStart))).toBeLessThanOrEqual(
        Date.parse(record.orders[0]?.createdAt ?? ''),
      );
    },
    caseTimeoutMilliseconds,
  );

  it(
    'a create whose request never arrives stays requiring reconciliation with exposure reserved after several reconciliation searches, and the fixture shows one create request, zero orders, and no second create',
    async () => {
      const evidence = await runLostCreateRequest(onStarted);
      const { daemon } = evidence;

      expect(evidence.searches).toBeGreaterThanOrEqual(lostRequestSearches);
      expect(evidence.stillReconciling).toMatchObject({
        state: 'reconciliation_required',
        financialResult: null,
        attempts: [{ kind: 'submission', status: 'open' }],
      });
      expect(evidence.usage.activeReservations).toBeGreaterThan(0);

      expect(await readFixtureOrders(daemon)).toEqual({ orders: [], createRequests: 1 });
      expect(
        (await fixtureRequestsTo(daemon, 'create_order')).map((request) => request.fault),
      ).toEqual(['drop_request']);
    },
    caseTimeoutMilliseconds,
  );

  it(
    'a held cancellation stays pending while the order is still executing until a later read confirms it, then the action ends partially succeeded after one cancel request and one create',
    async () => {
      const evidence = await runHeldCancellation(onStarted);
      const { daemon, actionId } = evidence;

      expect(evidence.requested).toMatchObject({ kind: 'requested' });
      expect(evidence.pending).toMatchObject({ request: { state: 'pending' } });
      expect(evidence.whilePending).toMatchObject({ state: 'executing' });
      expect(evidence.ended).toMatchObject({
        state: 'partially_succeeded',
        financialResult: {
          filledQuantity: restingCost.filledQuantity,
          unfilledQuantity: decimalDifference(limitBuy.quantity, restingCost.filledQuantity),
          incurredFees: restingCost.fees,
        },
        objectiveMet: false,
      });
      expect(evidence.confirmed).toMatchObject({ request: { state: 'confirmed' } });

      await expectOneFixtureOrderFor(daemon, actionId);
      const log = await fixtureLog(daemon);
      const cancelAt = log.findIndex((request) => request.endpoint === 'cancel_orders');
      expect(log.filter((request) => request.endpoint === 'cancel_orders')).toHaveLength(1);
      expect(
        log.slice(cancelAt + 1).filter((request) => request.endpoint === 'historical_order').length,
      ).toBeGreaterThanOrEqual(2);
    },
    caseTimeoutMilliseconds,
  );

  it(
    'a fill posted after the cancellation is recorded once and the order ends as a partial terminal result that already includes the late fill the first time any read reports it terminal',
    async () => {
      const evidence = await runLateFillAfterCancel(onStarted);
      const { daemon, actionId } = evidence;

      expect(evidence.requested).toMatchObject({ kind: 'requested' });
      const terminalReads = evidence.observed.filter(
        (action) => action.state === 'partially_succeeded',
      );
      expect(terminalReads.map((action) => action.financialResult)).toEqual(
        terminalReads.map(() => ({
          filledQuantity: restingAndLateCost.filledQuantity,
          unfilledQuantity: decimalDifference(limitBuy.quantity, restingAndLateCost.filledQuantity),
          incurredFees: restingAndLateCost.fees,
        })),
      );
      expect(
        [...new Set(evidence.observed.map((action) => String(action.state)))].filter(
          (state) =>
            !['executing', 'reconciliation_required', 'partially_succeeded'].includes(state),
        ),
      ).toEqual([]);
      expect(evidence.ended).toMatchObject({
        state: 'partially_succeeded',
        financialResult: {
          filledQuantity: restingAndLateCost.filledQuantity,
          unfilledQuantity: decimalDifference(limitBuy.quantity, restingAndLateCost.filledQuantity),
          incurredFees: restingAndLateCost.fees,
        },
        objectiveMet: false,
      });

      const [orders, fills, fees] = await Promise.all([
        humanBook(daemon, 'orders'),
        humanBook(daemon, 'fills'),
        humanBook(daemon, 'fees'),
      ]);
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({
        actionId,
        filledQuantity: restingAndLateCost.filledQuantity,
      });
      expect(bookFillTerms(fills)).toEqual(fixtureFillTerms([...restingFills, lateFill]));
      expect(fees.map((fee) => fee.asset)).toEqual(
        [...restingFills, lateFill].map(() => settlementAsset),
      );
      expect(await capabilityControlUsage(daemon, actionId)).toMatchObject({
        rollingOrderCount: { notional: restingAndLateCost.parityValuedCost, count: 1 },
        activeReservations: 0,
      });

      await expectOneFixtureOrderFor(daemon, actionId);
    },
    caseTimeoutMilliseconds,
  );

  it(
    'turning parity off after acceptance and before execution start keeps the approved action scheduled with VALUATION_WITHDRAWN and no create, and turning parity back on within validity lets it proceed to one create',
    async () => {
      const evidence = await runParityWithdrawnBeforeStart(onStarted);
      const { daemon, actionId } = evidence;

      expect(evidence.awaiting).toMatchObject({ state: 'awaiting_approval' });
      expect(evidence.disabled).toMatchObject({
        kind: 'disabled',
        setting: { asset: settlementAsset, enabled: false },
      });
      expect(evidence.withdrawn).toMatchObject({
        state: 'scheduled',
        terminalCause: null,
        blocker: {
          code: 'VALUATION_WITHDRAWN',
          details: { control: { kind: 'valuation_rule', asset: settlementAsset } },
        },
        attempts: [],
      });
      expect(evidence.stillWithdrawn).toMatchObject({
        state: 'scheduled',
        blocker: { code: 'VALUATION_WITHDRAWN' },
        attempts: [],
      });
      expect(evidence.createsWhileWithdrawn).toBe(0);
      expect(evidence.proceeded).toMatchObject({
        state: 'succeeded',
        blocker: null,
        financialResult: { filledQuantity: marketBuy.quantity },
      });

      await expectOneFixtureOrderFor(daemon, actionId);
    },
    caseTimeoutMilliseconds,
  );

  it(
    'with parity off a new plan whose fee is charged in USDC is blocked with VALUATION_UNAVAILABLE naming the USDC valuation rule, and the fixture receives no create',
    async () => {
      const evidence = await runParityOffNewPlan(onStarted);

      expect(evidence.disabled).toMatchObject({ kind: 'disabled' });
      expect(evidence.blocked).toMatchObject({
        kind: 'blocked',
        blocker: {
          code: 'VALUATION_UNAVAILABLE',
          control: { kind: 'valuation_rule', asset: settlementAsset },
        },
      });
      expect((await readFixtureOrders(evidence.daemon)).createRequests).toBe(0);
    },
    caseTimeoutMilliseconds,
  );

  it(
    'disconnecting with an open action is refused with outstanding_obligations naming the action until the human sends the acknowledgment, then disconnection proceeds and reconciliation reports BINDING_DISCONNECTED without a second create',
    async () => {
      const evidence = await runDisconnectWithOpenAction(onStarted);
      const { daemon, actionId } = evidence;

      expect(evidence.refused).toMatchObject({
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions: [{ actionId, state: 'reconciliation_required' }],
        openActionCount: 1,
      });
      expect(evidence.accepted).toMatchObject({ kind: 'accepted' });
      expect(evidence.connection).toMatchObject({
        kind: 'visible',
        connection: { connectionId: daemon.connectionId, state: 'disconnected' },
      });
      expect(evidence.disconnected).toMatchObject({
        state: 'reconciliation_required',
        blocker: { code: 'BINDING_DISCONNECTED', details: { bindingId: daemon.connectionId } },
      });
      expect(await readFixtureOrders(daemon)).toEqual({ orders: [], createRequests: 1 });
    },
    caseTimeoutMilliseconds,
  );

  it(
    'a proposal replayed with the same idempotency key returns the same action, which executes through one create',
    async () => {
      const evidence = await runReplayedProposal(onStarted);
      const { daemon, actionId } = evidence;

      expect(evidence.first).toMatchObject({ kind: 'accepted' });
      expect(recordOf(evidence.replayed.action)?.id).toBe(actionId);
      expect(evidence.ended).toMatchObject({ state: 'succeeded' });
      expect((await humanBook(daemon, 'orders')).map((order) => order.actionId)).toEqual([
        actionId,
      ]);

      await expectOneFixtureOrderFor(daemon, actionId);
    },
    caseTimeoutMilliseconds,
  );
});
