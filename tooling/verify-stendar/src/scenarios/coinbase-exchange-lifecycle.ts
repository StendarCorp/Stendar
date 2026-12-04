import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';

import type {
  CoinbaseFixtureConfigurationInput,
  CoinbaseFixtureOrdersRecord,
  CoinbaseFixtureRecord,
} from '@stendar/verification-venue/coinbase';
import { z } from 'zod';

import {
  approveAtTerminal,
  actionPollMilliseconds,
  auditVerified,
  baseVenueConfiguration,
  commandEvidence,
  createAgentSession,
  enroll,
  financialAgentScopes,
  freshIdentity,
  issueAgent,
  outputKind,
  observedStdout,
  readAction,
  readActionDetail,
  runHuman,
  trustedClockDeadlineMilliseconds,
  waitForAction,
  waitForTrustedClock,
  writeScratchJson,
  type Action,
  type AgentSession,
  rejectionSuffix,
  rejectionText,
} from '../financial-support.js';
import { recordOf, runCliAtTerminal, isUnparsed, unparsed, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtVerificationDaemonEntry } from '../types.js';
import { delay } from '../bounded-io.js';

const portfolioUuid = '9b2e4c71-3a5d-4f08-8c6e-1d7a0b5f2e94';
const accountId = `coinbase:fixture:${portfolioUuid}`;
const coinbaseConnectorId = 'coinbase-advanced-trade';
const verificationPosture = 'verification_fixture';
const productId = 'BTC-USD';
const settlementAsset = 'USDC';
const takerFeeRate = '0.006';
const parityWarningCode = 'stablecoin_parity_assumed';
const parityTurnOffCommand = 'stendar valuation parity off';
const budgetRuleName = 'coinbase-budget';
const confirmationPrompt = 'Type enable to continue: ';
const paperReason = 'sandbox_static_responses';

const agentScopes = [...financialAgentScopes, 'connections:request', 'connections:read'] as const;

const limitBuy = { quantity: '0.01', limitPrice: '60000' } as const;
const partialFills = [
  { size: '0.004', price: '59990', commission: '1.43976' },
  { size: '0.002', price: '59980', commission: '0.71976' },
] as const;
const filledLimitBuy = [{ size: '0.01', price: '59995', commission: '3.5997' }] as const;
const budgetProbe = { within: '0.05', over: '0.05000001' } as const;

const decimalScale = 18;
const decimalUnit = 10n ** BigInt(decimalScale);

const decimalUnits = (text: string): bigint | undefined => {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/u.exec(text);
  const fraction = match?.[2] ?? '';
  if (match?.[1] === undefined || fraction.length > decimalScale) return undefined;
  return BigInt(match[1]) * decimalUnit + BigInt(fraction.padEnd(decimalScale, '0'));
};

const decimalText = (units: bigint): string => {
  const whole = units / decimalUnit;
  const fraction = (units % decimalUnit).toString().padStart(decimalScale, '0').replace(/0+$/u, '');
  return fraction.length === 0 ? whole.toString() : `${whole.toString()}.${fraction}`;
};

const sumOf = (texts: readonly string[]): string =>
  decimalText(texts.reduce((total, text) => total + (decimalUnits(text) ?? 0n), 0n));

const productOf = (left: string, right: string): string =>
  decimalText(((decimalUnits(left) ?? 0n) * (decimalUnits(right) ?? 0n)) / decimalUnit);

const sameAmount = (actual: string | null | undefined, expected: string): boolean => {
  if (actual === null || actual === undefined) return false;
  const units = decimalUnits(actual);
  return units !== undefined && units === decimalUnits(expected);
};

const fillsCost = (
  fills: readonly { readonly size: string; readonly price: string; readonly commission: string }[],
) => ({
  quantity: sumOf(fills.map((fill) => fill.size)),
  fees: sumOf(fills.map((fill) => fill.commission)),
  parityValuedCost: sumOf([
    ...fills.map((fill) => productOf(fill.size, fill.price)),
    ...fills.map((fill) => fill.commission),
  ]),
});

const partialCost = fillsCost(partialFills);

const worstCaseOf = (quantity: string): string => {
  const notional = productOf(quantity, limitBuy.limitPrice);
  return sumOf([notional, productOf(notional, takerFeeRate)]);
};

const budgetMaximum = sumOf([partialCost.parityValuedCost, worstCaseOf(budgetProbe.within)]);

const coinbasePolicy = {
  defaultDecision: 'approval_required',
  rules: [
    {
      kind: 'rolling_budget',
      name: budgetRuleName,
      match: {
        effectTypes: { kind: 'any' },
        accounts: { kind: 'any' },
        instruments: { kind: 'any' },
        sides: { kind: 'any' },
        executionPostures: { kind: 'any' },
      },
      windowMilliseconds: 86_400_000,
      maximumNotional: budgetMaximum,
      onExceed: 'deny',
    },
  ],
};

const controlsDocument = (liveOrderTypes: readonly string[]) => ({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes,
  instruments: { kind: 'list', instrumentIds: [productId] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '5000' },
    rollingNotional: { kind: 'value', notional: '100000', windowMilliseconds: 86_400_000 },
    rollingOrderCount: { kind: 'value', count: 20, windowMilliseconds: 86_400_000 },
  },
  weakRecovery: 'accepted',
});

const enableLiveArguments = (connectionId: string): readonly string[] => [
  'capability-controls',
  'enable-live',
  connectionId,
  '--order-types',
  'limit,market',
  '--instruments',
  productId,
  '--per-order',
  '5000',
  '--rolling-notional',
  '100000/1d',
  '--rolling-orders',
  '20/1d',
  '--accept-weak-recovery',
];

const generatedKey = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    keyName: `organizations/${randomUUID()}/apiKeys/${randomUUID()}`,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
})();

const keyFingerprint = createHash('sha256')
  .update(createPublicKey(generatedKey.publicKeyPem).export({ type: 'spki', format: 'der' }))
  .digest('hex');

const lostResponseOccurrence = 2;
const restartOccurrence = 3;
const lostRequestOccurrence = 4;

export const coinbaseExchangeConfiguration: CoinbaseFixtureConfigurationInput = {
  keys: [{ keyName: generatedKey.keyName, publicKeyPem: generatedKey.publicKeyPem }],
  portfolio: { uuid: portfolioUuid, type: 'DEFAULT' },
  permissions: { canView: true, canTrade: true, canTransfer: false },
  balances: [
    [
      { currency: settlementAsset, available: '10000', hold: '0' },
      { currency: 'BTC', available: '0', hold: '0' },
    ],
  ],
  products: [
    {
      productId,
      baseIncrement: '0.00000001',
      baseMinimumSize: '0.00000001',
      quoteIncrement: '0.01',
    },
  ],
  feeRates: { maker: '0.004', taker: takerFeeRate },
  tickers: { [productId]: { bid: '59990', ask: '60010' } },
  orders: [
    { fills: [...partialFills], finalStatus: 'OPEN' },
    { fills: [...filledLimitBuy], finalStatus: 'FILLED' },
    { fills: [...filledLimitBuy], finalStatus: 'FILLED' },
  ],
  faults: [
    { endpoint: 'create_order', occurrence: lostResponseOccurrence, kind: 'drop_response' },
    { endpoint: 'create_order', occurrence: restartOccurrence, kind: 'drop_response' },
    {
      endpoint: 'search_orders',
      kind: 'hide_from_search',
      createOccurrence: restartOccurrence,
      searches: 1,
    },
    { endpoint: 'create_order', occurrence: lostRequestOccurrence, kind: 'drop_request' },
  ],
  cancellation: 'confirm',
};

const missingFixtureMessage =
  'coinbase-exchange-lifecycle needs the Coinbase fixture: its verification-entry daemon declares no coinbaseConfiguration';

const observationWaitMilliseconds = 30_000;
const fillWaitMilliseconds = 60_000;
const reconciliationWaitMilliseconds = 120_000;
const lostRequestSearches = 2;
const searchWaitMilliseconds = 120_000;

interface PlanView {
  readonly kind: string;
  readonly code: string | null;
  readonly controlKind: string | null;
  readonly readiness:
    | readonly { readonly field: string | null; readonly result: string }[]
    | typeof unparsed;
  readonly warnings:
    | readonly { readonly code: string; readonly turnOffCommand: string }[]
    | typeof unparsed;
  readonly feeAsset: string | null;
  readonly decision: string | null;
  readonly ruleName: string | null;
}

interface ReconciledOrder {
  readonly responsesDropped: number;
  readonly finalState: string;
  readonly searches: number;
  readonly ordersCreated: number;
  readonly createRequests: number;
  readonly booksOrdersRecorded: number;
  readonly booksFillsRecorded: number;
}

export interface CoinbaseExchangeLifecycleObservation {
  readonly initialAuditVerified: boolean;
  readonly defaultBlocked: PlanView;
  readonly postureBound: PlanView;
  readonly widened: {
    readonly exitCode: number | null;
    readonly kind: string;
    readonly confirmed: boolean;
    readonly disclosed: boolean;
    readonly liveExecutionEnabled: boolean | null;
    readonly liveOrderTypes: readonly string[] | typeof unparsed;
    readonly weakRecovery: string | null;
  };
  readonly narrowing: {
    readonly narrowedKind: string;
    readonly deniedState: string;
    readonly deniedCode: string | null;
    readonly deniedField: string | null;
    readonly restoredDecisionKind: string;
    readonly restoredPlan: PlanView;
  };
  readonly partialFill: {
    readonly decisionKind: string;
    readonly decisionOutcome: string | null;
    readonly cancellationKind: string;
    readonly finalState: string;
    readonly filledQuantity: string | null;
    readonly books: {
      readonly orders: number;
      readonly fills: readonly string[];
      readonly fees: readonly { readonly amount: string; readonly asset: string | null }[];
      readonly acquisitions: readonly string[];
      readonly postures: readonly string[];
    };
    readonly withinBudget: PlanView;
    readonly overBudget: PlanView;
  };
  readonly lostResponse: ReconciledOrder;
  readonly restart: ReconciledOrder & {
    readonly stateBeforeRestart: string;
    readonly searchesBeforeRestart: number;
    readonly searchesAfterRestart: number;
  };
  readonly lostRequest: {
    readonly stateAfterSearches: string;
    readonly searches: number;
    readonly ordersCreated: number;
    readonly createRequests: number;
  };
  readonly parityOff: {
    readonly exitCode: number | null;
    readonly kind: string;
    readonly plan: PlanView;
  };
  readonly paper: {
    readonly plan: PlanView;
    readonly namesReason: boolean;
    readonly mentionsSimulation: boolean;
    readonly fixtureRequests: number;
  };
  readonly finalAuditVerified: boolean;
}

const serialized = (value: unknown): string => JSON.stringify(value);

const planFailures = (
  label: string,
  plan: PlanView,
  expected: { readonly kind: string; readonly code?: string },
): string[] =>
  plan.kind === expected.kind && (expected.code === undefined || plan.code === expected.code)
    ? []
    : [
        `${label} was ${plan.kind} ${String(plan.code)}, expected ${expected.kind}${expected.code === undefined ? '' : ` ${expected.code}`}`,
      ];

const readinessOf = (plan: PlanView, field: string): string | undefined =>
  isUnparsed(plan.readiness)
    ? 'unparsed'
    : plan.readiness.find((entry) => entry.field === field)?.result;

const defaultBlockedFailures = ({ defaultBlocked }: CoinbaseExchangeLifecycleObservation) => [
  ...planFailures('planning before any widening', defaultBlocked, {
    kind: 'blocked',
    code: 'WEAK_RECOVERY_NOT_ACCEPTED',
  }),
  ...(readinessOf(defaultBlocked, 'liveExecutionEnabled') === 'fail'
    ? []
    : [
        `liveExecutionEnabled readiness was ${String(readinessOf(defaultBlocked, 'liveExecutionEnabled'))}, expected fail`,
      ]),
];

const postureBoundFailures = ({ postureBound }: CoinbaseExchangeLifecycleObservation) => [
  ...planFailures('a live_rail plan on the fixture binding', postureBound, {
    kind: 'blocked',
    code: 'PLAN_INPUT_INVALID',
  }),
  ...(postureBound.controlKind === 'requested_execution_posture'
    ? []
    : [
        `the live_rail refusal named ${String(postureBound.controlKind)}, expected requested_execution_posture`,
      ]),
];

const widenedFailures = ({ widened }: CoinbaseExchangeLifecycleObservation) => [
  ...(widened.exitCode === 0 && widened.kind === 'capability-controls-changed' && widened.confirmed
    ? []
    : [
        `stendar capability-controls enable-live exited ${String(widened.exitCode)} with ${widened.kind} (confirmation prompt shown: ${String(widened.confirmed)}), expected 0 with capability-controls-changed after the prompt`,
      ]),
  ...(widened.disclosed
    ? []
    : [
        'stendar capability-controls enable-live did not show the live execution and weak recovery disclosures',
      ]),
  ...(widened.liveExecutionEnabled === true &&
  serialized(widened.liveOrderTypes) === serialized(['limit', 'market']) &&
  widened.weakRecovery === 'accepted'
    ? []
    : [
        `the controls showed liveExecutionEnabled ${String(widened.liveExecutionEnabled)}, liveOrderTypes ${serialized(widened.liveOrderTypes)} and weakRecovery ${String(widened.weakRecovery)}, expected true, ["limit","market"] and accepted`,
      ]),
];

const narrowingFailures = ({ narrowing }: CoinbaseExchangeLifecycleObservation) => [
  ...(narrowing.narrowedKind === 'narrowed'
    ? []
    : [`stendar capability-controls narrow returned ${narrowing.narrowedKind}, expected narrowed`]),
  ...(narrowing.deniedState === 'denied' &&
  narrowing.deniedCode === 'CAPABILITY_CONTROL_DENIED' &&
  narrowing.deniedField === 'liveOrderTypes'
    ? []
    : [
        `the limit proposal after narrowing was ${narrowing.deniedState} with ${String(narrowing.deniedCode)} naming ${String(narrowing.deniedField)}, expected denied with CAPABILITY_CONTROL_DENIED naming liveOrderTypes`,
      ]),
  ...(narrowing.restoredDecisionKind === 'decided'
    ? []
    : [`restoring the limit order type was ${narrowing.restoredDecisionKind}, expected decided`]),
  ...planFailures('planning after restoring limit', narrowing.restoredPlan, { kind: 'planned' }),
  ...(readinessOf(narrowing.restoredPlan, 'liveOrderTypes') === 'pass'
    ? []
    : [
        `liveOrderTypes readiness after restoring was ${String(readinessOf(narrowing.restoredPlan, 'liveOrderTypes'))}, expected pass`,
      ]),
];

const parityWarnedFailures = ({ narrowing }: CoinbaseExchangeLifecycleObservation) => {
  const { restoredPlan } = narrowing;
  const expected = [{ code: parityWarningCode, turnOffCommand: parityTurnOffCommand }];
  return [
    ...(serialized(restoredPlan.warnings) === serialized(expected)
      ? []
      : [
          `the limit buy on ${productId} carried warnings ${serialized(restoredPlan.warnings)}, expected ${serialized(expected)}`,
        ]),
    ...(restoredPlan.feeAsset === settlementAsset
      ? []
      : [
          `the limit buy's fee asset was ${String(restoredPlan.feeAsset)}, expected ${settlementAsset}`,
        ]),
  ];
};

const partialFillFailures = ({ partialFill }: CoinbaseExchangeLifecycleObservation) => {
  const failures: string[] = [];
  const { books } = partialFill;
  if (partialFill.decisionKind !== 'decided' || partialFill.decisionOutcome !== 'approved_once') {
    failures.push(
      `the human decision was ${partialFill.decisionKind} ${String(partialFill.decisionOutcome)}, expected decided approved_once`,
    );
  }
  if (partialFill.cancellationKind !== 'requested') {
    failures.push(
      `the agent's cancellation returned ${partialFill.cancellationKind}, expected requested`,
    );
  }
  if (
    partialFill.finalState !== 'partially_succeeded' ||
    !sameAmount(partialFill.filledQuantity, partialCost.quantity)
  ) {
    failures.push(
      `the action ended ${partialFill.finalState} with ${String(partialFill.filledQuantity)} filled, expected partially_succeeded with ${partialCost.quantity}`,
    );
  }
  if (books.orders !== 1) failures.push(`books held ${books.orders} orders, expected 1`);
  const expectedFills = partialFills.map((fill) => `${fill.size}@${fill.price}`).sort();
  const fills = books.fills
    .map((fill) => {
      const [quantity = '', price = ''] = fill.split('@');
      return `${decimalText(decimalUnits(quantity) ?? 0n)}@${decimalText(decimalUnits(price) ?? 0n)}`;
    })
    .sort();
  if (serialized(fills) !== serialized(expectedFills)) {
    failures.push(`books fills were ${serialized(fills)}, expected ${serialized(expectedFills)}`);
  }
  const feeAmounts = books.fees.map((fee) => decimalText(decimalUnits(fee.amount) ?? 0n)).sort();
  const expectedFees = partialFills.map((fill) => fill.commission).sort();
  const feeAssets = [...new Set(books.fees.map((fee) => fee.asset))];
  if (
    serialized(feeAmounts) !== serialized(expectedFees) ||
    serialized(feeAssets) !== serialized([settlementAsset])
  ) {
    failures.push(
      `books fees were ${serialized(books.fees)}, expected ${serialized(expectedFees)} in ${settlementAsset}`,
    );
  }
  if (books.acquisitions.length !== 1 || !sameAmount(books.acquisitions[0], partialCost.quantity)) {
    failures.push(
      `books acquisitions were ${serialized(books.acquisitions)}, expected one of ${partialCost.quantity}`,
    );
  }
  const postures = books.postures.filter((posture) => posture !== verificationPosture);
  if (postures.length > 0) {
    failures.push(
      `books items carried posture ${serialized(postures)}, expected ${verificationPosture}`,
    );
  }
  if (partialFill.withinBudget.decision !== 'approval_required') {
    failures.push(
      `a plan worth the budget left after usage of ${partialCost.parityValuedCost} had decision ${String(partialFill.withinBudget.decision)}, expected approval_required`,
    );
  }
  if (
    partialFill.overBudget.decision !== 'deny' ||
    partialFill.overBudget.ruleName !== budgetRuleName
  ) {
    failures.push(
      `a plan just over the budget left had decision ${String(partialFill.overBudget.decision)} naming ${String(partialFill.overBudget.ruleName)}, expected deny naming ${budgetRuleName}`,
    );
  }
  return failures;
};

const reconciledFailures = (label: string, order: ReconciledOrder): string[] => [
  ...(order.responsesDropped === 1
    ? []
    : [
        `the fixture dropped ${order.responsesDropped} create responses for ${label}, expected one, so reconciliation was not exercised`,
      ]),
  ...(order.finalState === 'succeeded'
    ? []
    : [`${label} ended ${order.finalState}, expected succeeded`]),
  ...(order.searches >= 1
    ? []
    : [`${label} succeeded without a client order ID search of the fixture`]),
  ...(order.ordersCreated === 1 && order.createRequests === 1
    ? []
    : [
        `${label} left ${order.ordersCreated} fixture orders from ${order.createRequests} create requests, expected one of each`,
      ]),
  ...(order.booksOrdersRecorded === 1 && order.booksFillsRecorded === 1
    ? []
    : [
        `${label} added ${order.booksOrdersRecorded} books orders and ${order.booksFillsRecorded} books fills, expected one of each`,
      ]),
];

const lostResponseFailures = ({ lostResponse }: CoinbaseExchangeLifecycleObservation) =>
  reconciledFailures('the order whose create response was lost', lostResponse);

const restartFailures = ({ restart }: CoinbaseExchangeLifecycleObservation) => [
  ...(restart.stateBeforeRestart === 'reconciliation_required' && restart.searchesBeforeRestart >= 1
    ? []
    : [
        `before the restart the action was ${restart.stateBeforeRestart} after ${restart.searchesBeforeRestart} searches, expected reconciliation_required after a search that missed it`,
      ]),
  ...(restart.searchesAfterRestart >= 1
    ? []
    : ['after the restart the action succeeded without a client order ID search of the fixture']),
  ...reconciledFailures('the order reconciled after the restart', restart),
];

const lostRequestFailures = ({ lostRequest }: CoinbaseExchangeLifecycleObservation) => [
  ...(lostRequest.stateAfterSearches === 'reconciliation_required' &&
  lostRequest.searches >= lostRequestSearches
    ? []
    : [
        `after ${lostRequest.searches} searches the action was ${lostRequest.stateAfterSearches}, expected reconciliation_required after at least ${lostRequestSearches}`,
      ]),
  ...(lostRequest.ordersCreated === 0 && lostRequest.createRequests === 1
    ? []
    : [
        `the lost request left ${lostRequest.ordersCreated} fixture orders from ${lostRequest.createRequests} create requests, expected no order and one create`,
      ]),
];

const parityOffFailures = ({ parityOff }: CoinbaseExchangeLifecycleObservation) => [
  ...(parityOff.exitCode === 0 && parityOff.kind === 'disabled'
    ? []
    : [
        `stendar valuation parity off exited ${String(parityOff.exitCode)} with ${parityOff.kind}, expected 0 with disabled`,
      ]),
  ...planFailures('a USDC-fee plan with parity off', parityOff.plan, {
    kind: 'blocked',
    code: 'VALUATION_UNAVAILABLE',
  }),
];

const paperFailures = ({ paper }: CoinbaseExchangeLifecycleObservation) => [
  ...planFailures('a paper plan', paper.plan, { kind: 'blocked', code: 'PAPER_UNAVAILABLE' }),
  ...(paper.namesReason ? [] : [`the paper refusal did not name ${paperReason}`]),
  ...(paper.mentionsSimulation ? ['the paper plan output mentioned a simulation'] : []),
  ...(paper.fixtureRequests === 0
    ? []
    : [`the paper plan reached the fixture ${paper.fixtureRequests} times, expected never`]),
];

export const coinbaseExchangeLifecycleInvariants = (
  observed: CoinbaseExchangeLifecycleObservation,
): InvariantResult[] => [
  verdict('coinbase-controls-default-blocked', defaultBlockedFailures(observed)),
  verdict('coinbase-requested-posture-bound', postureBoundFailures(observed)),
  verdict('coinbase-controls-widened-in-one-session', widenedFailures(observed)),
  verdict('coinbase-narrowing-denies', narrowingFailures(observed)),
  verdict('coinbase-parity-warned', parityWarnedFailures(observed)),
  verdict('coinbase-partial-fill-books', partialFillFailures(observed)),
  verdict('coinbase-lost-response-reconciled-once', lostResponseFailures(observed)),
  verdict('coinbase-restart-reconciled-once', restartFailures(observed)),
  verdict('coinbase-lost-request-not-resubmitted', lostRequestFailures(observed)),
  verdict('coinbase-parity-off-unavailable', parityOffFailures(observed)),
  verdict('paper-unavailable-not-substituted', paperFailures(observed)),
  verdict('coinbase-audit-intact', [
    ...(observed.initialAuditVerified ? [] : ['initial audit chain did not verify']),
    ...(observed.finalAuditVerified ? [] : ['final audit chain did not verify']),
  ]),
];

const recordSchema = z.record(z.string(), z.unknown());
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const readinessSchema = z.array(
  z.object({ control: z.record(z.string(), z.unknown()), result: z.string() }).loose(),
);
const warningsSchema = z.array(z.object({ code: z.string(), turnOffCommand: z.string() }).loose());

const planView = (output: unknown): PlanView => {
  const result = recordOf(output);
  const blocker = recordOf(result?.blocker);
  const preview = recordOf(result?.preview);
  const expectation = recordOf(result?.policyExpectation);
  const readiness = readinessSchema.safeParse(result?.readiness);
  const warnings = warningsSchema.safeParse(preview?.warnings);
  return {
    kind: textOf(result?.kind) ?? 'unparsed',
    code: textOf(blocker?.code),
    controlKind: textOf(recordOf(blocker?.control)?.kind),
    readiness: readiness.success
      ? readiness.data.map((entry) => ({
          field: textOf(entry.control.field),
          result: entry.result,
        }))
      : unparsed,
    warnings: warnings.success
      ? warnings.data.map(({ code, turnOffCommand }) => ({ code, turnOffCommand }))
      : unparsed,
    feeAsset: textOf(preview?.feeAsset),
    decision: textOf(expectation?.decision),
    ruleName: textOf(expectation?.ruleName),
  };
};

const limitBuyInput = (
  connectionId: string,
  terms: { readonly quantity: string; readonly executionPosture: string },
) => ({
  accountId,
  baseAsset: 'BTC',
  quoteAsset: 'USD',
  side: 'buy',
  bindingId: connectionId,
  quantity: terms.quantity,
  orderType: 'limit',
  limitPrice: limitBuy.limitPrice,
  timeInForce: 'good_til_cancelled',
  executionPosture: terms.executionPosture,
});

const marketBuyInput = (connectionId: string, executionPosture: string) => {
  const {
    limitPrice,
    timeInForce: _timeInForce,
    ...shared
  } = limitBuyInput(connectionId, {
    quantity: limitBuy.quantity,
    executionPosture,
  });
  return {
    ...shared,
    orderType: 'market',
    worstPrice: limitPrice,
    timeInForce: 'immediate_or_cancel',
  };
};

const agentOutput = async (
  session: AgentSession,
  operationId: string,
  input: Readonly<Record<string, unknown>>,
  identity?: ReturnType<typeof freshIdentity>,
): Promise<unknown> => {
  const invoked = await session.invoke(operationId, input, identity);
  if (invoked.output === undefined) {
    throw new Error(
      `${operationId} returned no normalized result${rejectionSuffix(invoked.rejection)}`,
    );
  }
  return invoked.output;
};

const plan = async (
  session: AgentSession,
  connectionId: string,
  terms: { readonly quantity: string; readonly executionPosture: string },
): Promise<{ readonly output: unknown; readonly view: PlanView }> => {
  const output = await agentOutput(session, 'exchange.plan', limitBuyInput(connectionId, terms));
  return { output, view: planView(output) };
};

const fixturePlan = (
  session: AgentSession,
  connectionId: string,
  quantity: string = limitBuy.quantity,
) => plan(session, connectionId, { quantity, executionPosture: verificationPosture });

const proposeAction = async (
  session: AgentSession,
  planned: unknown,
  label: string,
): Promise<{ readonly output: unknown; readonly action: Action }> => {
  const result = recordOf(planned);
  const planId = textOf(result?.planId);
  const planDigest = textOf(result?.planDigest);
  if (planId === null || planDigest === null) throw new Error(`${label} was not planned`);
  const identity = freshIdentity(`coinbase-${label}`);
  const output = await agentOutput(
    session,
    'action.propose',
    {
      idempotencyKey: identity.idempotencyKey,
      callerRequestId: identity.requestId,
      planId,
      planDigest,
    },
    identity,
  );
  const accepted = recordOf(output);
  if (textOf(accepted?.kind) !== 'accepted') throw new Error(`${label} proposal was not accepted`);
  return {
    output,
    action: await readAction(session, textOf(recordOf(accepted?.action)?.id) ?? ''),
  };
};

const approve = async (context: ScenarioContext, actionId: string) => {
  const decided = await approveAtTerminal(context, ['proposals', 'decide', actionId, '--approve']);
  const decision = recordOf(decided.output);
  return {
    evidence: commandEvidence(decided.result),
    kind: textOf(decision?.kind) ?? `exit ${String(decided.result.status)}`,
    outcome: textOf(decision?.outcome),
  };
};

const fixtureRecord = async (context: ScenarioContext): Promise<CoinbaseFixtureRecord> => {
  if (context.readCoinbaseRecord === undefined) throw new Error(missingFixtureMessage);
  return context.readCoinbaseRecord();
};

const fixtureOrders = async (context: ScenarioContext): Promise<CoinbaseFixtureOrdersRecord> => {
  if (context.readCoinbaseOrders === undefined) throw new Error(missingFixtureMessage);
  return context.readCoinbaseOrders();
};

const requestsTo = (record: CoinbaseFixtureRecord, endpoint: string): number =>
  record.requests.filter((request) => request.endpoint === endpoint).length;

interface FixtureCounts {
  readonly orders: number;
  readonly creates: number;
  readonly searches: number;
  readonly requests: number;
  readonly booksOrders: number;
  readonly booksFills: number;
  readonly droppedResponses: number;
}

const booksItems = async (context: ScenarioContext, name: string) => {
  const { result, output } = await runHuman(context, ['books', name]);
  const listed = z
    .object({ kind: z.literal('listed'), items: z.array(recordSchema) })
    .loose()
    .safeParse(output);
  if (result.status !== 0 || !listed.success) {
    throw new Error(`stendar books ${name} did not list items`);
  }
  return { evidence: commandEvidence(result), items: listed.data.items };
};

const parsedLine = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return unparsed;
  }
};

const fixtureCounts = async (context: ScenarioContext): Promise<FixtureCounts> => {
  const record = await fixtureRecord(context);
  return {
    orders: (await fixtureOrders(context)).orders.length,
    creates: requestsTo(record, 'create_order'),
    searches: requestsTo(record, 'search_orders'),
    droppedResponses: record.requests.filter(
      (request) => request.endpoint === 'create_order' && request.fault === 'drop_response',
    ).length,
    requests: record.requests.length,
    booksOrders: (await booksItems(context, 'orders')).items.length,
    booksFills: (await booksItems(context, 'fills')).items.length,
  };
};

const waitFor = async <Value>(
  label: string,
  read: () => Promise<Value>,
  done: (value: Value) => boolean,
  timeoutMilliseconds: number,
): Promise<Value> => {
  const deadline = Date.now() + timeoutMilliseconds;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() >= deadline) throw new Error(`${label} after ${timeoutMilliseconds} ms`);
    await delay(actionPollMilliseconds);
  }
};

const reconciledOrder = (
  before: FixtureCounts,
  after: FixtureCounts,
  finalState: string,
): ReconciledOrder => ({
  finalState,
  responsesDropped: after.droppedResponses - before.droppedResponses,
  searches: after.searches - before.searches,
  ordersCreated: after.orders - before.orders,
  createRequests: after.creates - before.creates,
  booksOrdersRecorded: after.booksOrders - before.booksOrders,
  booksFillsRecorded: after.booksFills - before.booksFills,
});

const issueAndEnroll = async (context: ScenarioContext) => {
  const agent = await issueAgent(context, 'Verifier Coinbase agent', agentScopes);
  context.writeEvidence(
    'coinbase-03-credential-issue.json',
    serialized({ kind: 'credential-issued', credentialId: agent.credentialId }),
  );
  const session = createAgentSession(context, agent.secret);
  const identity = freshIdentity('coinbase-connection');
  const created = recordOf(
    await agentOutput(
      session,
      'connections.enrollment-request.create',
      {
        kind: 'new_connection',
        connectorId: coinbaseConnectorId,
        rail: verificationPosture,
        idempotencyKey: identity.idempotencyKey,
        callerRequestId: identity.requestId,
      },
      identity,
    ),
  );
  const requestId = textOf(recordOf(created?.request)?.requestId);
  if (requestId === null) throw new Error('the agent connection request was not created');
  await waitForTrustedClock(session, trustedClockDeadlineMilliseconds);
  const fulfilled = await context.startCli(
    [
      'connections',
      'fulfill',
      requestId,
      '--key-name',
      generatedKey.keyName,
      '--key-fd',
      '3',
      '--automation',
    ],
    { input: `${context.passphrase}\n`, inputDescriptor: generatedKey.privateKeyPem },
  ).result;
  context.writeEvidence('coinbase-04-fulfillment.json', commandEvidence(fulfilled));
  const connection = recordOf(recordOf(observedStdout(fulfilled))?.connection);
  const connectionId = textOf(connection?.connectionId);
  if (fulfilled.status !== 0 || connectionId === null) {
    throw new Error('the human fulfillment activated no connection');
  }
  await waitFor(
    'the enrollment observation did not succeed',
    async () => {
      const shown = await runHuman(context, ['connections', 'show', connectionId]);
      return recordOf(recordOf(recordOf(shown.output)?.connection)?.observation);
    },
    (observation) => textOf(observation?.lastSuccessAt) !== null,
    observationWaitMilliseconds,
  );
  return { session, connectionId };
};

const enableLiveNotices = [
  'Live trading can place Coinbase orders using real funds. By default, you approve each order unless a standing authorization covers it. You can set a policy to allow matching orders automatically. Your trading limits always apply.',
  "If Coinbase's response to an order is lost, Stendar searches recent orders for the order's client order ID. If none is found, the order may or may not exist. Stendar never resubmits it and keeps its exposure reserved. Only provider evidence, such as the order a later search finds, or an uncertainty allowance restores capacity.",
];

const confirmAtTerminal = async (context: ScenarioContext, args: readonly string[]) => {
  const run = await runCliAtTerminal(context, {
    args,
    confirmations: [{ prompt: confirmationPrompt, input: 'enable' }],
  });
  return {
    status: run.status,
    stdout: run.stdout,
    output: parsedLine(run.stdout.trim().split('\n').at(-1) ?? ''),
    confirmed: run.transcript.includes(confirmationPrompt),
    disclosed: enableLiveNotices.every((text) =>
      run.transcript.replaceAll(/\s+/gu, ' ').includes(text),
    ),
  };
};

const enableLive = async (context: ScenarioContext, connectionId: string) => {
  const enabled = await confirmAtTerminal(context, enableLiveArguments(connectionId));
  context.writeEvidence(
    'coinbase-07-enable-live.json',
    serialized({ status: enabled.status, stdout: enabled.stdout }),
  );
  const shown = await runHuman(context, ['capability-controls', 'show', connectionId]);
  context.writeEvidence('coinbase-08-controls.json', commandEvidence(shown.result));
  const document = recordOf(recordOf(shown.output)?.document);
  const liveOrderTypes = z.array(z.string()).safeParse(document?.liveOrderTypes);
  return {
    exitCode: enabled.status,
    kind: outputKind(enabled.output, `exit ${String(enabled.status)}`),
    confirmed: enabled.confirmed,
    disclosed: enabled.disclosed,
    liveExecutionEnabled:
      typeof document?.liveExecutionEnabled === 'boolean' ? document.liveExecutionEnabled : null,
    liveOrderTypes: liveOrderTypes.success ? liveOrderTypes.data : unparsed,
    weakRecovery: textOf(document?.weakRecovery),
  };
};

const narrowAndRestore = async (
  context: ScenarioContext,
  session: AgentSession,
  connectionId: string,
) => {
  const narrowedPath = writeScratchJson(
    context,
    'coinbase-controls-market.json',
    controlsDocument(['market']),
  );
  const narrowed = await runHuman(context, [
    'capability-controls',
    'narrow',
    connectionId,
    '--document',
    narrowedPath,
  ]);
  context.writeEvidence('coinbase-09-narrow.json', commandEvidence(narrowed.result));
  const deniedPlan = await fixturePlan(session, connectionId);
  const denied = await proposeAction(session, deniedPlan.output, 'narrowed');
  const deniedDetail = await readActionDetail(session, denied.action.id);
  context.writeEvidence(
    'coinbase-10-denied.json',
    serialized({ plan: deniedPlan.output, action: deniedDetail }),
  );
  const restoredPath = writeScratchJson(
    context,
    'coinbase-controls-restored.json',
    controlsDocument(['limit', 'market']),
  );
  const requested = await runHuman(context, [
    'capability-controls',
    'request',
    connectionId,
    '--document',
    restoredPath,
  ]);
  const requestId = textOf(recordOf(requested.output)?.requestId);
  if (requestId === null) throw new Error('restoring the limit order type created no request');
  const decided = await confirmAtTerminal(context, ['requests', 'decide', requestId, '--accept']);
  context.writeEvidence(
    'coinbase-11-restore.json',
    serialized({
      request: commandEvidence(requested.result),
      decide: { status: decided.status, stdout: decided.stdout, confirmed: decided.confirmed },
    }),
  );
  const restored = await fixturePlan(session, connectionId);
  context.writeEvidence('coinbase-12-restored-plan.json', serialized(restored.output));
  const details = recordOf(deniedDetail.blocker?.details);
  return {
    restored,
    narrowing: {
      narrowedKind: outputKind(narrowed.output, `exit ${String(narrowed.result.status)}`),
      deniedState: deniedDetail.state,
      deniedCode: deniedDetail.blocker?.code ?? null,
      deniedField: textOf(recordOf(details?.control)?.field),
      restoredDecisionKind: outputKind(decided.output, `exit ${String(decided.status)}`),
      restoredPlan: restored.view,
    },
  };
};

const partialFillFlow = async (
  context: ScenarioContext,
  session: AgentSession,
  connectionId: string,
  restoredPlan: unknown,
) => {
  const { action } = await proposeAction(session, restoredPlan, 'partial');
  const decision = await approve(context, action.id);
  context.writeEvidence('coinbase-13-partial-decide.json', decision.evidence);
  await waitFor(
    'the partial fill did not reach the action',
    () => readAction(session, action.id),
    (read) =>
      read.state === 'executing' &&
      sameAmount(read.financialResult?.filledQuantity, partialCost.quantity),
    fillWaitMilliseconds,
  );
  const cancelIdentity = freshIdentity('coinbase-cancel');
  const cancellation = await session.invoke(
    'action.cancel',
    {
      idempotencyKey: cancelIdentity.idempotencyKey,
      callerRequestId: cancelIdentity.requestId,
      actionId: action.id,
    },
    cancelIdentity,
  );
  context.writeEvidence('coinbase-14-cancel.json', commandEvidence(cancellation.result));
  const final = await waitForAction(
    session,
    action.id,
    ['partially_succeeded'],
    fillWaitMilliseconds,
  );
  context.writeEvidence('coinbase-15-partial-final.json', serialized(final));
  const orders = await booksItems(context, 'orders');
  const fills = await booksItems(context, 'fills');
  const fees = await booksItems(context, 'fees');
  const acquisitions = await booksItems(context, 'acquisitions');
  context.writeEvidence(
    'coinbase-16-books.json',
    serialized({
      orders: orders.evidence,
      fills: fills.evidence,
      fees: fees.evidence,
      acquisitions: acquisitions.evidence,
    }),
  );
  const withinBudget = await fixturePlan(session, connectionId, budgetProbe.within);
  const overBudget = await fixturePlan(session, connectionId, budgetProbe.over);
  context.writeEvidence(
    'coinbase-17-budget-probe.json',
    serialized({ budgetMaximum, within: withinBudget.output, over: overBudget.output }),
  );
  return {
    decisionKind: decision.kind,
    decisionOutcome: decision.outcome,
    cancellationKind: outputKind(cancellation.output, rejectionText(cancellation.rejection)),
    finalState: final.state,
    filledQuantity: final.financialResult?.filledQuantity ?? null,
    books: {
      orders: orders.items.length,
      fills: fills.items.map(
        (item) => `${String(textOf(item.quantity))}@${String(textOf(item.price))}`,
      ),
      fees: fees.items.map((item) => ({
        amount: textOf(item.amount) ?? '',
        asset: textOf(item.asset),
      })),
      acquisitions: acquisitions.items.map((item) => textOf(item.quantity) ?? ''),
      postures: [...orders.items, ...fills.items, ...fees.items, ...acquisitions.items].map(
        (item) => textOf(item.executionPosture) ?? 'missing',
      ),
    },
    withinBudget: withinBudget.view,
    overBudget: overBudget.view,
  };
};

const lostResponseFlow = async (
  context: ScenarioContext,
  session: AgentSession,
  connectionId: string,
) => {
  const before = await fixtureCounts(context);
  const planned = await fixturePlan(session, connectionId);
  const { action } = await proposeAction(session, planned.output, 'lost-response');
  const decision = await approve(context, action.id);
  const final = await waitForAction(
    session,
    action.id,
    ['succeeded'],
    reconciliationWaitMilliseconds,
  );
  const after = await fixtureCounts(context);
  context.writeEvidence(
    'coinbase-18-lost-response.json',
    serialized({ decision: decision.evidence, action: final, before, after }),
  );
  return reconciledOrder(before, after, final.state);
};

const restartFlow = async (
  context: ScenarioContext,
  session: AgentSession,
  connectionId: string,
) => {
  const before = await fixtureCounts(context);
  const planned = await fixturePlan(session, connectionId);
  const { action } = await proposeAction(session, planned.output, 'restart');
  const decision = await approve(context, action.id);
  const missed = await waitFor(
    'the lost order was not searched for before the restart',
    async () => ({
      action: await readAction(session, action.id),
      searches: requestsTo(await fixtureRecord(context), 'search_orders') - before.searches,
    }),
    (read) => read.action.state !== 'executing' && read.searches >= 1,
    reconciliationWaitMilliseconds,
  );
  context.writeEvidence(
    'coinbase-19-restart-precondition.json',
    serialized({ decision: decision.evidence, action: missed.action, searches: missed.searches }),
  );
  const searchesAtRestart = requestsTo(await fixtureRecord(context), 'search_orders');
  await context.restartDaemon();
  await waitForTrustedClock(session, trustedClockDeadlineMilliseconds);
  const final = await waitForAction(
    session,
    action.id,
    ['succeeded'],
    reconciliationWaitMilliseconds,
  );
  const after = await fixtureCounts(context);
  context.writeEvidence(
    'coinbase-20-after-restart.json',
    serialized({ action: final, before, after }),
  );
  return {
    ...reconciledOrder(before, after, final.state),
    stateBeforeRestart: missed.action.state,
    searchesBeforeRestart: missed.searches,
    searchesAfterRestart: after.searches - searchesAtRestart,
  };
};

const paperFlow = async (context: ScenarioContext, session: AgentSession, connectionId: string) => {
  const before = (await fixtureRecord(context)).requests.length;
  const invoked = await session.invoke(
    'exchange.plan',
    limitBuyInput(connectionId, { quantity: limitBuy.quantity, executionPosture: 'paper_mode' }),
  );
  const after = (await fixtureRecord(context)).requests.length;
  context.writeEvidence('coinbase-21-paper.json', commandEvidence(invoked.result));
  return {
    plan: planView(invoked.output),
    namesReason: (textOf(recordOf(recordOf(invoked.output)?.blocker)?.message) ?? '').includes(
      paperReason,
    ),
    mentionsSimulation: /simulat/iu.test(`${invoked.result.stdout}${invoked.result.stderr}`),
    fixtureRequests: after - before,
  };
};

const lostRequestFlow = async (
  context: ScenarioContext,
  session: AgentSession,
  connectionId: string,
) => {
  const before = await fixtureCounts(context);
  const planned = await fixturePlan(session, connectionId);
  const { action } = await proposeAction(session, planned.output, 'lost-request');
  const decision = await approve(context, action.id);
  await waitForAction(
    session,
    action.id,
    ['reconciliation_required'],
    reconciliationWaitMilliseconds,
  );
  const searched = await waitFor(
    'the lost request was not searched for',
    async () => requestsTo(await fixtureRecord(context), 'search_orders') - before.searches,
    (searches) => searches >= lostRequestSearches,
    searchWaitMilliseconds,
  );
  const stillReconciling = await readAction(session, action.id);
  const after = await fixtureCounts(context);
  context.writeEvidence(
    'coinbase-22-lost-request.json',
    serialized({ decision: decision.evidence, action: stillReconciling, before, after }),
  );
  return {
    stateAfterSearches: stillReconciling.state,
    searches: searched,
    ordersCreated: after.orders - before.orders,
    createRequests: after.creates - before.creates,
  };
};

const parityOffFlow = async (
  context: ScenarioContext,
  session: AgentSession,
  connectionId: string,
) => {
  const turnedOff = await runHuman(context, ['valuation', 'parity', 'off']);
  const planned = await fixturePlan(session, connectionId);
  context.writeEvidence(
    'coinbase-23-parity-off.json',
    serialized({ parityOff: commandEvidence(turnedOff.result), plan: planned.output }),
  );
  return {
    exitCode: turnedOff.result.status,
    kind: outputKind(turnedOff.output, `exit ${String(turnedOff.result.status)}`),
    plan: planned.view,
  };
};

const runCoinbaseExchangeLifecycle = async (
  context: ScenarioContext,
): Promise<InvariantResult[]> => {
  if (context.readCoinbaseRecord === undefined || context.readCoinbaseOrders === undefined) {
    throw new Error(missingFixtureMessage);
  }
  context.rememberSecret(generatedKey.privateKeyPem);
  context.rememberSecret(generatedKey.keyName);
  context.rememberSecret(keyFingerprint);

  context.writeEvidence('coinbase-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'coinbase-02-audit-initial.json',
    serialized({ verified: initialAuditVerified }),
  );
  const { session, connectionId } = await issueAndEnroll(context);

  const policyPath = writeScratchJson(context, 'coinbase-policy.json', coinbasePolicy);
  const policy = await runHuman(context, ['policy', 'request', '--file', policyPath]);
  context.writeEvidence('coinbase-05-policy-request.json', commandEvidence(policy.result));
  if (outputKind(policy.output, 'unparsed') !== 'policy-change-accepted') {
    throw new Error('the Coinbase budget policy was not accepted');
  }

  const defaultBlocked = await fixturePlan(session, connectionId);
  const postureBoundOutput = await agentOutput(
    session,
    'exchange.plan',
    marketBuyInput(connectionId, 'live_rail'),
  );
  const postureBound = { output: postureBoundOutput, view: planView(postureBoundOutput) };
  context.writeEvidence(
    'coinbase-06-before-widening.json',
    serialized({ defaultBlocked: defaultBlocked.output, postureBound: postureBound.output }),
  );
  const widened = await enableLive(context, connectionId);
  const { restored, narrowing } = await narrowAndRestore(context, session, connectionId);
  const partialFill = await partialFillFlow(context, session, connectionId, restored.output);
  const lostResponse = await lostResponseFlow(context, session, connectionId);
  const restart = await restartFlow(context, session, connectionId);
  const paper = await paperFlow(context, session, connectionId);
  const lostRequest = await lostRequestFlow(context, session, connectionId);
  const parityOff = await parityOffFlow(context, session, connectionId);

  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'coinbase-24-audit-final.json',
    serialized({ verified: finalAuditVerified }),
  );

  return coinbaseExchangeLifecycleInvariants({
    initialAuditVerified,
    defaultBlocked: defaultBlocked.view,
    postureBound: postureBound.view,
    widened,
    narrowing,
    partialFill,
    lostResponse,
    restart,
    lostRequest,
    parityOff,
    paper,
    finalAuditVerified,
  });
};

export const coinbaseExchangeLifecycleScenario: ScenarioModule = {
  name: 'coinbase-exchange-lifecycle',
  invariantIds: [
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
  ],
  prerequisites: [],
  entrypoints: [builtVerificationDaemonEntry, builtCliEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'workspace',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: [
    'coinbase-01-enrollment.json',
    'coinbase-02-audit-initial.json',
    'coinbase-03-credential-issue.json',
    'coinbase-04-fulfillment.json',
    'coinbase-05-policy-request.json',
    'coinbase-06-before-widening.json',
    'coinbase-07-enable-live.json',
    'coinbase-08-controls.json',
    'coinbase-09-narrow.json',
    'coinbase-10-denied.json',
    'coinbase-11-restore.json',
    'coinbase-12-restored-plan.json',
    'coinbase-13-partial-decide.json',
    'coinbase-14-cancel.json',
    'coinbase-15-partial-final.json',
    'coinbase-16-books.json',
    'coinbase-17-budget-probe.json',
    'coinbase-18-lost-response.json',
    'coinbase-19-restart-precondition.json',
    'coinbase-20-after-restart.json',
    'coinbase-21-paper.json',
    'coinbase-22-lost-request.json',
    'coinbase-23-parity-off.json',
    'coinbase-24-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: {
    kind: 'verification-entry',
    venueConfiguration: baseVenueConfiguration(),
    coinbaseConfiguration: coinbaseExchangeConfiguration,
  },
  phases: { mutation: runCoinbaseExchangeLifecycle },
};
