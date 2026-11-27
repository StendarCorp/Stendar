import { WaitResultSchema } from '@stendar/client-protocol';
import { z } from 'zod';

import { delay } from '../bounded-io.js';
import { waitThroughDecision } from '../decision-wait.js';
import type { CommandOutput } from '../product-command.js';
import { verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtVerificationDaemonEntry } from '../types.js';
import {
  approveAtTerminal,
  actionDetailSchema,
  auditEventTypes,
  auditVerified,
  baseVenueConfiguration,
  commandEvidence,
  createAgentSession,
  enroll,
  invokeGuessed,
  issueAgent,
  listProposals,
  occurrences,
  observedStdout,
  commandOutputKind,
  proposeAcceptedBuy,
  proposeBuyDetail,
  readActionDetail,
  rejectionText,
  reviewAtTerminal,
  runHuman,
  submitCorrelations,
  venueRecord,
  waitForAction,
  type ActionDetail,
  type Proposal,
  type VenueRequestView,
  unknownOperation,
  type Rejection,
} from '../financial-support.js';

interface ReviewedDecision {
  readonly actionId: string;
  readonly outcome: string;
}

export interface ProposalDecisionObservation {
  readonly initialAuditVerified: boolean;
  readonly p1: {
    readonly proposed: ActionDetail;
    readonly proposedVersion: number;
    readonly listedActionIds: readonly string[];
    readonly final: ActionDetail;
  };
  readonly agentRejections: {
    readonly beginBefore: Rejection;
    readonly decideBefore: Rejection;
    readonly decideAfter: Rejection;
  };
  readonly wait: { readonly kind: string; readonly version: number | null };
  readonly approveKind: string;
  readonly p2: { readonly rejectKind: string; readonly read: ActionDetail | null };
  readonly review: {
    readonly kind: string;
    readonly decided: readonly ReviewedDecision[] | { readonly kind: 'unreadable' };
    readonly p3: { readonly id: string; readonly final: ActionDetail };
    readonly p4: { readonly id: string; readonly read: ActionDetail };
  };
  readonly venueRequests: readonly VenueRequestView[];
  readonly eventTypes: readonly string[];
  readonly finalAuditVerified: boolean;
}

const waitsForHumanFailures = ({ p1 }: ProposalDecisionObservation): string[] => {
  const failures: string[] = [];
  if (p1.proposed.state !== 'awaiting_approval' || p1.proposed.coverage.kind !== 'human_approval') {
    failures.push(
      `P1 returned ${p1.proposed.state} under ${p1.proposed.coverage.kind}, expected awaiting_approval under human_approval`,
    );
  }
  if (!p1.listedActionIds.includes(p1.proposed.id)) {
    failures.push(
      `the human proposals list before the decision held ${JSON.stringify(p1.listedActionIds)}, expected P1 ${p1.proposed.id}`,
    );
  }
  return failures;
};

const agentCannotDecideFailures = ({ agentRejections }: ProposalDecisionObservation): string[] =>
  (
    [
      ['begin before the human decision', agentRejections.beginBefore],
      ['decide before the human decision', agentRejections.decideBefore],
      ['decide after the human decision', agentRejections.decideAfter],
    ] as const
  )
    .filter(([, rejection]) => !unknownOperation(rejection))
    .map(
      ([label, rejection]) =>
        `agent ${label} returned ${rejectionText(rejection)}, expected OPERATION_UNKNOWN`,
    );

const waitFailures = ({ wait, p1 }: ProposalDecisionObservation): string[] =>
  wait.kind === 'record-changed' && wait.version !== null && wait.version > p1.proposedVersion
    ? []
    : [
        `wait returned ${wait.kind} at version ${wait.version ?? 'none'}, expected record-changed after version ${p1.proposedVersion}`,
      ];

const approvesFailures = ({ approveKind, p1 }: ProposalDecisionObservation): string[] => {
  const failures: string[] = [];
  if (approveKind !== 'decided') {
    failures.push(`human approval printed ${approveKind}, expected decided`);
  }
  const { final } = p1;
  const filled = final.financialResult?.filledQuantity ?? 'nothing';
  if (final.state !== 'succeeded' || filled !== '4') {
    failures.push(
      `P1 ended ${final.state} with ${filled} filled, expected succeeded with 4 filled`,
    );
  }
  const attempts = final.attempts.map((attempt) => attempt.kind).join(',');
  if (attempts !== 'submission') {
    failures.push(`P1 attempts were ${attempts || 'none'}, expected one submission`);
  }
  return failures;
};

const rejectsFailures = (observed: ProposalDecisionObservation): string[] => {
  const { rejectKind, read } = observed.p2;
  const failures: string[] = [];
  if (rejectKind !== 'decided') {
    failures.push(`human rejection printed ${rejectKind}, expected decided`);
  }
  if (read === null) {
    failures.push('P2 was not read');
  } else if (read.state !== 'denied' || read.terminalCause !== 'rejected') {
    failures.push(
      `P2 read ${read.state} with cause ${read.terminalCause ?? 'none'}, expected denied with cause rejected`,
    );
  }
  return failures;
};

const reviewsFailures = (observed: ProposalDecisionObservation): string[] => {
  const { review } = observed;
  const failures: string[] = [];
  if (review.kind !== 'reviewed') {
    failures.push(`proposals review printed ${review.kind}, expected reviewed`);
  }
  const expected = [
    { actionId: review.p3.id, outcome: 'approved_once' },
    { actionId: review.p4.id, outcome: 'rejected' },
  ];
  if (JSON.stringify(review.decided) !== JSON.stringify(expected)) {
    failures.push(
      `proposals review decided ${JSON.stringify(review.decided)}, expected ${JSON.stringify(expected)}`,
    );
  }
  const { final } = review.p3;
  const filled = final.financialResult?.filledQuantity ?? 'nothing';
  if (final.state !== 'succeeded' || filled !== '4') {
    failures.push(
      `P3 ended ${final.state} with ${filled} filled, expected succeeded with 4 filled`,
    );
  }
  const { read } = review.p4;
  if (read.state !== 'denied' || read.terminalCause !== 'rejected') {
    failures.push(
      `P4 read ${read.state} with cause ${read.terminalCause ?? 'none'}, expected denied with cause rejected`,
    );
  }
  const decided = occurrences(observed.eventTypes, 'authority.proposal-decision.decided');
  if (decided !== 4) {
    failures.push(`audit held authority.proposal-decision.decided ${decided} times, expected 4`);
  }
  return failures;
};

const venueSubmitsFailures = (observed: ProposalDecisionObservation): string[] => {
  const submits = submitCorrelations(observed.venueRequests);
  const approvedIds = [observed.p1.proposed.id, observed.review.p3.id];
  return JSON.stringify(submits) === JSON.stringify(approvedIds)
    ? []
    : [
        `venue submit requests were ${JSON.stringify(submits)}, expected exactly one each for P1 and P3 ${JSON.stringify(approvedIds)}`,
      ];
};

export const proposalDecisionInvariants = (
  observed: ProposalDecisionObservation,
): InvariantResult[] => [
  verdict(
    'proposal-audit-initial-chain',
    observed.initialAuditVerified ? [] : ['initial audit chain did not verify'],
  ),
  verdict('proposal-waits-for-human', waitsForHumanFailures(observed)),
  verdict('proposal-agent-cannot-decide', agentCannotDecideFailures(observed)),
  verdict('proposal-wait-observes-decision', waitFailures(observed)),
  verdict('proposal-human-approves', approvesFailures(observed)),
  verdict('proposal-human-rejects', rejectsFailures(observed)),
  verdict('proposal-human-reviews', reviewsFailures(observed)),
  verdict('proposal-venue-submits', venueSubmitsFailures(observed)),
  verdict(
    'proposal-audit-final-chain',
    observed.finalAuditVerified ? [] : ['final audit chain did not verify'],
  ),
];

const decisionBuy = { quantity: '4', limitPrice: '1' };

const proposedRecordSchema = z.object({
  record: z.object({ recordType: z.string().min(1), recordId: z.string().min(1) }),
  version: z.object({ value: z.number().int().positive() }),
});
const waitOutputSchema = z.object({ result: WaitResultSchema });
const reviewOutputSchema = z.object({
  kind: z.literal('reviewed'),
  decided: z.array(z.object({ actionId: z.string(), outcome: z.string() })),
});

const parsedWait = (result: CommandOutput): ProposalDecisionObservation['wait'] => {
  const output = observedStdout(result);
  const parsed = waitOutputSchema.safeParse(output);
  if (!parsed.success) return { kind: commandOutputKind({ result, output }), version: null };
  const waited = parsed.data.result;
  return waited.kind === 'invocation-rejected'
    ? { kind: `rejected ${waited.code}`, version: null }
    : { kind: waited.kind, version: waited.version.value };
};

const guessedDecideInput = (action: ActionDetail) => ({
  actionId: action.id,
  expectedActionVersion: action.version,
  expectedPlanDigest: action.planDigest,
  expectedAssignmentVersion: 1,
  pinPolicyRevision: false,
  approvalValidity: null,
  sessionId: 'agent-session',
  challengeId: 'agent-challenge',
  challenge: 'Y2hhbGxlbmdl',
  signature: 'c2lnbmF0dXJl',
});

const proposedRecord = (proposal: Proposal) => proposedRecordSchema.parse(proposal);

export const waitThroughProposalApproval = (input: {
  readonly context: Pick<
    ScenarioContext,
    | 'runCliResult'
    | 'passphrase'
    | 'signal'
    | 'runTerminal'
    | 'cli'
    | 'scratchRoot'
    | 'startupNonce'
  >;
  readonly record: z.infer<typeof proposedRecordSchema>['record'];
  readonly afterVersion: number;
  readonly actionId: string;
  readonly secret: string;
}) =>
  waitThroughDecision({
    wait: () =>
      input.context.runCliResult(
        [
          'wait',
          `${input.record.recordType}:${input.record.recordId}`,
          '--after',
          String(input.afterVersion),
          '--for',
          '15s',
        ],
        `${input.secret}\n`,
      ),
    decide: () =>
      approveAtTerminal(input.context, ['proposals', 'decide', input.actionId, '--approve']),
    pause: (milliseconds) => delay(milliseconds, input.context.signal),
  });

const runProposalDecision = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  context.writeEvidence('proposal-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'proposal-02-audit-initial.json',
    JSON.stringify({ verified: initialAuditVerified }),
  );
  const agent = await issueAgent(context, 'Verifier proposal agent');
  context.writeEvidence(
    'proposal-03-credential-issue.json',
    JSON.stringify({ kind: 'credential-issued', credentialId: agent.credentialId }),
  );
  const session = createAgentSession(context, agent.secret);

  const p1 = await proposeAcceptedBuy(session, {
    terms: decisionBuy,
    label: 'P1',
    idempotencyPrefix: 'proposal-p1',
  });
  context.writeEvidence(
    'proposal-04-propose.json',
    JSON.stringify({ planned: p1.planned, proposed: p1.proposal }),
  );
  const { record, version } = proposedRecord(p1.proposal);
  const listed = await listProposals(context);
  context.writeEvidence('proposal-05-proposals-list.json', listed.evidence);

  const p1BeforeDecision = await readActionDetail(session, p1.action.id);
  const beginBefore = await invokeGuessed(context, {
    secret: agent.secret,
    operationId: 'authority.proposal-decision.begin',
    input: { actionId: p1.action.id, sessionId: 'agent-session', proof: 'cHJvb2Y' },
  });
  const decideBefore = await invokeGuessed(context, {
    secret: agent.secret,
    operationId: 'authority.proposal-decision.approve',
    input: guessedDecideInput(p1BeforeDecision),
  });
  context.writeEvidence(
    'proposal-06-agent-decide-before.json',
    JSON.stringify({
      read: p1BeforeDecision,
      begin: commandEvidence(beginBefore.result),
      decide: commandEvidence(decideBefore.result),
    }),
  );

  const { waited, decided: approved } = await waitThroughProposalApproval({
    context,
    record,
    afterVersion: version.value,
    actionId: p1.action.id,
    secret: agent.secret,
  });
  context.writeEvidence('proposal-07-human-approve.json', commandEvidence(approved.result));
  context.writeEvidence('proposal-08-wait.json', commandEvidence(waited));

  const p1AfterDecision = await readActionDetail(session, p1.action.id);
  const decideAfter = await invokeGuessed(context, {
    secret: agent.secret,
    operationId: 'authority.proposal-decision.approve',
    input: guessedDecideInput(p1AfterDecision),
  });
  context.writeEvidence(
    'proposal-09-agent-decide-after.json',
    JSON.stringify({ read: p1AfterDecision, decide: commandEvidence(decideAfter.result) }),
  );
  const p1Final = actionDetailSchema.parse(
    await waitForAction(session, p1.action.id, ['succeeded']),
  );
  context.writeEvidence('proposal-10-approved-final.json', JSON.stringify(p1Final));

  const p2 = await proposeBuyDetail(session, {
    terms: decisionBuy,
    idempotencyPrefix: 'proposal-p2',
  });
  const rejected =
    p2.proposed.kind === 'accepted'
      ? await runHuman(context, ['proposals', 'decide', p2.proposed.action.id, '--reject'])
      : undefined;
  context.writeEvidence(
    'proposal-11-human-reject.json',
    JSON.stringify({
      planned: p2.planned,
      proposed: p2.proposal,
      reject: rejected === undefined ? null : commandEvidence(rejected.result),
    }),
  );
  const p2Read =
    p2.proposed.kind === 'accepted' ? await readActionDetail(session, p2.proposed.action.id) : null;
  context.writeEvidence('proposal-12-rejected-final.json', JSON.stringify(p2Read));

  const p3 = await proposeAcceptedBuy(session, {
    terms: decisionBuy,
    label: 'P3',
    idempotencyPrefix: 'proposal-p3',
  });
  const p4 = await proposeAcceptedBuy(session, {
    terms: decisionBuy,
    label: 'P4',
    idempotencyPrefix: 'proposal-p4',
  });
  const reviewed = await reviewAtTerminal(context, ['yes', 'reject']);
  context.writeEvidence(
    'proposal-13-human-review.json',
    JSON.stringify({
      proposed: [p3.proposal, p4.proposal],
      review: commandEvidence(reviewed.result),
    }),
  );
  const reviewOutput = reviewOutputSchema.safeParse(reviewed.output);
  const p3Final =
    reviewed.result.status === 0
      ? actionDetailSchema.parse(await waitForAction(session, p3.action.id, ['succeeded']))
      : await readActionDetail(session, p3.action.id);
  context.writeEvidence('proposal-14-reviewed-approved-final.json', JSON.stringify(p3Final));
  const p4Read = await readActionDetail(session, p4.action.id);
  context.writeEvidence('proposal-15-reviewed-rejected-final.json', JSON.stringify(p4Read));

  const venue = await venueRecord(context);
  context.writeEvidence('proposal-16-venue-record.json', JSON.stringify(venue));
  const eventTypes = await auditEventTypes(context);
  context.writeEvidence('proposal-17-audit-event-types.json', JSON.stringify(eventTypes));
  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'proposal-18-audit-final.json',
    JSON.stringify({ verified: finalAuditVerified }),
  );

  return proposalDecisionInvariants({
    initialAuditVerified,
    p1: {
      proposed: p1.action,
      proposedVersion: version.value,
      listedActionIds: listed.actionIds,
      final: p1Final,
    },
    agentRejections: {
      beginBefore: beginBefore.rejection,
      decideBefore: decideBefore.rejection,
      decideAfter: decideAfter.rejection,
    },
    wait: parsedWait(waited),
    approveKind: commandOutputKind(approved),
    p2: {
      rejectKind:
        rejected === undefined
          ? 'not run because the P2 proposal was not accepted'
          : commandOutputKind(rejected),
      read: p2Read,
    },
    review: {
      kind: commandOutputKind(reviewed),
      decided: reviewOutput.success ? reviewOutput.data.decided : { kind: 'unreadable' },
      p3: { id: p3.action.id, final: p3Final },
      p4: { id: p4.action.id, read: p4Read },
    },
    venueRequests: venue.requests,
    eventTypes,
    finalAuditVerified,
  });
};

export const proposalDecisionScenario: ScenarioModule = {
  name: 'proposal-decision',
  invariantIds: [
    'proposal-audit-initial-chain',
    'proposal-waits-for-human',
    'proposal-agent-cannot-decide',
    'proposal-wait-observes-decision',
    'proposal-human-approves',
    'proposal-human-rejects',
    'proposal-human-reviews',
    'proposal-venue-submits',
    'proposal-audit-final-chain',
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
    'proposal-01-enrollment.json',
    'proposal-02-audit-initial.json',
    'proposal-03-credential-issue.json',
    'proposal-04-propose.json',
    'proposal-05-proposals-list.json',
    'proposal-06-agent-decide-before.json',
    'proposal-07-human-approve.json',
    'proposal-08-wait.json',
    'proposal-09-agent-decide-after.json',
    'proposal-10-approved-final.json',
    'proposal-11-human-reject.json',
    'proposal-12-rejected-final.json',
    'proposal-13-human-review.json',
    'proposal-14-reviewed-approved-final.json',
    'proposal-15-reviewed-rejected-final.json',
    'proposal-16-venue-record.json',
    'proposal-17-audit-event-types.json',
    'proposal-18-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'verification-entry', venueConfiguration: baseVenueConfiguration() },
  phases: { mutation: runProposalDecision },
};
