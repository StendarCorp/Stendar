import { afterAll, describe, expect, it } from 'vitest';
import {
  changePolicy,
  coveringGrantNotional,
  decimalDifference,
  enableLiveControls,
  fillCost,
  grantCoveringAuthorization,
  limitBuy,
  limitBuyWorstCase,
  permittingControls,
  planCoinbaseLimitBuy,
  planCoinbaseMarketBuy,
  proposeAsAgent,
  readFixtureOrders,
  readinessResult,
  startCoinbaseExchangeDaemon,
  stopCoinbaseExchangeDaemon,
  verificationLimitBuy,
  waitForAgentAction,
  type CoinbaseExchangeDaemon,
  type CoinbaseFixtureOrderOutcome,
} from './coinbase-exchange-harness.ts';
import {
  listAgentGrants,
  listAssignedProposals,
  recordOf,
  removeTemporaryLayouts,
  textField,
} from './exchange-lifecycle-harness.ts';

const stepTimeoutMilliseconds = 180_000;

const fullFill: CoinbaseFixtureOrderOutcome = {
  fills: [{ size: '0.01', price: '60000', commission: '2.4' }],
  finalStatus: 'FILLED',
};
const fullFillCost = fillCost(fullFill.fills);
const perOrderNotionalBelowWorstCase = decimalDifference(limitBuyWorstCase, '0.01');

type Controls = ReturnType<typeof permittingControls>;

interface Removal {
  readonly controls: (controls: Controls) => Readonly<Record<string, unknown>>;
  readonly canTrade: boolean;
  readonly standingAuthorization: boolean;
  readonly denyingPolicy: boolean;
}

const satisfied: Removal = {
  controls: (controls) => controls,
  canTrade: true,
  standingAuthorization: true,
  denyingPolicy: false,
};

const removals = {
  allControlsSatisfied: satisfied,
  requestedExecutionPosture: satisfied,
  liveExecutionEnabled: {
    ...satisfied,
    controls: (controls) => ({ ...controls, liveExecutionEnabled: false }),
  },
  allowLiveTrading: {
    ...satisfied,
    controls: (controls) => ({ ...controls, allowLiveTrading: false }),
  },
  liveOrderTypes: {
    ...satisfied,
    controls: (controls) => ({ ...controls, liveOrderTypes: ['market'] }),
  },
  instruments: {
    ...satisfied,
    controls: (controls) => ({
      ...controls,
      instruments: { kind: 'list', instrumentIds: ['ETH-USD'] },
    }),
  },
  'limits.perOrderNotional': {
    ...satisfied,
    controls: (controls) => ({
      ...controls,
      limits: {
        ...controls.limits,
        perOrderNotional: { kind: 'value', notional: perOrderNotionalBelowWorstCase },
      },
    }),
  },
  weakRecovery: {
    ...satisfied,
    controls: (controls) => ({ ...controls, weakRecovery: 'refused' }),
  },
  canTrade: { ...satisfied, canTrade: false },
  standingAuthorization: { ...satisfied, standingAuthorization: false },
  policy: { ...satisfied, denyingPolicy: true },
} satisfies Record<string, Removal>;

type RemovalName = keyof typeof removals;

const satisfiedExcept = async (name: RemovalName): Promise<CoinbaseExchangeDaemon> => {
  const removal: Removal = removals[name];
  const daemon = await startCoinbaseExchangeDaemon({
    canTrade: removal.canTrade,
    orders: [fullFill],
  });
  try {
    await enableLiveControls(daemon, daemon.connectionId, removal.controls(permittingControls()));
    if (removal.standingAuthorization) await grantCoveringAuthorization(daemon);
    if (removal.denyingPolicy) await changePolicy(daemon, { defaultDecision: 'deny', rules: [] });
    return daemon;
  } catch (cause) {
    await stopCoinbaseExchangeDaemon(daemon);
    throw cause;
  }
};

const inFreshDaemon = async (
  name: RemovalName,
  run: (daemon: CoinbaseExchangeDaemon) => Promise<void>,
): Promise<void> => {
  const daemon = await satisfiedExcept(name);
  try {
    await run(daemon);
  } finally {
    await stopCoinbaseExchangeDaemon(daemon);
  }
};

const plannedFor = async (daemon: CoinbaseExchangeDaemon) => {
  const planned = await planCoinbaseLimitBuy(daemon, verificationLimitBuy);
  if (planned.kind !== 'planned') throw new Error(`expected a plan ${JSON.stringify(planned)}`);
  expect(recordOf(planned.preview)?.worstCaseNotional).toBe(limitBuyWorstCase);
  return planned;
};

const expectNoCreate = async (daemon: CoinbaseExchangeDaemon) => {
  const record = await readFixtureOrders(daemon);
  expect(record.createRequests).toBe(0);
  expect(record.orders).toEqual([]);
};

const planStageRows = [
  {
    removal: 'requestedExecutionPosture',
    plan: (daemon: CoinbaseExchangeDaemon) => planCoinbaseMarketBuy(daemon, 'live_rail'),
    code: 'PLAN_INPUT_INVALID',
    control: () => ({ kind: 'requested_execution_posture' }),
  },
  {
    removal: 'weakRecovery',
    plan: (daemon: CoinbaseExchangeDaemon) => planCoinbaseLimitBuy(daemon, verificationLimitBuy),
    code: 'WEAK_RECOVERY_NOT_ACCEPTED',
    control: (bindingId: string) => ({
      kind: 'capability_control',
      bindingId,
      field: 'weakRecovery',
    }),
  },
  {
    removal: 'canTrade',
    plan: (daemon: CoinbaseExchangeDaemon) => planCoinbaseLimitBuy(daemon, verificationLimitBuy),
    code: 'PROVIDER_PERMISSION_MISSING',
    control: () => ({ kind: 'provider_permission', permission: 'can_trade' }),
  },
] as const;

const capabilityDenialRows = [
  'liveExecutionEnabled',
  'allowLiveTrading',
  'liveOrderTypes',
  'instruments',
  'limits.perOrderNotional',
] as const;

describe.concurrent('the release QA live-control conjunction, each control removed alone in a fresh built verification daemon with every other control satisfied', () => {
  afterAll(() => {
    removeTemporaryLayouts();
  });

  it(
    'with every control satisfied, a standing authorization that covers the plan executes the agent proposal without an interrupt, fills it through one fixture create, and charges the parity-valued cost to the grant',
    async () => {
      await inFreshDaemon('allControlsSatisfied', async (daemon) => {
        const action = await proposeAsAgent(daemon, await plannedFor(daemon));
        expect(action).toMatchObject({
          state: 'scheduled',
          coverage: { kind: 'standing_authorization' },
        });
        const actionId = textField(action, 'id');

        expect(await waitForAgentAction(daemon, actionId, ['succeeded'])).toMatchObject({
          state: 'succeeded',
          coverage: { kind: 'standing_authorization' },
          financialResult: {
            filledQuantity: fullFillCost.filledQuantity,
            unfilledQuantity: '0',
            incurredFees: fullFillCost.fees,
          },
          objectiveMet: true,
        });
        expect(await listAssignedProposals({ daemon, human: daemon.human })).toEqual([]);
        expect(
          (await listAgentGrants({ daemon, secret: daemon.agentSecret })).map(
            (grant) => recordOf(recordOf(grant.remaining)?.notional)?.amount,
          ),
        ).toEqual([decimalDifference(coveringGrantNotional, fullFillCost.parityValuedCost)]);
        const record = await readFixtureOrders(daemon);
        expect(record.createRequests).toBe(1);
        expect(record.orders.map((order) => order.size)).toEqual([limitBuy.quantity]);
      });
    },
    stepTimeoutMilliseconds,
  );

  it.each(planStageRows)(
    'without $removal the plan returns $code naming that control, and the fixture receives no create',
    async ({ removal, plan, code, control }) => {
      await inFreshDaemon(removal, async (daemon) => {
        const blocked = await plan(daemon);
        expect(blocked).toMatchObject({
          kind: 'blocked',
          blocker: { code, control: control(daemon.connectionId) },
        });
        await expectNoCreate(daemon);
      });
    },
    stepTimeoutMilliseconds,
  );

  it.each(capabilityDenialRows)(
    'without %s the plan reports that control failing and the proposal is denied with policy_denied and a blocker naming it, and the fixture receives no create',
    async (field) => {
      await inFreshDaemon(field, async (daemon) => {
        const planned = await plannedFor(daemon);
        expect(
          readinessResult(
            recordOf(planned.preview)?.readiness,
            (control) => control?.field === field,
          ),
        ).toBe('fail');
        const reference = { kind: 'capability_control', bindingId: daemon.connectionId, field };

        expect(await proposeAsAgent(daemon, planned)).toMatchObject({
          state: 'denied',
          terminalCause: 'policy_denied',
          blocker: { code: 'CAPABILITY_CONTROL_DENIED', details: { control: reference } },
        });
        await expectNoCreate(daemon);
      });
    },
    stepTimeoutMilliseconds,
  );

  it(
    'without a standing authorization or an approval the covered proposal awaits approval under human approval, the plan naming standing_authorization in its readiness, and the fixture receives no create',
    async () => {
      await inFreshDaemon('standingAuthorization', async (daemon) => {
        const planned = await plannedFor(daemon);
        expect(
          readinessResult(
            planned.readiness,
            (control) => control?.kind === 'standing_authorization',
          ),
        ).toBe('informative');
        expect(planned.policyExpectation).toMatchObject({ decision: 'approval_required' });

        const action = await proposeAsAgent(daemon, planned);
        expect(action).toMatchObject({
          state: 'awaiting_approval',
          coverage: { kind: 'human_approval' },
        });
        expect(
          (await listAssignedProposals({ daemon, human: daemon.human })).map(
            (proposal) => proposal.actionId,
          ),
        ).toEqual([textField(action, 'id')]);
        await expectNoCreate(daemon);
      });
    },
    stepTimeoutMilliseconds,
  );

  it(
    'with a policy that denies, the proposal is denied with policy_denied and a blocker naming default_decision, and the fixture receives no create',
    async () => {
      await inFreshDaemon('policy', async (daemon) => {
        const planned = await plannedFor(daemon);
        expect(planned.policyExpectation).toMatchObject({
          decision: 'deny',
          control: 'default_decision',
        });

        expect(await proposeAsAgent(daemon, planned)).toMatchObject({
          state: 'denied',
          terminalCause: 'policy_denied',
          blocker: { code: 'POLICY_DENIED', details: { control: 'default_decision' } },
        });
        await expectNoCreate(daemon);
      });
    },
    stepTimeoutMilliseconds,
  );
});
