import { Effect } from 'effect';
import {
  grantActionScopedAccess,
  mintSubmissionAuthorization,
  readActionRow,
  readFencedClaim,
  readPlanOfAction,
  recordSubmissionAttempt,
  releaseClaim,
  transitionAction,
  type ActionRow,
  type SubmissionAuthorization,
} from '../actions/assembly.js';
import {
  ActionRecordSchema,
  type ActionAttempt,
  type ActionClaim,
  type ActionScopedAccess,
  type StoredPlan,
} from '../actions/index.js';
import {
  capabilityControlReference,
  type LiveControlFactsReader,
} from '../authority/capability-controls/index.js';
import { listActiveReservations, releaseReservations } from '../authority/reservations/assembly.js';
import {
  areClosedLimits,
  capacityKey,
  type Capacity,
  type ClosedLimits,
} from '../authority/reservations/index.js';
import {
  checkStandingAuthorizationForCommitment,
  grantCapacityRequest,
  readStandingAuthorization,
} from '../authority/standing-authorizations/assembly.js';
import { standingAuthorizationId } from '../authority/standing-authorizations/index.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import { limitBlocker, limitsUnreadableBlocker } from './closed-limits.js';
import {
  asStorageError,
  blockExecution,
  deadlineOrStopEnding,
  endAction,
  executionAudit,
  policyDeniedEnding,
  proposerSubject,
  type AppendAudit,
  type BlockedExecution,
  type EndedExecution,
  type EndingStep,
  type ExecutionEnding,
  type StartContext,
} from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  evaluateCurrentPolicy,
  financialAuditAppender,
  financialNow,
  policyBudgetCapacityRequests,
  readablePolicyOf,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { checkLiveControls, withdrawnBlocker } from './live-controls.js';

export interface CommitmentDependencies extends FinancialCoordinationDependencies {
  readonly liveControls?: { readonly factsFor: LiveControlFactsReader };
}

export interface CommitmentInput {
  readonly actionId: string;
  readonly claim: ActionClaim;
  readonly bindingId: string;
}

export interface AbandonInput {
  readonly actionId: string;
  readonly claim: ActionClaim;
}

type ClaimRefusal = { readonly kind: 'stale_claim' } | { readonly kind: 'not_eligible' };

export type CommitmentResult =
  | {
      readonly kind: 'committed';
      readonly action: ActionRow;
      readonly attempt: ActionAttempt;
      readonly access: ActionScopedAccess;
    }
  | { readonly kind: 'restart_execution'; readonly action: ActionRow }
  | BlockedExecution
  | EndedExecution
  | ClaimRefusal
  | { readonly kind: 'clock_uncertain' };

export type AbandonResult = EndedExecution | ClaimRefusal;

export interface Commitment {
  readonly commitAttempt: (
    input: CommitmentInput,
  ) => Effect.Effect<CommitmentResult, StorageTransactionError>;
  readonly abandonBeforeAttempt: (
    input: AbandonInput,
  ) => Effect.Effect<AbandonResult, StorageTransactionError>;
}

type TransactionOutcome =
  | Exclude<CommitmentResult, { readonly kind: 'committed' }>
  | { readonly kind: 'committed'; readonly action: ActionRow; readonly attempt: ActionAttempt };

type CurrentClaim =
  | {
      readonly kind: 'current';
      readonly action: ActionRow;
      readonly plan: StoredPlan;
      readonly claim: ActionClaim;
    }
  | ClaimRefusal;

type CoverageCheck =
  | { readonly kind: 'covered'; readonly capacities: readonly Capacity[] }
  | { readonly kind: 'restart' };

const staleClaim = { kind: 'stale_claim' } as const satisfies ClaimRefusal;
const notEligible = { kind: 'not_eligible' } as const satisfies ClaimRefusal;
const restartCoverage = { kind: 'restart' } as const satisfies CoverageCheck;

const readCurrentClaim = (
  context: TransactionContext,
  input: { readonly dependencies: CommitmentDependencies; readonly request: AbandonInput },
): CurrentClaim => {
  const { access } = input.dependencies;
  const identity = ActionRecordSchema.shape.id.safeParse(input.request.actionId);
  if (!identity.success) return staleClaim;
  const action = readActionRow(context, access, identity.data);
  if (action === null || action.record.state !== 'scheduled') return notEligible;
  const claim = readFencedClaim(context, {
    access,
    actionId: identity.data,
    claim: input.request.claim,
  });
  if (claim === null) return staleClaim;
  const plan = readPlanOfAction(context, access, action);
  return { kind: 'current', action, plan, claim };
};

const restartExecution = (
  context: TransactionContext,
  step: EndingStep,
  claim: ActionClaim,
): TransactionOutcome => {
  const { access } = step.dependencies;
  const { recordedAt } = step;
  const actionId = step.action.record.id;
  const action = transitionAction(context, {
    access,
    actionId,
    expectedVersion: step.action.record.version,
    next: {
      state: 'scheduled',
      terminalCause: null,
      pendingReason: null,
      coverage: { kind: 'pending_selection' },
    },
    recordedAt,
  });
  releaseReservations(context, { access, actionId, recordedAt });
  releaseClaim(context, { access, claim, recordedAt });
  executionAudit(step, context, FINANCIAL_AUDIT_EVENTS.executionReleased, {
    actionId,
    releasedCoverage: step.action.record.coverage,
  });
  return { kind: 'restart_execution', action };
};

const checkCoverage = (
  context: TransactionContext,
  step: StartContext<CommitmentDependencies>,
): CoverageCheck => {
  const { action, plan, nowMilliseconds } = step;
  const { access } = step.dependencies;
  const coverage = action.record.coverage;
  switch (coverage.kind) {
    case 'human_approval':
    case 'policy_allow':
      return { kind: 'covered', capacities: [] };
    case 'pending_selection':
      return restartCoverage;
    case 'standing_authorization': {
      const proposer = proposerSubject(action);
      if (proposer === null) return restartCoverage;
      const id = standingAuthorizationId(coverage.standingAuthorizationId);
      const check = checkStandingAuthorizationForCommitment(context, {
        access,
        id,
        version: coverage.standingAuthorizationVersion,
        facts: plan.effectFacts,
        proposer,
        now: nowMilliseconds,
      });
      const grant =
        check.kind === 'valid' ? readStandingAuthorization(context, { access, id }) : null;
      return grant === null
        ? restartCoverage
        : {
            kind: 'covered',
            capacities: [grantCapacityRequest({ grant, facts: plan.effectFacts }).capacity],
          };
    }
    default: {
      const unreachable: never = coverage;
      throw new TypeError(`unknown action coverage ${String(unreachable)}`);
    }
  }
};

type SubmissionAuthority =
  | { readonly kind: 'authorized'; readonly authorization: SubmissionAuthorization }
  | { readonly kind: 'ended'; readonly ending: ExecutionEnding }
  | { readonly kind: 'restart' }
  | { readonly kind: 'blocked'; readonly blocker: NonNullable<ActionRow['blocker']> };

const restartAuthority = { kind: 'restart' } as const satisfies SubmissionAuthority;

const heldLimits = (
  context: TransactionContext,
  input: Parameters<typeof listActiveReservations>[1],
): ReadonlySet<string> | ClosedLimits => {
  const active = listActiveReservations(context, input);
  return areClosedLimits(active)
    ? active
    : new Set(active.map(({ capacity }) => capacityKey(capacity)));
};

const checkSubmissionAuthority = (
  context: TransactionContext,
  step: StartContext<CommitmentDependencies>,
): SubmissionAuthority => {
  const { dependencies, action, plan, nowMilliseconds } = step;
  const { access } = dependencies;
  const actionId = action.record.id;
  const facts = plan.effectFacts;
  const ending = deadlineOrStopEnding(context, step);
  if (ending !== null) return { kind: 'ended', ending };
  const coverage = checkCoverage(context, step);
  if (coverage.kind === 'restart') return restartAuthority;
  const { evaluation, document } = readablePolicyOf(
    evaluateCurrentPolicy(context, {
      access,
      facts,
      pinnedRevision: action.pinnedPolicyRevision,
      excludeActionId: actionId,
      nowMilliseconds,
    }),
  );
  if (evaluation.decision === 'deny') {
    return { kind: 'ended', ending: policyDeniedEnding(evaluation) };
  }
  if (
    action.record.coverage.kind === 'policy_allow' &&
    evaluation.decision === 'approval_required'
  ) {
    return restartAuthority;
  }
  const required = [
    ...coverage.capacities,
    ...policyBudgetCapacityRequests({ document, facts }).map((request) => request.capacity),
  ];
  if (required.length > 0) {
    const held = heldLimits(context, { access, actionId });
    if (areClosedLimits(held)) return { kind: 'blocked', blocker: limitsUnreadableBlocker(held) };
    if (!required.every((capacity) => held.has(capacityKey(capacity)))) return restartAuthority;
  }
  const live = checkLiveControls(context, {
    access,
    liveControls: dependencies.liveControls,
    plan,
  });
  if (live.kind === 'blocked') return { kind: 'blocked', blocker: live.blocker };
  for (const control of live.requests) {
    const held = heldLimits(context, { access, actionId });
    if (areClosedLimits(held)) return { kind: 'blocked', blocker: limitsUnreadableBlocker(held) };
    if (!held.has(capacityKey(control.request.capacity))) {
      const reference = capabilityControlReference(control.bindingId, control.field);
      return { kind: 'blocked', blocker: withdrawnBlocker(reference, [reference]) };
    }
    const limited = limitBlocker(context, {
      access,
      actionId,
      controls: [control],
      now: nowMilliseconds,
    });
    if (limited !== null) return { kind: 'blocked', blocker: limited };
  }
  return { kind: 'authorized', authorization: mintSubmissionAuthorization(context, actionId) };
};

const commitOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: CommitmentDependencies;
    readonly appendAudit: AppendAudit;
    readonly request: CommitmentInput;
    readonly nowMilliseconds: number;
    readonly recordedAt: string;
  },
): TransactionOutcome => {
  const { dependencies, request, recordedAt } = input;
  const { access } = dependencies;
  const current = readCurrentClaim(context, { dependencies, request });
  if (current.kind !== 'current') return current;
  const step: StartContext<CommitmentDependencies> = {
    dependencies,
    appendAudit: input.appendAudit,
    action: current.action,
    plan: current.plan,
    nowMilliseconds: input.nowMilliseconds,
    recordedAt,
  };
  const actionId = current.action.record.id;
  const authority = checkSubmissionAuthority(context, step);
  switch (authority.kind) {
    case 'ended':
      return endAction(context, step, authority.ending);
    case 'restart':
      return restartExecution(context, step, current.claim);
    case 'blocked':
      return blockExecution(context, step, authority.blocker);
    case 'authorized':
      break;
    default: {
      const unreachable: never = authority;
      throw new TypeError(`unknown submission authority ${String(unreachable)}`);
    }
  }
  const recorded = recordSubmissionAttempt(context, {
    access,
    actionId,
    claim: request.claim,
    authorization: authority.authorization,
    recordedAt,
  });
  if (recorded.kind !== 'recorded') return recorded;
  const { attempt } = recorded;
  const action = transitionAction(context, {
    access,
    actionId,
    expectedVersion: current.action.record.version,
    next: { state: 'executing', terminalCause: null, pendingReason: null },
    recordedAt,
  });
  executionAudit(step, context, FINANCIAL_AUDIT_EVENTS.attemptRecorded, {
    actionId,
    attemptId: attempt.id,
    kind: attempt.kind,
    admissionEpoch: attempt.admissionEpoch,
    executionGeneration: attempt.executionGeneration,
  });
  return { kind: 'committed', action, attempt };
};

const abandonOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: CommitmentDependencies;
    readonly appendAudit: AppendAudit;
    readonly request: AbandonInput;
    readonly recordedAt: string;
  },
): AbandonResult => {
  const { dependencies, request, recordedAt } = input;
  const current = readCurrentClaim(context, { dependencies, request });
  if (current.kind !== 'current') return current;
  return endAction(
    context,
    {
      dependencies,
      appendAudit: input.appendAudit,
      action: current.action,
      plan: current.plan,
      recordedAt,
    },
    { state: 'plan_stale', terminalCause: 'plan_out_of_envelope' },
  );
};

export const makeCommitment = (dependencies: CommitmentDependencies): Commitment => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  return {
    commitAttempt: (request) =>
      Effect.map(
        resource.write((context) =>
          Effect.gen(function* () {
            const now = yield* financialNow(context, { clock, access });
            if (now.kind === 'clock_uncertain') {
              return { kind: 'clock_uncertain' } satisfies TransactionOutcome;
            }
            return yield* Effect.try({
              try: () =>
                commitOnContext(context, {
                  dependencies,
                  appendAudit,
                  request,
                  nowMilliseconds: now.nowMilliseconds,
                  recordedAt: now.recordedAt,
                }),
              catch: asStorageError,
            });
          }),
        ),
        (outcome): CommitmentResult =>
          outcome.kind === 'committed'
            ? { ...outcome, access: grantActionScopedAccess(outcome.attempt, request.bindingId) }
            : outcome,
      ),
    abandonBeforeAttempt: (request) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.try({
            try: () =>
              abandonOnContext(context, {
                dependencies,
                appendAudit,
                request,
                recordedAt: now.recordedAt,
              }),
            catch: asStorageError,
          });
        }),
      ),
  };
};
