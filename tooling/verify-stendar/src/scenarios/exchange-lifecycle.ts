import type { VenueExternalRecord } from '@stendar/verification-venue';
import { z } from 'zod';

import { verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioDaemon, ScenarioModule } from '../types.js';
import {
  approveAtTerminal,
  acceptedAction,
  actionPollMilliseconds,
  actionSchema,
  actionWaitDefaultMilliseconds,
  auditEventTypes,
  auditVerified,
  baseVenueConfiguration,
  commandEvidence,
  commandOutputKind,
  createAgentSession,
  enroll,
  freshIdentity,
  issueAgent,
  occurrences,
  outputKind,
  planBuy,
  propose,
  readAction,
  runHuman,
  submitCorrelations,
  trustedClockDeadlineMilliseconds,
  venueRecord,
  waitForAction,
  waitForTrustedClock,
  writeScratchJson,
  type Action,
  type AgentSession,
  type ActionState,
  type PolicyExpectation,
  type Proposal,
  type VenueRequestView,
  compareAsStrings,
  rejectionText,
} from '../financial-support.js';
import { lookUntil } from '@stendar/control/resources/wait';

const decisionSchema = z.object({ kind: z.string(), outcome: z.string().optional() }).loose();
const approvedP2Request = z.object({
  order: z.object({
    accountId: z.literal('acct-1'),
    instrumentId: z.literal('BTC-USD'),
    side: z.literal('buy'),
    quantity: z.literal('10'),
    orderType: z.literal('limit'),
    limitPrice: z.literal('1'),
    worstPrice: z.null(),
    timeInForce: z.literal('good_til_cancelled'),
  }),
});
const postured = { executionPosture: z.string() };
const bookSchemas = {
  orders: z.object(postured).loose(),
  fills: z.object({ ...postured, quantity: z.string(), price: z.string() }).loose(),
  fees: z.object({ ...postured, amount: z.string() }).loose(),
  acquisitions: z.object({ ...postured, quantity: z.string() }).loose(),
};

interface VenueView {
  readonly requests: readonly (VenueRequestView & {
    readonly request?: unknown;
    readonly outcome?: unknown;
  })[];
  readonly orders: readonly Pick<
    VenueExternalRecord['orders'][number],
    'correlationId' | 'filledQuantity' | 'status'
  >[];
  readonly cancellations: readonly Pick<
    VenueExternalRecord['cancellations'][number],
    'correlationId' | 'status' | 'cancelledQuantity'
  >[];
}

export interface ExchangeLifecycleObservation {
  readonly initialAuditVerified: boolean;
  readonly p1: {
    readonly proposed: Proposal;
    readonly decision: z.infer<typeof decisionSchema>;
    readonly cancellationKind: string;
    readonly final: Action;
  };
  readonly books: {
    readonly [Book in keyof typeof bookSchemas]: readonly z.infer<(typeof bookSchemas)[Book]>[];
  };
  readonly followUpPlans: {
    readonly withinBudget: PolicyExpectation;
    readonly overBudget: PolicyExpectation;
  };
  readonly venueAfterFlow: VenueView;
  readonly idempotency: {
    readonly repeated: Proposal;
    readonly reusedKey: Proposal;
    readonly listedActionIds: readonly string[];
  };
  readonly restart: {
    readonly p2ActionId: string;
    readonly stateBeforeRestart: ActionState;
    readonly attemptsBeforeRestart: Action['attempts'];
    readonly venueBeforeRestart: VenueView;
    readonly final: Action;
    readonly outcomeRecordedBaseline: number;
    readonly eventTypes: readonly string[];
    readonly venueAfterRestart: VenueView;
  };
  readonly finalAuditVerified: boolean;
}

const verificationPosture = 'verification_fixture';

const submitsFor = (record: VenueView, actionId: string): number =>
  submitCorrelations(record.requests).filter((correlationId) => correlationId === actionId).length;

const serialized = (values: readonly unknown[]): string => JSON.stringify(values);

const proposalSummary = (proposal: Proposal): string =>
  proposal.kind === 'accepted'
    ? `accepted ${proposal.action.id} in ${proposal.action.state} with replayed ${proposal.replayed}`
    : `rejected with reason ${proposal.reason}`;

const actionFailures = (
  label: string,
  action: Action,
  expected: {
    readonly state: string;
    readonly filledQuantity: string;
    readonly unfilledQuantity?: string;
    readonly incurredFees?: string;
    readonly objectiveMet?: boolean;
  },
): string[] => {
  const failures: string[] = [];
  if (action.state !== expected.state) {
    failures.push(`${label} ended ${action.state}, expected ${expected.state}`);
  }
  const result = action.financialResult;
  if (result === null) {
    failures.push(`${label} had no financial result`);
    return failures;
  }
  if (result.filledQuantity !== expected.filledQuantity) {
    failures.push(`${label} filled ${result.filledQuantity}, expected ${expected.filledQuantity}`);
  }
  if (
    expected.unfilledQuantity !== undefined &&
    result.unfilledQuantity !== expected.unfilledQuantity
  ) {
    failures.push(
      `${label} left ${result.unfilledQuantity} unfilled, expected ${expected.unfilledQuantity}`,
    );
  }
  if (expected.incurredFees !== undefined && result.incurredFees !== expected.incurredFees) {
    failures.push(
      `${label} incurred fees ${result.incurredFees}, expected ${expected.incurredFees}`,
    );
  }
  if (expected.objectiveMet !== undefined && action.objectiveMet !== expected.objectiveMet) {
    failures.push(
      `${label} reported objectiveMet ${String(action.objectiveMet)}, expected ${String(expected.objectiveMet)}`,
    );
  }
  return failures;
};

const sixOfTenFailures = (observed: ExchangeLifecycleObservation): string[] => {
  const { proposed, decision, cancellationKind, final } = observed.p1;
  const failures: string[] = [];
  if (proposed.kind !== 'accepted') {
    failures.push(`P1 proposal was ${proposalSummary(proposed)}, expected accepted`);
  } else if (proposed.action.state !== 'awaiting_approval') {
    failures.push(`P1 was ${proposed.action.state} at proposal, expected awaiting_approval`);
  }
  if (decision.kind !== 'decided' || decision.outcome !== 'approved_once') {
    failures.push(
      `human decision was ${decision.kind} ${decision.outcome ?? 'without outcome'}, expected decided approved_once`,
    );
  }
  if (cancellationKind !== 'requested') {
    failures.push(`cancellation returned ${cancellationKind}, expected requested`);
  }
  failures.push(
    ...actionFailures('P1', final, {
      state: 'partially_succeeded',
      filledQuantity: '6',
      unfilledQuantity: '4',
      incurredFees: '0.02',
      objectiveMet: false,
    }),
  );
  return failures;
};

const booksFailures = ({ books }: ExchangeLifecycleObservation): string[] => {
  const failures: string[] = [];
  if (books.orders.length !== 1)
    failures.push(`books held ${books.orders.length} orders, expected 1`);
  const fills = books.fills.map((fill) => `${fill.quantity}@${fill.price}`).sort();
  if (serialized(fills) !== serialized(['2@1', '4@0.98'])) {
    failures.push(`books fills were ${serialized(fills)}, expected 4@0.98 and 2@1`);
  }
  const fees = books.fees.map((fee) => fee.amount);
  if (serialized(fees) !== serialized(['0.01', '0.01'])) {
    failures.push(`books fees were ${serialized(fees)}, expected two of 0.01`);
  }
  const acquisitions = books.acquisitions.map((acquisition) => acquisition.quantity);
  if (serialized(acquisitions) !== serialized(['6'])) {
    failures.push(`books acquisitions were ${serialized(acquisitions)}, expected one of 6`);
  }
  const postures = [...books.orders, ...books.fills, ...books.fees, ...books.acquisitions]
    .map((item) => item.executionPosture)
    .filter((posture) => posture !== verificationPosture);
  if (postures.length > 0) {
    failures.push(
      `books items carried posture ${serialized(postures)}, expected ${verificationPosture}`,
    );
  }
  return failures;
};

const usageReleaseFailures = ({ followUpPlans }: ExchangeLifecycleObservation): string[] => {
  const failures: string[] = [];
  const { withinBudget, overBudget } = followUpPlans;
  if (withinBudget.decision !== 'approval_required') {
    failures.push(`plan of 10 had decision ${withinBudget.decision}, expected approval_required`);
  }
  if (overBudget.decision !== 'deny' || overBudget.ruleName !== 'exchange-budget') {
    failures.push(
      `plan of 10.5 had decision ${overBudget.decision} naming ${overBudget.ruleName ?? 'no rule'}, expected deny naming exchange-budget`,
    );
  }
  return failures;
};

const venueRecordFailures = (
  observed: ExchangeLifecycleObservation,
  p1Id: string | undefined,
): string[] => {
  const record = observed.venueAfterFlow;
  const failures: string[] = [];
  const submits = submitCorrelations(record.requests);
  if (p1Id === undefined || serialized(submits) !== serialized([p1Id])) {
    failures.push(`venue submit requests were ${serialized(submits)}, expected one for P1`);
  }
  const orders = record.orders.map((order) => ({
    correlationId: order.correlationId,
    filledQuantity: order.filledQuantity,
    status: order.status,
  }));
  if (
    serialized(orders) !==
    serialized([{ correlationId: p1Id, filledQuantity: '6', status: 'cancelled' }])
  ) {
    failures.push(
      `venue orders were ${serialized(orders)}, expected one P1 order filled 6 and cancelled`,
    );
  }
  const cancellations = record.cancellations.map((cancellation) => ({
    correlationId: cancellation.correlationId,
    status: cancellation.status,
    cancelledQuantity: cancellation.cancelledQuantity,
  }));
  if (
    serialized(cancellations) !==
    serialized([{ correlationId: `${p1Id}:1`, status: 'confirmed', cancelledQuantity: '4' }])
  ) {
    failures.push(
      `venue cancellations were ${serialized(cancellations)}, expected one ${p1Id}:1 confirmed for 4`,
    );
  }
  return failures;
};

const idempotencyFailures = (
  observed: ExchangeLifecycleObservation,
  p1Id: string | undefined,
): string[] => {
  const { repeated, reusedKey, listedActionIds } = observed.idempotency;
  const failures: string[] = [];
  if (repeated.kind !== 'accepted' || repeated.action.id !== p1Id || !repeated.replayed) {
    failures.push(
      `repeated proposal was ${proposalSummary(repeated)}, expected P1 with replayed true`,
    );
  }
  if (reusedKey.kind !== 'rejected' || reusedKey.reason !== 'idempotency-mismatch') {
    failures.push(
      `reused key proposal was ${proposalSummary(reusedKey)}, expected rejected with reason idempotency-mismatch`,
    );
  }
  if (p1Id === undefined || serialized(listedActionIds) !== serialized([p1Id])) {
    failures.push(`action.list returned ${serialized(listedActionIds)}, expected exactly P1`);
  }
  return failures;
};

const restartFailures = (
  observed: ExchangeLifecycleObservation,
  p1Id: string | undefined,
): string[] => {
  const restart = observed.restart;
  const failures: string[] = [];
  const heldSubmits = submitsFor(restart.venueBeforeRestart, restart.p2ActionId);
  if (restart.stateBeforeRestart !== 'executing' || heldSubmits !== 1) {
    failures.push(
      `restart precondition did not hold: P2 was ${restart.stateBeforeRestart} with ${heldSubmits} venue submit requests`,
    );
  }
  for (const [when, venue] of [
    ['before', restart.venueBeforeRestart],
    ['after', restart.venueAfterRestart],
  ] as const) {
    const submission = venue.requests.find(
      (request) => request.kind === 'submit' && request.correlationId === restart.p2ActionId,
    );
    const parsed = approvedP2Request.safeParse(submission?.request);
    if (!parsed.success) {
      const fields = parsed.error.issues.map(({ path }) => ['request', ...path].join('.'));
      failures.push(`P2 submission ${when} restart differed from approval at ${fields.join(', ')}`);
    }
  }
  failures.push(
    ...actionFailures('P2', restart.final, { state: 'succeeded', filledQuantity: '10' }),
  );
  const [original] = restart.attemptsBeforeRestart;
  const [resolved] = restart.final.attempts;
  if (
    restart.attemptsBeforeRestart.length !== 1 ||
    original?.kind !== 'submission' ||
    original.ordinal !== 0 ||
    original.status !== 'open' ||
    typeof original.createdAt !== 'string' ||
    restart.final.id !== restart.p2ActionId ||
    restart.final.attempts.length !== 1 ||
    resolved?.kind !== 'submission' ||
    resolved.ordinal !== original.ordinal ||
    resolved.createdAt !== original.createdAt ||
    resolved.status !== 'resolved'
  ) {
    failures.push('P2 did not resolve its original submission attempt');
  }
  const lookups = (venue: VenueView) =>
    venue.requests.filter(
      (request) => request.kind === 'lookup' && request.correlationId === restart.p2ActionId,
    );
  const answers = lookups(restart.venueAfterRestart).map(
    (request) => z.object({ kind: z.string() }).safeParse(request.outcome).data?.kind,
  );
  if (
    lookups(restart.venueBeforeRestart).length !== 0 ||
    answers[0] !== 'unavailable' ||
    answers.at(-1) !== 'found'
  ) {
    failures.push(
      `P2 lookup results were ${serialized(answers)}, expected unavailable then found after restart`,
    );
  }
  const classified = occurrences(restart.eventTypes, 'action.restart.classified');
  if (classified !== 1) {
    failures.push(`audit held action.restart.classified ${classified} times, expected 1`);
  }
  const outcomes = occurrences(restart.eventTypes, 'action.outcome.recorded');
  if (outcomes !== restart.outcomeRecordedBaseline + 1) {
    failures.push(
      `audit held action.outcome.recorded ${outcomes} times, expected ${restart.outcomeRecordedBaseline + 1}`,
    );
  }
  const submits = submitCorrelations(restart.venueAfterRestart.requests);
  if (
    p1Id === undefined ||
    serialized([...submits].sort(compareAsStrings)) !==
      serialized([p1Id, restart.p2ActionId].sort(compareAsStrings))
  ) {
    failures.push(
      `final venue submit requests were ${serialized(submits)}, expected one for P1 and one for P2`,
    );
  }
  return failures;
};

export const exchangeLifecycleInvariants = (
  observed: ExchangeLifecycleObservation,
): InvariantResult[] => {
  const p1Id =
    observed.p1.proposed.kind === 'accepted' ? observed.p1.proposed.action.id : undefined;
  return [
    verdict(
      'exchange-audit-initial-chain',
      observed.initialAuditVerified ? [] : ['initial audit chain did not verify'],
    ),
    verdict('exchange-six-of-ten', sixOfTenFailures(observed)),
    verdict('exchange-books', booksFailures(observed)),
    verdict('exchange-usage-release', usageReleaseFailures(observed)),
    verdict('exchange-venue-record', venueRecordFailures(observed, p1Id)),
    verdict('exchange-idempotent-proposal', idempotencyFailures(observed, p1Id)),
    verdict('exchange-restart-one-outcome', restartFailures(observed, p1Id)),
    verdict(
      'exchange-audit-final-chain',
      observed.finalAuditVerified ? [] : ['final audit chain did not verify'],
    ),
  ];
};

const anyMatch = { kind: 'any' } as const;

const exchangePolicy = {
  defaultDecision: 'approval_required',
  rules: [
    {
      kind: 'rolling_budget',
      name: 'exchange-budget',
      match: {
        effectTypes: anyMatch,
        accounts: anyMatch,
        instruments: anyMatch,
        sides: anyMatch,
        executionPostures: anyMatch,
      },
      windowMilliseconds: 86_400_000,
      maximumNotional: '16',
      onExceed: 'deny',
    },
  ],
};

const venueSubmitDeadlineMilliseconds = 20_000;
const venuePollMilliseconds = 100;

const actionListSchema = z.object({
  kind: z.literal('listed'),
  actions: z.array(actionSchema),
  nextCursor: z.string().nullable(),
});

const readBooks = async <Item extends z.ZodType>(
  context: ScenarioContext,
  name: string,
  item: Item,
) => {
  const { result, output } = await runHuman(context, ['books', name]);
  const listed = z
    .object({ kind: z.literal('listed'), items: z.array(item), nextCursor: z.string().nullable() })
    .safeParse(output);
  if (result.status !== 0 || !listed.success) {
    throw new Error(`stendar books ${name} did not list items`);
  }
  return { evidence: commandEvidence(result), items: listed.data.items };
};

export const waitForPartialFill = async (
  session: AgentSession,
  actionId: string,
): Promise<Action> => {
  const partlyFilled = ({ state, financialResult }: Action) =>
    state === 'executing' && financialResult?.filledQuantity === '6';
  const action = await lookUntil(() => readAction(session, actionId), partlyFilled, {
    within: actionWaitDefaultMilliseconds,
    pause: actionPollMilliseconds,
  });
  if (!partlyFilled(action)) {
    throw new Error(
      `P1 was ${action.state} with filled ${action.financialResult?.filledQuantity ?? 'nothing'}, expected executing with 6 filled`,
    );
  }
  return action;
};

const runExchangeLifecycle = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  context.writeEvidence('exchange-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'exchange-02-audit-initial.json',
    JSON.stringify({ verified: initialAuditVerified }),
  );
  const policyPath = writeScratchJson(context, 'exchange-policy.json', exchangePolicy);
  const policy = await runHuman(context, ['policy', 'request', '--file', policyPath]);
  context.writeEvidence('exchange-03-policy-request.json', commandEvidence(policy.result));
  const policyKind = commandOutputKind(policy);
  if (policyKind !== 'policy-change-accepted') {
    throw new Error(`policy request returned ${policyKind}, expected policy-change-accepted`);
  }
  const agent = await issueAgent(context, 'Verifier exchange agent');
  context.writeEvidence(
    'exchange-04-credential-issue.json',
    JSON.stringify({ kind: 'credential-issued', credentialId: agent.credentialId }),
  );
  const session = createAgentSession(context, agent.secret);

  const p1Plan = await planBuy(session, { quantity: '10', limitPrice: '1' });
  const p1Identity = freshIdentity('exchange-p1');
  const p1Proposed = await propose(session, p1Plan, p1Identity);
  context.writeEvidence(
    'exchange-05-propose.json',
    JSON.stringify({ planned: p1Plan, proposed: p1Proposed }),
  );
  const p1Id = acceptedAction('P1', p1Proposed).id;
  const proposals = await runHuman(context, ['proposals', 'list']);
  context.writeEvidence('exchange-06-proposals-list.json', commandEvidence(proposals.result));
  const p1Decided = await approveAtTerminal(context, ['proposals', 'decide', p1Id, '--approve']);
  context.writeEvidence('exchange-07-decide.json', commandEvidence(p1Decided.result));
  const parsedDecision = decisionSchema.safeParse(p1Decided.output);
  const decision = parsedDecision.success
    ? parsedDecision.data
    : { kind: `exit ${p1Decided.result.status ?? 'null'}` };

  await waitForPartialFill(session, p1Id);
  const cancelIdentity = freshIdentity('exchange-cancel');
  const cancellation = await session.invoke(
    'action.cancel',
    {
      idempotencyKey: cancelIdentity.idempotencyKey,
      callerRequestId: cancelIdentity.requestId,
      actionId: p1Id,
    },
    cancelIdentity,
  );
  context.writeEvidence('exchange-08-cancel.json', commandEvidence(cancellation.result));
  const cancellationKind = outputKind(cancellation.output, rejectionText(cancellation.rejection));
  const p1Final = await waitForAction(session, p1Id, ['partially_succeeded']);
  context.writeEvidence('exchange-09-final-action.json', JSON.stringify(p1Final));

  const orders = await readBooks(context, 'orders', bookSchemas.orders);
  const fills = await readBooks(context, 'fills', bookSchemas.fills);
  const fees = await readBooks(context, 'fees', bookSchemas.fees);
  const acquisitions = await readBooks(context, 'acquisitions', bookSchemas.acquisitions);
  context.writeEvidence(
    'exchange-10-books.json',
    JSON.stringify({
      orders: orders.evidence,
      fills: fills.evidence,
      fees: fees.evidence,
      acquisitions: acquisitions.evidence,
    }),
  );

  const p2Plan = await planBuy(session, { quantity: '10', limitPrice: '1' });
  const overBudgetPlan = await planBuy(session, { quantity: '10.5', limitPrice: '1' });
  context.writeEvidence(
    'exchange-11-follow-up-plans.json',
    JSON.stringify({ withinBudget: p2Plan, overBudget: overBudgetPlan }),
  );
  const venueAfterFlow = await venueRecord(context);
  context.writeEvidence('exchange-12-venue-record-flow.json', JSON.stringify(venueAfterFlow));

  const repeated = await propose(session, p1Plan, p1Identity);
  const reusedKey = await propose(session, p2Plan, {
    idempotencyKey: p1Identity.idempotencyKey,
    requestId: freshIdentity('exchange-reuse').requestId,
  });
  const listedInvocation = await session.invoke('action.list', {});
  context.writeEvidence(
    'exchange-13-idempotency.json',
    JSON.stringify({ repeated, reusedKey, listed: commandEvidence(listedInvocation.result) }),
  );
  const listedActions = actionListSchema.safeParse(listedInvocation.output);
  if (!listedActions.success) throw new Error('action.list did not list actions');

  const outcomeRecordedBaseline = occurrences(
    await auditEventTypes(context),
    'action.outcome.recorded',
  );
  const p2Proposed = await propose(session, p2Plan, freshIdentity('exchange-p2'));
  const p2Id = acceptedAction('P2', p2Proposed).id;
  const p2Decided = await approveAtTerminal(context, ['proposals', 'decide', p2Id, '--approve']);
  if (p2Decided.result.status !== 0) throw new Error('P2 decision failed');
  const venueBeforeRestart = await lookUntil(
    () => venueRecord(context),
    (venue) => submitsFor(venue, p2Id) > 0,
    { within: venueSubmitDeadlineMilliseconds, pause: venuePollMilliseconds },
  );
  if (submitsFor(venueBeforeRestart, p2Id) === 0)
    throw new Error('P2 submission did not reach the venue');
  const beforeRestart = await readAction(session, p2Id);
  context.writeEvidence(
    'exchange-14-restart-precondition.json',
    JSON.stringify({
      proposed: p2Proposed,
      decided: commandEvidence(p2Decided.result),
      action: beforeRestart,
      venueRecord: venueBeforeRestart,
    }),
  );
  if (beforeRestart.state !== 'executing' || submitsFor(venueBeforeRestart, p2Id) !== 1) {
    throw new Error('restart precondition did not hold');
  }
  await context.restartDaemon();
  await waitForTrustedClock(session, trustedClockDeadlineMilliseconds);

  const p2Final = await waitForAction(session, p2Id, ['succeeded']);
  context.writeEvidence('exchange-15-after-restart.json', JSON.stringify(p2Final));
  const venueAfterRestart = await venueRecord(context);
  context.writeEvidence('exchange-16-venue-record-restart.json', JSON.stringify(venueAfterRestart));
  const eventTypes = await auditEventTypes(context);
  context.writeEvidence('exchange-17-audit-event-types.json', JSON.stringify(eventTypes));
  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'exchange-18-audit-final.json',
    JSON.stringify({ verified: finalAuditVerified }),
  );

  return exchangeLifecycleInvariants({
    initialAuditVerified,
    p1: { proposed: p1Proposed, decision, cancellationKind, final: p1Final },
    books: {
      orders: orders.items,
      fills: fills.items,
      fees: fees.items,
      acquisitions: acquisitions.items,
    },
    followUpPlans: {
      withinBudget: p2Plan.policyExpectation,
      overBudget: overBudgetPlan.policyExpectation,
    },
    venueAfterFlow,
    idempotency: {
      repeated,
      reusedKey,
      listedActionIds: listedActions.data.actions.map((action) => action.id),
    },
    restart: {
      p2ActionId: p2Id,
      stateBeforeRestart: beforeRestart.state,
      attemptsBeforeRestart: beforeRestart.attempts,
      venueBeforeRestart,
      final: p2Final,
      outcomeRecordedBaseline,
      eventTypes,
      venueAfterRestart,
    },
    finalAuditVerified,
  });
};

const venueConfiguration = {
  ...baseVenueConfiguration(),
  faults: [
    {
      trigger: { kind: 'submission_ordinal', ordinal: 1 },
      point: {
        kind: 'partial_completion',
        fills: [
          { quantity: '4', price: '0.98' },
          { quantity: '2', price: '1' },
        ],
        completion: { kind: 'none' },
      },
    },
    {
      trigger: { kind: 'submission_ordinal', ordinal: 2 },
      point: {
        kind: 'lost_or_delayed_response',
        mode: 'delayed',
        delayMilliseconds: 8_000,
        occurrences: 1,
      },
    },
    {
      trigger: { kind: 'submission_ordinal', ordinal: 2 },
      point: { kind: 'reconciliation_unavailable', occurrences: 1 },
    },
  ],
} satisfies Extract<ScenarioDaemon, { kind: 'verification-entry' }>['venueConfiguration'];

export const exchangeLifecycleScenario: ScenarioModule = {
  name: 'exchange-lifecycle',
  invariantIds: [
    'exchange-audit-initial-chain',
    'exchange-six-of-ten',
    'exchange-books',
    'exchange-usage-release',
    'exchange-venue-record',
    'exchange-idempotent-proposal',
    'exchange-restart-one-outcome',
    'exchange-audit-final-chain',
  ],
  prerequisites: [],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'workspace',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: [
    'exchange-01-enrollment.json',
    'exchange-02-audit-initial.json',
    'exchange-03-policy-request.json',
    'exchange-04-credential-issue.json',
    'exchange-05-propose.json',
    'exchange-06-proposals-list.json',
    'exchange-07-decide.json',
    'exchange-08-cancel.json',
    'exchange-09-final-action.json',
    'exchange-10-books.json',
    'exchange-11-follow-up-plans.json',
    'exchange-12-venue-record-flow.json',
    'exchange-13-idempotency.json',
    'exchange-14-restart-precondition.json',
    'exchange-15-after-restart.json',
    'exchange-16-venue-record-restart.json',
    'exchange-17-audit-event-types.json',
    'exchange-18-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'verification-entry', venueConfiguration },
  phases: { mutation: runExchangeLifecycle },
};
