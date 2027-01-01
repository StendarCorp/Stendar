import { Effect } from 'effect';
import { readActionForPrincipal, readStoredPlan, type ActionRow } from '../actions/assembly.js';
import {
  readAgentCardApprovals,
  readCardApprovalCap,
} from '../authority/approval-settings/assembly.js';
import {
  cardApprovalCapAllows,
  cardApprovalLimit,
  type CardApprovalCap,
  type CardApprovalClock,
  type CardApprovalLimit,
} from '../authority/approval-settings/index.js';
import {
  requireNotStopped,
  stopHolding,
  type NotStopped,
} from '../authority/emergency/assembly.js';
import { readActiveProposalAssignment } from '../authority/proposals/assembly.js';
import {
  holdsCardScope,
  DecisionMaterialSchema,
  type AgentAppHost,
  type CardAnswer,
  type CardAnswerRefusal,
  type CardApproveOffer,
  type CardDecidedOutcome,
  type DecisionMaterial,
} from '../authority/proposals/index.js';
import {
  VerifiedPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '../contracts/domain-envelopes.js';
import type { ClockUncertaintyReport } from '../lifecycle/index.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import { asStorageError, type AppendAudit } from './execution-start.js';
import { expireActionWhenDue } from './expiry.js';
import {
  financialAuditAppender,
  financialNow,
  type FinancialCoordinationDependencies,
  type TrustedFinancialNow,
} from './financial-support.js';
import {
  commitProposalDecision,
  proposalDecisionPreconditions,
  type AwaitingProposalDecision,
} from './proposal-decision.js';

export interface ProposalCard {
  readonly assignmentVersion: number;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly material: DecisionMaterial;
  readonly approve: CardApproveOffer;
}

export type ProposalCardReadResult =
  | { readonly kind: 'asking'; readonly action: ActionRow; readonly card: ProposalCard }
  | { readonly kind: 'not_asking'; readonly action: ActionRow }
  | { readonly kind: 'unknown' };

export interface ProposalCardAnswerRequest {
  readonly principal: unknown;
  readonly actionId: string;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly assignmentVersion: number;
  readonly answer: CardAnswer;
  readonly host: AgentAppHost;
}

export type ProposalCardAnswerResult =
  | {
      readonly kind: 'decided';
      readonly outcome: CardDecidedOutcome;
      readonly action: ActionRow;
    }
  | { readonly kind: CardAnswerRefusal; readonly action: ActionRow }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'clock_uncertain'; readonly clock: ClockUncertaintyReport };

export interface ProposalCards {
  readonly readProposalCard: (input: {
    readonly principal: unknown;
    readonly actionId: string;
  }) => Effect.Effect<ProposalCardReadResult, StorageTransactionError>;
  readonly answerProposalCard: (
    input: ProposalCardAnswerRequest,
  ) => Effect.Effect<ProposalCardAnswerResult, StorageTransactionError>;
}

type CardAnswerer = NonHumanCredentialPrincipalContext;

type CardAnswererRead =
  | { readonly kind: 'card-answerer'; readonly answerer: CardAnswerer }
  | { readonly kind: 'not-a-card-answerer' };

const notACardAnswerer: CardAnswererRead = { kind: 'not-a-card-answerer' };

const cardAnswerer = (principal: unknown): CardAnswererRead => {
  const parsed = VerifiedPrincipalContextSchema.safeParse(principal);
  return parsed.success &&
    parsed.data.kind === 'non-human-credential' &&
    holdsCardScope(parsed.data.scopes)
    ? { kind: 'card-answerer', answerer: parsed.data }
    : notACardAnswerer;
};

type Observed =
  | ({ readonly kind: 'asking' } & AwaitingProposalDecision)
  | { readonly kind: 'not_asking'; readonly action: ActionRow }
  | { readonly kind: 'unknown' };

const observe = (
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly answerer: CardAnswerer;
    readonly actionId: string;
  },
): Observed => {
  const { access } = input.dependencies;
  const read = readActionForPrincipal(context, {
    access,
    principal: input.answerer,
    actionId: input.actionId,
  });
  if (read.kind !== 'visible') return { kind: 'unknown' };
  const { action } = read;
  if (
    action.principalKind !== input.answerer.principalKind ||
    action.principalId !== input.answerer.principalId
  ) {
    return { kind: 'unknown' };
  }
  if (action.record.state !== 'awaiting_approval' || action.record.pendingReason !== null) {
    return { kind: 'not_asking', action };
  }
  const assignment = readActiveProposalAssignment(context, { access, actionId: action.record.id });
  return assignment === null
    ? { kind: 'not_asking', action }
    : { kind: 'asking', action, assignment };
};

const cardLimit = (
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly answerer: CardAnswerer;
    readonly clock: CardApprovalClock;
  },
): CardApprovalLimit => {
  const { access } = input.dependencies;
  return cardApprovalLimit({
    shared: readCardApprovalCap(context, { access }),
    agent: readAgentCardApprovals(context, {
      access,
      credentialId: input.answerer.credentialId,
    }).approvals,
    clock: input.clock,
  });
};

const approveOffer = (
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly proposal: AwaitingProposalDecision;
    readonly cap: CardApprovalCap;
  },
): CardApproveOffer => {
  const { access } = input.dependencies;
  const plan = readStoredPlan(context, access, input.proposal.action.record.planId);
  if (plan === null) {
    throw new TypeError(`action ${input.proposal.action.record.id} has no stored plan`);
  }
  return cardApprovalCapAllows({
    cap: input.cap,
    worstCaseNotional: plan.effectFacts.worstCaseNotional,
  })
    ? 'offered'
    : 'above_cap';
};

const cardFor = (
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly proposal: AwaitingProposalDecision;
    readonly cap: CardApprovalCap;
    readonly notStopped: NotStopped;
  },
): ProposalCard => {
  const { action, assignment } = input.proposal;
  requireNotStopped(context, input.notStopped, action.record.id);
  return {
    assignmentVersion: assignment.assignmentVersion,
    planDigest: action.record.planDigest,
    materialDigest: assignment.materialDigest,
    material: DecisionMaterialSchema.parse(assignment.material),
    approve: approveOffer(context, input),
  };
};

const answerOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly appendAudit: AppendAudit;
    readonly answerer: CardAnswerer;
    readonly request: ProposalCardAnswerRequest;
    readonly now: TrustedFinancialNow;
  },
): ProposalCardAnswerResult => {
  const { dependencies, answerer, request, now } = input;
  const { nowMilliseconds, recordedAt } = now;
  const limit = cardLimit(context, { dependencies, answerer, clock: now });
  if (limit.kind === 'off') return { kind: 'unknown' };
  expireActionWhenDue(context, {
    dependencies,
    appendAudit: input.appendAudit,
    actionId: request.actionId,
    now,
  });
  const observed = observe(context, { dependencies, answerer, actionId: request.actionId });
  if (observed.kind !== 'asking') return observed;
  const proposal: AwaitingProposalDecision = observed;
  const { action, assignment } = proposal;
  if (
    request.planDigest !== action.record.planDigest ||
    request.materialDigest !== assignment.materialDigest ||
    request.assignmentVersion !== assignment.assignmentVersion
  ) {
    return { kind: 'stale', action };
  }
  if (
    request.answer === 'approve' &&
    approveOffer(context, { dependencies, proposal, cap: limit.cap }) !== 'offered'
  ) {
    return { kind: 'above_cap', action };
  }
  const outcome = request.answer === 'approve' ? 'approved_once' : 'rejected';
  const precondition = proposalDecisionPreconditions(context, {
    dependencies,
    proposal,
    humanId: assignment.assignedHumanId,
    outcome,
    pinPolicyRevision: false,
    expected: {
      actionVersion: action.record.version,
      planDigest: request.planDigest,
      assignmentVersion: request.assignmentVersion,
    },
    nowMilliseconds,
  });
  switch (precondition.kind) {
    case 'ready':
      break;
    case 'action_stale':
    case 'assignment_stale':
      return { kind: 'stale', action };
    case 'emergency_stop':
    case 'policy_denied':
      return { kind: precondition.kind, action };
  }
  const committed = commitProposalDecision(context, {
    dependencies,
    appendAudit: input.appendAudit,
    proposal,
    plan: precondition.plan,
    verdict: precondition.verdict,
    approvalValidity: null,
    humanId: assignment.assignedHumanId,
    proof: {
      kind: 'agent_app_card',
      credentialId: answerer.credentialId,
      host: request.host,
      methodClass: 'agent-app-card',
    },
    recordedAt,
  });
  return { kind: 'decided', outcome, action: committed.action };
};

export const makeProposalCards = (
  dependencies: FinancialCoordinationDependencies,
): ProposalCards => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  return {
    readProposalCard: (input) => {
      const answererRead = cardAnswerer(input.principal);
      if (answererRead.kind === 'not-a-card-answerer') {
        return Effect.succeed({ kind: 'unknown' } satisfies ProposalCardReadResult);
      }
      const answerer = answererRead.answerer;
      return resource.read((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.try({
            try: (): ProposalCardReadResult => {
              const limit = cardLimit(context, { dependencies, answerer, clock: now });
              if (limit.kind === 'off') return { kind: 'unknown' };
              const observed = observe(context, {
                dependencies,
                answerer,
                actionId: input.actionId,
              });
              if (observed.kind !== 'asking') return observed;
              const { action } = observed;
              const hold = stopHolding(context, { access, actionId: action.record.id });
              if (hold.kind === 'held') return { kind: 'not_asking', action };
              return {
                kind: 'asking',
                action,
                card: cardFor(context, {
                  dependencies,
                  proposal: observed,
                  cap: limit.cap,
                  notStopped: hold.notStopped,
                }),
              };
            },
            catch: asStorageError,
          });
        }),
      );
    },
    answerProposalCard: (request) => {
      const answererRead = cardAnswerer(request.principal);
      if (answererRead.kind === 'not-a-card-answerer') {
        return Effect.succeed({ kind: 'unknown' } satisfies ProposalCardAnswerResult);
      }
      const answerer = answererRead.answerer;
      return resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          if (now.kind === 'clock_uncertain') {
            return { kind: 'clock_uncertain', clock: now.clock } satisfies ProposalCardAnswerResult;
          }
          return yield* Effect.try({
            try: () =>
              answerOnContext(context, {
                dependencies,
                appendAudit,
                answerer,
                request,
                now,
              }),
            catch: asStorageError,
          });
        }),
      );
    },
  };
};
