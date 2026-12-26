import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  readCoinbaseFixtureRecord,
  type CoinbaseFixtureConfigurationInput,
} from '../../tooling/verification-venue/src/coinbase/index.ts';
import { lookUntil } from '../../tooling/verify-stendar/src/wait.ts';
import {
  agentInvoke,
  coinbaseProductId,
  enableLiveControls,
  humanInvoke,
  permittingControls,
  proposeAsAgent,
  readFixtureOrders,
  settlementAsset,
  stopCoinbaseExchangeDaemon,
  takerFeeRate,
  waitForAgentAction,
  type CoinbaseExchangeDaemon,
} from './coinbase-exchange-harness.ts';
import {
  coinbaseFixtureConfiguration,
  enrollFixtureConnection,
  generateCoinbaseKey,
  startFixtureDaemon,
  waitForTrustedTimeAsAgent,
  type FixtureDaemon,
} from './connection-lifecycle-harness.ts';
import {
  agentPrincipalId,
  auditEventTypes,
  authenticateHuman,
  createStandingAuthorization,
  exchangeAgentScopes,
  issueAgentCredential,
  loginHuman,
  recordOf,
  removeTemporaryLayouts,
  temporaryLayout,
  textField,
} from './exchange-lifecycle-harness.ts';
import { childExit, childRunning, type ChildExit } from '@stendar/control/resources/process-signal';

const scenarioTimeoutMilliseconds = 300_000;
const cleanupTimeoutMilliseconds = 60_000;
const heldCreateWaitMilliseconds = 20_000;
const fixturePollMilliseconds = 50;
const killWithinHeldCreateMilliseconds = 5_000;
const controlsWindowMilliseconds = 86_400_000;
const grantValidityMilliseconds = 3_600_000;

const portfolioUuid = '3c9e2f71-5a84-4d06-b1e7-8f2a6c0d9e53';
const accountId = `coinbase:fixture:${portfolioUuid}`;

const marketBuy = { quantity: '0.01', worstPrice: '60500' } as const;
const completeFill = { size: '0.01', price: '60010', commission: '3.6006' } as const;

const heldCreateFixture = () => {
  const key = generateCoinbaseKey();
  const configuration: CoinbaseFixtureConfigurationInput = {
    ...coinbaseFixtureConfiguration({
      keys: [key],
      portfolioUuid,
      permissions: { canView: true, canTrade: true, canTransfer: false },
      balances: [
        [
          { currency: settlementAsset, available: '5000', hold: '0' },
          { currency: 'BTC', available: '0', hold: '0' },
        ],
      ],
      faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'hold' }],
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
    feeRates: { maker: '0.004', taker: takerFeeRate },
    tickers: { [coinbaseProductId]: { bid: '59990', ask: '60010' } },
    orders: [{ fills: [completeFill], finalStatus: 'FILLED' }],
    cancellation: 'confirm',
  };
  return { key, configuration };
};

const marketBuyControls = () => ({ ...permittingControls(), liveOrderTypes: ['market'] });

const coveringGrant = (daemon: CoinbaseExchangeDaemon) =>
  createStandingAuthorization({
    daemon,
    human: daemon.human,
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
        amount: '10000',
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

const planMarketBuy = (daemon: CoinbaseExchangeDaemon) =>
  agentInvoke(daemon, 'exchange.plan', {
    accountId,
    baseAsset: 'BTC',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: marketBuy.quantity,
    orderType: 'market',
    worstPrice: marketBuy.worstPrice,
    timeInForce: 'immediate_or_cancel',
    bindingId: daemon.connectionId,
    executionPosture: 'verification_fixture',
  });

const fixtureRequests = async (daemon: Pick<FixtureDaemon, 'stateDirectory'>) =>
  (await Effect.runPromise(readCoinbaseFixtureRecord(daemon.stateDirectory))).requests;

const searchRequestCount = async (daemon: Pick<FixtureDaemon, 'stateDirectory'>) =>
  (await fixtureRequests(daemon)).filter((request) => request.endpoint === 'search_orders').length;

const createRequestsOf = async (daemon: Pick<FixtureDaemon, 'stateDirectory'>) =>
  (await fixtureRequests(daemon))
    .filter((request) => request.endpoint === 'create_order')
    .map((request) => ({ fault: request.fault, status: request.status }));

const heldCreateReceivedAt = async (
  daemon: Pick<FixtureDaemon, 'stateDirectory'>,
): Promise<number | undefined> => {
  const held = (await fixtureRequests(daemon)).find(
    (request) => request.endpoint === 'create_order' && request.fault === 'hold',
  );
  return held === undefined ? undefined : Date.parse(held.receivedAt);
};

const waitForHeldCreate = async (daemon: FixtureDaemon): Promise<number> => {
  const receivedAt = await lookUntil(
    () => heldCreateReceivedAt(daemon),
    (at) => at !== undefined,
    { within: heldCreateWaitMilliseconds, pause: fixturePollMilliseconds },
  );
  if (receivedAt === undefined) throw new Error('the fixture never recorded the held create');
  return receivedAt;
};

const terminateCapturedPid = (daemon: FixtureDaemon): Promise<ChildExit> => {
  const exited = childExit(daemon.child);
  if (childRunning(daemon.child)) daemon.child.kill('SIGTERM');
  return exited;
};

const readAgentAction = async (daemon: CoinbaseExchangeDaemon, actionId: string) =>
  recordOf((await agentInvoke(daemon, 'action.read', { actionId })).action);

const attemptKinds = (action: Readonly<Record<string, unknown>> | undefined) =>
  (Array.isArray(action?.attempts) ? action.attempts : []).map(
    (attempt) => recordOf(attempt)?.kind,
  );

const humanBook = async (daemon: CoinbaseExchangeDaemon, book: string) => {
  const listed = await humanInvoke(daemon, `books.${book}.list`, {});
  if (listed.kind !== 'listed' || !Array.isArray(listed.items)) {
    throw new Error(`expected a listed book ${JSON.stringify(listed)}`);
  }
  return listed.items.map((item) => recordOf(item) ?? {});
};

const occurrences = (eventTypes: readonly string[], eventType: string): number =>
  eventTypes.filter((candidate) => candidate === eventType).length;

describe('a built verification daemon killed while the Coinbase fixture holds an accepted create response', () => {
  const startedDaemons: FixtureDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map(stopCoinbaseExchangeDaemon));
    removeTemporaryLayouts();
  }, cleanupTimeoutMilliseconds);

  it(
    'after SIGTERM the next built launch classifies the executing market buy for reconciliation, reconciliation finds the order by client order ID and records one fill and one fee, and the fixture shows one create request, one order, and no second submission',
    async () => {
      const layout = temporaryLayout();
      const { key, configuration } = heldCreateFixture();
      const first = await startFixtureDaemon({ layout, coinbaseConfiguration: configuration });
      startedDaemons.push(first);
      const human = await authenticateHuman(first, 'global');
      const agentSecret = await issueAgentCredential({
        daemon: first,
        human,
        scopes: exchangeAgentScopes,
      });
      const { connectionId } = await enrollFixtureConnection(first, { human, key });
      const firstDaemon: CoinbaseExchangeDaemon = {
        ...first,
        human,
        agentSecret,
        agentPrincipalId: await agentPrincipalId({ daemon: first, secret: agentSecret }),
        connectionId,
        key,
        configuration,
      };
      await enableLiveControls(firstDaemon, connectionId, marketBuyControls());
      await coveringGrant(firstDaemon);

      const planned = await planMarketBuy(firstDaemon);
      expect(planned).toMatchObject({
        kind: 'planned',
        preview: {
          instrumentId: coinbaseProductId,
          side: 'buy',
          quantity: marketBuy.quantity,
          orderType: 'market',
          priceBound: marketBuy.worstPrice,
          executionPosture: 'verification_fixture',
          bindingId: connectionId,
        },
      });
      const proposed = await proposeAsAgent(firstDaemon, planned);
      expect(proposed).toMatchObject({
        state: 'scheduled',
        coverage: { kind: 'standing_authorization' },
      });
      const actionId = textField(proposed, 'id');

      const heldAt = await waitForHeldCreate(first);
      const beforeStop = await readAgentAction(firstDaemon, actionId);
      const createsBeforeStop = await createRequestsOf(first);
      const killedAt = Date.now();
      if (
        beforeStop?.state !== 'executing' ||
        createsBeforeStop.length !== 1 ||
        createsBeforeStop[0]?.fault !== 'hold' ||
        killedAt - heldAt >= killWithinHeldCreateMilliseconds
      ) {
        throw new Error(
          `the kill precondition did not hold: the action was ${String(beforeStop?.state)}, the fixture recorded creates ${JSON.stringify(createsBeforeStop)}, and the kill came ${String(killedAt - heldAt)} ms after the held create, not executing with one held create killed within ${String(killWithinHeldCreateMilliseconds)} ms`,
        );
      }

      expect(await terminateCapturedPid(first)).toEqual({ code: 0, signal: null });
      expect(attemptKinds(beforeStop)).toEqual(['submission']);
      const recordAtStop = await readFixtureOrders(first);
      expect(recordAtStop.createRequests).toBe(1);
      expect(
        recordAtStop.orders.map((order) => ({
          clientOrderId: order.clientOrderId,
          size: order.size,
        })),
      ).toEqual([{ clientOrderId: actionId, size: marketBuy.quantity }]);
      expect(await searchRequestCount(first)).toBe(0);

      const second = await startFixtureDaemon({ layout, coinbaseConfiguration: configuration });
      startedDaemons.push(second);
      await waitForTrustedTimeAsAgent(second, agentSecret);
      const secondDaemon: CoinbaseExchangeDaemon = {
        ...second,
        human: await loginHuman(second, human.humanId),
        agentSecret,
        agentPrincipalId: firstDaemon.agentPrincipalId,
        connectionId,
        key,
        configuration,
      };

      const reconciled = await waitForAgentAction(secondDaemon, actionId, ['succeeded']);
      expect(reconciled).toMatchObject({
        state: 'succeeded',
        coverage: { kind: 'standing_authorization' },
        financialResult: {
          filledQuantity: completeFill.size,
          unfilledQuantity: '0',
          incurredFees: completeFill.commission,
        },
        objectiveMet: true,
      });
      expect(attemptKinds(reconciled)).toEqual(['submission']);

      const [orders, fills, fees] = await Promise.all([
        humanBook(secondDaemon, 'orders'),
        humanBook(secondDaemon, 'fills'),
        humanBook(secondDaemon, 'fees'),
      ]);
      expect(orders.map((order) => order.actionId)).toEqual([actionId]);
      expect(fills.map((fill) => ({ quantity: fill.quantity, price: fill.price }))).toEqual([
        { quantity: completeFill.size, price: completeFill.price },
      ]);
      expect(fees.map((fee) => ({ asset: fee.asset, amount: String(fee.amount) }))).toEqual([
        { asset: settlementAsset, amount: completeFill.commission },
      ]);

      const record = await readFixtureOrders(second);
      expect(record.createRequests).toBe(1);
      expect(
        record.orders.map((order) => ({
          productId: order.productId,
          side: order.side,
          size: order.size,
        })),
      ).toEqual([{ productId: coinbaseProductId, side: 'BUY', size: marketBuy.quantity }]);
      expect(await createRequestsOf(second)).toEqual([{ fault: 'hold', status: null }]);
      expect(record.orders.map((order) => order.clientOrderId)).toEqual([actionId]);
      expect(await searchRequestCount(second)).toBeGreaterThan(0);

      const eventTypes = await auditEventTypes({ daemon: secondDaemon, human: secondDaemon.human });
      expect({
        classified: occurrences(eventTypes, 'action.restart.classified'),
        attempts: occurrences(eventTypes, 'action.attempt.recorded'),
        outcomes: occurrences(eventTypes, 'action.outcome.recorded'),
      }).toEqual({ classified: 1, attempts: 1, outcomes: 1 });
      expect(await humanInvoke(secondDaemon, 'audit.verify', {})).toMatchObject({
        kind: 'verified',
      });
    },
    scenarioTimeoutMilliseconds,
  );
});
