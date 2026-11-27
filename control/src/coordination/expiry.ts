import { Effect } from 'effect';
import {
  listAttemptsForAction,
  listNonTerminalActions,
  readActionRow,
  readActiveClaim,
  readStoredPlan,
  releaseClaim,
  transitionAction,
  type ActionRow,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type StoredPlan } from '../actions/index.js';
import { invalidateProposalAssignments } from '../authority/proposals/assembly.js';
import {
  applyUncertaintyAllowance,
  listActiveReservations,
  releaseReservations,
} from '../authority/reservations/assembly.js';
import { standingAuthorizationId } from '../authority/standing-authorizations/index.js';
import { readStandingAuthorization } from '../authority/standing-authorizations/assembly.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import { asStorageError, type AppendAudit } from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialCoordinationDependencies,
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

interface StepInput {
  readonly dependencies: FinancialCoordinationDependencies;
  readonly appendAudit: AppendAudit;
  readonly observed: ActionRow;
  readonly nowMilliseconds: number;
  readonly recordedAt: string;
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

const dueEnding = (action: ActionRow, plan: StoredPlan, nowMilliseconds: number): Ending | null => {
  const { state } = action.record;
  if (state !== 'awaiting_approval' && state !== 'scheduled') return null;
  if (Date.parse(plan.validUntil) <= nowMilliseconds) return planExpired;
  if (
    state === 'scheduled' &&
    action.record.coverage.kind === 'human_approval' &&
    action.approvalValidity.kind === 'expires' &&
    Date.parse(action.approvalValidity.validUntil) <= nowMilliseconds
  ) {
    return approvalExpired;
  }
  return null;
};

const unchangedSince = (current: ActionRow | null, observed: ActionRow): current is ActionRow =>
  current !== null &&
  current.record.version === observed.record.version &&
  current.record.state === observed.record.state;

const endOnContext = (context: TransactionContext, input: StepInput): Step => {
  const { access } = input.dependencies;
  const { recordedAt } = input;
  const action = readActionRow(context, access, input.observed.record.id);
  if (!unchangedSince(action, input.observed)) return 'skipped';
  const plan = storedPlanOf(context, input.dependencies, action);
  const ending = dueEnding(action, plan, input.nowMilliseconds);
  if (ending === null) return 'skipped';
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
  const claim = readActiveClaim(context, { access, actionId });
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

export const expireActionWhenDue = (
  context: TransactionContext,
  input: Omit<StepInput, 'observed'> & { readonly actionId: string },
): Step => {
  const observed = readActionRow(context, input.dependencies.access, input.actionId);
  return observed === null ? 'skipped' : endOnContext(context, { ...input, observed });
};

const awaitsAllowance = (action: ActionRow): boolean =>
  action.record.state === 'reconciliation_required' &&
  action.record.coverage.kind === 'standing_authorization';

const allowOnContext = (context: TransactionContext, input: StepInput): Step => {
  const { access } = input.dependencies;
  const action = readActionRow(context, access, input.observed.record.id);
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
    now: input.nowMilliseconds,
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
      recordedAt: input.recordedAt,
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
          const actions = listNonTerminalActions(context, { access });
          return {
            expiring: actions.filter(
              (action) =>
                dueEnding(
                  action,
                  storedPlanOf(context, dependencies, action),
                  now.nowMilliseconds,
                ) !== null,
            ),
            awaitingAllowance: actions.filter(awaitsAllowance),
          };
        },
        catch: asStorageError,
      });
    }),
  );

  const stepWrite = (
    step: (context: TransactionContext, input: StepInput) => Step,
    observed: ActionRow,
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
              nowMilliseconds: now.nowMilliseconds,
              recordedAt: now.recordedAt,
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
