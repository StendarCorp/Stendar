import { Effect } from 'effect';
import {
  classifyIdempotency,
  createActionRecord,
  insertIdempotencyBinding,
  isExpiringState,
  lookupIdempotencyBinding,
  readActionForPlan,
  readActionForPrincipal,
  readPlanOfAction,
  readStoredPlanForPrincipal,
  recordActionBlocker,
  transitionAction,
  type ActionInitialState,
  type ActionRow,
} from '../actions/assembly.js';
import {
  ACTION_PROPOSE_OPERATION,
  ActionsStoredFactError,
  StoredPlanSchema,
  type ActionPrincipal,
  type StoredPlan,
} from '../actions/index.js';
import type { AuditRecordInput } from '../audit/index.js';
import type { LiveControlFactsReader } from '../authority/capability-controls/index.js';
import { stopHolding, type HoldingStop } from '../authority/emergency/assembly.js';
import { readActivePolicy } from '../authority/policy/assembly.js';
import type { PolicyEvaluation } from '../authority/policy/index.js';
import { insertProposalAssignment, resolveProposalRoute } from '../authority/proposals/assembly.js';
import {
  DecisionMaterialSchema,
  approvalClaimsFor,
  decisionMaterialDigest,
  type DecisionMaterialBuilder,
  type ProposalAssignment,
  type ProposalAssignmentCause,
  type ProposalRoute,
} from '../authority/proposals/index.js';
import { reserveCapacity } from '../authority/reservations/assembly.js';
import { areClosedLimits, type ReservationRequest } from '../authority/reservations/index.js';
import {
  grantCapacityRequest,
  readMaximumStandingAuthorizationSequence,
  selectStandingAuthorization,
  type SelectedStandingAuthorization,
} from '../authority/standing-authorizations/assembly.js';
import {
  VerifiedPrincipalContextSchema,
  verifiedPrincipalId,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import { HELD_ACTION_TEXT } from '../contracts/emergency-answers.js';
import type { ClockUncertaintyReport } from '../lifecycle/index.js';
import { damaged, StorageTransactionError, type TransactionContext } from '../resources/index.js';
import { closedLimitsFor, countsTowardLimits, limitsUnreadableBlocker } from './closed-limits.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  evaluateCurrentPolicy,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  policyBlocker,
  policyBudgetCapacityRequests,
  policyExpectationFrom,
  readablePolicyOf,
  stopHoldingAction,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { blockerReference, checkLiveControls, liveControlFailure } from './live-controls.js';

export interface ProposalAcceptanceDependencies extends FinancialCoordinationDependencies {
  readonly materialBuilders: Readonly<Record<string, DecisionMaterialBuilder>>;
  readonly runtimeInstanceId: string;
  readonly liveControls?: { readonly factsFor: LiveControlFactsReader };
}

export interface ProposalAcceptanceBody {
  readonly planId: string;
  readonly planDigest: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly explanation: ActionRow['explanation'];
  readonly operationContractDigest: string;
}

export interface ProposalAcceptanceRequest {
  readonly principal: unknown;
  readonly body: ProposalAcceptanceBody;
}

export type ProposalAcceptanceResult =
  | { readonly kind: 'accepted'; readonly action: ActionRow; readonly replayed: boolean }
  | {
      readonly kind: 'rejected';
      readonly reason: 'unknown-plan' | 'idempotency-mismatch' | 'plan-expired';
    }
  | {
      readonly kind: 'rejected';
      readonly reason: 'clock-uncertain';
      readonly clock: ClockUncertaintyReport;
    };

export interface ProposalAcceptance {
  readonly acceptProposal: (
    request: ProposalAcceptanceRequest,
  ) => Effect.Effect<ProposalAcceptanceResult, StorageTransactionError>;
}

interface InitialDecision {
  readonly initial: ActionInitialState;
  readonly route: ProposalRoute | null;
  readonly grant: SelectedStandingAuthorization | null;
}

type PolicyDocument = Parameters<typeof policyBudgetCapacityRequests>[0]['document'];

const actionPrincipal = (principal: VerifiedPrincipalContext): ActionPrincipal =>
  principal.kind === 'human-session'
    ? { kind: 'human', id: principal.humanId }
    : { kind: principal.principalKind, id: principal.principalId };

const awaitingApproval = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly plan: StoredPlan;
  },
): InitialDecision => {
  const resolution = resolveProposalRoute(context, {
    access: input.dependencies.access,
    claims: approvalClaimsFor(input.plan.effectFacts),
  });
  return resolution.kind === 'match'
    ? {
        initial: {
          state: 'awaiting_approval',
          terminalCause: null,
          pendingReason: null,
          coverage: { kind: 'human_approval' },
        },
        route: resolution.route,
        grant: null,
      }
    : {
        initial: {
          state: 'awaiting_approval',
          terminalCause: null,
          pendingReason: 'approval_destination_unavailable',
          coverage: { kind: 'human_approval' },
        },
        route: null,
        grant: null,
      };
};

const standingOrHuman = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly plan: StoredPlan;
    readonly proposer: ActionPrincipal;
    readonly coverageCutoff: number;
    readonly nowMilliseconds: number;
    readonly excludeIds: readonly SelectedStandingAuthorization['id'][];
  },
): InitialDecision => {
  const { dependencies, plan, proposer } = input;
  const grant =
    proposer.kind === 'human'
      ? null
      : selectStandingAuthorization(context, {
          access: dependencies.access,
          facts: plan.effectFacts,
          proposer: { principalKind: proposer.kind, principalId: proposer.id },
          coverageCutoff: input.coverageCutoff,
          now: input.nowMilliseconds,
          excludeIds: input.excludeIds,
        });
  if (grant === null || areClosedLimits(grant)) {
    return awaitingApproval(context, { dependencies, plan });
  }
  return {
    initial: {
      state: 'scheduled',
      terminalCause: null,
      pendingReason: null,
      coverage: {
        kind: 'standing_authorization',
        standingAuthorizationId: grant.id,
        standingAuthorizationVersion: grant.version,
      },
    },
    route: null,
    grant,
  };
};

const policyDenied = (blocker: NonNullable<ActionInitialState['blocker']>): InitialDecision => ({
  initial: {
    state: 'denied',
    terminalCause: 'policy_denied',
    pendingReason: null,
    coverage: { kind: 'pending_selection' },
    blocker,
  },
  route: null,
  grant: null,
});

const liveControlDenial = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly plan: StoredPlan;
  },
): InitialDecision | null => {
  const { dependencies, plan } = input;
  if (dependencies.liveControls === undefined) return null;
  const facts = dependencies.liveControls.factsFor(plan);
  if (facts === null) return null;
  const failure = liveControlFailure(context, {
    access: dependencies.access,
    workspaceId: plan.workspaceId,
    facts,
  });
  if (failure === null) return null;
  const { control } = failure;
  const details = {
    control: blockerReference(control),
    controls: failure.controls.map(blockerReference),
  };
  return policyDenied(
    control.kind === 'capability_control'
      ? {
          code: 'CAPABILITY_CONTROL_DENIED',
          message: `${control.field} does not permit this order`,
          details,
        }
      : {
          code: 'VALUATION_UNAVAILABLE',
          message: `the valuation rule for ${control.asset} is not enabled`,
          details,
        },
  );
};

const stopBlocker = (stop: HoldingStop, message: string) => ({
  code: 'EMERGENCY_STOP',
  message,
  details: { restrictionId: stop.restrictionId, scopeKey: stop.scopeKey },
});

const repeatedProposal = (
  context: TransactionContext,
  { access }: ProposalAcceptanceDependencies,
  action: ActionRow,
): ProposalAcceptanceResult => {
  const plan = isExpiringState(action.record.state)
    ? readPlanOfAction(context, access, action)
    : null;
  const stop = plan === null ? null : stopHoldingAction(context, { access, action, plan });
  return {
    kind: 'accepted',
    action: stop === null ? action : { ...action, blocker: stopBlocker(stop, HELD_ACTION_TEXT) },
    replayed: true,
  };
};

const initialDecision = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly plan: StoredPlan;
    readonly proposer: ActionPrincipal;
    readonly coverageCutoff: number;
    readonly evaluation: PolicyEvaluation;
    readonly nowMilliseconds: number;
  },
): InitialDecision => {
  const { dependencies, plan, proposer, evaluation } = input;
  const stop = stopHolding(context, {
    access: dependencies.access,
    actionId: null,
    workspaceId: plan.workspaceId,
    bindingId: plan.effectFacts.bindingId,
    principalKind: proposer.kind,
    principalId: proposer.id,
  });
  if (stop !== null) {
    return {
      initial: {
        state: 'denied',
        terminalCause: 'emergency_stop',
        pendingReason: null,
        coverage: { kind: 'pending_selection' },
        blocker: stopBlocker(stop, `emergency stop at ${stop.scopeKey} is active`),
      },
      route: null,
      grant: null,
    };
  }
  if (evaluation.decision === 'deny') return policyDenied(policyBlocker(evaluation));
  const liveDenial = liveControlDenial(context, { dependencies, plan });
  if (liveDenial !== null) return liveDenial;
  switch (evaluation.decision) {
    case 'allow':
      return {
        initial: {
          state: 'scheduled',
          terminalCause: null,
          pendingReason: null,
          coverage: { kind: 'policy_allow' },
        },
        route: null,
        grant: null,
      };
    case 'approval_required':
      return standingOrHuman(context, {
        dependencies,
        plan,
        proposer,
        coverageCutoff: input.coverageCutoff,
        nowMilliseconds: input.nowMilliseconds,
        excludeIds: [],
      });
    default: {
      const unreachable: never = evaluation.decision;
      throw new TypeError(`unknown policy decision ${String(unreachable)}`);
    }
  }
};

const materialBuilderFor = (
  builders: ProposalAcceptanceDependencies['materialBuilders'],
  effectType: string,
): DecisionMaterialBuilder => {
  const builder = Object.hasOwn(builders, effectType) ? builders[effectType] : undefined;
  if (builder === undefined) {
    throw new TypeError(`no decision material builder for effect type ${effectType}`);
  }
  return builder;
};

const WAITS_LINE = {
  label: 'After approval',
  value:
    'While an amount held or used under a limit cannot be read, this order waits even if you approve it. stendar doctor names the record.',
  disclosureClass: 'terms',
} as const;

const waitsAfterApproval = (
  context: TransactionContext,
  {
    dependencies,
    plan,
    action,
  }: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly plan: StoredPlan;
    readonly action: ActionRow;
  },
): boolean => {
  const { access } = dependencies;
  if (closedLimitsFor(context, { access, action }) === null) return false;
  const live = checkLiveControls(context, {
    access,
    liveControls: dependencies.liveControls,
    plan,
  });
  return countsTowardLimits({
    document: readActivePolicy(context, { access }).document,
    plan,
    controls: live.kind === 'passed' ? live.requests : [],
  });
};

export const assignForApproval = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly plan: StoredPlan;
    readonly action: ActionRow;
    readonly route: ProposalRoute;
    readonly cause: ProposalAssignmentCause;
    readonly recordedAt: string;
  },
): ProposalAssignment => {
  const { dependencies, plan, action } = input;
  const build = materialBuilderFor(dependencies.materialBuilders, plan.effectType);
  const built = build({
    effectType: plan.effectType,
    envelope: plan.envelope,
    effectFacts: plan.effectFacts,
    preview: plan.preview,
    validUntil: plan.validUntil,
  });
  const material = DecisionMaterialSchema.parse(
    waitsAfterApproval(context, input) ? { ...built, lines: [WAITS_LINE, ...built.lines] } : built,
  );
  return insertProposalAssignment(context, {
    access: dependencies.access,
    actionId: action.record.id,
    actionVersion: action.record.version,
    planDigest: plan.digest,
    material,
    materialDigest: decisionMaterialDigest(material),
    route: input.route,
    cause: input.cause,
    runtimeInstanceId: dependencies.runtimeInstanceId,
    recordedAt: input.recordedAt,
  });
};

const requestsFor = (
  decision: InitialDecision,
  plan: StoredPlan,
  document: PolicyDocument,
): readonly ReservationRequest[] => {
  if (decision.initial.coverage.kind === 'policy_allow') {
    return policyBudgetCapacityRequests({ document, facts: plan.effectFacts });
  }
  return decision.grant === null
    ? []
    : [grantCapacityRequest({ grant: decision.grant, facts: plan.effectFacts })];
};

const holdSchedule = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly plan: StoredPlan;
    readonly proposer: ActionPrincipal;
    readonly document: PolicyDocument;
    readonly decision: InitialDecision;
    readonly action: ActionRow;
    readonly coverageCutoff: number;
    readonly nowMilliseconds: number;
    readonly recordedAt: string;
  },
): { readonly action: ActionRow; readonly route: ProposalRoute | null } => {
  let decision = input.decision;
  let action = input.action;
  const excluded: SelectedStandingAuthorization['id'][] = [];
  while (decision.initial.state === 'scheduled') {
    const reserved = reserveCapacity(context, {
      access: input.dependencies.access,
      actionId: action.record.id,
      requests: requestsFor(decision, input.plan, input.document),
      now: input.nowMilliseconds,
      recordedAt: input.recordedAt,
    });
    if (reserved.kind === 'reserved') return { action, route: decision.route };
    if (reserved.kind === 'limits_closed') {
      return {
        action: recordActionBlocker(context, {
          access: input.dependencies.access,
          actionId: action.record.id,
          blocker: limitsUnreadableBlocker(reserved),
          recordedAt: input.recordedAt,
        }),
        route: decision.route,
      };
    }
    if (decision.grant !== null) excluded.push(decision.grant.id);
    decision = standingOrHuman(context, {
      dependencies: input.dependencies,
      plan: input.plan,
      proposer: input.proposer,
      coverageCutoff: input.coverageCutoff,
      nowMilliseconds: input.nowMilliseconds,
      excludeIds: excluded,
    });
    action = transitionAction(context, {
      access: input.dependencies.access,
      actionId: action.record.id,
      expectedVersion: action.record.version,
      next: {
        state: decision.initial.state,
        terminalCause: decision.initial.terminalCause,
        pendingReason: decision.initial.pendingReason,
        coverage: decision.initial.coverage,
        blocker: decision.initial.blocker ?? null,
      },
      recordedAt: input.recordedAt,
    });
  }
  return { action, route: decision.route };
};

const replayedAction = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly principal: VerifiedPrincipalContext;
    readonly actionId: string;
    readonly idempotencyKey: string;
  },
): ProposalAcceptanceResult => {
  const read = readActionForPrincipal(context, {
    access: input.dependencies.access,
    principal: input.principal,
    actionId: input.actionId,
  });
  if (read.kind !== 'visible') {
    throw damaged(
      context,
      'repeated request',
      new ActionsStoredFactError({ fact: 'idempotency_binding', id: input.idempotencyKey }),
    );
  }
  return repeatedProposal(context, input.dependencies, read.action);
};

const boundKeyAnswer = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly principal: VerifiedPrincipalContext;
    readonly body: ProposalAcceptanceBody;
  },
): ProposalAcceptanceResult | null => {
  const { dependencies, principal, body } = input;
  const binding = lookupIdempotencyBinding(context, {
    access: dependencies.access,
    principal: actionPrincipal(principal),
    workspaceId: principal.workspaceId,
    operationId: ACTION_PROPOSE_OPERATION,
    idempotencyKey: body.idempotencyKey,
  });
  const classification = classifyIdempotency(binding, {
    operationContractDigest: body.operationContractDigest,
    intentDigest: body.planDigest,
  });
  switch (classification.kind) {
    case 'new':
      return null;
    case 'conflict':
      return { kind: 'rejected', reason: 'idempotency-mismatch' };
    case 'replay':
      if (classification.target.kind !== 'action') {
        throw damaged(
          context,
          'repeated request',
          new ActionsStoredFactError({ fact: 'idempotency_binding', id: body.idempotencyKey }),
        );
      }
      return replayedAction(context, {
        dependencies,
        principal,
        actionId: classification.target.id,
        idempotencyKey: body.idempotencyKey,
      });
  }
};

const acceptOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: ProposalAcceptanceDependencies;
    readonly appendAudit: (context: TransactionContext, record: AuditRecordInput) => void;
    readonly principal: VerifiedPrincipalContext;
    readonly body: ProposalAcceptanceBody;
    readonly nowMilliseconds: number;
    readonly recordedAt: string;
  },
): ProposalAcceptanceResult => {
  const { dependencies, principal, body, recordedAt } = input;
  const { access } = dependencies;
  const proposer = actionPrincipal(principal);
  const planIdentity = StoredPlanSchema.shape.id.safeParse(body.planId);
  if (!planIdentity.success) return { kind: 'rejected', reason: 'unknown-plan' };
  const plan = readStoredPlanForPrincipal(context, {
    access,
    planId: planIdentity.data,
    principal: proposer,
    workspaceId: principal.workspaceId,
  });
  if (plan === null || plan.digest !== body.planDigest) {
    return { kind: 'rejected', reason: 'unknown-plan' };
  }
  const bindKey = (target: ActionRow) =>
    insertIdempotencyBinding(context, {
      access,
      binding: {
        principal: proposer,
        workspaceId: principal.workspaceId,
        operationId: ACTION_PROPOSE_OPERATION,
        operationContractDigest: body.operationContractDigest,
        idempotencyKey: body.idempotencyKey,
        intentDigest: body.planDigest,
        target: { kind: 'action', id: target.record.id },
        callerRequestId: body.callerRequestId,
        createdAt: recordedAt,
      },
    });
  const existing = readActionForPlan(context, { access, principal, planId: plan.id });
  if (existing !== null) {
    bindKey(existing);
    return repeatedProposal(context, dependencies, existing);
  }
  if (Date.parse(plan.validUntil) <= input.nowMilliseconds) {
    return { kind: 'rejected', reason: 'plan-expired' };
  }
  const coverageCutoff = readMaximumStandingAuthorizationSequence(context, { access });
  const { evaluation, document } = readablePolicyOf(
    evaluateCurrentPolicy(context, {
      access,
      facts: plan.effectFacts,
      pinnedRevision: null,
      excludeActionId: null,
      nowMilliseconds: input.nowMilliseconds,
    }),
  );
  const decision = initialDecision(context, {
    dependencies,
    plan,
    proposer,
    coverageCutoff,
    evaluation,
    nowMilliseconds: input.nowMilliseconds,
  });
  const created = createActionRecord(context, {
    access,
    plan,
    principal,
    callerRequestId: body.callerRequestId,
    coverageCutoff,
    acceptedPolicyRevision: evaluation.revision,
    explanation: body.explanation,
    initial: decision.initial,
    recordedAt,
  });
  const settled = holdSchedule(context, {
    dependencies,
    plan,
    proposer,
    document,
    decision,
    action: created,
    coverageCutoff,
    nowMilliseconds: input.nowMilliseconds,
    recordedAt,
  });
  const action = settled.action;
  const assignment =
    settled.route === null
      ? null
      : assignForApproval(context, {
          dependencies,
          plan,
          action,
          route: settled.route,
          cause: 'proposal_accepted',
          recordedAt,
        });
  bindKey(action);
  const coverage = action.record.coverage;
  input.appendAudit(
    context,
    financialAuditRecord({
      scope: plan.workspaceId,
      eventType: FINANCIAL_AUDIT_EVENTS.proposalAccepted,
      actorId: verifiedPrincipalId(principal),
      evidence: {
        actionId: action.record.id,
        planId: plan.id,
        planDigest: plan.digest,
        state: action.record.state,
        coverageKind: coverage.kind,
        standingAuthorizationId:
          coverage.kind === 'standing_authorization' ? coverage.standingAuthorizationId : null,
        pendingReason: action.record.pendingReason,
        assignmentVersion: assignment === null ? null : assignment.assignmentVersion,
        policy: policyExpectationFrom(evaluation),
      },
      executionPosture: plan.executionPosture,
      recordedAt,
    }),
  );
  return { kind: 'accepted', action, replayed: false };
};

export const makeProposalAcceptance = (
  dependencies: ProposalAcceptanceDependencies,
): ProposalAcceptance => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const asStorageError = (cause: unknown): StorageTransactionError =>
    cause instanceof StorageTransactionError
      ? cause
      : new StorageTransactionError({ kind: 'operation-failed', cause });
  return {
    acceptProposal: ({ principal, body }) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const parsedPrincipal = yield* Effect.try({
            try: () => VerifiedPrincipalContextSchema.parse(principal),
            catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
          });
          const bound = yield* Effect.try({
            try: () => boundKeyAnswer(context, { dependencies, principal: parsedPrincipal, body }),
            catch: asStorageError,
          });
          if (bound !== null) return bound;
          const now = yield* financialNow(context, { clock, access });
          if (now.kind === 'clock_uncertain') {
            return {
              kind: 'rejected',
              reason: 'clock-uncertain',
              clock: now.clock,
            } satisfies ProposalAcceptanceResult;
          }
          return yield* Effect.try({
            try: () =>
              acceptOnContext(context, {
                dependencies,
                appendAudit,
                principal: parsedPrincipal,
                body,
                nowMilliseconds: now.nowMilliseconds,
                recordedAt: now.recordedAt,
              }),
            catch: asStorageError,
          });
        }),
      ),
  };
};
