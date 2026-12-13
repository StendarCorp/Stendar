import { CoinbaseFixtureConfigurationSchema } from '@stendar/verification-venue/coinbase';
import { describe, expect, it } from 'vitest';

import { scenarioDeclarationFailures } from '../src/runner.js';
import {
  coinbaseMarketOrderInvariants,
  coinbaseMarketOrderScenario,
  type CoinbaseMarketOrderObservation,
  type MarketTradeObservation,
} from '../src/scenarios/coinbase-market-order.js';
import { productionScenarios } from '../src/scenarios/registry.js';

const trade = (
  side: 'BUY' | 'SELL',
  worstPrice: string,
  overrides: Partial<MarketTradeObservation> = {},
): MarketTradeObservation => ({
  actionId: `act_${side.toLowerCase()}`,
  planKind: 'planned',
  planQuantity: '0.001',
  proposeKind: 'accepted',
  decisionOutcome: 'approved_once',
  finalState: 'succeeded',
  filledQuantity: '0.0010',
  createRequests: 1,
  fixtureOrder: {
    side,
    orderType: 'SOR_LIMIT_IOC',
    size: '0.00100000',
    limitPrice: worstPrice,
  },
  ...overrides,
});

const passing: CoinbaseMarketOrderObservation = {
  initialAuditVerified: true,
  connection: {
    exitCode: 0,
    rail: 'live_rail',
    state: 'active',
    booksAccountId: 'coinbase:live:4f1c8a27-6d3e-4b95-a0c2-7e8d9b1f3a56',
    observationHealth: 'healthy',
  },
  enableLive: {
    exitCode: 0,
    kind: 'capability-controls-changed',
    confirmed: true,
    liveOrderTypes: ['market'],
  },
  buy: trade('BUY', '60610.00'),
  agentPricing: {
    listedAccountId: 'coinbase:live:4f1c8a27-6d3e-4b95-a0c2-7e8d9b1f3a56',
    quote: { bid: '59990', ask: '60010.00' },
    priceBound: '60610',
    priceBoundSetBy: 'stendar',
    priceBoundQuote: '60010',
    priceBoundMargin: '0.01',
    approvalNamesSource: true,
  },
  sell: trade('SELL', '59900'),
  listedActions: [
    { actionId: 'act_buy', state: 'succeeded' },
    { actionId: 'act_sell', state: 'succeeded' },
  ],
  shownActionState: 'succeeded',
  books: {
    orders: 2,
    fills: [
      { quantity: '0.001', price: '59990' },
      { quantity: '0.001', price: '60010.00' },
    ],
    fees: ['0.360060', '0.35994'],
  },
  globalStop: {
    stopAuthorityKind: 'emergency-authority-granted',
    resumeAuthorityKind: 'emergency-authority-granted',
    stopKind: 'stopped',
    proposeKind: 'accepted',
    deniedState: 'denied',
    deniedCode: 'EMERGENCY_STOP',
    createRequests: 0,
    resumeKind: 'resumed',
  },
  humanCancel: {
    stateBeforeCancel: 'awaiting_approval',
    cancelExitCode: 0,
    finalState: 'cancelled',
    createRequests: 0,
  },
  liveDisabled: {
    disableKind: 'narrowed',
    liveExecutionEnabled: false,
    proposeKind: 'accepted',
    deniedState: 'denied',
    deniedCode: 'CAPABILITY_CONTROL_DENIED',
    deniedField: 'liveExecutionEnabled',
    createRequests: 0,
  },
  finalAuditVerified: true,
};

const failedIds = (observation: CoinbaseMarketOrderObservation): string[] =>
  coinbaseMarketOrderInvariants(observation)
    .filter((result) => result.status === 'failed')
    .map((result) => result.id);

describe('coinbase-market-order scenario declaration', () => {
  it('passes the runner declaration rules for a scenario that launches its own daemon against the fake Coinbase exchange', () => {
    expect(scenarioDeclarationFailures([coinbaseMarketOrderScenario])).toEqual([]);
  });

  it('declares a Coinbase fixture that the fixture schema accepts and that cannot transfer', () => {
    const { daemon } = coinbaseMarketOrderScenario;
    if (daemon.kind !== 'production-entry-fake-coinbase')
      throw new Error('expected the production entry against the fake Coinbase exchange');
    const coinbase = CoinbaseFixtureConfigurationSchema.safeParse(daemon.coinbaseConfiguration);
    expect(coinbase.success).toBe(true);
    expect(coinbase.data?.permissions.canTransfer).toBe(false);
  });

  it('declares a product whose price increment is coarser than its quote increment, so a worst price rounded to the quote increment fails the scenario', () => {
    const { daemon } = coinbaseMarketOrderScenario;
    if (daemon.kind !== 'production-entry-fake-coinbase')
      throw new Error('expected the production entry against the fake Coinbase exchange');
    const [product] = CoinbaseFixtureConfigurationSchema.parse(
      daemon.coinbaseConfiguration,
    ).products;
    expect(product).toMatchObject({ quoteIncrement: '0.01', priceIncrement: '1' });
  });

  it('declares invariant IDs that no other scenario declares', () => {
    const others = productionScenarios
      .filter((scenario) => scenario !== coinbaseMarketOrderScenario)
      .flatMap((scenario) => scenario.invariantIds);
    expect(coinbaseMarketOrderScenario.invariantIds.filter((id) => others.includes(id))).toEqual(
      [],
    );
  });
});

describe('coinbase-market-order invariants', () => {
  it('passes every invariant, in declaration order, for an agent market buy and a human market sell that fill, a global stop, a human cancel, and live trading turned off', () => {
    const results = coinbaseMarketOrderInvariants(passing);
    expect(results.map((result) => result.id)).toEqual(coinbaseMarketOrderScenario.invariantIds);
    expect(results.filter((result) => result.status !== 'passed')).toEqual([]);
  });

  it('market-connection-added-and-enabled fails when the connection observes an account other than the fixture portfolio', () => {
    expect(
      failedIds({
        ...passing,
        connection: { ...passing.connection, booksAccountId: 'coinbase:live:other' },
      }),
    ).toEqual(['market-connection-added-and-enabled']);
  });

  it('market-connection-added-and-enabled fails when enable-live leaves limit orders on', () => {
    expect(
      failedIds({
        ...passing,
        enableLive: { ...passing.enableLive, liveOrderTypes: ['limit', 'market'] },
      }),
    ).toEqual(['market-connection-added-and-enabled']);
  });

  it('market-agent-buy-by-quote-notional fails when the order reaches Coinbase without the worst price as its limit price', () => {
    expect(
      failedIds({
        ...passing,
        buy: trade('BUY', '60610', {
          fixtureOrder: {
            side: 'BUY',
            orderType: 'SOR_LIMIT_IOC',
            size: '0.001',
            limitPrice: null,
          },
        }),
      }),
    ).toEqual(['market-agent-buy-by-quote-notional']);
  });

  it('market-agent-buy-by-quote-notional fails when the quote notional sizes a quantity other than the expected base amount', () => {
    expect(
      failedIds({ ...passing, buy: trade('BUY', '60610', { planQuantity: '0.00100001' }) }),
    ).toEqual(['market-agent-buy-by-quote-notional']);
  });

  it('market-agent-buy-by-quote-notional fails when one approval sends two create requests to Coinbase', () => {
    expect(failedIds({ ...passing, buy: trade('BUY', '60610', { createRequests: 2 }) })).toEqual([
      'market-agent-buy-by-quote-notional',
    ]);
  });

  it('market-agent-buy-by-quote-notional fails when the order reaches Coinbase limited at a worst price other than the one Stendar set from the ask', () => {
    expect(failedIds({ ...passing, buy: trade('BUY', '60100') })).toEqual([
      'market-agent-buy-by-quote-notional',
    ]);
  });

  it.each([
    [
      'the connection list gives the agent no account',
      { ...passing.agentPricing, listedAccountId: null },
    ],
    [
      'the quote read gives a bid other than the fixture bid',
      { ...passing.agentPricing, quote: { bid: '59000', ask: '60010' } },
    ],
    [
      'the text result of the plan says the agent gave the worst price',
      {
        ...passing.agentPricing,
        priceBoundSetBy: 'caller',
        priceBoundQuote: null,
        priceBoundMargin: null,
      },
    ],
    [
      'the text result of the plan leaves out who set the worst price',
      { ...passing.agentPricing, priceBoundSetBy: null },
    ],
    [
      'Stendar sets the worst price with a margin other than the 1% default',
      {
        ...passing.agentPricing,
        priceBound: '61210',
        priceBoundMargin: '0.02',
      },
    ],
    [
      'Stendar rounds the worst price to the quote increment instead of the price increment',
      { ...passing.agentPricing, priceBound: '60610.1' },
    ],
    [
      'the approval terms do not say Stendar set the worst price',
      { ...passing.agentPricing, approvalNamesSource: false },
    ],
  ])('market-agent-finds-account-and-worst-price fails when %s', (_case, agentPricing) => {
    expect(failedIds({ ...passing, agentPricing })).toEqual([
      'market-agent-finds-account-and-worst-price',
    ]);
  });

  it('market-human-sell-by-quantity fails when the sell reaches Coinbase as a plain market order', () => {
    expect(
      failedIds({
        ...passing,
        sell: trade('SELL', '59900', {
          fixtureOrder: {
            side: 'SELL',
            orderType: 'MARKET',
            size: '0.001',
            limitPrice: '59900',
          },
        }),
      }),
    ).toEqual(['market-human-sell-by-quantity']);
  });

  it('market-actions-and-books fails when the books hold a fee other than the fixture commission', () => {
    expect(
      failedIds({ ...passing, books: { ...passing.books, fees: ['0.35994', '0.36'] } }),
    ).toEqual(['market-actions-and-books']);
  });

  it('market-global-stop-denies fails when an order reaches Coinbase during the stop', () => {
    expect(
      failedIds({
        ...passing,
        globalStop: { ...passing.globalStop, createRequests: 1 },
      }),
    ).toEqual(['market-global-stop-denies']);
  });

  it('market-global-stop-denies fails when the proposal under the stop waits for approval', () => {
    expect(
      failedIds({
        ...passing,
        globalStop: { ...passing.globalStop, deniedState: 'awaiting_approval', deniedCode: null },
      }),
    ).toEqual(['market-global-stop-denies']);
  });

  it('market-human-cancel fails when the cancelled proposal still sends an order', () => {
    expect(
      failedIds({ ...passing, humanCancel: { ...passing.humanCancel, createRequests: 1 } }),
    ).toEqual(['market-human-cancel']);
  });

  it('market-live-disabled-denies fails when a proposal after disable waits for approval', () => {
    expect(
      failedIds({
        ...passing,
        liveDisabled: {
          ...passing.liveDisabled,
          deniedState: 'awaiting_approval',
          deniedCode: null,
          deniedField: null,
        },
      }),
    ).toEqual(['market-live-disabled-denies']);
  });

  it('market-live-disabled-denies fails when the denial names a control other than live execution', () => {
    expect(
      failedIds({
        ...passing,
        liveDisabled: { ...passing.liveDisabled, deniedField: 'liveOrderTypes' },
      }),
    ).toEqual(['market-live-disabled-denies']);
  });

  it('market-audit-intact fails when the final audit chain does not verify', () => {
    expect(failedIds({ ...passing, finalAuditVerified: false })).toEqual(['market-audit-intact']);
  });
});
