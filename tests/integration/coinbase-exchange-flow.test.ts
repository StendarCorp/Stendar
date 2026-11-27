import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  agentInvoke,
  cancelRemainderAsAgent,
  capabilityControlUsage,
  coinbaseProductId,
  decimalDifference,
  enableLiveControls,
  fillCost,
  humanInvoke,
  limitBuy,
  limitBuyFeeBound,
  limitBuyWorstCase,
  permittingControls,
  planCoinbaseLimitBuy,
  proposeAsAgent,
  readCapabilityControls,
  readFixtureOrders,
  readinessResult,
  settlementAsset,
  startCoinbaseExchangeDaemon,
  stopCoinbaseExchangeDaemon,
  takerFeeRate,
  verificationLimitBuy,
  waitForAgentAction,
  type CoinbaseExchangeDaemon,
} from './coinbase-exchange-harness.ts';
import {
  auditEventTypes,
  decideProposal,
  outputOf,
  recordOf,
  removeTemporaryLayouts,
  textField,
} from './exchange-lifecycle-harness.ts';
import { matching } from '../matchers.js';

const stepTimeoutMilliseconds = 180_000;

const sixFills = [
  { size: '0.001', price: '60000', commission: '0.24' },
  { size: '0.001', price: '60000', commission: '0.24' },
  { size: '0.001', price: '59995', commission: '0.23998' },
  { size: '0.001', price: '59995', commission: '0.23998' },
  { size: '0.001', price: '59990', commission: '0.23996' },
  { size: '0.001', price: '59990', commission: '0.23996' },
];
const sixOfTen = fillCost(sixFills);
const unfilledQuantity = decimalDifference(limitBuy.quantity, sixOfTen.filledQuantity);

const capabilityFields = [
  'liveExecutionEnabled',
  'allowLiveTrading',
  'liveOrderTypes',
  'instruments',
  'limits.perOrderNotional',
  'limits.rollingNotional',
  'limits.rollingOrderCount',
  'weakRecovery',
];

const parityWarning = {
  code: 'stablecoin_parity_assumed',
  turnOffCommand: 'stendar valuation parity off',
};

const lifecycleAuditEventTypes = [
  'action.proposal.accepted',
  'authority.proposal-decision.decided',
  'action.attempt.recorded',
  'action.cancellation.requested',
  'action.outcome.recorded',
];

interface FlowState {
  daemon?: CoinbaseExchangeDaemon;
  actionId?: string;
}

const flow: FlowState = {};

const required = <Value>(value: Value | undefined, name: string): Value => {
  if (value === undefined) throw new Error(`an earlier step did not produce ${name}`);
  return value;
};

const daemonOf = () => required(flow.daemon, 'the daemon');
const actionIdOf = () => required(flow.actionId, 'the action');

const fieldResult = (readiness: unknown, field: string): unknown =>
  readinessResult(readiness, (control) => control?.field === field);

const listedItems = (listed: Readonly<Record<string, unknown>>) => {
  if (listed.kind !== 'listed' || !Array.isArray(listed.items)) {
    throw new Error(`expected a listed book ${JSON.stringify(listed)}`);
  }
  return listed.items.map((item) => recordOf(item) ?? {});
};

const humanBook = async (book: string) =>
  listedItems(await humanInvoke(daemonOf(), `books.${book}.list`, {}));

const agentBook = async (book: string) =>
  listedItems(await agentInvoke(daemonOf(), `books.${book}.list`, {}));

const fillTerms = (fills: readonly Readonly<Record<string, unknown>>[]) =>
  fills
    .map((fill) => `${String(fill.quantity)}@${String(fill.price)}`)
    .toSorted((left, right) => left.localeCompare(right));

const expectedFillTerms = sixFills
  .map((fill) => `${fill.size}@${fill.price}`)
  .toSorted((left, right) => left.localeCompare(right));

describe('an agent and a human complete one Coinbase limit buy from widening to books over the built verification entry with the Coinbase fixture', () => {
  beforeAll(async () => {
    flow.daemon = await startCoinbaseExchangeDaemon({
      canTrade: true,
      orders: [{ fills: sixFills, finalStatus: 'OPEN' }],
    });
  }, stepTimeoutMilliseconds);

  afterAll(async () => {
    if (flow.daemon !== undefined) await stopCoinbaseExchangeDaemon(flow.daemon);
    removeTemporaryLayouts();
  }, stepTimeoutMilliseconds);

  it(
    'before any widening the default controls block the plan with WEAK_RECOVERY_NOT_ACCEPTED and its readiness shows liveExecutionEnabled failing',
    async () => {
      const daemon = daemonOf();
      const blocked = await planCoinbaseLimitBuy(daemon, verificationLimitBuy);

      expect(blocked).toMatchObject({
        kind: 'blocked',
        blocker: {
          code: 'WEAK_RECOVERY_NOT_ACCEPTED',
          control: {
            kind: 'capability_control',
            bindingId: daemon.connectionId,
            field: 'weakRecovery',
          },
        },
      });
      expect(fieldResult(blocked.readiness, 'liveExecutionEnabled')).toBe('fail');
      expect(fieldResult(blocked.readiness, 'weakRecovery')).toBe('fail');
    },
    stepTimeoutMilliseconds,
  );

  it(
    'the human widens the capability controls and accepts weak recovery in one session, storing the document at version 1',
    async () => {
      const daemon = daemonOf();
      await enableLiveControls(daemon, daemon.connectionId, permittingControls());

      expect(await readCapabilityControls(daemon, daemon.connectionId)).toMatchObject({
        bindingId: daemon.connectionId,
        document: permittingControls(),
        version: 1,
      });
    },
    stepTimeoutMilliseconds,
  );

  it(
    'the agent plans a limit buy of 0.01 at 60000 whose preview carries the USDC parity warning, a fee bound of 0.01 x 60000 x 0.006 = 3.6, a worst case of 603.6, and every capability control passing, then proposes it',
    async () => {
      const daemon = daemonOf();
      const planned = await planCoinbaseLimitBuy(daemon, verificationLimitBuy);

      expect(planned).toMatchObject({
        kind: 'planned',
        preview: {
          instrumentId: coinbaseProductId,
          side: 'buy',
          quantity: limitBuy.quantity,
          orderType: 'limit',
          priceBound: limitBuy.limitPrice,
          feeAsset: settlementAsset,
          feeRate: takerFeeRate,
          feeBound: limitBuyFeeBound,
          worstCaseNotional: limitBuyWorstCase,
          executionPosture: 'verification_fixture',
          bindingId: daemon.connectionId,
          warnings: [parityWarning],
        },
      });
      const preview = recordOf(planned.preview);
      for (const field of capabilityFields) {
        expect(fieldResult(preview?.readiness, field)).toBe('pass');
      }
      expect(preview?.readiness).toEqual(
        matching.arrayContaining([
          { control: { kind: 'requested_execution_posture' }, result: 'pass' },
          { control: { kind: 'provider_permission', permission: 'can_trade' }, result: 'pass' },
        ]),
      );

      const action = await proposeAsAgent(daemon, planned);
      expect(action).toMatchObject({ state: 'awaiting_approval' });
      flow.actionId = textField(action, 'id');
    },
    stepTimeoutMilliseconds,
  );

  it(
    'the human approves, the fixture fills six of ten, and the agent cancels the remainder',
    async () => {
      const daemon = daemonOf();
      const actionId = actionIdOf();
      expect(
        outputOf(
          await decideProposal({
            daemon,
            human: daemon.human,
            actionId,
            outcome: 'approved_once',
            pinPolicyRevision: false,
            approvalValidity: null,
          }),
        ),
      ).toMatchObject({ kind: 'decided', outcome: 'approved_once' });

      expect(
        await waitForAgentAction(
          daemon,
          actionId,
          ['executing'],
          (action) => recordOf(action.financialResult)?.filledQuantity === sixOfTen.filledQuantity,
        ),
      ).toMatchObject({ financialResult: { filledQuantity: sixOfTen.filledQuantity } });

      expect(await cancelRemainderAsAgent(daemon, actionId)).toMatchObject({ kind: 'requested' });
    },
    stepTimeoutMilliseconds,
  );

  it(
    'the action ends partially succeeded and the books show one order, six fills, six USDC fees, and one acquisition, with usage equal to the parity-valued cost',
    async () => {
      const daemon = daemonOf();
      const actionId = actionIdOf();
      expect(await waitForAgentAction(daemon, actionId, ['partially_succeeded'])).toMatchObject({
        state: 'partially_succeeded',
        financialResult: {
          filledQuantity: sixOfTen.filledQuantity,
          unfilledQuantity,
          incurredFees: sixOfTen.fees,
        },
        objectiveMet: false,
      });

      const [orders, fills, fees, acquisitions] = await Promise.all([
        humanBook('orders'),
        humanBook('fills'),
        humanBook('fees'),
        humanBook('acquisitions'),
      ]);
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({ actionId, filledQuantity: sixOfTen.filledQuantity });
      expect(fillTerms(fills)).toEqual(expectedFillTerms);
      expect(fees.map((fee) => fee.asset)).toEqual(sixFills.map(() => settlementAsset));
      expect(fees.map((fee) => String(fee.amount)).toSorted()).toEqual(
        sixFills.map((fill) => fill.commission).toSorted(),
      );
      expect(acquisitions.map((acquisition) => acquisition.quantity)).toEqual([
        sixOfTen.filledQuantity,
      ]);

      expect(await capabilityControlUsage(daemon, actionId)).toEqual({
        rollingNotional: { notional: sixOfTen.parityValuedCost, count: 1 },
        rollingOrderCount: { notional: sixOfTen.parityValuedCost, count: 1 },
        activeReservations: 0,
      });
    },
    stepTimeoutMilliseconds,
  );

  it(
    "the agent's reads show only its own action and the books facts linked to it, never the connection's balance observations that the human sees",
    async () => {
      const daemon = daemonOf();
      const actionId = actionIdOf();
      const listed = await agentInvoke(daemon, 'action.list', {});
      expect(
        (Array.isArray(listed.actions) ? listed.actions : []).map((action) => recordOf(action)?.id),
      ).toEqual([actionId]);
      for (const book of ['orders', 'fills', 'fees', 'acquisitions']) {
        const items = await agentBook(book);
        expect(items.length).toBeGreaterThan(0);
        expect(items.every((item) => item.actionId === actionId)).toBe(true);
      }
      expect((await humanBook('observations')).length).toBeGreaterThan(0);
      expect(await agentBook('observations')).toEqual([]);
    },
    stepTimeoutMilliseconds,
  );

  it(
    'audit verification passes and the fixture recorded exactly one create for the one executed action',
    async () => {
      const daemon = daemonOf();
      expect(await auditEventTypes({ daemon, human: daemon.human })).toEqual(
        matching.arrayContaining(lifecycleAuditEventTypes),
      );
      expect(await humanInvoke(daemon, 'audit.verify', {})).toMatchObject({ kind: 'verified' });

      const record = await readFixtureOrders(daemon);
      expect(record.createRequests).toBe(1);
      expect(
        record.orders.map((order) => ({
          productId: order.productId,
          side: order.side,
          size: order.size,
        })),
      ).toEqual([{ productId: coinbaseProductId, side: 'BUY', size: limitBuy.quantity }]);
    },
    stepTimeoutMilliseconds,
  );
});
