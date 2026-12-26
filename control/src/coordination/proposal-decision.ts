import {
  messagingSettingsAllowOutcome,
  type MessagingDecisionOutcome,
  type MessagingDecisionSettings,
} from '../authority/messaging/index.js';
import { Effect } from 'effect';
import {
  readActionForPrincipal,
  readActionRow,
  readPlanOfAction,
  transitionAction,
  type ActionRow,
  type ActionTransition,
} from '../actions/assembly.js';
import type { ActionPendingReason, PolicyExpectation, StoredPlan } from '../actions/index.js';
import type { AuditRecordInput } from '../audit/index.js';
import { resolveApprovalValidity } from '../authority/approval-settings/assembly.js';
import { approvalDeadline, type ApprovalValidity } from '../authority/approval-settings/index.js';
import { readStandings } from '../authority/emergency/assembly.js';
import type { HoldingStop, Standings } from '../authority/emergency/assembly.js';
import {
  beginProposalChallenge,
  consumeProposalAssignment,
  proposalAssignmentEverExisted,
  readActiveProposalAssignment,
  readLatestProposalAssignment,
  proposalChallengeHeldMaterial,
  recordProposalDecision,
  resolveProposalRoute,
  settleProposalDecisionChallenge,
  type ProposalAssignmentRecord,
  type ProposalChallengeBeginResult,
  type ProposalChallengeSettlement,
} from '../authority/proposals/assembly.js';
import {
  approvalClaimsFor,
  proposalDecisionChallengeMaterial,
  proposalDecisionPrompt,
  type ProposalAssignment,
  type ProposalDecision,
  type ProposalDecisionProof,
  type ProposalApproval,
  type ProposalDecisionOutcome,
  type ProposalDecisionPrompt,
} from '../authority/proposals/index.js';
import {
  VerifiedPrincipalContextSchema,
  type HumanSessionPrincipalContext,
} from '../contracts/domain-envelopes.js';
import { readHumanAuthority } from '../identity/assembly.js';
import { humanId, type HumanId } from '../identity/index.js';
import type {
  HumanSession,
  HumanSessionService,
  SessionProof,
} from '../identity/sessions/assembly.js';
import type { ClockUncertaintyReport } from '../lifecycle/index.js';
import {
  attemptRead,
  StorageTransactionError,
  type AttemptedRead,
  type ResourceUnavailable,
  type TransactionContext,
  type Unreadable,
} from '../resources/index.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  evaluateCurrentPolicy,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  policyExpectationFrom,
  readablePolicyOf,
  proposerCredentialCurrent,
  stopHoldingAction,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { assignForApproval, type ProposalAcceptanceDependencies } from './proposal-acceptance.js';

export interface ProposalDecisionDependencies extends FinancialCoordinationDependencies {
  readonly sessions: HumanSessionService;
}

export interface ProposalDecisionBeginInput {
  readonly principal: unknown;
  readonly actionId: string;
  readonly sessionId: string;
  readonly proof: SessionProof;
}

export interface ProposalDecisionExpectation {
  readonly actionVersion: number;
  readonly planDigest: string;
  readonly assignmentVersion: number;
}

type HiddenProposal =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'action_stale'; readonly action: ActionRow };

export type ProposalDecisionBeginResult =
  | {
      readonly kind: 'begun';
      readonly challengeId: string;
      readonly challenge: Uint8Array;
      readonly expiresAt: string;
      readonly prompt: ProposalDecisionPrompt | null;
      readonly expected: ProposalDecisionExpectation;
    }
  | HiddenProposal
  | { readonly kind: 'emergency_stop'; readonly action: ActionRow }
  | { readonly kind: 'authentication_required' | 'unreadable' }
  | { readonly kind: 'clock_uncertain' }
  | Exclude<ProposalChallengeBeginResult, { readonly kind: 'challenge' }>;

export interface ProposalDecisionInput {
  readonly principal: unknown;
  readonly actionId: string;
  readonly expectedActionVersion: number;
  readonly expectedPlanDigest: string;
  readonly expectedAssignmentVersion: number;
  readonly outcome: ProposalDecisionOutcome;
  readonly pinPolicyRevision: boolean;
  readonly approvalValidity: ApprovalValidity | null;
  readonly sessionId: string;
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly signature: Uint8Array;
}

export type ProposalDecisionResult =
  | {
      readonly kind: 'decided';
      readonly outcome: ProposalDecisionOutcome;
      readonly action: ActionRow;
    }
  | HiddenProposal
  | { readonly kind: 'assignment_stale' }
  | { readonly kind: 'authentication_required' | 'unreadable' }
  | { readonly kind: 'clock_uncertain' }
  | { readonly kind: 'emergency_stop'; readonly restrictionId: string; readonly scopeKey: string }
  | ({ readonly kind: 'policy_denied' } & Pick<
      PolicyExpectation,
      'revision' | 'ruleName' | 'control'
    >)
  | Exclude<ProposalChallengeSettlement, { readonly kind: 'settled' }>;

export interface ProposalDecisionPrograms {
  readonly beginProposalDecision: (
    input: ProposalDecisionBeginInput,
  ) => Effect.Effect<ProposalDecisionBeginResult, StorageTransactionError | ResourceUnavailable>;
  readonly decideProposal: (
    input: ProposalDecisionInput,
  ) => Effect.Effect<ProposalDecisionResult, StorageTransactionError>;
}

export type ProposalRoutingRetryDependencies = ProposalAcceptanceDependencies;

export interface ProposalRoutingRetryInput {
  readonly principal: unknown;
  readonly actionId: string;
  readonly expectedActionVersion: number;
}

const destinationUnavailable = 'approval_destination_unavailable' satisfies ActionPendingReason;

export type ProposalRoutingRetryResult =
  | {
      readonly kind: 'assigned';
      readonly action: ActionRow;
      readonly assignment: ProposalAssignment;
    }
  | { readonly kind: 'assignment-exists'; readonly action: ActionRow }
  | {
      readonly kind: 'pending';
      readonly action: ActionRow;
      readonly reason: typeof destinationUnavailable;
    }
  | { readonly kind: 'action_stale' | 'emergency_stop'; readonly action: ActionRow }
  | { readonly kind: 'unknown' | 'unreadable' }
  | { readonly kind: 'clock_uncertain'; readonly clock: ClockUncertaintyReport };

export interface ProposalRoutingRetry {
  readonly retryProposalRouting: (
    input: ProposalRoutingRetryInput,
  ) => Effect.Effect<ProposalRoutingRetryResult, StorageTransactionError>;
}

type HumanPrincipal = HumanSessionPrincipalContext;

type ProposalReview<Intent extends ProposalIntent, Answer> =
  | HiddenProposal
  | Unreadable
  | Answer
  | { readonly kind: 'awaiting'; readonly proposal: AwaitingProposal<Intent> };

type HumanPrincipalRead =
  | { readonly kind: 'human-session'; readonly principal: HumanPrincipal }
  | { readonly kind: 'not-a-human-session' };

const notAHumanSession: HumanPrincipalRead = { kind: 'not-a-human-session' };

const humanPrincipal = (principal: unknown): HumanPrincipalRead => {
  const parsed = VerifiedPrincipalContextSchema.safeParse(principal);
  return parsed.success && parsed.data.kind === 'human-session'
    ? { kind: 'human-session', principal: parsed.data }
    : notAHumanSession;
};

const storageFailure = (cause: unknown): StorageTransactionError =>
  cause instanceof StorageTransactionError
    ? cause
    : new StorageTransactionError({ kind: 'operation-failed', cause });

const attempt = <A>(operation: () => A): Effect.Effect<A, StorageTransactionError> =>
  Effect.try({ try: operation, catch: storageFailure });

const reviewProposal = <Intent extends ProposalIntent, Answer extends StopAnswer>(
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalDecisionDependencies;
    readonly principal: HumanPrincipal;
    readonly actionId: string;
    readonly intent: Intent;
    readonly whenStopped: (stopped: StoppedProposal) => Answer;
  },
): ProposalReview<Intent, Answer> => {
  const { access } = input.dependencies;
  const attempted = attemptRead(() => readActionForPrincipal(context, { access, ...input }), input);
  if (attempted.kind === 'unreadable') return attempted;
  if (attempted.fact.kind === 'unknown') return { kind: 'unknown' };
  const { action } = attempted.fact;
  const human = humanId(input.principal.humanId);
  const opened = openProposal(context, {
    dependencies: input.dependencies,
    actionId: action.record.id,
    intent: input.intent,
    assignee: human,
    whenStopped: input.whenStopped,
  });
  switch (opened.kind) {
    case 'stopped':
      return opened.answer;
    case 'awaiting':
      return opened;
    case 'ended': {
      const latest = attemptRead(
        () => readLatestProposalAssignment(context, { access, actionId: action.record.id }),
        input,
      );
      if (latest.kind === 'unreadable') return latest;
      return latest.fact?.assignedHumanId === human
        ? { kind: 'action_stale', action }
        : { kind: 'forbidden' };
    }
    case 'unassigned':
    case 'not_asked':
      return { kind: 'forbidden' };
    case 'missing':
      return { kind: 'unknown' };
    case 'unreadable':
      return opened;
  }
};

const challengeMaterial = (
  proposal: AwaitingProposal<ProposalIntent>,
): Readonly<Record<string, number>> =>
  proposalDecisionChallengeMaterial({
    actionId: proposal.action.record.id,
    actionVersion: proposal.action.record.version,
    planDigest: proposal.action.record.planDigest,
    materialDigest: proposal.assignment.materialDigest,
    assignmentVersion: proposal.assignment.assignmentVersion,
    decisionEpoch: proposal.assignment.decisionEpoch,
    humanAuthorityEpoch: proposal.assignment.humanAuthorityEpoch,
  });

const liveSession = (
  sessions: HumanSessionService,
  input: {
    readonly sessionId: string;
    readonly humanId: HumanId;
    readonly nowMilliseconds: number;
  },
): Effect.Effect<HumanSession | null> =>
  Effect.map(sessions.readSession(input.sessionId), (read) =>
    read.kind === 'session' &&
    read.session.humanId === input.humanId &&
    Date.parse(read.session.expiresAt) > input.nowMilliseconds
      ? read.session
      : null,
  );

const outcomeMove = (decision: ProposalDecision): ActionTransition => {
  switch (decision.outcome) {
    case 'approved_once':
      return {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'human_approval' },
        approvalValidity: decision.approvalNoExpiry
          ? { kind: 'no_expiry' }
          : { kind: 'expires', validUntil: decision.approvalValidUntil },
        pinnedPolicyRevision: decision.pinnedPolicyRevision,
      };
    case 'changes_requested':
      return { state: 'denied', terminalCause: 'changes_requested', pendingReason: null };
    case 'rejected':
      return { state: 'denied', terminalCause: 'rejected', pendingReason: null };
    default: {
      const unreachable: never = decision;
      throw new TypeError(`unknown proposal decision outcome ${String(unreachable)}`);
    }
  }
};

declare const AwaitingProposalTypeId: unique symbol;
declare const ReadyDecisionTypeId: unique symbol;

export type ProposalIntent = ProposalDecisionOutcome | 'view';

export const answerIntents = { approve: 'approved_once', reject: 'rejected' } as const;

export interface AwaitingProposal<Intent extends ProposalIntent> {
  readonly [AwaitingProposalTypeId]: true;
  readonly intent: Intent;
  readonly action: ActionRow;
  readonly assignment: ProposalAssignmentRecord;
  readonly plan: AttemptedRead<StoredPlan>;
  readonly stop: { readonly kind: 'none' } | Unreadable;
}

export type AwaitingProposalDecision = AwaitingProposal<ProposalDecisionOutcome>;

export interface ReadyProposalDecision {
  readonly [ReadyDecisionTypeId]: true;
  readonly proposal: AwaitingProposalDecision;
  readonly verdict:
    | {
        readonly outcome: 'approved_once';
        readonly validity: ApprovalValidity;
        readonly pinnedPolicyRevision: number | null;
      }
    | { readonly outcome: Exclude<ProposalDecisionOutcome, 'approved_once'> };
}

const awaitingProposals = new WeakMap<object, TransactionContext>();
const readyDecisions = new WeakMap<object, TransactionContext>();

const isAwaitingProposal = <Intent extends ProposalIntent>(
  value: Omit<AwaitingProposal<Intent>, typeof AwaitingProposalTypeId>,
): value is AwaitingProposal<Intent> => awaitingProposals.has(value);

const isReadyDecision = (value: object): value is ReadyProposalDecision =>
  readyDecisions.has(value);

export type ProposalDecisionPrecondition =
  | { readonly kind: 'ready'; readonly decision: ReadyProposalDecision }
  | { readonly kind: 'action_stale'; readonly action: ActionRow }
  | { readonly kind: 'assignment_stale' }
  | ({ readonly kind: 'policy_denied' } & Pick<
      PolicyExpectation,
      'revision' | 'ruleName' | 'control'
    >)
  | Unreadable;

export const settingsAllow = (
  settings: MessagingDecisionSettings,
  { plan }: Pick<AwaitingProposal<ProposalIntent>, 'plan'>,
  outcome: MessagingDecisionOutcome,
): boolean =>
  plan.kind === 'read'
    ? messagingSettingsAllowOutcome({
        settings,
        worstCaseNotional: plan.fact.effectFacts.worstCaseNotional,
        outcome,
      })
    : outcome === 'reject' && settings.kind !== 'notify';

const isRefusal = (intent: ProposalIntent): boolean =>
  intent === 'rejected' || intent === 'changes_requested';

const readStop = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalReadDependencies;
    readonly intent: ProposalIntent;
    readonly action: ActionRow;
    readonly plan: AttemptedRead<StoredPlan>;
  },
):
  | { readonly kind: 'none' }
  | { readonly kind: 'holding'; readonly holding: HoldingStop }
  | Unreadable => {
  if (isRefusal(input.intent)) return { kind: 'none' };
  const { action, plan } = input;
  if (plan.kind === 'unreadable') return plan;
  const holding = attemptRead(
    () => stopHoldingAction(context, { ...input.dependencies, action, plan: plan.fact }),
    { actionId: action.record.id },
  );
  if (holding.kind === 'unreadable') return holding;
  return holding.fact === null ? { kind: 'none' } : { kind: 'holding', holding: holding.fact };
};

export interface StoppedProposal {
  readonly action: ActionRow;
  readonly holding: HoldingStop | null;
}

type StopReason = { readonly kind: 'emergency_stop' };

export type StopAnswer =
  | StopReason
  | { readonly result: StopReason }
  | { readonly action: ActionRow };

export type ProposalReadDependencies = Pick<FinancialCoordinationDependencies, 'access'> & {
  readonly standings?: Standings;
};

export type OpenedProposal<Intent extends ProposalIntent, Answer> =
  | { readonly kind: 'stopped'; readonly answer: Answer }
  | { readonly kind: 'awaiting'; readonly proposal: AwaitingProposal<Intent> }
  | { readonly kind: 'ended' | 'unassigned'; readonly action: ActionRow }
  | { readonly kind: 'missing' | 'not_asked' }
  | Unreadable;

interface ProposalOpening<Intent extends ProposalIntent, Answer extends StopAnswer> {
  readonly dependencies: ProposalReadDependencies;
  readonly actionId: string;
  readonly intent: Intent;
  readonly assignee: HumanId | 'any';
  readonly whenStopped: (stopped: StoppedProposal) => Answer;
}

export const openProposal = <Intent extends ProposalIntent, Answer extends StopAnswer>(
  context: TransactionContext,
  { dependencies, actionId, intent, assignee, whenStopped }: ProposalOpening<Intent, Answer>,
): OpenedProposal<Intent, Answer> => {
  const { access } = dependencies;
  const wasLastAsked = (): boolean =>
    assignee === 'any' ||
    readLatestProposalAssignment(context, { access, actionId })?.assignedHumanId === assignee;
  const opened = attemptRead(
    (): OpenedProposal<Intent, Answer> => {
      const action = readActionRow(context, access, actionId);
      if (action === null) return { kind: 'missing' };
      if (action.record.state !== 'awaiting_approval') {
        return action.record.terminalCause === 'emergency_stop' && wasLastAsked()
          ? { kind: 'stopped', answer: whenStopped({ action, holding: null }) }
          : { kind: 'ended', action };
      }
      const assignment = readActiveProposalAssignment(context, { access, actionId });
      if (assignment === null && !wasLastAsked()) return { kind: 'unassigned', action };
      if (assignment !== null && assignee !== 'any' && assignment.assignedHumanId !== assignee) {
        return { kind: 'not_asked' };
      }
      const plan = attemptRead(() => readPlanOfAction(context, dependencies.access, action), {
        actionId,
      });
      const stop = readStop(context, { dependencies, intent, action, plan });
      if (stop.kind === 'holding') {
        return { kind: 'stopped', answer: whenStopped({ action, holding: stop.holding }) };
      }
      if (stop.kind === 'unreadable' && (intent === 'view' || assignee === 'any')) return stop;
      if (assignment === null) return { kind: 'unassigned', action };
      if (plan.kind === 'unreadable' && !isRefusal(intent)) return plan;
      const proposal = Object.freeze({ intent, action, assignment, plan, stop });
      awaitingProposals.set(proposal, context);
      if (!isAwaitingProposal(proposal)) {
        throw new TypeError(`proposal ${action.record.id} was not opened`);
      }
      return { kind: 'awaiting', proposal };
    },
    { actionId },
  );
  return opened.kind === 'read' ? opened.fact : opened;
};

export const readApprovalOffer = (
  context: TransactionContext,
  input: Pick<ProposalOpening<'view', StopReason>, 'dependencies' | 'actionId' | 'assignee'>,
): { readonly kind: 'offered' | 'emergency_stop' | 'ended' } | Unreadable => {
  const opened = openProposal(context, {
    ...input,
    intent: 'view',
    whenStopped: () => ({ kind: 'emergency_stop' as const }),
  });
  switch (opened.kind) {
    case 'awaiting':
      return { kind: 'offered' };
    case 'stopped':
      return opened.answer;
    case 'unreadable':
      return opened;
    case 'ended':
    case 'unassigned':
    case 'missing':
    case 'not_asked':
      return { kind: 'ended' };
  }
};

export const proposalApprovalOf =
  ({ access }: ProposalReadDependencies) =>
  (context: TransactionContext, assignee: HumanId) => {
    const dependencies = { access, standings: readStandings(context, access) };
    return (actionId: string): ProposalApproval => {
      const { kind } = readApprovalOffer(context, { dependencies, actionId, assignee });
      return kind === 'offered' || kind === 'emergency_stop' ? kind : 'unavailable';
    };
  };

const readyDecision = (
  context: TransactionContext,
  checked: Omit<ReadyProposalDecision, typeof ReadyDecisionTypeId>,
): ProposalDecisionPrecondition => {
  const decision = Object.freeze({ ...checked });
  readyDecisions.set(decision, context);
  if (!isReadyDecision(decision)) {
    throw new TypeError(`decision on ${checked.proposal.action.record.id} was not checked`);
  }
  return { kind: 'ready', decision };
};

interface ProposalDecisionCheck {
  readonly dependencies: FinancialCoordinationDependencies;
  readonly proposal: AwaitingProposalDecision;
  readonly approvalValidity: ApprovalValidity | null;
  readonly pinPolicyRevision: boolean;
  readonly expected: ProposalDecisionExpectation;
  readonly nowMilliseconds: number;
}

const checkDecision = (
  context: TransactionContext,
  input: ProposalDecisionCheck,
): ProposalDecisionPrecondition => {
  const { proposal, expected } = input;
  const { access } = input.dependencies;
  const { action, assignment, plan, stop } = proposal;
  if (
    expected.actionVersion !== action.record.version ||
    expected.planDigest !== action.record.planDigest
  ) {
    return { kind: 'action_stale', action };
  }
  if (expected.assignmentVersion !== assignment.assignmentVersion) {
    return { kind: 'assignment_stale' };
  }
  const authority = readHumanAuthority(context, access, assignment.assignedHumanId);
  if (authority.state !== 'active' || authority.epoch !== assignment.humanAuthorityEpoch) {
    return { kind: 'assignment_stale' };
  }
  const credential = attemptRead(() =>
    proposerCredentialCurrent(context, {
      access,
      credentialId: action.proposerCredential?.credentialId ?? null,
      revocationVersion: action.proposerCredential?.revocationVersion ?? null,
      nowMilliseconds: input.nowMilliseconds,
    }),
  );
  if (
    (plan.kind === 'read' && Date.parse(plan.fact.validUntil) <= input.nowMilliseconds) ||
    (credential.kind === 'read' && !credential.fact)
  ) {
    return { kind: 'action_stale', action };
  }
  if (proposal.intent !== 'approved_once') {
    return readyDecision(context, { proposal, verdict: { outcome: proposal.intent } });
  }
  if (assignment.terms.kind === 'unreadable') return assignment.terms;
  if (stop.kind === 'unreadable') return stop;
  if (plan.kind === 'unreadable') return plan;
  if (credential.kind === 'unreadable') return credential;
  const { effectFacts, effectType } = plan.fact;
  const { evaluation } = readablePolicyOf(
    evaluateCurrentPolicy(context, {
      access,
      facts: effectFacts,
      pinnedRevision: null,
      excludeActionId: action.record.id,
      nowMilliseconds: input.nowMilliseconds,
    }),
  );
  if (evaluation.decision === 'deny') {
    const expectation = policyExpectationFrom(evaluation);
    return {
      kind: 'policy_denied',
      revision: expectation.revision,
      ruleName: expectation.ruleName,
      control: expectation.control,
    };
  }
  const { validity } = resolveApprovalValidity(context, {
    access,
    effectType,
    override: input.approvalValidity,
  });
  return readyDecision(context, {
    proposal,
    verdict: {
      outcome: proposal.intent,
      validity,
      pinnedPolicyRevision: input.pinPolicyRevision ? evaluation.revision : null,
    },
  });
};

export const proposalDecisionPreconditions = (
  context: TransactionContext,
  input: ProposalDecisionCheck,
): ProposalDecisionPrecondition => {
  if (awaitingProposals.get(input.proposal) !== context) {
    throw new TypeError(
      `proposal ${input.proposal.action.record.id} was opened in another transaction`,
    );
  }
  const { id } = input.proposal.action.record;
  const checked = attemptRead(() => checkDecision(context, input), { actionId: id });
  return checked.kind === 'read' ? checked.fact : checked;
};

const decisionRecord = (
  ready: ReadyProposalDecision,
  { proof, recordedAt }: { readonly proof: ProposalDecisionProof; readonly recordedAt: string },
): ProposalDecision => {
  const { verdict } = ready;
  const { action, assignment } = ready.proposal;
  const common = {
    actionId: action.record.id,
    actionVersion: action.record.version,
    planDigest: action.record.planDigest,
    materialDigest: assignment.materialDigest,
    assignmentVersion: assignment.assignmentVersion,
    decisionEpoch: assignment.decisionEpoch,
    humanId: assignment.assignedHumanId,
    proof,
    recordedAt,
  };
  if (verdict.outcome !== 'approved_once') return { ...common, outcome: verdict.outcome };
  const deadline = approvalDeadline({ decidedAt: recordedAt, validity: verdict.validity });
  const approved = {
    ...common,
    outcome: verdict.outcome,
    pinnedPolicyRevision: verdict.pinnedPolicyRevision,
  };
  return deadline.approvalValidUntil === null
    ? { ...approved, approvalValidUntil: null, approvalNoExpiry: true }
    : { ...approved, approvalValidUntil: deadline.approvalValidUntil, approvalNoExpiry: false };
};

const proofEvidence = (proof: ProposalDecisionProof) => {
  switch (proof.kind) {
    case 'session':
      return {};
    case 'messaging':
      return { channelKind: proof.channelKind, messagingChannelId: proof.messagingChannelId };
    case 'paired_device':
      return {
        messagingChannelId: proof.messagingChannelId,
        phoneName: proof.phoneName,
        passkeyCredentialId: proof.passkeyCredentialId,
      };
    case 'agent_app_card':
      return {
        credentialId: proof.credentialId,
        hostName: proof.host.name,
        hostVersion: proof.host.version,
      };
  }
};

export const commitProposalDecision = (
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly appendAudit: (context: TransactionContext, record: AuditRecordInput) => void;
    readonly ready: ReadyProposalDecision;
    readonly proof: ProposalDecisionProof;
    readonly recordedAt: string;
  },
): { readonly decision: ProposalDecision; readonly action: ActionRow } => {
  const { dependencies, ready, recordedAt } = input;
  const { access } = dependencies;
  const { action, assignment } = ready.proposal;
  if (readyDecisions.get(ready) !== context) {
    throw new TypeError(`decision on ${action.record.id} was checked in another transaction`);
  }
  const decision = decisionRecord(ready, input);
  recordProposalDecision(context, { access, decision });
  consumeProposalAssignment(context, {
    access,
    actionId: action.record.id,
    assignmentVersion: assignment.assignmentVersion,
    recordedAt,
  });
  const decided = transitionAction(context, {
    access,
    actionId: action.record.id,
    expectedVersion: action.record.version,
    next: outcomeMove(decision),
    recordedAt,
  });
  input.appendAudit(
    context,
    financialAuditRecord({
      scope: action.workspaceId,
      eventType: FINANCIAL_AUDIT_EVENTS.proposalDecisionDecided,
      actorId: decision.humanId,
      evidence: {
        actionId: decision.actionId,
        outcome: decision.outcome,
        actionVersion: decision.actionVersion,
        assignmentVersion: decision.assignmentVersion,
        planDigest: decision.planDigest,
        materialDigest: decision.materialDigest,
        approvalValidUntil:
          decision.outcome === 'approved_once' ? decision.approvalValidUntil : null,
        approvalNoExpiry: decision.outcome === 'approved_once' ? decision.approvalNoExpiry : false,
        pinnedPolicyRevision:
          decision.outcome === 'approved_once' ? decision.pinnedPolicyRevision : null,
        methodClass: decision.proof.methodClass,
        ...proofEvidence(decision.proof),
      },
      executionPosture: action.executionPosture,
      recordedAt,
    }),
  );
  return { decision, action: decided };
};

const decideOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalDecisionDependencies;
    readonly appendAudit: (context: TransactionContext, record: AuditRecordInput) => void;
    readonly proposal: AwaitingProposalDecision;
    readonly session: HumanSession | null;
    readonly settlement: ProposalChallengeSettlement;
    readonly request: ProposalDecisionInput;
    readonly nowMilliseconds: number;
    readonly recordedAt: string;
  },
): ProposalDecisionResult => {
  const { dependencies, proposal, session, settlement, request } = input;
  const precondition = proposalDecisionPreconditions(context, {
    dependencies,
    proposal,
    approvalValidity: request.approvalValidity,
    pinPolicyRevision: request.pinPolicyRevision,
    expected: {
      actionVersion: request.expectedActionVersion,
      planDigest: request.expectedPlanDigest,
      assignmentVersion: request.expectedAssignmentVersion,
    },
    nowMilliseconds: input.nowMilliseconds,
  });
  if (precondition.kind !== 'ready') return precondition;
  if (session === null) return { kind: 'authentication_required' };
  if (settlement.kind !== 'settled') return settlement;
  if (!proposalChallengeHeldMaterial(settlement, challengeMaterial(proposal))) {
    return { kind: 'challenge_expired' };
  }
  const committed = commitProposalDecision(context, {
    dependencies,
    appendAudit: input.appendAudit,
    ready: precondition.decision,
    proof: {
      kind: 'session',
      sessionId: session.sessionId,
      methodClass: session.methodClass,
    },
    recordedAt: input.recordedAt,
  });
  return { kind: 'decided', outcome: committed.decision.outcome, action: committed.action };
};

export const makeProposalDecision = (
  dependencies: ProposalDecisionDependencies,
): ProposalDecisionPrograms => {
  const { resource, access, clock, sessions } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const approvalOf = proposalApprovalOf(dependencies);
  return {
    beginProposalDecision: (input) =>
      Effect.gen(function* () {
        const principalRead = humanPrincipal(input.principal);
        if (principalRead.kind === 'not-a-human-session')
          return { kind: 'unknown' } satisfies ProposalDecisionBeginResult;
        const principal = principalRead.principal;
        if (input.proof.sessionId !== input.sessionId) {
          return { kind: 'authentication_required' } satisfies ProposalDecisionBeginResult;
        }
        const observed = yield* resource.read((context) =>
          Effect.gen(function* () {
            const review = yield* attempt(() =>
              reviewProposal(context, {
                dependencies,
                principal,
                actionId: input.actionId,
                intent: 'rejected',
                whenStopped: ({ action }) => ({ kind: 'emergency_stop' as const, action }),
              }),
            );
            if (review.kind !== 'awaiting') return review;
            const now = yield* financialNow(context, { clock, access });
            return {
              kind: 'observed' as const,
              proposal: review.proposal,
              approval: approvalOf(context, humanId(principal.humanId))(input.actionId),
              now,
            };
          }),
        );
        if (observed.kind !== 'observed') return observed;
        const { proposal, approval, now } = observed;
        if (now.kind === 'clock_uncertain') {
          return { kind: 'clock_uncertain' } satisfies ProposalDecisionBeginResult;
        }
        const session = yield* liveSession(sessions, {
          sessionId: input.sessionId,
          humanId: humanId(principal.humanId),
          nowMilliseconds: now.nowMilliseconds,
        });
        if (session === null) {
          return { kind: 'authentication_required' } satisfies ProposalDecisionBeginResult;
        }
        const material = challengeMaterial(proposal);
        const begun = yield* beginProposalChallenge({ sessions, proof: input.proof, material });
        if (begun.kind !== 'challenge') return begun;
        const { terms } = proposal.assignment;
        const { plan } = proposal;
        const prompt =
          terms.kind === 'unreadable' || plan.kind === 'unreadable'
            ? null
            : proposalDecisionPrompt({
                action: {
                  id: proposal.action.record.id,
                  version: proposal.action.record.version,
                  planDigest: proposal.action.record.planDigest,
                  requester: {
                    kind: proposal.action.principalKind,
                    id: proposal.action.principalId,
                  },
                },
                assignment: proposal.assignment,
                material: terms.fact,
                approval,
                planValidUntil: plan.fact.validUntil,
                challengeExpiresAt: begun.expiresAt,
              });
        return {
          kind: 'begun',
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          expiresAt: begun.expiresAt,
          prompt,
          expected: {
            actionVersion: proposal.action.record.version,
            planDigest: proposal.action.record.planDigest,
            assignmentVersion: proposal.assignment.assignmentVersion,
          },
        } satisfies ProposalDecisionBeginResult;
      }),
    decideProposal: (request) => {
      const principalRead = humanPrincipal(request.principal);
      if (principalRead.kind === 'not-a-human-session') {
        return Effect.succeed({ kind: 'unknown' } satisfies ProposalDecisionResult);
      }
      const principal = principalRead.principal;
      return sessions.resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          const settlement = yield* attempt(() =>
            settleProposalDecisionChallenge(context, {
              sessions,
              challengeId: request.challengeId,
              challenge: request.challenge,
              signature: request.signature,
              humanId: humanId(principal.humanId),
              sessionId: request.sessionId,
              callerClock: now.kind === 'clock_uncertain' ? 'uncertain' : 'trusted',
            }),
          );
          if (now.kind === 'clock_uncertain') {
            return { kind: 'clock_uncertain' } satisfies ProposalDecisionResult;
          }
          const review = yield* attempt(() =>
            reviewProposal(context, {
              dependencies,
              principal,
              actionId: request.actionId,
              intent: request.outcome,
              whenStopped: ({ action, holding }) =>
                holding === null
                  ? { kind: 'action_stale' as const, action }
                  : { kind: 'emergency_stop' as const, ...holding },
            }),
          );
          if (review.kind !== 'awaiting') return review;
          const session = yield* liveSession(sessions, {
            sessionId: request.sessionId,
            humanId: humanId(principal.humanId),
            nowMilliseconds: now.nowMilliseconds,
          });
          return yield* attempt(() =>
            decideOnContext(context, {
              dependencies,
              appendAudit,
              proposal: review.proposal,
              session,
              settlement,
              request,
              nowMilliseconds: now.nowMilliseconds,
              recordedAt: now.recordedAt,
            }),
          );
        }),
      );
    },
  };
};

const retryOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalRoutingRetryDependencies;
    readonly appendAudit: (context: TransactionContext, record: AuditRecordInput) => void;
    readonly principal: HumanPrincipal;
    readonly request: ProposalRoutingRetryInput;
    readonly recordedAt: string;
  },
): ProposalRoutingRetryResult => {
  const { dependencies, principal, request, recordedAt } = input;
  const { access } = dependencies;
  const read = readActionForPrincipal(context, {
    access,
    principal,
    actionId: request.actionId,
  });
  if (read.kind === 'unknown') return { kind: 'unknown' };
  const { action } = read;
  if (action.record.version !== request.expectedActionVersion) {
    return { kind: 'action_stale', action };
  }
  if (
    action.record.state === 'awaiting_approval' &&
    proposalAssignmentEverExisted(context, { access, actionId: action.record.id })
  ) {
    return { kind: 'assignment-exists', action };
  }
  const opened = openProposal(context, {
    dependencies,
    actionId: action.record.id,
    intent: 'approved_once',
    assignee: 'any',
    whenStopped: () => ({ kind: 'emergency_stop' as const, action }),
  });
  switch (opened.kind) {
    case 'stopped':
      return opened.answer;
    case 'ended':
      return { kind: 'action_stale', action };
    case 'missing':
      return { kind: 'unknown' };
    case 'awaiting':
    case 'not_asked':
      return { kind: 'assignment-exists', action };
    case 'unreadable':
      return { kind: 'unreadable' };
    case 'unassigned':
      break;
  }
  const plan = readPlanOfAction(context, dependencies.access, action);
  const resolution = resolveProposalRoute(context, {
    access,
    claims: approvalClaimsFor(plan.effectFacts),
  });
  const pendingReason = resolution.kind === 'match' ? null : destinationUnavailable;
  if (pendingReason !== null && action.record.pendingReason === pendingReason) {
    return { kind: 'pending', action, reason: pendingReason };
  }
  const retried = transitionAction(context, {
    access,
    actionId: action.record.id,
    expectedVersion: action.record.version,
    next: { state: 'awaiting_approval', terminalCause: null, pendingReason },
    recordedAt,
  });
  const assignment =
    resolution.kind === 'match'
      ? assignForApproval(context, {
          dependencies,
          plan,
          action: retried,
          route: resolution.route,
          cause: 'retry_routing',
          recordedAt,
        })
      : null;
  input.appendAudit(
    context,
    financialAuditRecord({
      scope: plan.workspaceId,
      eventType: FINANCIAL_AUDIT_EVENTS.proposalRoutingRetried,
      actorId: principal.humanId,
      evidence: {
        actionId: retried.record.id,
        result: assignment === null ? 'pending' : 'assigned',
        assignmentVersion: assignment === null ? null : assignment.assignmentVersion,
        pendingReason,
      },
      executionPosture: plan.executionPosture,
      recordedAt,
    }),
  );
  return assignment === null
    ? { kind: 'pending', action: retried, reason: destinationUnavailable }
    : { kind: 'assigned', action: retried, assignment };
};

export const makeProposalRoutingRetry = (
  dependencies: ProposalRoutingRetryDependencies,
): ProposalRoutingRetry => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  return {
    retryProposalRouting: (request) => {
      const principalRead = humanPrincipal(request.principal);
      if (principalRead.kind === 'not-a-human-session') {
        return Effect.succeed({ kind: 'unknown' } satisfies ProposalRoutingRetryResult);
      }
      const principal = principalRead.principal;
      return resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          if (now.kind === 'clock_uncertain') {
            return {
              kind: 'clock_uncertain',
              clock: now.clock,
            } satisfies ProposalRoutingRetryResult;
          }
          return yield* attempt(() =>
            retryOnContext(context, {
              dependencies,
              appendAudit,
              principal,
              request,
              recordedAt: now.recordedAt,
            }),
          );
        }),
      );
    },
  };
};
