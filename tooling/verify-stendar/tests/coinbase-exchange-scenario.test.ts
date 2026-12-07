import { VerificationVenueConfigurationSchema } from '@stendar/verification-venue';
import { CoinbaseFixtureConfigurationSchema } from '@stendar/verification-venue/coinbase';
import { describe, expect, it } from 'vitest';

import { baseVenueConfiguration } from '../src/financial-support.js';
import { requiredEndStates } from '../src/required-end-states.js';
import { scenarioDeclarationFailures } from '../src/runner.js';
import {
  coinbaseExchangeLifecycleInvariants,
  coinbaseExchangeLifecycleScenario,
  type CoinbaseExchangeLifecycleObservation,
} from '../src/scenarios/coinbase-exchange-lifecycle.js';
import { productionScenarios } from '../src/scenarios/registry.js';

const ticketInvariantIds = [
  'coinbase-controls-default-blocked',
  'coinbase-requested-posture-bound',
  'coinbase-controls-widened-in-one-session',
  'coinbase-narrowing-denies',
  'coinbase-parity-warned',
  'coinbase-partial-fill-books',
  'coinbase-lost-response-reconciled-once',
  'coinbase-restart-reconciled-once',
  'coinbase-lost-request-not-resubmitted',
  'coinbase-parity-off-unavailable',
  'paper-unavailable-not-substituted',
  'coinbase-audit-intact',
];

const plan = (
  overrides: Partial<CoinbaseExchangeLifecycleObservation['defaultBlocked']>,
): CoinbaseExchangeLifecycleObservation['defaultBlocked'] => ({
  kind: 'planned',
  code: null,
  controlKind: null,
  readiness: [],
  warnings: [],
  feeAsset: null,
  decision: null,
  ruleName: null,
  ...overrides,
});

const reconciled = {
  responsesDropped: 1,
  finalState: 'succeeded',
  searches: 1,
  ordersCreated: 1,
  createRequests: 1,
  booksOrdersRecorded: 1,
  booksFillsRecorded: 1,
};

const passing: CoinbaseExchangeLifecycleObservation = {
  initialAuditVerified: true,
  defaultBlocked: plan({
    kind: 'blocked',
    code: 'WEAK_RECOVERY_NOT_ACCEPTED',
    readiness: [
      { field: 'liveExecutionEnabled', result: 'fail' },
      { field: 'weakRecovery', result: 'fail' },
    ],
  }),
  postureBound: plan({
    kind: 'blocked',
    code: 'PLAN_INPUT_INVALID',
    controlKind: 'requested_execution_posture',
  }),
  widened: {
    exitCode: 0,
    kind: 'capability-controls-changed',
    confirmed: true,
    disclosed: true,
    liveExecutionEnabled: true,
    liveOrderTypes: ['limit', 'market'],
    weakRecovery: 'accepted',
  },
  narrowing: {
    narrowedKind: 'narrowed',
    deniedState: 'denied',
    deniedCode: 'CAPABILITY_CONTROL_DENIED',
    deniedField: 'liveOrderTypes',
    restoredDecisionKind: 'decided',
    restoredPlan: plan({
      readiness: [{ field: 'liveOrderTypes', result: 'pass' }],
      warnings: [
        { code: 'stablecoin_parity_assumed', turnOffCommand: 'stendar valuation parity off' },
      ],
      feeAsset: 'USDC',
      decision: 'approval_required',
    }),
  },
  partialFill: {
    decisionKind: 'decided',
    decisionOutcome: 'approved_once',
    cancellationKind: 'requested',
    finalState: 'partially_succeeded',
    filledQuantity: '0.006',
    books: {
      orders: 1,
      fills: ['0.00400000@59990.00', '0.00200000@59980.00'],
      fees: [
        { amount: '1.43976', asset: 'USDC' },
        { amount: '0.71976', asset: 'USDC' },
      ],
      acquisitions: ['0.006'],
      postures: ['verification_fixture', 'verification_fixture'],
    },
    withinBudget: plan({ decision: 'approval_required' }),
    overBudget: plan({ decision: 'deny', ruleName: 'coinbase-budget' }),
  },
  lostResponse: reconciled,
  restart: {
    ...reconciled,
    stateBeforeRestart: 'reconciliation_required',
    searchesBeforeRestart: 1,
    searchesAfterRestart: 1,
  },
  lostRequest: {
    stateAfterSearches: 'reconciliation_required',
    searches: 2,
    ordersCreated: 0,
    createRequests: 1,
  },
  parityOff: {
    exitCode: 0,
    kind: 'disabled',
    plan: plan({ kind: 'blocked', code: 'VALUATION_UNAVAILABLE' }),
  },
  paper: {
    plan: plan({ kind: 'blocked', code: 'PAPER_UNAVAILABLE' }),
    namesReason: true,
    mentionsSimulation: false,
    fixtureRequests: 0,
  },
  finalAuditVerified: true,
};

const failedIds = (observation: CoinbaseExchangeLifecycleObservation): string[] =>
  coinbaseExchangeLifecycleInvariants(observation)
    .filter((result) => result.status === 'failed')
    .map((result) => result.id);

describe('coinbase-exchange-lifecycle scenario declaration', () => {
  it('is registered last, required on the workspace and installed builds, and passes the runner declaration rules', () => {
    expect(scenarioDeclarationFailures([coinbaseExchangeLifecycleScenario])).toEqual([]);
    expect(productionScenarios.at(-1)).toBe(coinbaseExchangeLifecycleScenario);
    expect(requiredEndStates).toContainEqual({
      name: 'coinbase-exchange-lifecycle',
      builds: ['workspace', 'installed'],
      platforms: ['linux'],
    });
    expect(coinbaseExchangeLifecycleScenario.applicability.build).toBe('any');
  });

  it('starts the verification entry on the base venue with a Coinbase fixture that the fixture schema accepts', () => {
    const { daemon } = coinbaseExchangeLifecycleScenario;
    expect(daemon.kind).toBe('verification-entry');
    if (daemon.kind !== 'verification-entry') throw new Error('expected the verification entry');
    expect(daemon).not.toHaveProperty('coinbaseExchange');
    expect(daemon.venueConfiguration).toEqual(baseVenueConfiguration());
    expect(VerificationVenueConfigurationSchema.safeParse(daemon.venueConfiguration).success).toBe(
      true,
    );
    const coinbase = CoinbaseFixtureConfigurationSchema.safeParse(daemon.coinbaseConfiguration);
    expect(coinbase.success).toBe(true);
    expect(coinbase.data?.keys).toHaveLength(1);
    expect(coinbase.data?.permissions).toEqual({
      canView: true,
      canTrade: true,
      canTransfer: false,
    });
  });

  it('declares the ticket invariant IDs, with the amended restart step after the lost response and no human-reference step', () => {
    expect(coinbaseExchangeLifecycleScenario.invariantIds).toEqual(ticketInvariantIds);
  });

  it('shares no invariant ID with another registered scenario, as the CI diagnostics catalog requires', () => {
    const others = productionScenarios
      .filter((scenario) => scenario !== coinbaseExchangeLifecycleScenario)
      .flatMap((scenario) => scenario.invariantIds);
    expect(
      coinbaseExchangeLifecycleScenario.invariantIds.filter((id) => others.includes(id)),
    ).toEqual([]);
  });
});

describe('coinbase-exchange-lifecycle invariants', () => {
  it('passes every invariant, in declaration order, for the worked lifecycle', () => {
    const results = coinbaseExchangeLifecycleInvariants(passing);
    expect(results.map((result) => result.id)).toEqual(ticketInvariantIds);
    expect(results.filter((result) => result.status !== 'passed')).toEqual([]);
  });

  it('coinbase-controls-default-blocked fails when liveExecutionEnabled passes in readiness', () => {
    expect(
      failedIds({
        ...passing,
        defaultBlocked: { ...passing.defaultBlocked, readiness: [] },
      }),
    ).toEqual(['coinbase-controls-default-blocked']);
  });

  it('coinbase-requested-posture-bound fails when the refusal names another control', () => {
    expect(
      failedIds({
        ...passing,
        postureBound: { ...passing.postureBound, controlKind: 'execution_posture' },
      }),
    ).toEqual(['coinbase-requested-posture-bound']);
  });

  it('coinbase-controls-widened-in-one-session fails when the confirmation prompt never appeared', () => {
    expect(failedIds({ ...passing, widened: { ...passing.widened, confirmed: false } })).toEqual([
      'coinbase-controls-widened-in-one-session',
    ]);
    expect(failedIds({ ...passing, widened: { ...passing.widened, disclosed: false } })).toEqual([
      'coinbase-controls-widened-in-one-session',
    ]);
  });

  it('coinbase-narrowing-denies fails when the denial names another control', () => {
    expect(
      failedIds({
        ...passing,
        narrowing: { ...passing.narrowing, deniedField: 'perOrderNotional' },
      }),
    ).toEqual(['coinbase-narrowing-denies']);
  });

  it('coinbase-parity-warned fails without the parity warning', () => {
    expect(
      failedIds({
        ...passing,
        narrowing: {
          ...passing.narrowing,
          restoredPlan: { ...passing.narrowing.restoredPlan, warnings: [] },
        },
      }),
    ).toEqual(['coinbase-parity-warned']);
  });

  it('coinbase-partial-fill-books takes the six of ten, the USDC fees of 1.43976 and 0.71976, and one acquisition of 0.006 from the fixture terms', () => {
    const { partialFill } = passing;
    expect(
      failedIds({
        ...passing,
        partialFill: { ...partialFill, filledQuantity: '0.01' },
      }),
    ).toEqual(['coinbase-partial-fill-books']);
    expect(
      failedIds({
        ...passing,
        partialFill: {
          ...partialFill,
          books: {
            ...partialFill.books,
            fees: [
              { amount: '1.43976', asset: 'USD' },
              { amount: '0.71976', asset: 'USD' },
            ],
          },
        },
      }),
    ).toEqual(['coinbase-partial-fill-books']);
    expect(
      failedIds({
        ...passing,
        partialFill: { ...partialFill, books: { ...partialFill.books, acquisitions: ['0.004'] } },
      }),
    ).toEqual(['coinbase-partial-fill-books']);
  });

  it('coinbase-partial-fill-books fails when usage leaves the next order inside the budget', () => {
    expect(
      failedIds({
        ...passing,
        partialFill: {
          ...passing.partialFill,
          overBudget: plan({ decision: 'approval_required' }),
        },
      }),
    ).toEqual(['coinbase-partial-fill-books']);
  });

  it('coinbase-lost-response-reconciled-once fails on a second fixture order or a second books fill', () => {
    expect(
      failedIds({
        ...passing,
        lostResponse: { ...reconciled, ordersCreated: 2, createRequests: 2 },
      }),
    ).toEqual(['coinbase-lost-response-reconciled-once']);
    expect(
      failedIds({ ...passing, lostResponse: { ...reconciled, booksFillsRecorded: 2 } }),
    ).toEqual(['coinbase-lost-response-reconciled-once']);
  });

  it('coinbase-restart-reconciled-once fails when the action was not awaiting reconciliation at the restart', () => {
    expect(
      failedIds({ ...passing, restart: { ...passing.restart, stateBeforeRestart: 'executing' } }),
    ).toEqual(['coinbase-restart-reconciled-once']);
  });

  it('coinbase-restart-reconciled-once fails when no search followed the restart', () => {
    expect(
      failedIds({ ...passing, restart: { ...passing.restart, searchesAfterRestart: 0 } }),
    ).toEqual(['coinbase-restart-reconciled-once']);
  });

  it('coinbase-lost-response-reconciled-once fails when the fixture dropped no create response', () => {
    expect(failedIds({ ...passing, lostResponse: { ...reconciled, responsesDropped: 0 } })).toEqual(
      ['coinbase-lost-response-reconciled-once'],
    );
  });

  it('coinbase-lost-response-reconciled-once fails when the order was found without a search', () => {
    expect(failedIds({ ...passing, lostResponse: { ...reconciled, searches: 0 } })).toEqual([
      'coinbase-lost-response-reconciled-once',
    ]);
  });

  it('coinbase-lost-request-not-resubmitted fails when the fixture records an order or a second create', () => {
    expect(
      failedIds({ ...passing, lostRequest: { ...passing.lostRequest, ordersCreated: 1 } }),
    ).toEqual(['coinbase-lost-request-not-resubmitted']);
    expect(
      failedIds({ ...passing, lostRequest: { ...passing.lostRequest, createRequests: 2 } }),
    ).toEqual(['coinbase-lost-request-not-resubmitted']);
  });

  it('coinbase-parity-off-unavailable fails when the plan is still planned', () => {
    expect(failedIds({ ...passing, parityOff: { ...passing.parityOff, plan: plan({}) } })).toEqual([
      'coinbase-parity-off-unavailable',
    ]);
  });

  it('paper-unavailable-not-substituted fails when the refusal names no sandbox reason', () => {
    expect(failedIds({ ...passing, paper: { ...passing.paper, namesReason: false } })).toEqual([
      'paper-unavailable-not-substituted',
    ]);
  });

  it('paper-unavailable-not-substituted checks the code, the absence of a simulation, and the fixture record', () => {
    const { paper } = passing;
    expect(failedIds({ ...passing, paper: { ...paper, plan: plan({}) } })).toEqual([
      'paper-unavailable-not-substituted',
    ]);
    expect(failedIds({ ...passing, paper: { ...paper, mentionsSimulation: true } })).toEqual([
      'paper-unavailable-not-substituted',
    ]);
    expect(failedIds({ ...passing, paper: { ...paper, fixtureRequests: 1 } })).toEqual([
      'paper-unavailable-not-substituted',
    ]);
  });

  it('coinbase-audit-intact fails when either audit verification fails', () => {
    expect(failedIds({ ...passing, initialAuditVerified: false })).toEqual([
      'coinbase-audit-intact',
    ]);
    expect(failedIds({ ...passing, finalAuditVerified: false })).toEqual(['coinbase-audit-intact']);
  });
});
