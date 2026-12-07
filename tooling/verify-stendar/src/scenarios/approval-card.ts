import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { posixCommand } from '@stendar/control/contracts/shell-words';

import { z } from 'zod';

import { fileContainsSecret } from '../evidence-redaction.js';
import {
  actionDetailSchema,
  auditEventTypes,
  auditVerified,
  baseVenueConfiguration,
  buyPlanInput,
  commandEvidence,
  commandOutputKind,
  createAgentSession,
  enroll,
  financialAgentScopes,
  issueAgent,
  occurrences,
  readActionDetail,
  runHuman,
  submitCorrelations,
  venueRecord,
  waitForAction,
  type ActionDetail,
  type VenueRequestView,
} from '../financial-support.js';
import type {
  McpAppCardEvidence,
  McpElicitationReply,
  McpProtocolRevision,
  McpStdioEvidence,
  McpToolCallEvidence,
} from '../mcp-stdio-client.js';
import { verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtMcpEntry, builtVerificationDaemonEntry } from '../types.js';
import { runSession, writeCredentialFile } from './mcp-stdio-slice.js';

const credentialName = 'verifier-card';
const cardScope = 'actions:approve-on-card';
const cardBuy = { quantity: '4', limitPrice: '1' };
const cardCapAmount = '2';
const agentCardCap = '100';
const agentCardFor = '1d';
const cardApprovalsWarning = `Whoever holds its credential can then approve, on an approval card in the agent's app, any trade it proposes with a worst-case notional up to ${agentCardCap}, for ${agentCardFor}.`;
const offKey = 'card-off-01';
const offProtocol = '2026-07-28' satisfies McpProtocolRevision;
const approveKey = 'card-approve-01';
const appKey = 'card-app-approve-01';
const appProtocol = '2025-06-18' satisfies McpProtocolRevision;
const appAnswerTool = 'stendar_approval_card_answer';
const appCardUi = { resourceUri: 'ui://stendar/approval-card', visibility: ['app'] };
const cappedKey = 'card-capped-01';
const approveProtocol = '2026-07-28' satisfies McpProtocolRevision;
const cappedProtocol = '2025-06-18' satisfies McpProtocolRevision;
const approveReply = { action: 'accept', content: { decision: 'approve' } } as const;
const rejectReply = { action: 'accept', content: { decision: 'reject' } } as const;
const cardSessions = {
  approvePlan: {
    session: 'card-05-approve-plan-session.json',
    stderr: 'card-06-approve-plan-stderr.log',
  },
  approve: { session: 'card-07-approve-session.json', stderr: 'card-08-approve-stderr.log' },
  appPlan: {
    session: 'card-10-app-plan-session.json',
    stderr: 'card-11-app-plan-stderr.log',
  },
  app: { session: 'card-12-app-session.json', stderr: 'card-13-app-stderr.log' },
  cappedPlan: {
    session: 'card-17-capped-plan-session.json',
    stderr: 'card-18-capped-plan-stderr.log',
  },
  cappedApprove: {
    session: 'card-19-capped-approve-session.json',
    stderr: 'card-20-capped-approve-stderr.log',
  },
  cappedReject: {
    session: 'card-21-capped-reject-session.json',
    stderr: 'card-22-capped-reject-stderr.log',
  },
  offPlan: { session: 'card-25-off-plan-session.json', stderr: 'card-26-off-plan-stderr.log' },
  off: { session: 'card-27-off-session.json', stderr: 'card-28-off-stderr.log' },
} as const;

export interface CardAskObservation {
  readonly protocol: string | undefined;
  readonly elicitations: readonly unknown[];
  readonly proposal: McpToolCallEvidence | undefined;
}

interface AppCardObservation {
  readonly protocol: string | undefined;
  readonly answerToolUi: unknown;
  readonly elicitations: readonly unknown[];
  readonly proposal: McpToolCallEvidence | undefined;
  readonly cards: readonly McpAppCardEvidence[];
  readonly final: ActionDetail | null;
}

export interface CardApprovalsCommandObservation {
  readonly status: number | null;
  readonly output: unknown;
  readonly stderr: string;
}

export interface ApprovalCardObservation {
  readonly initialAuditVerified: boolean;
  readonly turnedOn: CardApprovalsCommandObservation;
  readonly approve: CardAskObservation & { readonly final: ActionDetail | null };
  readonly app: AppCardObservation;
  readonly cap: {
    readonly setPrinted: string;
    readonly shown: unknown;
  };
  readonly capped: {
    readonly approve: CardAskObservation;
    readonly reject: CardAskObservation;
    readonly final: ActionDetail | null;
  };
  readonly turnedOff: CardApprovalsCommandObservation;
  readonly off: CardAskObservation;
  readonly venueRequests: readonly VenueRequestView[];
  readonly eventTypes: readonly string[];
  readonly secretFound: readonly string[];
  readonly finalAuditVerified: boolean;
}

const elicitationSchema = z.object({
  message: z.string(),
  requestedSchema: z.object({
    properties: z.object({ decision: z.object({ enum: z.array(z.string()) }) }),
  }),
});

const cardActionSchema = z.object({ actionId: z.string(), version: z.number(), state: z.string() });
const proposedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    kind: z.literal('accepted'),
    action: z.object({ id: z.string(), state: z.string() }),
    replayed: z.boolean(),
  }),
  next: z.unknown(),
  card: z.unknown().optional(),
});

const decideCommand = (actionId: string) =>
  posixCommand(['stendar', 'proposals', 'decide', actionId]);
const decisionStep = (actionId: string) => ({
  kind: 'human-step',
  command: decideCommand(actionId),
  guidance: `A human decides with \`${decideCommand(actionId)}\`, or in a messaging channel if one offers this decision.`,
});

type Proposed =
  | { readonly kind: 'proposed'; readonly proposal: z.infer<typeof proposedSchema> }
  | { readonly kind: 'not-proposed' };

type ProposalObservation = { readonly proposal: McpToolCallEvidence | undefined };

const proposed = (ask: ProposalObservation): Proposed => {
  if (ask.proposal === undefined || ask.proposal.isError) return { kind: 'not-proposed' };
  const parsed = proposedSchema.safeParse(ask.proposal.structuredContent);
  return parsed.success ? { kind: 'proposed', proposal: parsed.data } : { kind: 'not-proposed' };
};

const actionIdOf = (ask: ProposalObservation): string | undefined => {
  const read = proposed(ask);
  return read.kind === 'proposed' ? read.proposal.result.action.id : undefined;
};

const askFailures = (
  label: string,
  ask: CardAskObservation,
  expected: { readonly protocol: string; readonly choices: readonly string[] },
): { readonly failures: string[]; readonly message: string | null } => {
  const failures: string[] = [];
  if (ask.protocol !== expected.protocol) {
    failures.push(`${label} negotiated ${String(ask.protocol)}, expected ${expected.protocol}`);
  }
  if (ask.elicitations.length !== 1) {
    failures.push(`${label} showed ${ask.elicitations.length} cards, expected 1`);
    return { failures, message: null };
  }
  const card = elicitationSchema.safeParse(ask.elicitations[0]);
  if (!card.success) {
    failures.push(`${label} card was ${JSON.stringify(ask.elicitations[0])}`);
    return { failures, message: null };
  }
  const choices = card.data.requestedSchema.properties.decision.enum;
  if (JSON.stringify(choices) !== JSON.stringify(expected.choices)) {
    failures.push(
      `${label} card offered ${JSON.stringify(choices)}, expected ${JSON.stringify(expected.choices)}`,
    );
  }
  if (!card.data.message.startsWith('Stendar asks you to approve: ')) {
    failures.push(`${label} card message was ${JSON.stringify(card.data.message)}`);
  }
  return { failures, message: card.data.message };
};

const decidedFailures = (
  label: string,
  ask: CardAskObservation,
  expected: { readonly outcome: string; readonly state: string; readonly replayed: boolean },
): string[] => {
  const read = proposed(ask);
  if (read.kind === 'not-proposed') {
    return [`${label} propose did not succeed: ${JSON.stringify(ask.proposal ?? null)}`];
  }
  const result = read.proposal;
  const failures: string[] = [];
  if (result.result.replayed !== expected.replayed) {
    failures.push(`${label} propose had replayed ${result.result.replayed}`);
  }
  const card = z
    .object({ kind: z.literal('decided'), outcome: z.string(), action: cardActionSchema })
    .safeParse(result.card);
  if (
    !card.success ||
    card.data.outcome !== expected.outcome ||
    card.data.action.actionId !== result.result.action.id ||
    card.data.action.state !== expected.state
  ) {
    failures.push(
      `${label} card was ${JSON.stringify(result.card)}, expected decided ${expected.outcome} with the action ${expected.state}`,
    );
  }
  if (result.next !== null) {
    failures.push(`${label} next was ${JSON.stringify(result.next)}, expected null`);
  }
  return failures;
};

const cardApprovalsSetSchema = z.object({
  kind: z.literal('set'),
  setting: z.object({ approvals: z.unknown(), version: z.number() }),
});

const cardApprovalsSetFailures = (
  label: string,
  command: CardApprovalsCommandObservation,
  approvals: (value: unknown) => boolean,
): string[] => {
  const set = cardApprovalsSetSchema.safeParse(command.output);
  return command.status === 0 && set.success && approvals(set.data.setting.approvals)
    ? []
    : [`${label} exited ${String(command.status)} and printed ${JSON.stringify(command.output)}`];
};

const onWithAgentCap = z.object({
  kind: z.literal('on'),
  cap: z.object({ kind: z.literal('bounded'), amount: z.literal(agentCardCap) }),
  endsAt: z.iso.datetime(),
});

const turnedOnFailures = ({ turnedOn }: ApprovalCardObservation): string[] => {
  const failures = cardApprovalsSetFailures(
    `credential card-approvals --on --cap ${agentCardCap} --for ${agentCardFor}`,
    turnedOn,
    (approvals) => onWithAgentCap.safeParse(approvals).success,
  );
  const warned = turnedOn.stderr.indexOf(cardApprovalsWarning);
  const result = turnedOn.stderr.indexOf('Card approvals for ');
  if (warned === -1 || result === -1 || warned > result) {
    failures.push(
      `credential card-approvals --on did not print the warning before its result: ${JSON.stringify(turnedOn.stderr)}`,
    );
  }
  return failures;
};

const offShowsNoCardFailures = ({ turnedOff, off }: ApprovalCardObservation): string[] => {
  const failures = cardApprovalsSetFailures(
    'credential card-approvals --off',
    turnedOff,
    (approvals) => JSON.stringify(approvals) === JSON.stringify({ kind: 'off' }),
  );
  if (off.elicitations.length !== 0) {
    failures.push(`the proposal after --off showed ${off.elicitations.length} cards, expected 0`);
  }
  const read = proposed(off);
  if (read.kind === 'not-proposed') {
    return [...failures, `the propose after --off did not succeed`];
  }
  const result = read.proposal;
  const actionId = result.result.action.id;
  if (result.card !== undefined) {
    failures.push(`the propose after --off read card ${JSON.stringify(result.card)}`);
  }
  if (result.result.action.state !== 'awaiting_approval') {
    failures.push(
      `the action proposed after --off was ${result.result.action.state}, expected awaiting_approval`,
    );
  }
  if (JSON.stringify(result.next) !== JSON.stringify(decisionStep(actionId))) {
    failures.push(`the next after --off was ${JSON.stringify(result.next)}`);
  }
  return failures;
};

const approveAsksFailures = ({ approve }: ApprovalCardObservation): string[] =>
  askFailures('the first proposal', approve, {
    protocol: approveProtocol,
    choices: ['approve', 'reject'],
  }).failures;

const approveDecidesFailures = (observed: ApprovalCardObservation): string[] => {
  const failures = decidedFailures('the first proposal', observed.approve, {
    outcome: 'approved_once',
    state: 'scheduled',
    replayed: false,
  });
  const { final } = observed.approve;
  const filled = final?.financialResult?.filledQuantity ?? 'nothing';
  if (final?.state !== 'succeeded' || filled !== cardBuy.quantity) {
    failures.push(
      `the approved action ended ${final?.state ?? 'unread'} with ${filled} filled, expected succeeded with ${cardBuy.quantity} filled`,
    );
  }
  return failures;
};

const appCardSchema = z.object({
  actionId: z.string(),
  choices: z.array(z.object({ answer: z.string(), title: z.string() })),
  title: z.string(),
  lines: z.array(z.object({ label: z.string(), value: z.string() })).min(1),
});

const appShowsFailures = ({ app }: ApprovalCardObservation): string[] => {
  const failures: string[] = [];
  if (app.protocol !== appProtocol) {
    failures.push(`the app session negotiated ${String(app.protocol)}, expected ${appProtocol}`);
  }
  if (JSON.stringify(app.answerToolUi) !== JSON.stringify(appCardUi)) {
    failures.push(`${appAnswerTool} listed ui ${JSON.stringify(app.answerToolUi)}`);
  }
  if (app.elicitations.length !== 0) {
    failures.push(`the app session was asked ${app.elicitations.length} form cards, expected 0`);
  }
  const read = proposed(app);
  if (read.kind === 'not-proposed') {
    return [
      ...failures,
      `the app propose did not succeed: ${JSON.stringify(app.proposal ?? null)}`,
    ];
  }
  const actionId = read.proposal.result.action.id;
  if (app.cards.length !== 1) {
    return [...failures, `the app showed ${app.cards.length} cards, expected 1`];
  }
  const [shown] = app.cards;
  if (shown?.tokenInModelContent !== false) {
    failures.push("the app card token reached the propose result's text or structured content");
  }
  const card = appCardSchema.safeParse(shown?.card);
  if (
    !card.success ||
    card.data.actionId !== actionId ||
    JSON.stringify(card.data.choices.map(({ answer }) => answer)) !==
      JSON.stringify(['approve', 'reject'])
  ) {
    failures.push(`the app card was ${JSON.stringify(shown?.card ?? null)}`);
  }
  if (shown?.resource.mimeType !== 'text/html;profile=mcp-app' || shown.resource.bytes === 0) {
    failures.push(`the app card resource was ${JSON.stringify(shown?.resource ?? null)}`);
  }
  return failures;
};

const appAnswerSchema = z.object({
  tool: z.literal(appAnswerTool),
  outcome: z.literal('succeeded'),
  card: z.object({ kind: z.literal('decided'), outcome: z.string(), action: cardActionSchema }),
  next: z.null(),
});

const appDecidesFailures = ({ app }: ApprovalCardObservation): string[] => {
  const failures: string[] = [];
  const actionId = actionIdOf(app);
  const answer = app.cards[0]?.answer;
  const parsed = appAnswerSchema.safeParse(answer?.structuredContent);
  if (
    answer === undefined ||
    answer.isError ||
    !parsed.success ||
    parsed.data.card.outcome !== 'approved_once' ||
    parsed.data.card.action.actionId !== actionId ||
    parsed.data.card.action.state !== 'scheduled'
  ) {
    failures.push(
      `the app answer was ${JSON.stringify(answer ?? null)}, expected decided approved_once with the action scheduled`,
    );
  }
  const filled = app.final?.financialResult?.filledQuantity ?? 'nothing';
  if (app.final?.state !== 'succeeded' || filled !== cardBuy.quantity) {
    failures.push(
      `the app-approved action ended ${app.final?.state ?? 'unread'} with ${filled} filled, expected succeeded with ${cardBuy.quantity} filled`,
    );
  }
  return failures;
};

const capShownSchema = z.object({
  kind: z.literal('cap'),
  setting: z.object({
    kind: z.literal('set'),
    cap: z.object({ kind: z.literal('bounded'), amount: z.string() }),
  }),
});

const capFailures = ({ cap }: ApprovalCardObservation): string[] => {
  const failures: string[] = [];
  if (cap.setPrinted !== 'set') {
    failures.push(`card-cap set printed ${cap.setPrinted}, expected set`);
  }
  const shown = capShownSchema.safeParse(cap.shown);
  if (!shown.success || shown.data.setting.cap.amount !== cardCapAmount) {
    failures.push(
      `card-cap show printed ${JSON.stringify(cap.shown)}, expected a bounded cap of ${cardCapAmount}`,
    );
  }
  return failures;
};

const aboveCapFailures = ({ capped }: ApprovalCardObservation): string[] => {
  const asked = askFailures('the capped proposal', capped.approve, {
    protocol: cappedProtocol,
    choices: ['reject'],
  });
  const failures = [...asked.failures];
  const read = proposed(capped.approve);
  if (read.kind === 'not-proposed') {
    return [...failures, `the capped propose did not succeed`];
  }
  const result = read.proposal;
  const actionId = result.result.action.id;
  if (asked.message !== null && !asked.message.includes(`\`${decideCommand(actionId)}\``)) {
    failures.push(`the capped card message did not name ${decideCommand(actionId)}`);
  }
  if (
    JSON.stringify(result.card) !== JSON.stringify({ kind: 'not_decided', reason: 'above_cap' })
  ) {
    failures.push(
      `the approve on the capped card read ${JSON.stringify(result.card)}, expected not_decided above_cap`,
    );
  }
  if (result.result.action.state !== 'awaiting_approval') {
    failures.push(
      `the capped action was ${result.result.action.state}, expected awaiting_approval`,
    );
  }
  if (JSON.stringify(result.next) !== JSON.stringify(decisionStep(actionId))) {
    failures.push(`the capped next was ${JSON.stringify(result.next)}`);
  }
  return failures;
};

const aboveCapRejectFailures = ({ capped }: ApprovalCardObservation): string[] => {
  const failures = [
    ...askFailures('the repeated capped proposal', capped.reject, {
      protocol: cappedProtocol,
      choices: ['reject'],
    }).failures,
    ...decidedFailures('the repeated capped proposal', capped.reject, {
      outcome: 'rejected',
      state: 'denied',
      replayed: true,
    }),
  ];
  const first = actionIdOf(capped.approve);
  const again = actionIdOf(capped.reject);
  if (first === undefined || first !== again) {
    failures.push(
      `the repeated capped proposal returned ${String(again)}, expected ${String(first)}`,
    );
  }
  const { final } = capped;
  if (final?.state !== 'denied' || final.terminalCause !== 'rejected') {
    failures.push(
      `the rejected action read ${final?.state ?? 'unread'} with cause ${final?.terminalCause ?? 'none'}, expected denied with cause rejected`,
    );
  }
  return failures;
};

const venueFailures = (observed: ApprovalCardObservation): string[] => {
  const approved = [actionIdOf(observed.approve) ?? null, actionIdOf(observed.app) ?? null];
  const submits = submitCorrelations(observed.venueRequests);
  return JSON.stringify(submits) === JSON.stringify(approved)
    ? []
    : [
        `venue submit requests were ${JSON.stringify(submits)}, expected exactly one for each approved action ${JSON.stringify(approved)}`,
      ];
};

const auditDecisionFailures = ({ eventTypes }: ApprovalCardObservation): string[] => {
  const decided = occurrences(eventTypes, 'authority.proposal-decision.decided');
  return decided === 3
    ? []
    : [`audit held authority.proposal-decision.decided ${decided} times, expected 3`];
};

export const approvalCardInvariants = (observed: ApprovalCardObservation): InvariantResult[] => [
  verdict(
    'card-audit-initial-chain',
    observed.initialAuditVerified ? [] : ['initial audit chain did not verify'],
  ),
  verdict('card-approvals-turned-on-after-warning', turnedOnFailures(observed)),
  verdict('card-asks-in-the-app', approveAsksFailures(observed)),
  verdict('card-approval-decides-and-executes', approveDecidesFailures(observed)),
  verdict('card-app-shows-terms', appShowsFailures(observed)),
  verdict('card-app-approval-decides-and-executes', appDecidesFailures(observed)),
  verdict('card-cap-set-and-shown', capFailures(observed)),
  verdict('card-above-cap-offers-reject-only', aboveCapFailures(observed)),
  verdict('card-above-cap-rejection-decides', aboveCapRejectFailures(observed)),
  verdict('card-approvals-off-shows-no-card', offShowsNoCardFailures(observed)),
  verdict('card-one-venue-submission-per-approval', venueFailures(observed)),
  verdict('card-audit-records-every-decision', auditDecisionFailures(observed)),
  verdict(
    'card-no-credential-secret',
    observed.secretFound.map((artifact) => `${artifact} contains credential material`),
  ),
  verdict(
    'card-audit-final-chain',
    observed.finalAuditVerified ? [] : ['final audit chain did not verify'],
  ),
];

const plannedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ kind: z.literal('planned'), planId: z.string(), planDigest: z.string() }),
});

const planFor = async (
  context: ScenarioContext,
  protocol: McpProtocolRevision,
  artifacts: { readonly session: string; readonly stderr: string },
) => {
  const session = await runSession(
    context,
    protocol,
    [{ name: 'stendar_exchange_plan', arguments: buyPlanInput(cardBuy) }],
    artifacts,
    credentialName,
  );
  const call = session.calls[0];
  const parsed =
    call === undefined || call.isError
      ? undefined
      : plannedSchema.safeParse(call.structuredContent);
  if (parsed === undefined || !parsed.success) {
    throw new Error(`stendar_exchange_plan did not plan: ${JSON.stringify(call ?? null)}`);
  }
  return parsed.data.result;
};

const askOnCard = async (
  context: ScenarioContext,
  input: {
    readonly protocol: McpProtocolRevision;
    readonly plan: { readonly planId: string; readonly planDigest: string };
    readonly idempotencyKey: string;
    readonly reply: McpElicitationReply;
    readonly artifacts: { readonly session: string; readonly stderr: string };
  },
): Promise<CardAskObservation> => {
  const session: McpStdioEvidence = await runSession(
    context,
    input.protocol,
    [
      {
        name: 'stendar_plan_propose',
        arguments: {
          idempotencyKey: input.idempotencyKey,
          planId: input.plan.planId,
          planDigest: input.plan.planDigest,
        },
      },
    ],
    input.artifacts,
    credentialName,
    input.reply,
  );
  return {
    protocol: session.protocolVersion,
    elicitations: session.elicitations,
    proposal: session.calls[0],
  };
};

const approveInApp = async (
  context: ScenarioContext,
  plan: { readonly planId: string; readonly planDigest: string },
) => {
  const session = await runSession(
    context,
    appProtocol,
    [
      {
        name: 'stendar_plan_propose',
        arguments: { idempotencyKey: appKey, planId: plan.planId, planDigest: plan.planDigest },
      },
    ],
    cardSessions.app,
    credentialName,
    undefined,
    'approve',
  );
  return {
    protocol: session.protocolVersion,
    answerToolUi: session.tools.find((tool) => tool.name === appAnswerTool)?.ui ?? null,
    elicitations: session.elicitations,
    proposal: session.calls[0],
    cards: session.appCards,
  };
};

const cardApprovals = async (
  context: ScenarioContext,
  evidence: string,
  args: readonly string[],
): Promise<CardApprovalsCommandObservation> => {
  const command = await runHuman(context, ['credential', 'card-approvals', ...args]);
  context.writeEvidence(evidence, commandEvidence(command.result));
  return {
    status: command.result.status,
    output: command.output,
    stderr: command.result.stderr,
  };
};

const runApprovalCard = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  context.writeEvidence('card-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'card-02-audit-initial.json',
    JSON.stringify({ verified: initialAuditVerified }),
  );
  const agent = await issueAgent(context, 'Verifier card agent', [
    ...financialAgentScopes,
    cardScope,
  ]);
  context.writeEvidence(
    'card-03-credential-issue.json',
    JSON.stringify({ credentialId: agent.credentialId }),
  );
  writeCredentialFile(context, agent.secret, credentialName);
  const agentSession = createAgentSession(context, agent.secret);
  const turnedOn = await cardApprovals(context, 'card-04-card-approvals-on.json', [
    agent.credentialId,
    '--on',
    '--cap',
    agentCardCap,
    '--for',
    agentCardFor,
  ]);

  const approvePlan = await planFor(context, approveProtocol, cardSessions.approvePlan);
  const approve = await askOnCard(context, {
    protocol: approveProtocol,
    plan: approvePlan,
    idempotencyKey: approveKey,
    reply: approveReply,
    artifacts: cardSessions.approve,
  });
  const approvedId = actionIdOf(approve);
  const approvedFinal =
    approvedId === undefined
      ? null
      : actionDetailSchema.parse(await waitForAction(agentSession, approvedId, ['succeeded']));
  context.writeEvidence('card-09-approved-final.json', JSON.stringify(approvedFinal));

  const appPlan = await planFor(context, appProtocol, cardSessions.appPlan);
  const app = await approveInApp(context, appPlan);
  const appId = actionIdOf(app);
  const appFinal =
    appId === undefined
      ? null
      : actionDetailSchema.parse(await waitForAction(agentSession, appId, ['succeeded']));
  context.writeEvidence('card-14-app-approved-final.json', JSON.stringify(appFinal));

  const capSet = await runHuman(context, [
    'approval-settings',
    'card-cap',
    'set',
    '--max',
    cardCapAmount,
  ]);
  context.writeEvidence('card-15-cap-set.json', commandEvidence(capSet.result));
  const capShow = await runHuman(context, ['approval-settings', 'card-cap', 'show']);
  context.writeEvidence('card-16-cap-show.json', commandEvidence(capShow.result));

  const cappedPlan = await planFor(context, cappedProtocol, cardSessions.cappedPlan);
  const cappedApprove = await askOnCard(context, {
    protocol: cappedProtocol,
    plan: cappedPlan,
    idempotencyKey: cappedKey,
    reply: approveReply,
    artifacts: cardSessions.cappedApprove,
  });
  const cappedReject = await askOnCard(context, {
    protocol: cappedProtocol,
    plan: cappedPlan,
    idempotencyKey: cappedKey,
    reply: rejectReply,
    artifacts: cardSessions.cappedReject,
  });
  const cappedId = actionIdOf(cappedReject);
  const cappedFinal =
    cappedId === undefined ? null : await readActionDetail(agentSession, cappedId);
  context.writeEvidence('card-23-rejected-final.json', JSON.stringify(cappedFinal));

  const turnedOff = await cardApprovals(context, 'card-24-card-approvals-off.json', [
    agent.credentialId,
    '--off',
  ]);
  const offPlan = await planFor(context, offProtocol, cardSessions.offPlan);
  const off = await askOnCard(context, {
    protocol: offProtocol,
    plan: offPlan,
    idempotencyKey: offKey,
    reply: approveReply,
    artifacts: cardSessions.off,
  });

  const venue = await venueRecord(context);
  context.writeEvidence('card-29-venue-record.json', JSON.stringify(venue));
  const eventTypes = await auditEventTypes(context);
  context.writeEvidence('card-30-audit-event-types.json', JSON.stringify(eventTypes));
  const secretFound = Object.values(cardSessions)
    .flatMap(({ session, stderr }) => [session, stderr])
    .filter((artifact) => {
      const path = join(context.evidenceRoot, artifact);
      return existsSync(path) && fileContainsSecret(path, [agent.secret]);
    });
  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'card-31-audit-final.json',
    JSON.stringify({ verified: finalAuditVerified }),
  );

  return approvalCardInvariants({
    initialAuditVerified,
    turnedOn,
    approve: { ...approve, final: approvedFinal },
    app: { ...app, final: appFinal },
    cap: { setPrinted: commandOutputKind(capSet), shown: capShow.output },
    capped: { approve: cappedApprove, reject: cappedReject, final: cappedFinal },
    turnedOff,
    off,
    venueRequests: venue.requests,
    eventTypes,
    secretFound,
    finalAuditVerified,
  });
};

export const approvalCardScenario: ScenarioModule = {
  name: 'approval-card',
  invariantIds: [
    'card-audit-initial-chain',
    'card-approvals-turned-on-after-warning',
    'card-asks-in-the-app',
    'card-approval-decides-and-executes',
    'card-app-shows-terms',
    'card-app-approval-decides-and-executes',
    'card-cap-set-and-shown',
    'card-above-cap-offers-reject-only',
    'card-above-cap-rejection-decides',
    'card-approvals-off-shows-no-card',
    'card-one-venue-submission-per-approval',
    'card-audit-records-every-decision',
    'card-no-credential-secret',
    'card-audit-final-chain',
  ],
  prerequisites: [],
  entrypoints: [builtVerificationDaemonEntry, builtCliEntry, builtMcpEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'workspace',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    'card-01-enrollment.json',
    'card-02-audit-initial.json',
    'card-03-credential-issue.json',
    'card-04-card-approvals-on.json',
    cardSessions.approvePlan.session,
    cardSessions.approvePlan.stderr,
    cardSessions.approve.session,
    cardSessions.approve.stderr,
    'card-09-approved-final.json',
    cardSessions.appPlan.session,
    cardSessions.appPlan.stderr,
    cardSessions.app.session,
    cardSessions.app.stderr,
    'card-14-app-approved-final.json',
    'card-15-cap-set.json',
    'card-16-cap-show.json',
    cardSessions.cappedPlan.session,
    cardSessions.cappedPlan.stderr,
    cardSessions.cappedApprove.session,
    cardSessions.cappedApprove.stderr,
    cardSessions.cappedReject.session,
    cardSessions.cappedReject.stderr,
    'card-23-rejected-final.json',
    'card-24-card-approvals-off.json',
    cardSessions.offPlan.session,
    cardSessions.offPlan.stderr,
    cardSessions.off.session,
    cardSessions.off.stderr,
    'card-29-venue-record.json',
    'card-30-audit-event-types.json',
    'card-31-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'verification-entry', venueConfiguration: baseVenueConfiguration() },
  phases: { mutation: runApprovalCard },
};
