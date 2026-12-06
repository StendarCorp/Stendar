import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';

import type {
  CoinbaseFixtureConfigurationInput,
  CoinbaseFixtureOrdersRecord,
  CoinbaseFixtureRecord,
} from '@stendar/verification-venue/coinbase';
import { z } from 'zod';

import {
  approveAtTerminal,
  auditVerified,
  baseVenueConfiguration,
  commandEvidence,
  createAgentSession,
  enroll,
  issueAgent,
  observedStdout,
  outputKind,
  runHuman,
  trustedClockDeadlineMilliseconds,
  waitForTrustedClock,
  actionPollMilliseconds,
} from '../financial-support.js';
import { delay } from '../bounded-io.js';
import { recordOf, runCliAtTerminal, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtVerificationDaemonEntry } from '../types.js';

const portfolioUuid = '4f1c8a27-6d3e-4b95-a0c2-7e8d9b1f3a56';
const accountId = `coinbase:fixture:${portfolioUuid}`;
const rail = 'verification_fixture';
const productId = 'BTC-USD';
const connectionLabel = 'Verifier market orders';
const enablePrompt = 'Type enable to continue: ';

export const marketBuy = {
  quoteNotional: '60.1',
  worstPrice: '60100',
  quantity: '0.001',
  fill: { size: '0.001', price: '60010', commission: '0.36006' },
} as const;

export const marketSell = {
  quantity: '0.001',
  worstPrice: '59900',
  fill: { size: '0.001', price: '59990', commission: '0.35994' },
} as const;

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

const coinbaseMarketConfiguration: CoinbaseFixtureConfigurationInput = {
  keys: [{ keyName: generatedKey.keyName, publicKeyPem: generatedKey.publicKeyPem }],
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
    },
  ],
  feeRates: { maker: '0.004', taker: '0.006' },
  tickers: { [productId]: { bid: '59990', ask: '60010' } },
  orders: [
    { fills: [marketBuy.fill], finalStatus: 'FILLED' },
    { fills: [marketSell.fill], finalStatus: 'FILLED' },
  ],
  faults: [],
  cancellation: 'confirm',
};

const missingFixtureMessage =
  'coinbase-market-order needs the Coinbase fixture: its verification-entry daemon declares no coinbaseConfiguration';

const observationWaitMilliseconds = 30_000;
const fillWaitMilliseconds = 60_000;

export interface FixtureOrderView {
  readonly side: string;
  readonly orderType: string;
  readonly baseSize: string;
  readonly limitPrice: string | null;
}

export interface MarketTradeObservation {
  readonly actionId: string | null;
  readonly planKind: string;
  readonly planQuantity: string | null;
  readonly proposeKind: string;
  readonly decisionOutcome: string | null;
  readonly finalState: string;
  readonly filledQuantity: string | null;
  readonly fixtureOrder: FixtureOrderView | null;
}

export interface CoinbaseMarketOrderObservation {
  readonly initialAuditVerified: boolean;
  readonly connection: {
    readonly exitCode: number | null;
    readonly rail: string | null;
    readonly state: string | null;
    readonly observed: boolean;
  };
  readonly enableLive: {
    readonly exitCode: number | null;
    readonly kind: string;
    readonly confirmed: boolean;
    readonly liveOrderTypes: readonly string[];
  };
  readonly buy: MarketTradeObservation;
  readonly sell: MarketTradeObservation;
  readonly listedActions: readonly { readonly actionId: string; readonly state: string }[];
  readonly shownActionState: string | null;
  readonly books: {
    readonly fills: readonly string[];
    readonly fees: readonly string[];
    readonly orders: number;
  };
  readonly globalStop: {
    readonly stopAuthorityKind: string;
    readonly resumeAuthorityKind: string;
    readonly stopKind: string;
    readonly proposeKind: string;
    readonly deniedState: string | null;
    readonly deniedCode: string | null;
    readonly createRequestsWhileStopped: number;
    readonly resumeKind: string;
  };
  readonly humanCancel: {
    readonly stateBeforeCancel: string | null;
    readonly cancelExitCode: number | null;
    readonly finalState: string | null;
    readonly createRequests: number;
  };
  readonly finalAuditVerified: boolean;
}

const canonicalDecimal = (text: string): string | null => {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]*[1-9])?0*)?$/u.exec(text);
  if (match?.[1] === undefined) return null;
  return match[2] === undefined ? match[1] : `${match[1]}.${match[2]}`;
};

const sameAmount = (actual: string | null, expected: string): boolean =>
  actual !== null &&
  canonicalDecimal(actual) !== null &&
  canonicalDecimal(actual) === canonicalDecimal(expected);

const tradeFailures = (
  label: string,
  trade: MarketTradeObservation,
  expected: {
    readonly side: string;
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
  const order = trade.fixtureOrder;
  if (
    order === null ||
    order.side !== expected.side ||
    order.orderType !== 'SOR_LIMIT_IOC' ||
    !sameAmount(order.baseSize, expected.quantity) ||
    order.limitPrice === null ||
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
  if (!connection.observed) failures.push('the connection never observed the fixture portfolio');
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
  const expectedFills = [marketBuy.fill, marketSell.fill]
    .map((fill) => `${fill.size}@${fill.price}`)
    .sort();
  const fills = [...observed.books.fills].sort();
  if (
    fills.length !== expectedFills.length ||
    fills.some((fill, index) => {
      const [size, price] = fill.split('@');
      const [expectedSize, expectedPrice] = (expectedFills[index] ?? '').split('@');
      return (
        !sameAmount(size ?? null, expectedSize ?? '') ||
        !sameAmount(price ?? null, expectedPrice ?? '')
      );
    })
  ) {
    failures.push(`the books fills were ${fills.join(', ')}, expected ${expectedFills.join(', ')}`);
  }
  const fees = observed.books.fees.map((fee) => canonicalDecimal(fee) ?? fee).sort();
  const expectedFees = [marketBuy.fill.commission, marketSell.fill.commission]
    .map((fee) => canonicalDecimal(fee) ?? fee)
    .sort();
  if (fees.length !== 2 || fees.some((fee, index) => fee !== expectedFees[index])) {
    failures.push(
      `the books fees were ${observed.books.fees.join(', ')}, expected ${expectedFees.join(', ')}`,
    );
  }
  if (observed.books.orders !== 2)
    failures.push(`the books held ${observed.books.orders} orders, expected 2`);
  return failures;
};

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
  if (
    stop.proposeKind !== 'accepted' ||
    stop.deniedState !== 'denied' ||
    stop.deniedCode !== 'EMERGENCY_STOP'
  ) {
    failures.push(
      `the proposal under the global stop was ${stop.proposeKind} and ${String(stop.deniedState)} with ${String(stop.deniedCode)}, expected an accepted proposal denied with EMERGENCY_STOP`,
    );
  }
  if (stop.createRequestsWhileStopped !== 0) {
    failures.push(
      `the fixture received ${stop.createRequestsWhileStopped} create requests during the stop`,
    );
  }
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

export const coinbaseMarketOrderInvariants = (
  observed: CoinbaseMarketOrderObservation,
): InvariantResult[] => [
  verdict('market-connection-added-and-enabled', connectionFailures(observed)),
  verdict(
    'market-buy-by-quote-notional',
    tradeFailures('the market buy', observed.buy, {
      side: 'BUY',
      quantity: marketBuy.quantity,
      worstPrice: marketBuy.worstPrice,
    }),
  ),
  verdict(
    'market-sell-by-quantity',
    tradeFailures('the market sell', observed.sell, {
      side: 'SELL',
      quantity: marketSell.quantity,
      worstPrice: marketSell.worstPrice,
    }),
  ),
  verdict('market-actions-and-books', actionsFailures(observed)),
  verdict('market-global-stop-denies', globalStopFailures(observed)),
  verdict('market-human-cancel', humanCancelFailures(observed)),
  verdict('market-audit-intact', [
    ...(observed.initialAuditVerified ? [] : ['initial audit chain did not verify']),
    ...(observed.finalAuditVerified ? [] : ['final audit chain did not verify']),
  ]),
];

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const serialized = (value: unknown): string => JSON.stringify(value);

const fixtureRecord = async (context: ScenarioContext): Promise<CoinbaseFixtureRecord> => {
  if (context.readCoinbaseRecord === undefined) throw new Error(missingFixtureMessage);
  return context.readCoinbaseRecord();
};

const fixtureOrders = async (context: ScenarioContext): Promise<CoinbaseFixtureOrdersRecord> => {
  if (context.readCoinbaseOrders === undefined) throw new Error(missingFixtureMessage);
  return context.readCoinbaseOrders();
};

const createRequests = async (context: ScenarioContext): Promise<number> =>
  (await fixtureRecord(context)).requests.filter((request) => request.endpoint === 'create_order')
    .length;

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

const showAction = async (context: ScenarioContext, actionId: string) => {
  const shown = await runHuman(context, ['actions', 'show', actionId]);
  const action = recordOf(recordOf(shown.output)?.action);
  return {
    result: shown.result,
    state: textOf(action?.state),
    filledQuantity: textOf(recordOf(action?.financialResult)?.filledQuantity),
    blockerCode: textOf(recordOf(action?.blocker)?.code),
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

const planArguments = (
  connectionId: string,
  terms:
    | { readonly side: 'buy'; readonly quoteNotional: string; readonly worstPrice: string }
    | { readonly side: 'sell'; readonly quantity: string; readonly worstPrice: string },
): readonly string[] => [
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
  ...('quoteNotional' in terms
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

const planAndPropose = async (
  context: ScenarioContext,
  connectionId: string,
  terms: Parameters<typeof planArguments>[1],
  explanation: string,
) => {
  const planned = await runHuman(context, planArguments(connectionId, terms));
  const plan = recordOf(planned.output);
  const planId = textOf(plan?.planId);
  const planDigest = textOf(plan?.planDigest);
  const planQuantity = textOf(recordOf(plan?.preview)?.quantity);
  if (planId === null || planDigest === null) {
    return {
      planned,
      planKind: outputKind(planned.output, `exit ${String(planned.result.status)}`),
      planQuantity,
      proposed: undefined,
      proposeKind: 'not-proposed',
      actionId: null,
      action: null,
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
  const proposal = recordOf(proposed.output);
  const action = recordOf(proposal?.action);
  return {
    planned,
    planKind: outputKind(planned.output, 'unparsed'),
    planQuantity,
    proposed,
    proposeKind: outputKind(proposed.output, `exit ${String(proposed.result.status)}`),
    actionId: textOf(action?.id),
    action,
  };
};

const lastFixtureOrder = async (context: ScenarioContext): Promise<FixtureOrderView | null> => {
  const order = (await fixtureOrders(context)).orders.at(-1);
  if (order === undefined) return null;
  return {
    side: order.side,
    orderType: order.orderType,
    baseSize: order.size,
    limitPrice: order.limitPrice,
  };
};

const trade = async (
  context: ScenarioContext,
  connectionId: string,
  terms: Parameters<typeof planArguments>[1],
  evidencePrefix: string,
): Promise<MarketTradeObservation> => {
  const proposed = await planAndPropose(
    context,
    connectionId,
    terms,
    `Verifier market ${terms.side}`,
  );
  context.writeEvidence(
    `${evidencePrefix}-plan-propose.json`,
    serialized({
      plan: commandEvidence(proposed.planned.result),
      propose: proposed.proposed === undefined ? null : commandEvidence(proposed.proposed.result),
    }),
  );
  if (proposed.actionId === null) {
    return {
      actionId: null,
      planKind: proposed.planKind,
      planQuantity: proposed.planQuantity,
      proposeKind: proposed.proposeKind,
      decisionOutcome: null,
      finalState: 'not-proposed',
      filledQuantity: null,
      fixtureOrder: null,
    };
  }
  const decided = await approveAtTerminal(context, [
    'proposals',
    'decide',
    proposed.actionId,
    '--approve',
  ]);
  const final = await waitForState(
    context,
    proposed.actionId,
    ['succeeded', 'failed', 'denied', 'partially_succeeded', 'reconciliation_required'],
    fillWaitMilliseconds,
  );
  const fixtureOrder = await lastFixtureOrder(context);
  context.writeEvidence(
    `${evidencePrefix}-decide-final.json`,
    serialized({
      decide: commandEvidence(decided.result),
      final: commandEvidence(final.result),
      fixtureOrder,
    }),
  );
  return {
    actionId: proposed.actionId,
    planKind: proposed.planKind,
    planQuantity: proposed.planQuantity,
    proposeKind: proposed.proposeKind,
    decisionOutcome: textOf(recordOf(decided.output)?.outcome),
    finalState: final.state ?? 'unparsed',
    filledQuantity: final.filledQuantity,
    fixtureOrder,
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
      generatedKey.keyName,
      '--settlement-asset',
      'USD',
      '--key-fd',
      '3',
      '--automation',
    ],
    { input: `${context.passphrase}\n`, inputDescriptor: generatedKey.privateKeyPem },
  ).result;
  context.writeEvidence('market-03-connection-add.json', commandEvidence(added));
  const connection = recordOf(recordOf(observedStdout(added))?.connection);
  const connectionId = textOf(connection?.connectionId);
  if (added.status !== 0 || connectionId === null) {
    return {
      connectionId: null,
      observation: { exitCode: added.status, rail: null, state: null, observed: false },
    };
  }
  const shown = await waitFor(
    'the connection never observed the fixture portfolio',
    async () => {
      const read = await runHuman(context, ['connections', 'show', connectionId]);
      return recordOf(recordOf(read.output)?.connection);
    },
    (read) => textOf(recordOf(read?.observation)?.lastSuccessAt) !== null,
    observationWaitMilliseconds,
  );
  return {
    connectionId,
    observation: {
      exitCode: added.status,
      rail: textOf(shown?.rail),
      state: textOf(shown?.state),
      observed: true,
    },
  };
};

const enableLive = async (context: ScenarioContext, connectionId: string) => {
  const run = await runCliAtTerminal(context, {
    args: [
      'capability-controls',
      'enable-live',
      connectionId,
      '--order-types',
      'market',
      '--instruments',
      productId,
      '--per-order',
      '5000',
      '--rolling-notional',
      '100000/1d',
      '--rolling-orders',
      '20/1d',
      '--accept-weak-recovery',
    ],
    confirmations: [{ prompt: enablePrompt, input: 'enable' }],
  });
  const lastLine = run.stdout.trim().split('\n').at(-1) ?? '';
  let output: unknown;
  try {
    output = JSON.parse(lastLine);
  } catch {
    output = undefined;
  }
  const shown = await runHuman(context, ['capability-controls', 'show', connectionId]);
  context.writeEvidence(
    'market-04-enable-live.json',
    serialized({ status: run.status, stdout: run.stdout, controls: commandEvidence(shown.result) }),
  );
  const liveOrderTypes = z
    .array(z.string())
    .safeParse(recordOf(recordOf(shown.output)?.document)?.liveOrderTypes);
  if (!liveOrderTypes.success) {
    throw new Error('stendar capability-controls show printed no live order types');
  }
  return {
    exitCode: run.status,
    kind: outputKind(output, `exit ${String(run.status)}`),
    confirmed: run.transcript.includes(enablePrompt),
    liveOrderTypes: liveOrderTypes.data,
  };
};

const booksList = async (context: ScenarioContext, name: string) => {
  const { result, output } = await runHuman(context, ['books', name]);
  const items = z
    .object({ items: z.array(z.record(z.string(), z.unknown())) })
    .loose()
    .safeParse(output);
  if (result.status !== 0 || !items.success)
    throw new Error(`stendar books ${name} listed no items`);
  return { evidence: commandEvidence(result), items: items.data.items };
};

const actionsAndBooks = async (context: ScenarioContext, shownActionId: string) => {
  const listed = await runHuman(context, ['actions', 'list']);
  const actions = z
    .array(z.record(z.string(), z.unknown()))
    .safeParse(recordOf(listed.output)?.actions);
  if (listed.result.status !== 0 || !actions.success) {
    throw new Error('stendar actions list listed no actions');
  }
  const shown = await showAction(context, shownActionId);
  const orders = await booksList(context, 'orders');
  const fills = await booksList(context, 'fills');
  const fees = await booksList(context, 'fees');
  context.writeEvidence(
    'market-09-actions-books.json',
    serialized({
      list: commandEvidence(listed.result),
      show: commandEvidence(shown.result),
      orders: orders.evidence,
      fills: fills.evidence,
      fees: fees.evidence,
    }),
  );
  return {
    listedActions: actions.data.map((action) => ({
      actionId: textOf(action.id) ?? '',
      state: textOf(action.state) ?? '',
    })),
    shownActionState: shown.state,
    books: {
      orders: orders.items.length,
      fills: fills.items.map(
        (item) => `${String(textOf(item.quantity))}@${String(textOf(item.price))}`,
      ),
      fees: fees.items.map((item) => textOf(item.amount) ?? ''),
    },
  };
};

const globalStopFlow = async (context: ScenarioContext, connectionId: string) => {
  const stopAuthority = await runHuman(context, [
    'emergency',
    'authority',
    '--capability',
    'stop',
    '--scope',
    'global',
  ]);
  const resumeAuthority = await runHuman(context, [
    'emergency',
    'authority',
    '--capability',
    'resume',
    '--scope',
    'global',
  ]);
  const stopped = await runHuman(context, ['emergency', 'stop', '--scope', 'global']);
  context.writeEvidence(
    'market-10-global-stop.json',
    serialized({
      stopAuthority: commandEvidence(stopAuthority.result),
      resumeAuthority: commandEvidence(resumeAuthority.result),
      stop: commandEvidence(stopped.result),
    }),
  );
  const createsBefore = await createRequests(context);
  const proposed = await planAndPropose(
    context,
    connectionId,
    { side: 'buy', quoteNotional: marketBuy.quoteNotional, worstPrice: marketBuy.worstPrice },
    'Verifier market buy during a global stop',
  );
  const denied = proposed.actionId === null ? null : await showAction(context, proposed.actionId);
  const createsAfter = await createRequests(context);
  context.writeEvidence(
    'market-11-stopped-proposal.json',
    serialized({
      plan: commandEvidence(proposed.planned.result),
      propose: proposed.proposed === undefined ? null : commandEvidence(proposed.proposed.result),
      action: denied === null ? null : commandEvidence(denied.result),
    }),
  );
  const resumed = await runHuman(context, ['emergency', 'resume', '--scope', 'global']);
  context.writeEvidence('market-12-global-resume.json', commandEvidence(resumed.result));
  return {
    stopAuthorityKind: outputKind(stopAuthority.output, 'unparsed'),
    resumeAuthorityKind: outputKind(resumeAuthority.output, 'unparsed'),
    stopKind: outputKind(stopped.output, `exit ${String(stopped.result.status)}`),
    proposeKind: proposed.proposeKind,
    deniedState: denied?.state ?? null,
    deniedCode: denied?.blockerCode ?? null,
    createRequestsWhileStopped: createsAfter - createsBefore,
    resumeKind: outputKind(resumed.output, `exit ${String(resumed.result.status)}`),
  };
};

const humanCancelFlow = async (context: ScenarioContext, connectionId: string) => {
  const createsBefore = await createRequests(context);
  const proposed = await planAndPropose(
    context,
    connectionId,
    { side: 'buy', quoteNotional: marketBuy.quoteNotional, worstPrice: marketBuy.worstPrice },
    'Verifier market buy the human cancels',
  );
  if (proposed.actionId === null) {
    context.writeEvidence(
      'market-13-human-cancel.json',
      serialized({ plan: commandEvidence(proposed.planned.result) }),
    );
    return { stateBeforeCancel: null, cancelExitCode: null, finalState: null, createRequests: 0 };
  }
  const waiting = await showAction(context, proposed.actionId);
  const cancelled = await runHuman(context, ['actions', 'cancel', proposed.actionId]);
  const final = await waitForState(
    context,
    proposed.actionId,
    ['cancelled', 'succeeded', 'failed', 'denied'],
    fillWaitMilliseconds,
  );
  const createsAfter = await createRequests(context);
  context.writeEvidence(
    'market-13-human-cancel.json',
    serialized({
      propose: proposed.proposed === undefined ? null : commandEvidence(proposed.proposed.result),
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

const runCoinbaseMarketOrder = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  if (context.readCoinbaseRecord === undefined || context.readCoinbaseOrders === undefined) {
    throw new Error(missingFixtureMessage);
  }
  context.rememberSecret(generatedKey.privateKeyPem);
  context.rememberSecret(generatedKey.keyName);
  context.rememberSecret(keyFingerprint);

  context.writeEvidence('market-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'market-02-audit-initial.json',
    serialized({ verified: initialAuditVerified }),
  );
  const reader = await issueAgent(context, 'Verifier clock reader', ['actions:read']);
  await waitForTrustedClock(
    createAgentSession(context, reader.secret),
    trustedClockDeadlineMilliseconds,
  );

  const added = await addConnection(context);
  if (added.connectionId === null)
    throw new Error('stendar connections add coinbase connected nothing');
  const connectionId = added.connectionId;
  const enabled = await enableLive(context, connectionId);
  const buy = await trade(
    context,
    connectionId,
    { side: 'buy', quoteNotional: marketBuy.quoteNotional, worstPrice: marketBuy.worstPrice },
    'market-05-buy',
  );
  const sell = await trade(
    context,
    connectionId,
    { side: 'sell', quantity: marketSell.quantity, worstPrice: marketSell.worstPrice },
    'market-07-sell',
  );
  const listed = await actionsAndBooks(context, buy.actionId ?? '');
  const globalStop = await globalStopFlow(context, connectionId);
  const humanCancel = await humanCancelFlow(context, connectionId);

  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence('market-14-audit-final.json', serialized({ verified: finalAuditVerified }));

  return coinbaseMarketOrderInvariants({
    initialAuditVerified,
    connection: added.observation,
    enableLive: enabled,
    buy,
    sell,
    ...listed,
    globalStop,
    humanCancel,
    finalAuditVerified,
  });
};

export const coinbaseMarketOrderScenario: ScenarioModule = {
  name: 'coinbase-market-order',
  invariantIds: [
    'market-connection-added-and-enabled',
    'market-buy-by-quote-notional',
    'market-sell-by-quantity',
    'market-actions-and-books',
    'market-global-stop-denies',
    'market-human-cancel',
    'market-audit-intact',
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
    'market-01-enrollment.json',
    'market-02-audit-initial.json',
    'market-03-connection-add.json',
    'market-04-enable-live.json',
    'market-05-buy-plan-propose.json',
    'market-05-buy-decide-final.json',
    'market-07-sell-plan-propose.json',
    'market-07-sell-decide-final.json',
    'market-09-actions-books.json',
    'market-10-global-stop.json',
    'market-11-stopped-proposal.json',
    'market-12-global-resume.json',
    'market-13-human-cancel.json',
    'market-14-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: {
    kind: 'verification-entry',
    venueConfiguration: baseVenueConfiguration(),
    coinbaseConfiguration: coinbaseMarketConfiguration,
  },
  phases: { mutation: runCoinbaseMarketOrder },
};
