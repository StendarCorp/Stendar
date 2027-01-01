import { Effect } from 'effect';
import {
  readActionForPrincipal,
  readStoredPlan,
  transitionAction,
  type ActionRow,
  type ActionTransition,
} from '../actions/assembly.js';
import type { ActionPendingReason, PolicyExpectation, StoredPlan } from '../actions/index.js';
import type { AuditRecordInput } from '../audit/index.js';
import { resolveApprovalValidity } from '../authority/approval-settings/assembly.js';
import { approvalDeadline, type ApprovalValidity } from '../authority/approval-settings/index.js';
import { isUnreadableStop, stopHolding, type NotStopped } from '../authority/emergency/assembly.js';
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
  DecisionMaterialSchema,
  approvalClaimsFor,
  proposalDecisionChallengeMaterial,
  proposalDecisionPrompt,
  type ProposalAssignment,
  type ProposalDecision,
  type ProposalDecisionProof,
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
  StorageTransactionError,
  type ResourceUnavailable,
  type TransactionContext,
} from '../resources/index.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  evaluateCurrentPolicy,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  policyExpectationFrom,
  proposerCredentialCurrent,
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
      readonly prompt: ProposalDecisionPrompt;
      readonly expected: ProposalDecisionExpectation;
    }
  | HiddenProposal
  | { readonly kind: 'authentication_required' }
  | { readonly kind: 'clock_uncertain' }
  | { readonly kind: 'emergency_stop' }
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
  | { readonly kind: 'authentication_required' }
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
  | { readonly kind: 'action_stale'; readonly action: ActionRow }
  | { readonly kind: 'unknown' | 'emergency_stop' }
  | { readonly kind: 'clock_uncertain'; readonly clock: ClockUncertaintyReport };

export interface ProposalRoutingRetry {
  readonly retryProposalRouting: (
    input: ProposalRoutingRetryInput,
  ) => Effect.Effect<ProposalRoutingRetryResult, StorageTransactionError>;
}

type HumanPrincipal = HumanSessionPrincipalContext;

type ProposalReview =
  | HiddenProposal
  | {
      readonly kind: 'awaiting';
      readonly action: ActionRow;
      readonly assignment: ProposalAssignmentRecord;
    };

type AwaitingProposal = Extract<ProposalReview, { readonly kind: 'awaiting' }>;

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

const reviewProposal = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalDecisionDependencies;
    readonly principal: HumanPrincipal;
    readonly actionId: string;
  },
): ProposalReview => {
  const { access } = input.dependencies;
  const read = readActionForPrincipal(context, {
    access,
    principal: input.principal,
    actionId: input.actionId,
  });
  if (read.kind === 'unknown') return { kind: 'unknown' };
  const action = read.action;
  const human = humanId(input.principal.humanId);
  if (action.record.state !== 'awaiting_approval') {
    const latest = readLatestProposalAssignment(context, { access, actionId: action.record.id });
    return latest?.assignedHumanId === human
      ? { kind: 'action_stale', action }
      : { kind: 'forbidden' };
  }
  const assignment = readActiveProposalAssignment(context, { access, actionId: action.record.id });
  return assignment?.assignedHumanId === human
    ? { kind: 'awaiting', action, assignment }
    : { kind: 'forbidden' };
};

const requiredPlan = (
  context: TransactionContext,
  input: { readonly dependencies: FinancialCoordinationDependencies; readonly action: ActionRow },
): StoredPlan => {
  const plan = readStoredPlan(context, input.dependencies.access, input.action.record.planId);
  if (plan === null) {
    throw new TypeError(`action ${input.action.record.id} has no stored plan`);
  }
  return plan;
};

const challengeMaterial = (proposal: AwaitingProposal): Readonly<Record<string, number>> =>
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

export type AwaitingProposalDecision = {
  readonly action: ActionRow;
  readonly assignment: ProposalAssignmentRecord;
};

export type ProposalVerdict =
  | {
      readonly outcome: 'approved_once';
      readonly pinnedPolicyRevision: number | null;
      readonly notStopped: NotStopped;
    }
  | { readonly outcome: Exclude<ProposalDecisionOutcome, 'approved_once'> };

export type ProposalDecisionPrecondition =
  | {
      readonly kind: 'ready';
      readonly plan: StoredPlan;
      readonly verdict: ProposalVerdict;
    }
  | { readonly kind: 'action_stale'; readonly action: ActionRow }
  | { readonly kind: 'assignment_stale' }
  | { readonly kind: 'emergency_stop'; readonly restrictionId: string; readonly scopeKey: string }
  | ({ readonly kind: 'policy_denied' } & Pick<
      PolicyExpectation,
      'revision' | 'ruleName' | 'control'
    >);

export const proposalDecisionPreconditions = (
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly proposal: AwaitingProposalDecision;
    readonly humanId: HumanId;
    readonly outcome: ProposalDecisionOutcome;
    readonly pinPolicyRevision: boolean;
    readonly expected: ProposalDecisionExpectation;
    readonly nowMilliseconds: number;
  },
): ProposalDecisionPrecondition => {
  const { dependencies, proposal, expected } = input;
  const { access } = dependencies;
  const { action, assignment } = proposal;
  if (
    expected.actionVersion !== action.record.version ||
    expected.planDigest !== action.record.planDigest
  ) {
    return { kind: 'action_stale', action };
  }
  if (expected.assignmentVersion !== assignment.assignmentVersion) {
    return { kind: 'assignment_stale' };
  }
  const authority = readHumanAuthority(context, access, input.humanId);
  if (authority.state !== 'active' || authority.epoch !== assignment.humanAuthorityEpoch) {
    return { kind: 'assignment_stale' };
  }
  const plan = requiredPlan(context, { dependencies, action });
  if (
    Date.parse(plan.validUntil) <= input.nowMilliseconds ||
    !proposerCredentialCurrent(context, {
      access,
      credentialId: action.proposerCredential?.credentialId ?? null,
      revocationVersion: action.proposerCredential?.revocationVersion ?? null,
      nowMilliseconds: input.nowMilliseconds,
    })
  ) {
    return { kind: 'action_stale', action };
  }
  if (input.outcome !== 'approved_once') {
    return { kind: 'ready', plan, verdict: { outcome: input.outcome } };
  }
  const hold = stopHolding(context, { access, actionId: action.record.id });
  if (hold.kind === 'held') {
    return {
      kind: 'emergency_stop',
      restrictionId: hold.stop.id,
      scopeKey: hold.stop.scopeKey,
    };
  }
  const { evaluation } = evaluateCurrentPolicy(context, {
    access,
    facts: plan.effectFacts,
    pinnedRevision: null,
    excludeActionId: action.record.id,
    nowMilliseconds: input.nowMilliseconds,
  });
  if (evaluation.decision === 'deny') {
    const expectation = policyExpectationFrom(evaluation);
    return {
      kind: 'policy_denied',
      revision: expectation.revision,
      ruleName: expectation.ruleName,
      control: expectation.control,
    };
  }
  return {
    kind: 'ready',
    plan,
    verdict: {
      outcome: 'approved_once',
      pinnedPolicyRevision: input.pinPolicyRevision ? evaluation.revision : null,
      notStopped: hold.notStopped,
    },
  };
};

export const deviceDecisionPreconditions = (
  context: TransactionContext,
  input: Parameters<typeof proposalDecisionPreconditions>[1],
): ProposalDecisionPrecondition | { readonly kind: 'stop_unreadable' } => {
  try {
    return proposalDecisionPreconditions(context, input);
  } catch (error) {
    if (isUnreadableStop(error)) return { kind: 'stop_unreadable' };
    throw error;
  }
};

const decisionRecord = (
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly proposal: AwaitingProposalDecision;
    readonly plan: StoredPlan;
    readonly verdict: ProposalVerdict;
    readonly approvalValidity: ApprovalValidity | null;
    readonly humanId: HumanId;
    readonly proof: ProposalDecisionProof;
    readonly recordedAt: string;
  },
): ProposalDecision => {
  const { action, assignment } = input.proposal;
  const common = {
    actionId: action.record.id,
    actionVersion: action.record.version,
    planDigest: action.record.planDigest,
    materialDigest: assignment.materialDigest,
    assignmentVersion: assignment.assignmentVersion,
    decisionEpoch: assignment.decisionEpoch,
    humanId: input.humanId,
    proof: input.proof,
    recordedAt: input.recordedAt,
  };
  const { verdict } = input;
  if (verdict.outcome !== 'approved_once') return { ...common, outcome: verdict.outcome };
  const { validity } = resolveApprovalValidity(context, {
    access: input.dependencies.access,
    effectType: input.plan.effectType,
    override: input.approvalValidity,
  });
  const deadline = approvalDeadline({ decidedAt: input.recordedAt, validity });
  const approved = {
    ...common,
    outcome: verdict.outcome,
    pinnedPolicyRevision: verdict.pinnedPolicyRevision,
  };
  return deadline.approvalValidUntil === null
    ? { ...approved, approvalValidUntil: null, approvalNoExpiry: true }
    : { ...approved, approvalValidUntil: deadline.approvalValidUntil, approvalNoExpiry: false };
};

const decidingActorId = (
  proof: ProposalDecisionProof,
  parties: { readonly humanId: HumanId; readonly proposerId: string },
): string => {
  switch (proof.kind) {
    case 'session':
    case 'messaging':
    case 'paired_device':
      return parties.humanId;
    case 'agent_app_card':
      return parties.proposerId;
  }
};

const proofEvidence = (proof: ProposalDecisionProof, assignedHumanId: HumanId) => {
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
        assignedHumanId,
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
    readonly proposal: AwaitingProposalDecision;
    readonly plan: StoredPlan;
    readonly verdict: ProposalVerdict;
    readonly approvalValidity: ApprovalValidity | null;
    readonly humanId: HumanId;
    readonly proof: ProposalDecisionProof;
    readonly recordedAt: string;
  },
): { readonly decision: ProposalDecision; readonly action: ActionRow } => {
  const { dependencies, proposal, plan, recordedAt } = input;
  const { access } = dependencies;
  const { action, assignment } = proposal;
  const decision = decisionRecord(context, input);
  const proof =
    input.verdict.outcome === 'approved_once' ? { notStopped: input.verdict.notStopped } : {};
  recordProposalDecision(context, { access, decision, ...proof });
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
    ...proof,
    recordedAt,
  });
  input.appendAudit(
    context,
    financialAuditRecord({
      scope: plan.workspaceId,
      eventType: FINANCIAL_AUDIT_EVENTS.proposalDecisionDecided,
      actorId: decidingActorId(decision.proof, {
        humanId: input.humanId,
        proposerId: action.principalId,
      }),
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
        ...proofEvidence(decision.proof, assignment.assignedHumanId),
      },
      executionPosture: plan.executionPosture,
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
    readonly proposal: AwaitingProposal;
    readonly humanId: HumanId;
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
    humanId: input.humanId,
    outcome: request.outcome,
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
    proposal,
    plan: precondition.plan,
    verdict: precondition.verdict,
    approvalValidity: request.approvalValidity,
    humanId: input.humanId,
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
              reviewProposal(context, { dependencies, principal, actionId: input.actionId }),
            );
            if (review.kind !== 'awaiting') return review;
            const hold = yield* attempt(() =>
              stopHolding(context, { access, actionId: review.action.record.id }),
            );
            if (hold.kind === 'held') return { kind: 'emergency_stop' as const };
            const plan = yield* attempt(() =>
              requiredPlan(context, { dependencies, action: review.action }),
            );
            const now = yield* financialNow(context, { clock, access });
            return { kind: 'observed' as const, proposal: review, plan, now };
          }),
        );
        if (observed.kind !== 'observed') return observed;
        const { proposal: review, plan, now } = observed;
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
        const material = challengeMaterial(review);
        const begun = yield* beginProposalChallenge({ sessions, proof: input.proof, material });
        if (begun.kind !== 'challenge') return begun;
        const prompt = yield* attempt(() =>
          proposalDecisionPrompt({
            action: {
              id: review.action.record.id,
              version: review.action.record.version,
              planDigest: review.action.record.planDigest,
              requester: { kind: review.action.principalKind, id: review.action.principalId },
            },
            assignment: review.assignment,
            material: DecisionMaterialSchema.parse(review.assignment.material),
            planValidUntil: plan.validUntil,
            challengeExpiresAt: begun.expiresAt,
          }),
        );
        return {
          kind: 'begun',
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          expiresAt: begun.expiresAt,
          prompt,
          expected: {
            actionVersion: review.action.record.version,
            planDigest: review.action.record.planDigest,
            assignmentVersion: review.assignment.assignmentVersion,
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
            reviewProposal(context, { dependencies, principal, actionId: request.actionId }),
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
              proposal: review,
              humanId: humanId(principal.humanId),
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
  const action = read.action;
  if (
    action.record.state !== 'awaiting_approval' ||
    action.record.version !== request.expectedActionVersion
  ) {
    return { kind: 'action_stale', action };
  }
  if (stopHolding(context, { access, actionId: action.record.id }).kind === 'held') {
    return { kind: 'emergency_stop' };
  }
  if (proposalAssignmentEverExisted(context, { access, actionId: action.record.id })) {
    return { kind: 'assignment-exists', action };
  }
  const plan = requiredPlan(context, { dependencies, action });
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
