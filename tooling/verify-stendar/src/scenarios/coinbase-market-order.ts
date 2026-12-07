import type {
  CoinbaseFixtureConfigurationInput,
  CoinbaseFixtureOrdersRecord,
} from '@stendar/verification-venue/coinbase';
import { z } from 'zod';

import {
  coinbaseFixtureProductId as productId,
  coinbaseFixtureReader,
  enableLiveArguments,
  enableLiveAtTerminal,
  generateCoinbaseFixtureKey,
  rememberCoinbaseFixtureKey,
} from '../coinbase-fixture-support.js';
import {
  approveAtTerminal,
  auditVerified,
  baseVenueConfiguration,
  booksItems,
  commandEvidence,
  createAgentSession,
  enroll,
  financialAgentScopes,
  freshIdentity,
  issueAgent,
  observedStdout,
  outputKind,
  runHuman,
  trustedClockDeadlineMilliseconds,
  waitFor,
  waitForTrustedClock,
} from '../financial-support.js';
import { openMcpStdioSession, type McpToolCallEvidence } from '../mcp-stdio-client.js';
import { recordOf, sameAmount, serialized, textOf, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtMcpEntry, builtVerificationDaemonEntry } from '../types.js';
import { exchangeProtocol, scratchMcpLaunch, writeCredentialFile } from './mcp-stdio-slice.js';

const portfolioUuid = '4f1c8a27-6d3e-4b95-a0c2-7e8d9b1f3a56';
const accountId = `coinbase:fixture:${portfolioUuid}`;
const rail = 'verification_fixture';
const connectionLabel = 'Verifier market orders';
const agentCredentialName = 'verifier-market-agent';
const agentMcpStderrArtifact = 'market-05-agent-mcp-stderr.log';

const fixtureQuote = { bid: '59990', ask: '60010' } as const;

const defaultWorstPriceMargin = '0.01';

const marketBuy = {
  quoteNotional: '60.6101',
  worstPrice: '60610',
  quantity: '0.001',
  fill: { size: '0.001', price: '60010', commission: '0.36006' },
} as const;

const daemonSetWorstPrice = `Worst price set by: "Stendar, from the ask of ${fixtureQuote.ask} USD plus a 1% margin"`;

const humanBuy = { quoteNotional: '60.1', worstPrice: '60100' } as const;

const marketSell = {
  quantity: '0.001',
  worstPrice: '59900',
  fill: { size: '0.001', price: '59990', commission: '0.35994' },
} as const;

const fixtureKey = generateCoinbaseFixtureKey();
const fixture = coinbaseFixtureReader('coinbase-market-order');

const coinbaseMarketConfiguration: CoinbaseFixtureConfigurationInput = {
  keys: [{ keyName: fixtureKey.keyName, publicKeyPem: fixtureKey.publicKeyPem }],
  portfolio: { uuid: portfolioUuid, type: 'DEFAULT' },
  permissions: { canView: true, canTrade: true, canTransfer: false },
  balances: [
    [
      { currency: 'USD', available: '10000', hold: '0' },
      { currency: 'BTC', available: '0', hold: '0' },
    ],
  ],
  products: [
    {
      productId,
      baseIncrement: '0.00000001',
      baseMinimumSize: '0.00000001',
      quoteIncrement: '0.01',
      priceIncrement: '1',
    },
  ],
  feeRates: { maker: '0.004', taker: '0.006' },
  tickers: { [productId]: fixtureQuote },
  orders: [
    { fills: [marketBuy.fill], finalStatus: 'FILLED' },
    { fills: [marketSell.fill], finalStatus: 'FILLED' },
  ],
  faults: [],
  cancellation: 'confirm',
};

const observationWaitMilliseconds = 30_000;
const fillWaitMilliseconds = 60_000;

type FixtureOrder = CoinbaseFixtureOrdersRecord['orders'][number];
type FixtureOrderView = Pick<FixtureOrder, 'side' | 'orderType' | 'size' | 'limitPrice'>;

export interface MarketTradeObservation {
  readonly actionId: string | null;
  readonly planKind: string;
  readonly planQuantity: string | null;
  readonly proposeKind: string;
  readonly decisionOutcome: string | null;
  readonly finalState: string;
  readonly filledQuantity: string | null;
  readonly createRequests: number;
  readonly fixtureOrder: FixtureOrderView | null;
}

export interface AgentPricingObservation {
  readonly listedAccountId: string | null;
  readonly quote: { readonly bid: string | null; readonly ask: string | null };
  readonly priceBound: string | null;
  readonly priceBoundSetBy: string | null;
  readonly priceBoundQuote: string | null;
  readonly priceBoundMargin: string | null;
  readonly approvalNamesSource: boolean;
}

interface ControlDenial {
  readonly proposeKind: string;
  readonly deniedState: string | null;
  readonly deniedCode: string | null;
  readonly createRequests: number;
}

export interface CoinbaseMarketOrderObservation {
  readonly initialAuditVerified: boolean;
  readonly connection: {
    readonly exitCode: number | null;
    readonly rail: string | null;
    readonly state: string | null;
    readonly booksAccountId: string | null;
    readonly observationHealth: string | null;
  };
  readonly enableLive: {
    readonly exitCode: number | null;
    readonly kind: string;
    readonly confirmed: boolean;
    readonly liveOrderTypes: readonly string[];
  };
  readonly buy: MarketTradeObservation;
  readonly agentPricing: AgentPricingObservation;
  readonly sell: MarketTradeObservation;
  readonly listedActions: readonly { readonly actionId: string; readonly state: string }[];
  readonly shownActionState: string | null;
  readonly books: {
    readonly fills: readonly { readonly quantity: string; readonly price: string }[];
    readonly fees: readonly string[];
    readonly orders: number;
  };
  readonly globalStop: ControlDenial & {
    readonly stopAuthorityKind: string;
    readonly resumeAuthorityKind: string;
    readonly stopKind: string;
    readonly resumeKind: string;
  };
  readonly humanCancel: {
    readonly stateBeforeCancel: string | null;
    readonly cancelExitCode: number | null;
    readonly finalState: string | null;
    readonly createRequests: number;
  };
  readonly liveDisabled: ControlDenial & {
    readonly disableKind: string;
    readonly liveExecutionEnabled: boolean | null;
    readonly deniedField: string | null;
  };
  readonly finalAuditVerified: boolean;
}

const tradeFailures = (
  label: string,
  trade: MarketTradeObservation,
  expected: {
    readonly side: FixtureOrder['side'];
    readonly quantity: string;
    readonly worstPrice: string;
  },
): string[] => {
  const failures: string[] = [];
  if (trade.planKind !== 'planned') failures.push(`${label} plan was ${trade.planKind}`);
  if (!sameAmount(trade.planQuantity, expected.quantity)) {
    failures.push(
      `${label} plan quantity was ${String(trade.planQuantity)}, expected ${expected.quantity}`,
    );
  }
  if (trade.proposeKind !== 'accepted') failures.push(`${label} proposal was ${trade.proposeKind}`);
  if (trade.decisionOutcome !== 'approved_once') {
    failures.push(`${label} decision was ${String(trade.decisionOutcome)}, expected approved_once`);
  }
  if (trade.finalState !== 'succeeded') {
    failures.push(`${label} action ended ${trade.finalState}, expected succeeded`);
  }
  if (!sameAmount(trade.filledQuantity, expected.quantity)) {
    failures.push(`${label} filled ${String(trade.filledQuantity)}, expected ${expected.quantity}`);
  }
  if (trade.createRequests !== 1) {
    failures.push(
      `${label} sent ${trade.createRequests} create requests to the fixture, expected 1`,
    );
  }
  const order = trade.fixtureOrder;
  if (
    order === null ||
    order.side !== expected.side ||
    order.orderType !== 'SOR_LIMIT_IOC' ||
    !sameAmount(order.size, expected.quantity) ||
    !sameAmount(order.limitPrice, expected.worstPrice)
  ) {
    failures.push(
      `${label} reached the fixture as ${JSON.stringify(order)}, expected a ${expected.side} SOR_LIMIT_IOC order of ${expected.quantity} limited at the worst price ${expected.worstPrice}`,
    );
  }
  return failures;
};

const connectionFailures = (observed: CoinbaseMarketOrderObservation): string[] => {
  const { connection, enableLive } = observed;
  const failures: string[] = [];
  if (connection.exitCode !== 0)
    failures.push(`connections add exited ${String(connection.exitCode)}`);
  if (connection.rail !== rail) failures.push(`the connection rail was ${String(connection.rail)}`);
  if (connection.state !== 'active') {
    failures.push(`the connection was ${String(connection.state)}, expected active`);
  }
  if (connection.booksAccountId !== accountId) {
    failures.push(
      `the connection books account was ${String(connection.booksAccountId)}, expected the fixture portfolio ${accountId}`,
    );
  }
  if (connection.observationHealth !== 'healthy') {
    failures.push(
      `the connection observation was ${String(connection.observationHealth)}, expected healthy`,
    );
  }
  if (enableLive.exitCode !== 0 || enableLive.kind !== 'capability-controls-changed') {
    failures.push(
      `enable-live exited ${String(enableLive.exitCode)} with ${enableLive.kind}, expected 0 with capability-controls-changed`,
    );
  }
  if (!enableLive.confirmed) failures.push('enable-live did not ask for enable at the terminal');
  if (enableLive.liveOrderTypes.join(',') !== 'market') {
    failures.push(
      `the live order types were ${enableLive.liveOrderTypes.join(',')}, expected market`,
    );
  }
  return failures;
};

const agentPricingFailures = ({ agentPricing }: CoinbaseMarketOrderObservation): string[] => {
  const failures: string[] = [];
  if (agentPricing.listedAccountId !== accountId) {
    failures.push(
      `the agent's connections.list query gave the account ${String(agentPricing.listedAccountId)}, expected ${accountId}`,
    );
  }
  if (
    !sameAmount(agentPricing.quote.bid, fixtureQuote.bid) ||
    !sameAmount(agentPricing.quote.ask, fixtureQuote.ask)
  ) {
    failures.push(
      `the agent's exchange.quote.read query gave bid ${String(agentPricing.quote.bid)} and ask ${String(agentPricing.quote.ask)}, expected ${fixtureQuote.bid} and ${fixtureQuote.ask}`,
    );
  }
  if (
    !sameAmount(agentPricing.priceBound, marketBuy.worstPrice) ||
    agentPricing.priceBoundSetBy !== 'stendar' ||
    !sameAmount(agentPricing.priceBoundQuote, fixtureQuote.ask) ||
    !sameAmount(agentPricing.priceBoundMargin, defaultWorstPriceMargin)
  ) {
    failures.push(
      `the text result of the plan the agent gave no worst price had the price bound ${String(agentPricing.priceBound)} set by ${String(agentPricing.priceBoundSetBy)} from the quote ${String(agentPricing.priceBoundQuote)} and the margin ${String(agentPricing.priceBoundMargin)}, expected ${marketBuy.worstPrice} set by stendar from the ask ${fixtureQuote.ask} and the margin ${defaultWorstPriceMargin}`,
    );
  }
  if (!agentPricing.approvalNamesSource) {
    failures.push(`the approval terms did not show ${daemonSetWorstPrice}`);
  }
  return failures;
};

const sameAmounts = (actual: readonly string[], expected: readonly string[]): boolean => {
  const unmatched = [...expected];
  return (
    actual.length === expected.length &&
    actual.every((amount) => {
      const index = unmatched.findIndex((candidate) => sameAmount(amount, candidate));
      if (index < 0) return false;
      unmatched.splice(index, 1);
      return true;
    })
  );
};

const actionsFailures = (observed: CoinbaseMarketOrderObservation): string[] => {
  const failures: string[] = [];
  const succeeded = observed.listedActions.filter((action) => action.state === 'succeeded');
  if (succeeded.length !== 2) {
    failures.push(`stendar actions list showed ${succeeded.length} succeeded actions, expected 2`);
  }
  if (observed.shownActionState !== 'succeeded') {
    failures.push(
      `stendar actions show read ${String(observed.shownActionState)}, expected succeeded`,
    );
  }
  const expectedFills = [marketBuy.fill, marketSell.fill];
  const fillsMatch =
    observed.books.fills.length === expectedFills.length &&
    expectedFills.every((expected) =>
      observed.books.fills.some(
        (fill) =>
          sameAmount(fill.quantity, expected.size) && sameAmount(fill.price, expected.price),
      ),
    );
  if (!fillsMatch) {
    failures.push(
      `the books fills were ${JSON.stringify(observed.books.fills)}, expected ${JSON.stringify(expectedFills.map(({ size, price }) => ({ quantity: size, price })))}`,
    );
  }
  const expectedFees = [marketBuy.fill.commission, marketSell.fill.commission];
  if (!sameAmounts(observed.books.fees, expectedFees)) {
    failures.push(
      `the books fees were ${observed.books.fees.join(', ')}, expected ${expectedFees.join(', ')}`,
    );
  }
  if (observed.books.orders !== 2)
    failures.push(`the books held ${observed.books.orders} orders, expected 2`);
  return failures;
};

const denialFailures = (
  label: string,
  denial: ControlDenial,
  expectedCode: string,
): readonly string[] => [
  ...(denial.proposeKind === 'accepted' &&
  denial.deniedState === 'denied' &&
  denial.deniedCode === expectedCode
    ? []
    : [
        `the proposal ${label} was ${denial.proposeKind} and ${String(denial.deniedState)} with ${String(denial.deniedCode)}, expected an accepted proposal denied with ${expectedCode}`,
      ]),
  ...(denial.createRequests === 0
    ? []
    : [`the fixture received ${denial.createRequests} create requests ${label}`]),
];

const globalStopFailures = (observed: CoinbaseMarketOrderObservation): string[] => {
  const stop = observed.globalStop;
  const failures: string[] = [];
  for (const [label, kind] of [
    ['stop authority', stop.stopAuthorityKind],
    ['resume authority', stop.resumeAuthorityKind],
  ] as const) {
    if (kind !== 'emergency-authority-granted') {
      failures.push(
        `emergency authority for ${label} printed ${kind}, expected emergency-authority-granted`,
      );
    }
  }
  if (stop.stopKind !== 'stopped')
    failures.push(`emergency stop printed ${stop.stopKind}, expected stopped`);
  failures.push(...denialFailures('during the global stop', stop, 'EMERGENCY_STOP'));
  if (stop.resumeKind !== 'resumed')
    failures.push(`emergency resume printed ${stop.resumeKind}, expected resumed`);
  return failures;
};

const humanCancelFailures = (observed: CoinbaseMarketOrderObservation): string[] => {
  const cancel = observed.humanCancel;
  const failures: string[] = [];
  if (cancel.stateBeforeCancel !== 'awaiting_approval') {
    failures.push(
      `the proposal after resume was ${String(cancel.stateBeforeCancel)}, expected awaiting_approval`,
    );
  }
  if (cancel.cancelExitCode !== 0)
    failures.push(`stendar actions cancel exited ${String(cancel.cancelExitCode)}`);
  if (cancel.finalState !== 'cancelled') {
    failures.push(`the cancelled action ended ${String(cancel.finalState)}, expected cancelled`);
  }
  if (cancel.createRequests !== 0) {
    failures.push(
      `the fixture received ${cancel.createRequests} create requests for the cancelled action`,
    );
  }
  return failures;
};

const liveDisabledFailures = (observed: CoinbaseMarketOrderObservation): string[] => {
  const disabled = observed.liveDisabled;
  const failures: string[] = [];
  if (disabled.disableKind !== 'narrowed') {
    failures.push(`capability-controls disable printed ${disabled.disableKind}, expected narrowed`);
  }
  if (disabled.liveExecutionEnabled !== false) {
    failures.push(
      `capability-controls show read liveExecutionEnabled ${String(disabled.liveExecutionEnabled)} after disable, expected false`,
    );
  }
  failures.push(
    ...denialFailures('after live trading was disabled', disabled, 'CAPABILITY_CONTROL_DENIED'),
  );
  if (disabled.deniedField !== 'liveExecutionEnabled') {
    failures.push(
      `the denial named the control ${String(disabled.deniedField)}, expected liveExecutionEnabled`,
    );
  }
  return failures;
};

export const coinbaseMarketOrderInvariants = (
  observed: CoinbaseMarketOrderObservation,
): InvariantResult[] => [
  verdict('market-connection-added-and-enabled', connectionFailures(observed)),
  verdict(
    'market-agent-buy-by-quote-notional',
    tradeFailures('the agent market buy', observed.buy, {
      side: 'BUY',
      quantity: marketBuy.quantity,
      worstPrice: marketBuy.worstPrice,
    }),
  ),
  verdict('market-agent-finds-account-and-worst-price', agentPricingFailures(observed)),
  verdict(
    'market-human-sell-by-quantity',
    tradeFailures('the human market sell', observed.sell, {
      side: 'SELL',
      quantity: marketSell.quantity,
      worstPrice: marketSell.worstPrice,
    }),
  ),
  verdict('market-actions-and-books', actionsFailures(observed)),
  verdict('market-global-stop-denies', globalStopFailures(observed)),
  verdict('market-human-cancel', humanCancelFailures(observed)),
  verdict('market-live-disabled-denies', liveDisabledFailures(observed)),
  verdict('market-audit-intact', [
    ...(observed.initialAuditVerified ? [] : ['initial audit chain did not verify']),
    ...(observed.finalAuditVerified ? [] : ['final audit chain did not verify']),
  ]),
];

const showAction = async (context: ScenarioContext, actionId: string) => {
  const shown = await runHuman(context, ['actions', 'show', actionId]);
  const action = recordOf(recordOf(shown.output)?.action);
  const blocker = recordOf(action?.blocker);
  return {
    result: shown.result,
    state: textOf(action?.state),
    filledQuantity: textOf(recordOf(action?.financialResult)?.filledQuantity),
    blockerCode: textOf(blocker?.code),
    blockerField: textOf(recordOf(recordOf(blocker?.details)?.control)?.field),
  };
};

const waitForState = (
  context: ScenarioContext,
  actionId: string,
  states: readonly string[],
  timeoutMilliseconds: number,
) =>
  waitFor(
    `action ${actionId} did not reach ${states.join(' or ')}`,
    () => showAction(context, actionId),
    (read) => read.state !== null && states.includes(read.state),
    timeoutMilliseconds,
  );

type ProposalAttempt =
  | {
      readonly kind: 'proposed';
      readonly planKind: string;
      readonly planQuantity: string | null;
      readonly proposeKind: string;
      readonly actionId: string;
      readonly evidence: unknown;
    }
  | {
      readonly kind: 'not-proposed';
      readonly planKind: string;
      readonly planQuantity: string | null;
      readonly proposeKind: string;
      readonly evidence: unknown;
    };

type HumanPlanTerms =
  | { readonly side: 'buy'; readonly quoteNotional: string; readonly worstPrice: string }
  | { readonly side: 'sell'; readonly quantity: string; readonly worstPrice: string };

const humanPlanArguments = (connectionId: string, terms: HumanPlanTerms): readonly string[] => [
  'exchange',
  'plan',
  '--binding',
  connectionId,
  '--account',
  accountId,
  '--side',
  terms.side,
  '--base',
  'BTC',
  '--quote',
  'USD',
  ...(terms.side === 'buy'
    ? ['--quote-notional', terms.quoteNotional]
    : ['--quantity', terms.quantity]),
  '--order-type',
  'market',
  '--worst-price',
  terms.worstPrice,
  '--time-in-force',
  'immediate_or_cancel',
  '--posture',
  rail,
];

const humanPlanAndPropose = async (
  context: ScenarioContext,
  connectionId: string,
  terms: HumanPlanTerms,
  explanation: string,
): Promise<ProposalAttempt> => {
  const planned = await runHuman(context, humanPlanArguments(connectionId, terms));
  const plan = recordOf(planned.output);
  const planId = textOf(plan?.planId);
  const planDigest = textOf(plan?.planDigest);
  const planKind = outputKind(planned.output, `exit ${String(planned.result.status)}`);
  const planQuantity = textOf(recordOf(plan?.preview)?.quantity);
  if (planId === null || planDigest === null) {
    return {
      kind: 'not-proposed',
      planKind,
      planQuantity,
      proposeKind: 'not-proposed',
      evidence: { plan: commandEvidence(planned.result) },
    };
  }
  const proposed = await runHuman(context, [
    'exchange',
    'propose',
    planId,
    '--digest',
    planDigest,
    '--explanation',
    explanation,
  ]);
  const proposeKind = outputKind(proposed.output, `exit ${String(proposed.result.status)}`);
  const actionId = textOf(recordOf(recordOf(proposed.output)?.action)?.id);
  const evidence = {
    plan: commandEvidence(planned.result),
    propose: commandEvidence(proposed.result),
  };
  return actionId === null
    ? { kind: 'not-proposed', planKind, planQuantity, proposeKind, evidence }
    : { kind: 'proposed', planKind, planQuantity, proposeKind, actionId, evidence };
};

const toolResult = (call: McpToolCallEvidence): Readonly<Record<string, unknown>> | undefined =>
  recordOf(recordOf(call.structuredContent)?.result);

const listedConnectionSchema = z.object({
  items: z.array(z.object({ connectionId: z.string(), accountId: z.string() }).loose()),
});

const quoteSchema = z.object({ kind: z.literal('quote'), bid: z.string(), ask: z.string() });

const textPreviewSchema = z.object({
  result: z.object({
    preview: z.object({
      priceBound: z.string(),
      priceBoundSetBy: z.string(),
      priceBoundQuote: z.string().nullable(),
      priceBoundMargin: z.string().nullable(),
    }),
  }),
});

type AgentPricing = Omit<AgentPricingObservation, 'approvalNamesSource'>;

const answerOf = <T>(schema: z.ZodType<T>, call: McpToolCallEvidence, query: string): T => {
  const parsed = schema.safeParse(toolResult(call));
  if (!parsed.success) {
    throw new Error(
      `the agent's ${query} returned ${JSON.stringify(call.structuredContent ?? null)}`,
    );
  }
  return parsed.data;
};

const unplannedBound = {
  priceBound: null,
  priceBoundSetBy: null,
  priceBoundQuote: null,
  priceBoundMargin: null,
} as const;

const plannedBound = (planned: McpToolCallEvidence) => {
  const parsed = textPreviewSchema.safeParse(JSON.parse(planned.text));
  if (!parsed.success) {
    throw new Error(`the text result of the agent's planned exchange.plan was ${planned.text}`);
  }
  const { priceBound, priceBoundSetBy, priceBoundQuote, priceBoundMargin } =
    parsed.data.result.preview;
  return { priceBound, priceBoundSetBy, priceBoundQuote, priceBoundMargin };
};

const agentPlanAndPropose = async (
  context: ScenarioContext,
  connectionId: string,
): Promise<{ readonly attempt: ProposalAttempt; readonly pricing: AgentPricing }> => {
  const session = await openMcpStdioSession(
    scratchMcpLaunch(context, {
      credential: agentCredentialName,
      protocol: exchangeProtocol,
      stderrArtifact: agentMcpStderrArtifact,
    }),
  );
  try {
    const listed = await session.callTool({
      name: 'stendar_query',
      arguments: { kind: 'connections.list' },
    });
    const connection = answerOf(
      listedConnectionSchema,
      listed,
      'connections.list query',
    ).items.find((item) => item.connectionId === connectionId);
    const listedAccountId = connection?.accountId ?? null;
    const terms = {
      bindingId: connection?.connectionId ?? connectionId,
      accountId: listedAccountId ?? accountId,
      baseAsset: 'BTC',
      quoteAsset: 'USD',
    };
    const quoted = await session.callTool({
      name: 'stendar_query',
      arguments: { kind: 'exchange.quote.read', arguments: terms },
    });
    const planned = await session.callTool({
      name: 'stendar_exchange_plan',
      arguments: {
        ...terms,
        side: 'buy',
        orderType: 'market',
        timeInForce: 'immediate_or_cancel',
        executionPosture: rail,
        quoteNotional: marketBuy.quoteNotional,
      },
    });
    const quote = answerOf(quoteSchema, quoted, 'exchange.quote.read query');
    const plan = toolResult(planned);
    const planKind = planned.isError ? 'tool-error' : (textOf(plan?.kind) ?? 'unparsed');
    const pricing: AgentPricing = {
      listedAccountId,
      quote: { bid: quote.bid, ask: quote.ask },
      ...(planKind === 'planned' ? plannedBound(planned) : unplannedBound),
    };
    const planQuantity = textOf(recordOf(plan?.preview)?.quantity);
    const planId = textOf(plan?.planId);
    const planDigest = textOf(plan?.planDigest);
    const found = { list: listed, quote: quoted, plan: planned };
    if (planId === null || planDigest === null) {
      return {
        pricing,
        attempt: {
          kind: 'not-proposed',
          planKind,
          planQuantity,
          proposeKind: 'not-proposed',
          evidence: found,
        },
      };
    }
    const proposed = await session.callTool({
      name: 'stendar_plan_propose',
      arguments: {
        idempotencyKey: freshIdentity('market-agent-buy').idempotencyKey,
        planId,
        planDigest,
      },
    });
    const proposal = toolResult(proposed);
    const proposeKind = proposed.isError ? 'tool-error' : (textOf(proposal?.kind) ?? 'unparsed');
    const actionId = textOf(recordOf(proposal?.action)?.id);
    const evidence = { ...found, propose: proposed };
    return {
      pricing,
      attempt:
        actionId === null
          ? { kind: 'not-proposed', planKind, planQuantity, proposeKind, evidence }
          : { kind: 'proposed', planKind, planQuantity, proposeKind, actionId, evidence },
    };
  } finally {
    await session.close();
  }
};

const lastFixtureOrder = async (context: ScenarioContext): Promise<FixtureOrderView | null> => {
  const order = (await fixture.orders(context)).orders.at(-1);
  if (order === undefined) return null;
  const { side, orderType, size, limitPrice } = order;
  return { side, orderType, size, limitPrice };
};

const approveAndSettle = async (
  context: ScenarioContext,
  attempt: ProposalAttempt,
  artifacts: { readonly proposal: string; readonly settlement: string },
): Promise<{ readonly trade: MarketTradeObservation; readonly approvalTranscript: string }> => {
  context.writeEvidence(artifacts.proposal, serialized(attempt.evidence));
  const proposal = {
    planKind: attempt.planKind,
    planQuantity: attempt.planQuantity,
    proposeKind: attempt.proposeKind,
  };
  if (attempt.kind === 'not-proposed') {
    context.writeEvidence(artifacts.settlement, serialized({ settled: null }));
    return {
      approvalTranscript: '',
      trade: {
        ...proposal,
        actionId: null,
        decisionOutcome: null,
        finalState: 'not-proposed',
        filledQuantity: null,
        createRequests: 0,
        fixtureOrder: null,
      },
    };
  }
  const createsBefore = await fixture.createRequests(context);
  const decided = await approveAtTerminal(context, [
    'proposals',
    'decide',
    attempt.actionId,
    '--approve',
  ]);
  const final = await waitForState(
    context,
    attempt.actionId,
    ['succeeded', 'failed', 'denied', 'partially_succeeded', 'reconciliation_required'],
    fillWaitMilliseconds,
  );
  const fixtureOrder = await lastFixtureOrder(context);
  const createsAfter = await fixture.createRequests(context);
  context.writeEvidence(
    artifacts.settlement,
    serialized({
      decide: commandEvidence(decided.result),
      final: commandEvidence(final.result),
      fixtureOrder,
    }),
  );
  return {
    approvalTranscript: decided.result.stderr,
    trade: {
      ...proposal,
      actionId: attempt.actionId,
      decisionOutcome: textOf(recordOf(decided.output)?.outcome),
      finalState: final.state ?? 'unparsed',
      filledQuantity: final.filledQuantity,
      createRequests: createsAfter - createsBefore,
      fixtureOrder,
    },
  };
};

const addConnection = async (context: ScenarioContext) => {
  const added = await context.startCli(
    [
      'connections',
      'add',
      'coinbase',
      '--rail',
      rail,
      '--label',
      connectionLabel,
      '--key-name',
      fixtureKey.keyName,
      '--settlement-asset',
      'USD',
      '--key-fd',
      '3',
      '--automation',
    ],
    { input: `${context.passphrase}\n`, inputDescriptor: fixtureKey.privateKeyPem },
  ).result;
  context.writeEvidence('market-03-connection-add.json', commandEvidence(added));
  const connectionId = textOf(recordOf(recordOf(observedStdout(added))?.connection)?.connectionId);
  if (added.status !== 0 || connectionId === null) {
    throw new Error(`stendar connections add coinbase exited ${String(added.status)}`);
  }
  const shown = await waitFor(
    'the connection never observed the fixture portfolio',
    async () =>
      recordOf(
        recordOf((await runHuman(context, ['connections', 'show', connectionId])).output)
          ?.connection,
      ),
    (read) => textOf(recordOf(read?.observation)?.lastSuccessAt) !== null,
    observationWaitMilliseconds,
  );
  return {
    connectionId,
    observation: {
      exitCode: added.status,
      rail: textOf(shown?.rail),
      state: textOf(shown?.state),
      booksAccountId: textOf(recordOf(shown?.accountBinding)?.booksAccountId),
      observationHealth: textOf(recordOf(shown?.observation)?.health),
    },
  };
};

const readControls = async (context: ScenarioContext, connectionId: string) => {
  const shown = await runHuman(context, ['capability-controls', 'show', connectionId]);
  return { result: shown.result, document: recordOf(recordOf(shown.output)?.document) };
};

const enableLive = async (context: ScenarioContext, connectionId: string) => {
  const enabled = await enableLiveAtTerminal(
    context,
    enableLiveArguments({ connectionId, orderTypes: ['market'] }),
  );
  const shown = await readControls(context, connectionId);
  context.writeEvidence(
    'market-04-enable-live.json',
    serialized({
      status: enabled.status,
      stdout: enabled.stdout,
      controls: commandEvidence(shown.result),
    }),
  );
  const liveOrderTypes = z.array(z.string()).safeParse(shown.document?.liveOrderTypes);
  if (!liveOrderTypes.success) {
    throw new Error('stendar capability-controls show printed no live order types');
  }
  return {
    exitCode: enabled.status,
    kind: outputKind(enabled.output, `exit ${String(enabled.status)}`),
    confirmed: enabled.confirmed,
    liveOrderTypes: liveOrderTypes.data,
  };
};

const listedActionsSchema = z.array(z.object({ id: z.string(), state: z.string() }).loose());
const listedFillsSchema = z.array(z.object({ quantity: z.string(), price: z.string() }).loose());
const listedFeesSchema = z.array(z.object({ amount: z.string() }).loose());

const actionsAndBooks = async (context: ScenarioContext, shownActionId: string | null) => {
  const listed = await runHuman(context, ['actions', 'list']);
  const actions = listedActionsSchema.safeParse(recordOf(listed.output)?.actions);
  if (listed.result.status !== 0 || !actions.success) {
    throw new Error('stendar actions list listed no actions');
  }
  const shown = shownActionId === null ? null : await showAction(context, shownActionId);
  const orders = await booksItems(context, 'orders');
  const fills = await booksItems(context, 'fills');
  const fees = await booksItems(context, 'fees');
  context.writeEvidence(
    'market-09-actions-books.json',
    serialized({
      list: commandEvidence(listed.result),
      show: shown === null ? null : commandEvidence(shown.result),
      orders: orders.evidence,
      fills: fills.evidence,
      fees: fees.evidence,
    }),
  );
  const fillItems = listedFillsSchema.safeParse(fills.items);
  const feeItems = listedFeesSchema.safeParse(fees.items);
  if (!fillItems.success || !feeItems.success) {
    throw new Error('stendar books listed fills or fees without their amounts');
  }
  return {
    listedActions: actions.data.map(({ id, state }) => ({ actionId: id, state })),
    shownActionState: shown?.state ?? null,
    books: {
      orders: orders.items.length,
      fills: fillItems.data.map(({ quantity, price }) => ({ quantity, price })),
      fees: feeItems.data.map(({ amount }) => amount),
    },
  };
};

const deniedProposal = async (
  context: ScenarioContext,
  connectionId: string,
  explanation: string,
  artifact: string,
) => {
  const createsBefore = await fixture.createRequests(context);
  const attempt = await humanPlanAndPropose(
    context,
    connectionId,
    { side: 'buy', ...humanBuy },
    explanation,
  );
  const denied = attempt.kind === 'proposed' ? await showAction(context, attempt.actionId) : null;
  const createsAfter = await fixture.createRequests(context);
  context.writeEvidence(
    artifact,
    serialized({
      attempt: attempt.evidence,
      action: denied === null ? null : commandEvidence(denied.result),
    }),
  );
  return {
    proposeKind: attempt.proposeKind,
    deniedState: denied?.state ?? null,
    deniedCode: denied?.blockerCode ?? null,
    deniedField: denied?.blockerField ?? null,
    createRequests: createsAfter - createsBefore,
  };
};

const globalStopFlow = async (context: ScenarioContext, connectionId: string) => {
  const authority = (capability: 'stop' | 'resume') =>
    runHuman(context, ['emergency', 'authority', '--capability', capability, '--scope', 'global']);
  const stopAuthority = await authority('stop');
  const resumeAuthority = await authority('resume');
  const stopped = await runHuman(context, ['emergency', 'stop', '--scope', 'global']);
  context.writeEvidence(
    'market-10-global-stop.json',
    serialized({
      stopAuthority: commandEvidence(stopAuthority.result),
      resumeAuthority: commandEvidence(resumeAuthority.result),
      stop: commandEvidence(stopped.result),
    }),
  );
  const denial = await deniedProposal(
    context,
    connectionId,
    'Verifier market buy during a global stop',
    'market-11-stopped-proposal.json',
  );
  const resumed = await runHuman(context, ['emergency', 'resume', '--scope', 'global']);
  context.writeEvidence('market-12-global-resume.json', commandEvidence(resumed.result));
  return {
    proposeKind: denial.proposeKind,
    deniedState: denial.deniedState,
    deniedCode: denial.deniedCode,
    createRequests: denial.createRequests,
    stopAuthorityKind: outputKind(stopAuthority.output, 'unparsed'),
    resumeAuthorityKind: outputKind(resumeAuthority.output, 'unparsed'),
    stopKind: outputKind(stopped.output, `exit ${String(stopped.result.status)}`),
    resumeKind: outputKind(resumed.output, `exit ${String(resumed.result.status)}`),
  };
};

const humanCancelFlow = async (context: ScenarioContext, connectionId: string) => {
  const createsBefore = await fixture.createRequests(context);
  const attempt = await humanPlanAndPropose(
    context,
    connectionId,
    { side: 'buy', ...humanBuy },
    'Verifier market buy the human cancels',
  );
  if (attempt.kind === 'not-proposed') {
    context.writeEvidence('market-13-human-cancel.json', serialized(attempt.evidence));
    return {
      stateBeforeCancel: null,
      cancelExitCode: null,
      finalState: null,
      createRequests: (await fixture.createRequests(context)) - createsBefore,
    };
  }
  const waiting = await showAction(context, attempt.actionId);
  const cancelled = await runHuman(context, ['actions', 'cancel', attempt.actionId]);
  const final = await waitForState(
    context,
    attempt.actionId,
    ['cancelled', 'succeeded', 'failed', 'denied'],
    fillWaitMilliseconds,
  );
  const createsAfter = await fixture.createRequests(context);
  context.writeEvidence(
    'market-13-human-cancel.json',
    serialized({
      attempt: attempt.evidence,
      waiting: commandEvidence(waiting.result),
      cancel: commandEvidence(cancelled.result),
      final: commandEvidence(final.result),
    }),
  );
  return {
    stateBeforeCancel: waiting.state,
    cancelExitCode: cancelled.result.status,
    finalState: final.state,
    createRequests: createsAfter - createsBefore,
  };
};

const liveDisabledFlow = async (context: ScenarioContext, connectionId: string) => {
  const disabled = await runHuman(context, ['capability-controls', 'disable', connectionId]);
  const shown = await readControls(context, connectionId);
  context.writeEvidence(
    'market-14-live-disabled.json',
    serialized({
      disable: commandEvidence(disabled.result),
      controls: commandEvidence(shown.result),
    }),
  );
  const denial = await deniedProposal(
    context,
    connectionId,
    'Verifier market buy after live trading was disabled',
    'market-15-disabled-proposal.json',
  );
  const liveExecutionEnabled = shown.document?.liveExecutionEnabled;
  return {
    ...denial,
    disableKind: outputKind(disabled.output, `exit ${String(disabled.result.status)}`),
    liveExecutionEnabled: typeof liveExecutionEnabled === 'boolean' ? liveExecutionEnabled : null,
  };
};

const runCoinbaseMarketOrder = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  fixture.requireFixture(context);
  rememberCoinbaseFixtureKey(context, fixtureKey);

  context.writeEvidence('market-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'market-02-audit-initial.json',
    serialized({ verified: initialAuditVerified }),
  );
  const agent = await issueAgent(context, 'Verifier market agent', [
    ...financialAgentScopes,
    'connections:read',
  ]);
  writeCredentialFile(context, agent.secret, agentCredentialName);
  await waitForTrustedClock(
    createAgentSession(context, agent.secret),
    trustedClockDeadlineMilliseconds,
  );

  const added = await addConnection(context);
  const { connectionId } = added;
  const enabled = await enableLive(context, connectionId);
  const agentBuy = await agentPlanAndPropose(context, connectionId);
  const { trade: buy, approvalTranscript } = await approveAndSettle(context, agentBuy.attempt, {
    proposal: 'market-05-agent-buy-plan-propose.json',
    settlement: 'market-06-buy-decide-final.json',
  });
  const agentPricing = {
    ...agentBuy.pricing,
    approvalNamesSource: approvalTranscript.includes(daemonSetWorstPrice),
  };
  context.writeEvidence(
    'market-06-buy-worst-price.json',
    serialized({ agentPricing, expectedApprovalTerm: daemonSetWorstPrice }),
  );
  const { trade: sell } = await approveAndSettle(
    context,
    await humanPlanAndPropose(
      context,
      connectionId,
      { side: 'sell', quantity: marketSell.quantity, worstPrice: marketSell.worstPrice },
      'Verifier market sell',
    ),
    {
      proposal: 'market-07-human-sell-plan-propose.json',
      settlement: 'market-08-sell-decide-final.json',
    },
  );
  const listed = await actionsAndBooks(context, buy.actionId);
  const globalStop = await globalStopFlow(context, connectionId);
  const humanCancel = await humanCancelFlow(context, connectionId);
  const liveDisabled = await liveDisabledFlow(context, connectionId);

  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence('market-16-audit-final.json', serialized({ verified: finalAuditVerified }));

  return coinbaseMarketOrderInvariants({
    initialAuditVerified,
    connection: added.observation,
    enableLive: enabled,
    buy,
    agentPricing,
    sell,
    ...listed,
    globalStop,
    humanCancel,
    liveDisabled,
    finalAuditVerified,
  });
};

export const coinbaseMarketOrderScenario: ScenarioModule = {
  name: 'coinbase-market-order',
  invariantIds: [
    'market-connection-added-and-enabled',
    'market-agent-buy-by-quote-notional',
    'market-agent-finds-account-and-worst-price',
    'market-human-sell-by-quantity',
    'market-actions-and-books',
    'market-global-stop-denies',
    'market-human-cancel',
    'market-live-disabled-denies',
    'market-audit-intact',
  ],
  prerequisites: [],
  entrypoints: [builtVerificationDaemonEntry, builtCliEntry, builtMcpEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: [
    'market-01-enrollment.json',
    'market-02-audit-initial.json',
    'market-03-connection-add.json',
    'market-04-enable-live.json',
    'market-05-agent-buy-plan-propose.json',
    agentMcpStderrArtifact,
    'market-06-buy-decide-final.json',
    'market-06-buy-worst-price.json',
    'market-07-human-sell-plan-propose.json',
    'market-08-sell-decide-final.json',
    'market-09-actions-books.json',
    'market-10-global-stop.json',
    'market-11-stopped-proposal.json',
    'market-12-global-resume.json',
    'market-13-human-cancel.json',
    'market-14-live-disabled.json',
    'market-15-disabled-proposal.json',
    'market-16-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: {
    kind: 'verification-entry',
    venueConfiguration: baseVenueConfiguration(),
    coinbaseConfiguration: coinbaseMarketConfiguration,
  },
  phases: { mutation: runCoinbaseMarketOrder },
};
