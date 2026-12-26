import { Effect } from 'effect';
import {
  isExpiringState,
  listActionsInStates,
  listAttemptsForAction,
  listExpiryCandidates,
  readActionRow,
  readActiveClaim,
  readStoredPlan,
  releaseClaim,
  transitionAction,
  type ActionRow,
  type ExpiryCandidate,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionClaim, type StoredPlan } from '../actions/index.js';
import { invalidateProposalAssignments } from '../authority/proposals/assembly.js';
import {
  applyUncertaintyAllowance,
  listActiveReservations,
  releaseReservations,
} from '../authority/reservations/assembly.js';
import { standingAuthorizationId } from '../authority/standing-authorizations/index.js';
import { readStandingAuthorization } from '../authority/standing-authorizations/assembly.js';
import {
  attemptRead,
  type AttemptedRead,
  type StorageTransactionError,
  type TransactionContext,
} from '../resources/index.js';
import { asStorageError, type AppendAudit } from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialCoordinationDependencies,
  type TrustedFinancialNow,
} from './financial-support.js';

export type ExpiryResult =
  | {
      readonly kind: 'completed';
      readonly expired: number;
      readonly allowancesApplied: number;
    }
  | { readonly kind: 'clock_uncertain' };

export interface Expiry {
  readonly expireOnce: () => Effect.Effect<ExpiryResult, StorageTransactionError>;
}

type Ending =
  | { readonly state: 'plan_stale'; readonly terminalCause: 'plan_expired' }
  | { readonly state: 'cancelled'; readonly terminalCause: 'approval_expired' };

type Step = 'applied' | 'skipped';

type ObservedAction = Pick<ActionRow['record'], 'id' | 'version' | 'state'>;

interface StepInput {
  readonly dependencies: FinancialCoordinationDependencies;
  readonly appendAudit: AppendAudit;
  readonly observed: ObservedAction;
  readonly now: TrustedFinancialNow;
}

const KERNEL_ACTOR = 'kernel';

const clockUncertain = { kind: 'clock_uncertain' } as const;

const planExpired: Ending = { state: 'plan_stale', terminalCause: 'plan_expired' };
const approvalExpired: Ending = { state: 'cancelled', terminalCause: 'approval_expired' };

const storedPlanOf = (
  context: TransactionContext,
  dependencies: FinancialCoordinationDependencies,
  action: ActionRow,
): StoredPlan => {
  const plan = readStoredPlan(context, dependencies.access, action.record.planId);
  if (plan === null) throw new ActionsStoredFactError({ fact: 'plan', id: action.record.planId });
  return plan;
};

type DueFacts = Pick<ExpiryCandidate, 'coverageKind' | 'approvalValidity' | 'planValidUntil'> & {
  readonly state: ActionRow['record']['state'];
};

const dueFactsOf = (action: ActionRow, plan: StoredPlan): DueFacts => ({
  state: action.record.state,
  coverageKind: action.record.coverage.kind,
  approvalValidity: action.approvalValidity,
  planValidUntil: plan.validUntil,
});

const dueEnding = (facts: DueFacts, nowMilliseconds: number): Ending | null => {
  const { state } = facts;
  if (!isExpiringState(state)) return null;
  if (Date.parse(facts.planValidUntil) <= nowMilliseconds) return planExpired;
  if (
    state === 'scheduled' &&
    facts.coverageKind === 'human_approval' &&
    facts.approvalValidity.kind === 'expires' &&
    Date.parse(facts.approvalValidity.validUntil) <= nowMilliseconds
  ) {
    return approvalExpired;
  }
  return null;
};

const unchangedSince = (
  current: ActionRow | null,
  observed: ObservedAction,
): current is ActionRow =>
  current !== null &&
  current.record.version === observed.version &&
  current.record.state === observed.state;

interface DueAction {
  readonly action: ActionRow;
  readonly plan: StoredPlan;
  readonly ending: Ending;
  readonly claim: ActionClaim | null;
}

const dueActionOf = (
  context: TransactionContext,
  input: Omit<StepInput, 'observed'>,
  action: ActionRow,
): DueAction | null => {
  const plan = storedPlanOf(context, input.dependencies, action);
  const ending = dueEnding(dueFactsOf(action, plan), input.now.nowMilliseconds);
  if (ending === null) return null;
  const claim = readActiveClaim(context, {
    access: input.dependencies.access,
    actionId: action.record.id,
  });
  return { action, plan, ending, claim };
};

const endDueAction = (
  context: TransactionContext,
  input: Omit<StepInput, 'observed'>,
  { action, plan, ending, claim }: DueAction,
): Step => {
  const { access } = input.dependencies;
  const { recordedAt } = input.now;
  const actionId = action.record.id;
  transitionAction(context, {
    access,
    actionId,
    expectedVersion: action.record.version,
    next: { ...ending, pendingReason: null },
    recordedAt,
  });
  releaseReservations(context, { access, actionId, recordedAt });
  invalidateProposalAssignments(context, { access, actionId, recordedAt });
  if (claim !== null) releaseClaim(context, { access, claim, recordedAt });
  input.appendAudit(
    context,
    financialAuditRecord({
      scope: plan.workspaceId,
      eventType: FINANCIAL_AUDIT_EVENTS.expired,
      actorId: KERNEL_ACTOR,
      evidence: { actionId, state: ending.state, terminalCause: ending.terminalCause },
      executionPosture: plan.executionPosture,
      recordedAt,
    }),
  );
  return 'applied';
};

const endOnContext = (context: TransactionContext, input: StepInput): Step => {
  const action = readActionRow(context, input.dependencies.access, input.observed.id);
  if (!unchangedSince(action, input.observed)) return 'skipped';
  const due = dueActionOf(context, input, action);
  return due === null ? 'skipped' : endDueAction(context, input, due);
};

export const expireActionWhenDue = (
  context: TransactionContext,
  input: Omit<StepInput, 'observed'> & { readonly actionId: string },
): AttemptedRead<Step> => {
  const due = attemptRead(context, 'expiry', input.actionId, () => {
    const action = readActionRow(context, input.dependencies.access, input.actionId);
    return action === null || !isExpiringState(action.record.state)
      ? null
      : dueActionOf(context, input, action);
  });
  if (due.kind === 'unreadable') return due;
  return {
    kind: 'read',
    fact: due.fact === null ? 'skipped' : endDueAction(context, input, due.fact),
  };
};

const coveredByStandingAuthorization = (action: ActionRow): boolean =>
  action.record.coverage.kind === 'standing_authorization';

const allowOnContext = (context: TransactionContext, input: StepInput): Step => {
  const { access } = input.dependencies;
  const action = readActionRow(context, access, input.observed.id);
  if (!unchangedSince(action, input.observed)) return 'skipped';
  const { coverage } = action.record;
  if (coverage.kind !== 'standing_authorization') return 'skipped';
  const actionId = action.record.id;
  const grant = readStandingAuthorization(context, {
    access,
    id: standingAuthorizationId(coverage.standingAuthorizationId),
  });
  if (grant === null) return 'skipped';
  const submission = listAttemptsForAction(context, { access, actionId }).find(
    (attempt) => attempt.kind === 'submission',
  );
  if (submission === undefined) {
    throw new ActionsStoredFactError({ fact: 'attempt', id: actionId });
  }
  const reservation = listActiveReservations(context, { access, actionId }).find(
    (candidate) =>
      candidate.capacity.kind === 'standing_authorization' && candidate.capacity.ref === grant.id,
  );
  if (reservation === undefined) return 'skipped';
  const allowance = applyUncertaintyAllowance(context, {
    access,
    actionId,
    grantId: grant.id,
    uncertainty: grant.document.uncertainty,
    uncertainSince: Date.parse(submission.createdAt),
    now: input.now.nowMilliseconds,
  });
  if (!allowance.applied) return 'skipped';
  input.appendAudit(
    context,
    financialAuditRecord({
      scope: action.workspaceId,
      eventType: FINANCIAL_AUDIT_EVENTS.uncertaintyAllowanceApplied,
      actorId: KERNEL_ACTOR,
      evidence: {
        actionId,
        standingAuthorizationId: grant.id,
        notional: reservation.notional,
      },
      executionPosture: action.executionPosture,
      recordedAt: input.now.recordedAt,
    }),
  );
  return 'applied';
};

export const makeExpiry = (dependencies: FinancialCoordinationDependencies): Expiry => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });

  const readPass = resource.read((context) =>
    Effect.gen(function* () {
      const now = yield* financialNow(context, { clock, access });
      if (now.kind === 'clock_uncertain') return null;
      return yield* Effect.try({
        try: () => {
          return {
            expiring: listExpiryCandidates(context, {
              access,
              nowMilliseconds: now.nowMilliseconds,
            }).filter((candidate) => dueEnding(candidate, now.nowMilliseconds) !== null),
            awaitingAllowance: listActionsInStates(context, {
              access,
              states: ['reconciliation_required'],
            })
              .filter(coveredByStandingAuthorization)
              .map((action) => action.record),
          };
        },
        catch: asStorageError,
      });
    }),
  );

  const stepWrite = (
    step: (context: TransactionContext, input: StepInput) => Step,
    observed: ObservedAction,
  ) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        if (now.kind === 'clock_uncertain') return 'clock_uncertain' as const;
        return yield* Effect.try({
          try: () =>
            step(context, {
              dependencies,
              appendAudit,
              observed,
              now,
            }),
          catch: asStorageError,
        });
      }),
    );

  const expireOnce: Expiry['expireOnce'] = () =>
    Effect.gen(function* () {
      const candidates = yield* readPass;
      if (candidates === null) return clockUncertain;
      let expired = 0;
      for (const action of candidates.expiring) {
        const step = yield* stepWrite(endOnContext, action);
        if (step === 'clock_uncertain') return clockUncertain;
        if (step === 'applied') expired += 1;
      }
      let allowancesApplied = 0;
      for (const action of candidates.awaitingAllowance) {
        const step = yield* stepWrite(allowOnContext, action);
        if (step === 'clock_uncertain') return clockUncertain;
        if (step === 'applied') allowancesApplied += 1;
      }
      return { kind: 'completed', expired, allowancesApplied } as const;
    });

  return { expireOnce };
};
