import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Effect } from 'effect';
import { capabilityControlCapacityRef } from '@stendar/control/authority/reservations';
import { ACTION_WORKER_IDLE_POLL_MILLISECONDS } from '@stendar/control/coordination/action-worker';
import {
  listActiveReservations,
  type ReservationPersistenceAccess,
} from '@stendar/control/authority/reservations/assembly';
import type { TransactionContext } from '@stendar/control/resources';
import { whileOpen } from '../../control/tests/support/open-limits.ts';
import { columnsOf } from '../../control/tests/support/stored-columns.ts';
import { openSqliteProductDatabase } from '../../apps/local-runtime/src/adapters/sqlite-product-database.ts';
import {
  readCoinbaseFixtureOrders,
  type CoinbaseFixtureConfigurationInput,
  type CoinbaseFixtureOrdersRecord,
} from '../../tooling/verification-venue/src/coinbase/index.ts';
import {
  coinbaseFixtureConfiguration,
  enrollFixtureConnection,
  fixtureRequestsOf,
  generateCoinbaseKey,
  startFixtureDaemon,
  type FixtureDaemon,
  type FixtureFault,
  type FixtureRequest,
  type GeneratedCoinbaseKey,
} from './connection-lifecycle-harness.ts';
import {
  agentPrincipalId,
  authenticateHuman,
  cancelAsAgent,
  decideControlChange,
  decideProposal,
  exchangeAgentScopes,
  holdFor,
  invokeOperation,
  invokeSecret,
  issueAgentCredential,
  numberField,
  outputOf,
  recordOf,
  requestAndAccept,
  stopDaemonWithDetails,
  temporaryLayout,
  textField,
  waitForAction,
  type HumanSession,
} from './exchange-lifecycle-harness.ts';

type OutputRecord = NonNullable<ReturnType<typeof recordOf>>;

export type CoinbaseFixtureOrderOutcome = NonNullable<
  CoinbaseFixtureConfigurationInput['orders']
>[number];

export const coinbaseProductId = 'BTC-USD';
export const settlementAsset = 'USDC';
export const takerFeeRate = '0.006';
const makerFeeRate = '0.004';
const portfolioUuid = '7d3e9b1a-4c2f-4e8d-9a6b-5f1c0e2d3b4a';
const accountId = `coinbase:fixture:${portfolioUuid}`;

const cleanupKillMilliseconds = 30_000;
const controlsWindowMilliseconds = 86_400_000;
const grantValidityMilliseconds = 3_600_000;
const actionWaitMilliseconds = 60_000;

const decimalScale = 12;
const decimalUnit = 10n ** BigInt(decimalScale);

const decimalUnits = (text: string): bigint => {
  const [whole = '0', fraction = ''] = text.split('.');
  if (fraction.length > decimalScale) throw new RangeError(`${text} has too many fraction digits`);
  return BigInt(`${whole}${fraction.padEnd(decimalScale, '0')}`);
};

const decimalText = (units: bigint): string => {
  const whole = units / decimalUnit;
  const fraction = (units % decimalUnit).toString().padStart(decimalScale, '0').replace(/0+$/u, '');
  return fraction.length === 0 ? whole.toString() : `${whole.toString()}.${fraction}`;
};

const decimalSum = (texts: readonly string[]): string =>
  decimalText(texts.reduce((total, text) => total + decimalUnits(text), 0n));

const decimalProduct = (left: string, right: string): string =>
  decimalText((decimalUnits(left) * decimalUnits(right)) / decimalUnit);

export const decimalDifference = (left: string, right: string): string =>
  decimalText(decimalUnits(left) - decimalUnits(right));

export const limitBuy = { quantity: '0.01', limitPrice: '60000' } as const;

export const verificationLimitBuy = {
  ...limitBuy,
  executionPosture: 'verification_fixture',
} as const;

const limitBuyNotional = decimalProduct(limitBuy.quantity, limitBuy.limitPrice);
export const limitBuyFeeBound = decimalProduct(limitBuyNotional, takerFeeRate);
export const limitBuyWorstCase = decimalSum([limitBuyNotional, limitBuyFeeBound]);

export const fillCost = (fills: CoinbaseFixtureOrderOutcome['fills']) => {
  const fees = decimalSum(fills.map((fill) => fill.commission));
  const notional = decimalSum(fills.map((fill) => decimalProduct(fill.size, fill.price)));
  return {
    filledQuantity: decimalSum(fills.map((fill) => fill.size)),
    fees,
    parityValuedCost: decimalSum([notional, fees]),
  };
};

export interface CoinbaseExchangeDaemon extends FixtureDaemon {
  readonly human: HumanSession;
  readonly agentSecret: string;
  readonly agentPrincipalId: string;
  readonly connectionId: string;
  readonly key: GeneratedCoinbaseKey;
  readonly configuration: CoinbaseFixtureConfigurationInput;
}

interface FixtureChoices {
  readonly canTrade: boolean;
  readonly orders: readonly CoinbaseFixtureOrderOutcome[];
  readonly faults?: readonly FixtureFault[];
  readonly cancellation?: CoinbaseFixtureConfigurationInput['cancellation'];
}

const fixtureConfiguration = (input: FixtureChoices) => {
  const key = generateCoinbaseKey();
  const configuration: CoinbaseFixtureConfigurationInput = {
    ...coinbaseFixtureConfiguration({
      keys: [key],
      portfolioUuid,
      permissions: { canView: true, canTrade: input.canTrade, canTransfer: false },
      balances: [
        [
          { currency: settlementAsset, available: '5000', hold: '0' },
          { currency: 'BTC', available: '0', hold: '0' },
        ],
      ],
    }),
    products: [
      {
        productId: coinbaseProductId,
        baseIncrement: '0.00000001',
        baseMinimumSize: '0.00000001',
        quoteIncrement: '0.01',
        priceIncrement: '0.01',
      },
    ],
    feeRates: { maker: makerFeeRate, taker: takerFeeRate },
    tickers: { [coinbaseProductId]: { bid: '59990', ask: '60010' } },
    orders: input.orders.map((outcome) => ({ ...outcome, fills: [...outcome.fills] })),
    cancellation: input.cancellation ?? 'confirm',
    ...(input.faults === undefined ? {} : { faults: [...input.faults] }),
  };
  return { key, configuration };
};

export const startCoinbaseExchangeDaemon = async (
  input: FixtureChoices,
): Promise<CoinbaseExchangeDaemon> => {
  const { key, configuration } = fixtureConfiguration(input);
  const daemon = await startFixtureDaemon({
    layout: temporaryLayout(),
    coinbaseConfiguration: configuration,
  });
  try {
    const human = await authenticateHuman(daemon, 'global');
    const agentSecret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
    const { connectionId } = await enrollFixtureConnection(daemon, { human, key });
    return {
      ...daemon,
      human,
      agentSecret,
      agentPrincipalId: await agentPrincipalId({ daemon, secret: agentSecret }),
      connectionId,
      key,
      configuration,
    };
  } catch (cause) {
    await stopDaemonWithDetails(daemon);
    throw cause;
  }
};

export const stopCoinbaseExchangeDaemon = async (daemon: FixtureDaemon): Promise<void> => {
  const killTimer = setTimeout(() => {
    daemon.child.kill('SIGKILL');
  }, cleanupKillMilliseconds);
  await stopDaemonWithDetails(daemon);
  clearTimeout(killTimer);
};

const requiredOutput = (operationId: string, result: unknown): OutputRecord => {
  const output = outputOf(result);
  if (output === undefined) {
    throw new Error(`${operationId} returned no output ${JSON.stringify(result)}`);
  }
  return output;
};

const collectResponse = (
  daemon: Pick<FixtureDaemon, 'responses'>,
  response: { readonly principal: 'human' | 'agent'; readonly operationId: string },
  result: unknown,
): unknown => {
  daemon.responses.push({ ...response, method: 'invoke', result });
  return result;
};

interface DurableIdentity {
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
}

const newDurableIdentity = (label: string): DurableIdentity => ({
  idempotencyKey: `idem-${label}-${randomUUID()}`,
  callerRequestId: `caller-${label}-${randomUUID()}`,
});

const invokeAsHuman = async (
  daemon: CoinbaseExchangeDaemon,
  operationId: string,
  operationInput: OutputRecord,
  identity?: DurableIdentity,
): Promise<unknown> =>
  collectResponse(
    daemon,
    { principal: 'human', operationId },
    await invokeOperation(
      daemon,
      daemon.human.privateKey,
      daemon.human.session,
      operationId,
      identity === undefined ? operationInput : { ...identity, ...operationInput },
      `${operationId}-${randomUUID()}`,
      identity === undefined
        ? {}
        : { idempotencyKey: identity.idempotencyKey, requestId: identity.callerRequestId },
    ),
  );

const invokeAsAgent = async (
  daemon: CoinbaseExchangeDaemon,
  operationId: string,
  operationInput: OutputRecord,
  identity?: DurableIdentity,
): Promise<unknown> =>
  collectResponse(
    daemon,
    { principal: 'agent', operationId },
    await invokeSecret(
      daemon,
      daemon.agentSecret,
      operationId,
      identity === undefined ? operationInput : { ...identity, ...operationInput },
      identity === undefined
        ? {}
        : { idempotencyKey: identity.idempotencyKey, requestId: identity.callerRequestId },
    ),
  );

export const humanInvoke = async (
  daemon: CoinbaseExchangeDaemon,
  operationId: string,
  operationInput: OutputRecord,
): Promise<OutputRecord> =>
  requiredOutput(operationId, await invokeAsHuman(daemon, operationId, operationInput));

export const agentInvoke = async (
  daemon: CoinbaseExchangeDaemon,
  operationId: string,
  operationInput: OutputRecord,
): Promise<OutputRecord> =>
  requiredOutput(operationId, await invokeAsAgent(daemon, operationId, operationInput));

const acceptControlChange = async (
  daemon: CoinbaseExchangeDaemon,
  proposal: OutputRecord,
): Promise<OutputRecord> => {
  const identity = newDurableIdentity('control-change');
  const created = await invokeAsHuman(
    daemon,
    'authority.control-change.create',
    { proposal },
    identity,
  );
  if (outputOf(created)?.kind !== 'accepted') {
    throw new Error(
      `the ${String(proposal.kind)} change was not created ${JSON.stringify(created)}`,
    );
  }
  const decided = outputOf(
    collectResponse(
      daemon,
      { principal: 'human', operationId: 'authority.decision.accept' },
      await decideControlChange(
        daemon,
        daemon.human,
        created,
        'accepted',
        identity.callerRequestId,
      ),
    ),
  );
  if (decided?.kind !== 'decided' || decided.outcome !== 'accepted') {
    throw new Error(
      `the ${String(proposal.kind)} change was not accepted ${JSON.stringify(decided)}`,
    );
  }
  return decided;
};

export const readCapabilityControls = async (
  daemon: CoinbaseExchangeDaemon,
  bindingId: string,
): Promise<OutputRecord> => {
  const read = await humanInvoke(daemon, 'authority.capability-controls.read', {
    bindingIds: [bindingId],
  });
  const controls = Array.isArray(read.controls) ? read.controls : [];
  const entry = recordOf(controls[0]);
  if (read.kind !== 'controls' || controls.length !== 1 || entry === undefined) {
    throw new Error(`expected the controls of ${bindingId} ${JSON.stringify(read)}`);
  }
  return entry;
};

export const enableLiveControls = async (
  daemon: CoinbaseExchangeDaemon,
  bindingId: string,
  document: OutputRecord,
): Promise<OutputRecord> =>
  acceptControlChange(daemon, {
    kind: 'change_capability_controls',
    bindingId,
    document,
    expectedVersion: numberField(await readCapabilityControls(daemon, bindingId), 'version'),
  });

const planCoinbaseBuy = (
  daemon: CoinbaseExchangeDaemon,
  order: OutputRecord & { readonly executionPosture: string },
): Promise<OutputRecord> =>
  agentInvoke(daemon, 'exchange.plan', {
    accountId,
    baseAsset: 'BTC',
    quoteAsset: 'USD',
    side: 'buy',
    bindingId: daemon.connectionId,
    ...order,
  });

export const planCoinbaseLimitBuy = (
  daemon: CoinbaseExchangeDaemon,
  input: {
    readonly quantity: string;
    readonly limitPrice: string;
    readonly executionPosture: 'live_rail' | 'verification_fixture' | 'paper_mode';
  },
): Promise<OutputRecord> =>
  planCoinbaseBuy(daemon, {
    quantity: input.quantity,
    orderType: 'limit',
    limitPrice: input.limitPrice,
    timeInForce: 'good_til_cancelled',
    executionPosture: input.executionPosture,
  });

const proposeWithIdentity = async (
  daemon: CoinbaseExchangeDaemon,
  planned: OutputRecord,
  identity: DurableIdentity,
): Promise<OutputRecord> =>
  requiredOutput(
    'action.propose',
    await invokeAsAgent(
      daemon,
      'action.propose',
      { planId: textField(planned, 'planId'), planDigest: textField(planned, 'planDigest') },
      identity,
    ),
  );

export const proposeAsAgent = async (
  daemon: CoinbaseExchangeDaemon,
  planned: OutputRecord,
): Promise<OutputRecord> => {
  const accepted = await proposeWithIdentity(daemon, planned, newDurableIdentity('propose'));
  const action = recordOf(accepted.action);
  if (accepted.kind !== 'accepted' || action === undefined) {
    throw new Error(`expected an accepted proposal ${JSON.stringify(accepted)}`);
  }
  return action;
};

export const cancelRemainderAsAgent = async (
  daemon: CoinbaseExchangeDaemon,
  actionId: string,
): Promise<OutputRecord | undefined> =>
  outputOf(
    await cancelAsAgent({
      daemon,
      secret: daemon.agentSecret,
      actionId,
      idempotencyKey: `cancel-${randomUUID()}`,
    }),
  );

export const waitForAgentAction = (
  daemon: CoinbaseExchangeDaemon,
  actionId: string,
  states: readonly string[],
  until?: (action: OutputRecord) => boolean,
): Promise<OutputRecord> =>
  waitForAction({
    daemon,
    secret: daemon.agentSecret,
    actionId,
    states,
    timeoutMilliseconds: actionWaitMilliseconds,
    ...(until === undefined ? {} : { until }),
  });

export const readinessResult = (
  readiness: unknown,
  matches: (control: OutputRecord | undefined) => boolean,
): unknown =>
  (Array.isArray(readiness) ? readiness : [])
    .map((entry) => recordOf(entry))
    .find((entry) => matches(recordOf(entry?.control)))?.result;

export const permittingControls = () => ({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['limit'],
  instruments: { kind: 'list', instrumentIds: [coinbaseProductId] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '1000' },
    rollingNotional: {
      kind: 'value',
      notional: '10000',
      windowMilliseconds: controlsWindowMilliseconds,
    },
    rollingOrderCount: { kind: 'value', count: 10, windowMilliseconds: controlsWindowMilliseconds },
  },
  weakRecovery: 'accepted',
});

export const coveringGrantNotional = '10000';

export const grantCoveringAuthorization = (daemon: CoinbaseExchangeDaemon): Promise<unknown> =>
  acceptControlChange(daemon, {
    kind: 'create_standing_authorization',
    document: {
      subject: { principalKind: 'agent', principalId: daemon.agentPrincipalId },
      workspaceId: 'default',
      effectType: 'exchange',
      accounts: { kind: 'list', values: [accountId] },
      instruments: { kind: 'list', values: [coinbaseProductId] },
      sides: { kind: 'list', values: ['buy'] },
      executionPostures: { kind: 'list', values: ['verification_fixture'] },
      executionBindings: {
        kind: 'list',
        values: [{ bindingId: daemon.connectionId, revision: 1 }],
      },
      perActionNotional: { kind: 'bounded', amount: '1000' },
      rollingNotional: {
        kind: 'bounded',
        amount: coveringGrantNotional,
        windowMilliseconds: controlsWindowMilliseconds,
      },
      rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: controlsWindowMilliseconds },
      expiry: {
        kind: 'at',
        expiresAt: new Date(Date.now() + grantValidityMilliseconds).toISOString(),
      },
      composition: { kind: 'standalone_only' },
      uncertainty: { kind: 'none' },
    },
  });

export const changePolicy = (
  daemon: CoinbaseExchangeDaemon,
  document: OutputRecord,
): Promise<unknown> =>
  requestAndAccept({
    daemon,
    human: daemon.human,
    proposal: { kind: 'change_policy', expectedRevision: 1, document },
  });

export const readFixtureOrders = (
  daemon: Pick<FixtureDaemon, 'stateDirectory'>,
): Promise<CoinbaseFixtureOrdersRecord> =>
  Effect.runPromise(readCoinbaseFixtureOrders(daemon.stateDirectory));

const withReservationsRead = <A>(
  daemon: Pick<FixtureDaemon, 'stateDirectory'>,
  read: (context: TransactionContext, access: ReservationPersistenceAccess) => A,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({
          databasePath: path.join(daemon.stateDirectory, 'product.sqlite'),
          busyTimeoutMs: 5_000,
        });
        if (resource.kind !== 'healthy') throw new Error('the product database is not healthy');
        const access: ReservationPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        return yield* resource.read((context) => Effect.sync(() => read(context, access)));
      }),
    ),
  );

export const capabilityControlUsage = (daemon: CoinbaseExchangeDaemon, actionId: string) =>
  withReservationsRead(daemon, (context, access) => {
    const usedUnder = (control: 'rollingNotional' | 'rollingOrderCount') => {
      const used = columnsOf(
        access.queryRows(
          context,
          "SELECT notional, count FROM stendar_authority_usage WHERE action_id = ? AND capacity_kind = 'capability_control' AND capacity_ref = ?",
          [actionId, capabilityControlCapacityRef(daemon.connectionId, control)],
        ),
      );
      return {
        notional: decimalSum(used.map(({ notional }) => String(notional))),
        count: used.reduce((total, { count }) => total + Number(count), 0),
      };
    };
    return {
      rollingNotional: usedUnder('rollingNotional'),
      rollingOrderCount: usedUnder('rollingOrderCount'),
      activeReservations: whileOpen(listActiveReservations(context, { access, actionId })).length,
    };
  });

const requiredRecord = (value: unknown, name: string): OutputRecord => {
  const record = recordOf(value);
  if (record === undefined) throw new Error(`expected ${name} ${JSON.stringify(value)}`);
  return record;
};

export const marketBuy = { quantity: '0.01', worstPrice: '61000' } as const;

export const planCoinbaseMarketBuy = (
  daemon: CoinbaseExchangeDaemon,
  executionPosture: 'live_rail' | 'verification_fixture' = 'verification_fixture',
): Promise<OutputRecord> =>
  planCoinbaseBuy(daemon, {
    quantity: marketBuy.quantity,
    orderType: 'market',
    worstPrice: marketBuy.worstPrice,
    timeInForce: 'immediate_or_cancel',
    executionPosture,
  });

const permittingMarketControls = () => ({
  ...permittingControls(),
  liveOrderTypes: ['limit', 'market'],
});

export const readAuditRecords = async (
  daemon: CoinbaseExchangeDaemon,
): Promise<readonly OutputRecord[]> => {
  const collected: OutputRecord[] = [];
  let cursor: string | null = null;
  do {
    const page = await humanInvoke(daemon, 'audit.read', {
      limit: 50,
      ...(cursor === null ? {} : { cursor }),
    });
    if (page.accepted !== true || !Array.isArray(page.records)) {
      throw new Error(`expected an audit page ${JSON.stringify(page)}`);
    }
    collected.push(...page.records.map((entry) => requiredRecord(entry, 'an audit record')));
    cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  } while (cursor !== null);
  return collected;
};

export const fixtureLog = async (daemon: FixtureDaemon): Promise<readonly FixtureRequest[]> => {
  const requests = await fixtureRequestsOf(daemon);
  if (requests === 'fixture_never_opened') throw new Error('the Coinbase fixture never opened');
  return requests;
};

export const fixtureRequestsTo = async (
  daemon: FixtureDaemon,
  endpoint: FixtureRequest['endpoint'],
): Promise<readonly FixtureRequest[]> =>
  (await fixtureLog(daemon)).filter((request) => request.endpoint === endpoint);

const pollMilliseconds = 100;
const providerReadsWaitMilliseconds = 150_000;

const waitForFixtureRequests = async (
  daemon: FixtureDaemon,
  expected: { readonly endpoint: FixtureRequest['endpoint']; readonly atLeast: number },
): Promise<number> => {
  const deadline = Date.now() + providerReadsWaitMilliseconds;
  for (;;) {
    const seen = (await fixtureRequestsTo(daemon, expected.endpoint)).length;
    if (seen >= expected.atLeast) return seen;
    if (Date.now() >= deadline) {
      throw new Error(
        `the fixture saw ${String(seen)} of ${String(expected.atLeast)} ${String(expected.endpoint)}`,
      );
    }
    await holdFor(pollMilliseconds);
  }
};

const readAgentAction = async (
  daemon: CoinbaseExchangeDaemon,
  actionId: string,
): Promise<OutputRecord> =>
  requiredRecord((await agentInvoke(daemon, 'action.read', { actionId })).action, 'an action');

interface ObservedAction {
  readonly action: OutputRecord;
  readonly observed: readonly OutputRecord[];
}

const watchAction = async (
  daemon: CoinbaseExchangeDaemon,
  actionId: string,
  reached: (action: OutputRecord) => boolean,
): Promise<ObservedAction> => {
  const deadline = Date.now() + providerReadsWaitMilliseconds;
  const observed: OutputRecord[] = [];
  for (;;) {
    const action = await readAgentAction(daemon, actionId);
    observed.push(action);
    if (reached(action)) return { action, observed };
    if (Date.now() >= deadline) {
      throw new Error(
        `action ${actionId} did not reach the expected state ${JSON.stringify(action)}`,
      );
    }
    await holdFor(pollMilliseconds);
  }
};

const inState =
  (state: string, also: (action: OutputRecord) => boolean = () => true) =>
  (action: OutputRecord): boolean =>
    action.state === state && also(action);

const blockerCodeOf = (action: OutputRecord): unknown => recordOf(action.blocker)?.code;

const filledQuantityOf = (action: OutputRecord): unknown =>
  recordOf(action.financialResult)?.filledQuantity;

const readParitySetting = async (daemon: CoinbaseExchangeDaemon): Promise<OutputRecord> => {
  const read = await humanInvoke(daemon, 'authority.valuation-settings.read', {});
  if (read.kind !== 'setting')
    throw new Error(`expected the parity setting ${JSON.stringify(read)}`);
  return requiredRecord(read.setting, 'the parity setting');
};

const turnParityOff = async (daemon: CoinbaseExchangeDaemon): Promise<OutputRecord> =>
  requiredOutput(
    'authority.valuation-settings.disable-parity',
    await invokeAsHuman(
      daemon,
      'authority.valuation-settings.disable-parity',
      { expectedVersion: numberField(await readParitySetting(daemon), 'version') },
      newDurableIdentity('disable-parity'),
    ),
  );

const turnParityOn = async (daemon: CoinbaseExchangeDaemon): Promise<OutputRecord> =>
  acceptControlChange(daemon, {
    kind: 'change_valuation_settings',
    setting: { asset: settlementAsset, connectorId: 'coinbase-advanced-trade', enabled: true },
    expectedVersion: numberField(await readParitySetting(daemon), 'version'),
  });

const disconnectConnection = async (
  daemon: CoinbaseExchangeDaemon,
  acknowledgeOutstanding?: string,
): Promise<OutputRecord> =>
  requiredOutput(
    'connections.disconnect',
    await invokeAsHuman(
      daemon,
      'connections.disconnect',
      {
        connectionId: daemon.connectionId,
        ...(acknowledgeOutstanding === undefined ? {} : { acknowledgeOutstanding }),
      },
      newDurableIdentity('disconnect'),
    ),
  );

const approveOnce = async (daemon: CoinbaseExchangeDaemon, actionId: string): Promise<void> => {
  await humanInvoke(daemon, 'authority.proposal-assignments.list', {});
  const decided = outputOf(
    collectResponse(
      daemon,
      { principal: 'human', operationId: 'authority.proposal-decision.approve' },
      await decideProposal({
        daemon,
        human: daemon.human,
        actionId,
        outcome: 'approved_once',
        pinPolicyRevision: false,
        approvalValidity: null,
      }),
    ),
  );
  if (decided?.kind !== 'decided' || decided.outcome !== 'approved_once') {
    throw new Error(`the proposal was not approved ${JSON.stringify(decided)}`);
  }
};

const requestCancellation = async (
  daemon: CoinbaseExchangeDaemon,
  input: { readonly actionId: string; readonly identity: DurableIdentity },
): Promise<OutputRecord> =>
  requiredOutput(
    'action.cancel',
    await invokeAsAgent(daemon, 'action.cancel', { actionId: input.actionId }, input.identity),
  );

const waitForCancellation = async (
  daemon: CoinbaseExchangeDaemon,
  input: {
    readonly actionId: string;
    readonly identity: DurableIdentity;
    readonly state: string;
  },
): Promise<OutputRecord> => {
  const deadline = Date.now() + providerReadsWaitMilliseconds;
  for (;;) {
    const replayed = await requestCancellation(daemon, input);
    if (recordOf(replayed.request)?.state === input.state) return replayed;
    if (Date.now() >= deadline) {
      throw new Error(`the cancellation did not reach ${input.state} ${JSON.stringify(replayed)}`);
    }
    await holdFor(pollMilliseconds);
  }
};

export type OnDaemonStarted = (daemon: CoinbaseExchangeDaemon) => void;

const startDaemon = async (
  onStarted: OnDaemonStarted,
  choices: FixtureChoices,
): Promise<CoinbaseExchangeDaemon> => {
  const daemon = await startCoinbaseExchangeDaemon(choices);
  onStarted(daemon);
  return daemon;
};

const startDaemonWithLiveControlsAndGrant = async (
  onStarted: OnDaemonStarted,
  choices: FixtureChoices,
): Promise<CoinbaseExchangeDaemon> => {
  const daemon = await startDaemon(onStarted, choices);
  await enableLiveControls(daemon, daemon.connectionId, permittingMarketControls());
  await grantCoveringAuthorization(daemon);
  return daemon;
};

const proposedMarketBuy = async (daemon: CoinbaseExchangeDaemon): Promise<string> =>
  textField(await proposeAsAgent(daemon, await planCoinbaseMarketBuy(daemon)), 'id');

export const marketBuyFills = [{ size: '0.01', price: '60010', commission: '3.6006' }];
export const earlierMarketBuyFills = [{ size: '0.01', price: '60002', commission: '3.60012' }];

const filledMarketBuy = (
  fills: CoinbaseFixtureOrderOutcome['fills'] = marketBuyFills,
): CoinbaseFixtureOrderOutcome => ({ fills, finalStatus: 'FILLED' });

export const lostResponseSearchMisses = 1;

export const runLostCreateResponse = async (onStarted: OnDaemonStarted) => {
  const daemon = await startDaemonWithLiveControlsAndGrant(onStarted, {
    canTrade: true,
    orders: [filledMarketBuy(earlierMarketBuyFills), filledMarketBuy()],
    faults: [
      { endpoint: 'create_order', occurrence: 2, kind: 'drop_response' },
      {
        endpoint: 'search_orders',
        kind: 'hide_from_search',
        createOccurrence: 2,
        searches: lostResponseSearchMisses,
      },
    ],
  });
  const earlierActionId = await proposedMarketBuy(daemon);
  await watchAction(daemon, earlierActionId, inState('succeeded'));
  const actionId = await proposedMarketBuy(daemon);
  const reconciling = (await watchAction(daemon, actionId, inState('reconciliation_required')))
    .action;
  const usageWhileReconciling = await capabilityControlUsage(daemon, actionId);
  const recorded = (await watchAction(daemon, actionId, inState('succeeded'))).action;
  return { daemon, earlierActionId, actionId, reconciling, usageWhileReconciling, recorded };
};

export const lostRequestSearches = 3;

export const runLostCreateRequest = async (onStarted: OnDaemonStarted) => {
  const daemon = await startDaemonWithLiveControlsAndGrant(onStarted, {
    canTrade: true,
    orders: [filledMarketBuy()],
    faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'drop_request' }],
  });
  const actionId = await proposedMarketBuy(daemon);
  await watchAction(daemon, actionId, inState('reconciliation_required'));
  const searches = await waitForFixtureRequests(daemon, {
    endpoint: 'search_orders',
    atLeast: lostRequestSearches,
  });
  return {
    daemon,
    actionId,
    searches,
    stillReconciling: await readAgentAction(daemon, actionId),
    usage: await capabilityControlUsage(daemon, actionId),
  };
};

export const restingFills = [
  { size: '0.002', price: '60000', commission: '0.48' },
  { size: '0.001', price: '59995', commission: '0.23998' },
];

export const lateFill = { size: '0.001', price: '59990', commission: '0.23996' };

const startRestingLimitBuy = async (
  onStarted: OnDaemonStarted,
  choices: Pick<FixtureChoices, 'cancellation'> & {
    readonly lateFillAfterCancel?: typeof lateFill;
  },
) => {
  const daemon = await startDaemonWithLiveControlsAndGrant(onStarted, {
    canTrade: true,
    orders: [
      {
        fills: restingFills,
        finalStatus: 'OPEN',
        ...(choices.lateFillAfterCancel === undefined
          ? {}
          : { lateFillAfterCancel: choices.lateFillAfterCancel }),
      },
    ],
    ...(choices.cancellation === undefined ? {} : { cancellation: choices.cancellation }),
  });
  const actionId = textField(
    await proposeAsAgent(daemon, await planCoinbaseLimitBuy(daemon, verificationLimitBuy)),
    'id',
  );
  const resting = fillCost(restingFills).filledQuantity;
  await watchAction(
    daemon,
    actionId,
    inState('executing', (action) => filledQuantityOf(action) === resting),
  );
  return { daemon, actionId };
};

export const runHeldCancellation = async (onStarted: OnDaemonStarted) => {
  const { daemon, actionId } = await startRestingLimitBuy(onStarted, { cancellation: 'hold' });
  const identity = newDurableIdentity('cancel');
  const requested = await requestCancellation(daemon, { actionId, identity });
  const pending = await waitForCancellation(daemon, { actionId, identity, state: 'pending' });
  const whilePending = await readAgentAction(daemon, actionId);
  const ended = (await watchAction(daemon, actionId, inState('partially_succeeded'))).action;
  const confirmed = await waitForCancellation(daemon, { actionId, identity, state: 'confirmed' });
  return { daemon, actionId, requested, pending, whilePending, ended, confirmed };
};

export const runLateFillAfterCancel = async (onStarted: OnDaemonStarted) => {
  const { daemon, actionId } = await startRestingLimitBuy(onStarted, {
    lateFillAfterCancel: lateFill,
  });
  const requested = await requestCancellation(daemon, {
    actionId,
    identity: newDurableIdentity('cancel'),
  });
  const { action: ended, observed } = await watchAction(
    daemon,
    actionId,
    inState('partially_succeeded'),
  );
  return { daemon, actionId, requested, ended, observed };
};

const withdrawnHoldWorkerPolls = 20;

export const runParityWithdrawnBeforeStart = async (onStarted: OnDaemonStarted) => {
  const daemon = await startDaemon(onStarted, { canTrade: true, orders: [filledMarketBuy()] });
  await enableLiveControls(daemon, daemon.connectionId, permittingMarketControls());
  const actionId = await proposedMarketBuy(daemon);
  const awaiting = (await watchAction(daemon, actionId, inState('awaiting_approval'))).action;
  const disabled = await turnParityOff(daemon);
  await approveOnce(daemon, actionId);
  const withdrawn = (
    await watchAction(
      daemon,
      actionId,
      inState('scheduled', (action) => blockerCodeOf(action) === 'VALUATION_WITHDRAWN'),
    )
  ).action;
  await holdFor(withdrawnHoldWorkerPolls * ACTION_WORKER_IDLE_POLL_MILLISECONDS);
  const stillWithdrawn = await readAgentAction(daemon, actionId);
  const createsWhileWithdrawn = (await readFixtureOrders(daemon)).createRequests;
  await turnParityOn(daemon);
  const proceeded = (await watchAction(daemon, actionId, inState('succeeded'))).action;
  return {
    daemon,
    actionId,
    awaiting,
    disabled,
    withdrawn,
    stillWithdrawn,
    createsWhileWithdrawn,
    proceeded,
  };
};

export const runParityOffNewPlan = async (onStarted: OnDaemonStarted) => {
  const daemon = await startDaemon(onStarted, { canTrade: true, orders: [filledMarketBuy()] });
  await enableLiveControls(daemon, daemon.connectionId, permittingMarketControls());
  const disabled = await turnParityOff(daemon);
  const blocked = await planCoinbaseMarketBuy(daemon);
  return { daemon, disabled, blocked };
};

export const runDisconnectWithOpenAction = async (onStarted: OnDaemonStarted) => {
  const daemon = await startDaemonWithLiveControlsAndGrant(onStarted, {
    canTrade: true,
    orders: [filledMarketBuy()],
    faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'drop_request' }],
  });
  const actionId = await proposedMarketBuy(daemon);
  await watchAction(daemon, actionId, inState('reconciliation_required'));
  const refused = await disconnectConnection(daemon);
  const accepted = await disconnectConnection(daemon, textField(refused, 'acknowledgment'));
  const connection = await humanInvoke(daemon, 'connections.read', {
    connectionId: daemon.connectionId,
  });
  const disconnected = (
    await watchAction(
      daemon,
      actionId,
      inState(
        'reconciliation_required',
        (action) => blockerCodeOf(action) === 'BINDING_DISCONNECTED',
      ),
    )
  ).action;
  return { daemon, actionId, refused, accepted, connection, disconnected };
};

export const runReplayedProposal = async (onStarted: OnDaemonStarted) => {
  const daemon = await startDaemonWithLiveControlsAndGrant(onStarted, {
    canTrade: true,
    orders: [filledMarketBuy()],
  });
  const planned = await planCoinbaseMarketBuy(daemon);
  const identity = newDurableIdentity('propose');
  const first = await proposeWithIdentity(daemon, planned, identity);
  const replayed = await proposeWithIdentity(daemon, planned, identity);
  const actionId = textField(recordOf(first.action), 'id');
  const ended = (await watchAction(daemon, actionId, inState('succeeded'))).action;
  return { daemon, actionId, first, replayed, ended };
};
