import { Effect } from 'effect';
import { readActionForPrincipal, type ActionRow } from '../actions/assembly.js';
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
  holdsCardScope,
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
  answerIntents,
  commitProposalDecision,
  openProposal,
  proposalDecisionPreconditions,
  type AwaitingProposal,
  type ProposalIntent,
  type StopAnswer,
  type StoppedProposal,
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
  | { readonly kind: 'unknown' | 'unreadable' };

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
  | { readonly kind: 'unknown' | 'unreadable' }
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

type Observed<Intent extends ProposalIntent, Answer> =
  | { readonly kind: 'asking'; readonly proposal: AwaitingProposal<Intent> }
  | { readonly kind: 'stopped'; readonly answer: Answer }
  | { readonly kind: 'not_asking'; readonly action: ActionRow }
  | { readonly kind: 'unknown' | 'unreadable' };

const observe = <Intent extends ProposalIntent, Answer extends StopAnswer>(
  context: TransactionContext,
  input: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly answerer: CardAnswerer;
    readonly actionId: string;
    readonly intent: Intent;
    readonly whenStopped: (stopped: StoppedProposal) => Answer;
  },
): Observed<Intent, Answer> => {
  const { access } = input.dependencies;
  const read = readActionForPrincipal(context, {
    access,
    principal: input.answerer,
    actionId: input.actionId,
  });
  if (
    read.kind !== 'visible' ||
    read.action.principalKind !== input.answerer.principalKind ||
    read.action.principalId !== input.answerer.principalId
  ) {
    return { kind: 'unknown' };
  }
  const opened = openProposal(context, { ...input, assignee: 'any' });
  switch (opened.kind) {
    case 'stopped':
      return opened;
    case 'awaiting':
      return read.action.record.pendingReason === null
        ? { kind: 'asking', proposal: opened.proposal }
        : { kind: 'not_asking', action: read.action };
    case 'ended':
    case 'unassigned':
      return { kind: 'not_asking', action: opened.action };
    case 'missing':
    case 'not_asked':
      return { kind: 'unknown' };
    case 'unreadable':
      return { kind: opened.kind };
  }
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
  proposal: AwaitingProposal<ProposalIntent>,
  cap: CardApprovalCap,
): CardApproveOffer =>
  proposal.plan.kind === 'read' &&
  cardApprovalCapAllows({
    cap,
    worstCaseNotional: proposal.plan.fact.effectFacts.worstCaseNotional,
  })
    ? 'offered'
    : 'above_cap';

const cardFor = (
  proposal: AwaitingProposal<ProposalIntent>,
  cap: CardApprovalCap,
): ProposalCard | null => {
  const { action, assignment } = proposal;
  if (assignment.terms.kind === 'unreadable') return null;
  return {
    assignmentVersion: assignment.assignmentVersion,
    planDigest: action.record.planDigest,
    materialDigest: assignment.materialDigest,
    material: assignment.terms.fact,
    approve: approveOffer(proposal, cap),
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
  const expiry = expireActionWhenDue(context, {
    dependencies,
    appendAudit: input.appendAudit,
    actionId: request.actionId,
    now,
  });
  if (expiry.kind === 'unreadable') return { kind: expiry.kind };
  const observed = observe(context, {
    dependencies,
    answerer,
    actionId: request.actionId,
    intent: answerIntents[request.answer],
    whenStopped: ({ action }) => ({ kind: 'emergency_stop' as const, action }),
  });
  if (observed.kind === 'stopped') return observed.answer;
  if (observed.kind !== 'asking') return observed;
  const { proposal } = observed;
  const { action, assignment } = proposal;
  if (
    request.planDigest !== action.record.planDigest ||
    request.materialDigest !== assignment.materialDigest ||
    request.assignmentVersion !== assignment.assignmentVersion
  ) {
    return { kind: 'stale', action };
  }
  if (request.answer === 'approve' && approveOffer(proposal, limit.cap) !== 'offered') {
    return { kind: 'above_cap', action };
  }
  const precondition = proposalDecisionPreconditions(context, {
    dependencies,
    proposal,
    approvalValidity: null,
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
    case 'policy_denied':
      return { kind: precondition.kind, action };
    case 'unreadable':
      return { kind: precondition.kind };
  }
  const committed = commitProposalDecision(context, {
    dependencies,
    appendAudit: input.appendAudit,
    ready: precondition.decision,
    proof: {
      kind: 'agent_app_card',
      credentialId: answerer.credentialId,
      host: request.host,
      methodClass: 'agent-app-card',
    },
    recordedAt,
  });
  return { kind: 'decided', outcome: proposal.intent, action: committed.action };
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
                intent: 'view',
                whenStopped: ({ action }) => ({ kind: 'not_asking' as const, action }),
              });
              if (observed.kind === 'stopped') return observed.answer;
              if (observed.kind !== 'asking') return observed;
              const { proposal } = observed;
              const card = cardFor(proposal, limit.cap);
              return card === null
                ? { kind: 'unreadable' }
                : { kind: 'asking', action: proposal.action, card };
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
