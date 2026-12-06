import { CoinbaseFixtureConfigurationSchema } from '@stendar/verification-venue/coinbase';
import { describe, expect, it } from 'vitest';

import { requiredEndStates } from '../src/required-end-states.js';
import { scenarioDeclarationFailures } from '../src/runner.js';
import {
  coinbaseMarketOrderInvariants,
  coinbaseMarketOrderScenario,
  type CoinbaseMarketOrderObservation,
  type MarketTradeObservation,
} from '../src/scenarios/coinbase-market-order.js';
import { productionScenarios } from '../src/scenarios/registry.js';

const invariantIds = [
  'market-connection-added-and-enabled',
  'market-buy-by-quote-notional',
  'market-sell-by-quantity',
  'market-actions-and-books',
  'market-global-stop-denies',
  'market-human-cancel',
  'market-audit-intact',
];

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
  fixtureOrder: {
    side,
    orderType: 'SOR_LIMIT_IOC',
    baseSize: '0.00100000',
    limitPrice: worstPrice,
  },
  ...overrides,
});

const passing: CoinbaseMarketOrderObservation = {
  initialAuditVerified: true,
  connection: { exitCode: 0, rail: 'verification_fixture', state: 'active', observed: true },
  enableLive: {
    exitCode: 0,
    kind: 'capability-controls-changed',
    confirmed: true,
    liveOrderTypes: ['market'],
  },
  buy: trade('BUY', '60100.00'),
  sell: trade('SELL', '59900'),
  listedActions: [
    { actionId: 'act_buy', state: 'succeeded' },
    { actionId: 'act_sell', state: 'succeeded' },
  ],
  shownActionState: 'succeeded',
  books: {
    orders: 2,
    fills: ['0.001@59990', '0.001@60010.00'],
    fees: ['0.35994', '0.360060'],
  },
  globalStop: {
    stopAuthorityKind: 'emergency-authority-granted',
    resumeAuthorityKind: 'emergency-authority-granted',
    stopKind: 'stopped',
    proposeKind: 'accepted',
    deniedState: 'denied',
    deniedCode: 'EMERGENCY_STOP',
    createRequestsWhileStopped: 0,
    resumeKind: 'resumed',
  },
  humanCancel: {
    stateBeforeCancel: 'awaiting_approval',
    cancelExitCode: 0,
    finalState: 'cancelled',
    createRequests: 0,
  },
  finalAuditVerified: true,
};

const failedIds = (observation: CoinbaseMarketOrderObservation): string[] =>
  coinbaseMarketOrderInvariants(observation)
    .filter((result) => result.status === 'failed')
    .map((result) => result.id);

describe('coinbase-market-order scenario declaration', () => {
  it('runs on the verification entry with a Coinbase fixture the fixture schema accepts, before the Coinbase exchange lifecycle, and is required on the workspace build', () => {
    expect(scenarioDeclarationFailures([coinbaseMarketOrderScenario])).toEqual([]);
    const names = productionScenarios.map((scenario) => scenario.name);
    expect(names.indexOf('coinbase-market-order')).toBe(
      names.indexOf('coinbase-exchange-lifecycle') - 1,
    );
    expect(requiredEndStates).toContainEqual({
      name: 'coinbase-market-order',
      builds: ['workspace'],
      platforms: ['linux'],
    });
    const { daemon } = coinbaseMarketOrderScenario;
    if (daemon.kind !== 'verification-entry') throw new Error('expected the verification entry');
    const coinbase = CoinbaseFixtureConfigurationSchema.safeParse(daemon.coinbaseConfiguration);
    expect(coinbase.success).toBe(true);
    expect(coinbase.data?.permissions.canTransfer).toBe(false);
  });

  it('declares the invariant IDs that the invariant function reports, none shared with another scenario', () => {
    expect(coinbaseMarketOrderScenario.invariantIds).toEqual(invariantIds);
    const others = productionScenarios
      .filter((scenario) => scenario !== coinbaseMarketOrderScenario)
      .flatMap((scenario) => scenario.invariantIds);
    expect(invariantIds.filter((id) => others.includes(id))).toEqual([]);
  });
});

describe('coinbase-market-order invariants', () => {
  it('passes every invariant, in declaration order, for a market buy and sell that fill, a global stop, and a human cancel', () => {
    const results = coinbaseMarketOrderInvariants(passing);
    expect(results.map((result) => result.id)).toEqual(invariantIds);
    expect(results.filter((result) => result.status !== 'passed')).toEqual([]);
  });

  it('market-connection-added-and-enabled fails when enable-live leaves limit orders on', () => {
    expect(
      failedIds({
        ...passing,
        enableLive: { ...passing.enableLive, liveOrderTypes: ['limit', 'market'] },
      }),
    ).toEqual(['market-connection-added-and-enabled']);
  });

  it('market-buy-by-quote-notional fails when the order reaches Coinbase without the worst price as its limit price', () => {
    expect(
      failedIds({
        ...passing,
        buy: trade('BUY', '60100', {
          fixtureOrder: {
            side: 'BUY',
            orderType: 'SOR_LIMIT_IOC',
            baseSize: '0.001',
            limitPrice: null,
          },
        }),
      }),
    ).toEqual(['market-buy-by-quote-notional']);
  });

  it('market-buy-by-quote-notional fails when the quote notional sizes a quantity other than the expected base amount', () => {
    expect(
      failedIds({ ...passing, buy: trade('BUY', '60100', { planQuantity: '0.00100001' }) }),
    ).toEqual(['market-buy-by-quote-notional']);
  });

  it('market-sell-by-quantity fails when the sell reaches Coinbase as a plain market order', () => {
    expect(
      failedIds({
        ...passing,
        sell: trade('SELL', '59900', {
          fixtureOrder: {
            side: 'SELL',
            orderType: 'MARKET',
            baseSize: '0.001',
            limitPrice: '59900',
          },
        }),
      }),
    ).toEqual(['market-sell-by-quantity']);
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
        globalStop: { ...passing.globalStop, createRequestsWhileStopped: 1 },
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

  it('market-audit-intact fails when the final audit chain does not verify', () => {
    expect(failedIds({ ...passing, finalAuditVerified: false })).toEqual(['market-audit-intact']);
  });
});
