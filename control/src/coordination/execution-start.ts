import { Effect } from 'effect';
import {
  claimAction,
  readActionAttempts,
  readActionRow,
  readActiveClaim,
  readClaimEligibility,
  readRestartHold,
  readStoredPlan,
  recordActionBlocker,
  releaseClaim,
  transitionAction,
  type ActionRow,
  type ActionTransition,
} from '../actions/assembly.js';
import {
  ActionRecordSchema,
  EXECUTION_PORT_BLOCKERS,
  type ActionClaim,
  type ActionCoverage,
  type ActionId,
  type EffectExecutionPort,
  type ExecutionPortBlocker,
  type ExecutionPortCatalog,
  type StoredPlan,
} from '../actions/index.js';
import type { AuditRecordInput } from '../audit/index.js';
import { readCapabilityControls } from '../authority/capability-controls/assembly.js';
import {
  capabilityControlReference,
  type CapabilityControlField,
  type CapabilityControlsDocument,
  type LiveControlFactsReader,
} from '../authority/capability-controls/index.js';
import { stopHolding, type HoldingStop, type NotStopped } from '../authority/emergency/assembly.js';
import type { PolicyEvaluation } from '../authority/policy/index.js';
import {
  invalidateProposalAssignments,
  resolveProposalRoute,
} from '../authority/proposals/assembly.js';
import { approvalClaimsFor } from '../authority/proposals/index.js';
import {
  capacityTotals,
  releaseReservations,
  reserveCapacity,
} from '../authority/reservations/assembly.js';
import {
  capabilityControlCapacityRef,
  capacityKey,
  type Reservation,
  type ReservationRequest,
} from '../authority/reservations/index.js';
import {
  checkStandingAuthorizationForCommitment,
  grantCapacityRequest,
  readStandingAuthorization,
  selectStandingAuthorization,
} from '../authority/standing-authorizations/assembly.js';
import {
  standingAuthorizationId,
  type StandingAuthorizationId,
  type StandingAuthorizationSubject,
} from '../authority/standing-authorizations/index.js';
import { addDecimal, compareDecimal, type EffectFacts } from '../contracts/index.js';
import { StorageTransactionError, type TransactionContext } from '../resources/index.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  evaluateCurrentPolicy,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  policyBlocker,
  policyBudgetCapacityRequests,
  type FinancialAuditEvent,
  type FinancialCoordinationAccess,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { liveControlFailure, type LiveControlReference } from './live-controls.js';
import { assignForApproval, type ProposalAcceptanceDependencies } from './proposal-acceptance.js';

export type ExecutionStartDependencies = ProposalAcceptanceDependencies;

export interface ExecutionStartInput {
  readonly actionId: string;
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
  readonly instanceId: string;
  readonly restartHold?: {
    readonly activatedAt: string;
  };
  readonly portCatalog?: Pick<ExecutionPortCatalog, 'portFor'>;
}

export type ExecutionStartResult =
  | {
      readonly kind: 'reserved';
      readonly action: ActionRow;
      readonly claim: ActionClaim;
      readonly plan: StoredPlan;
      readonly port?: EffectExecutionPort;
    }
  | { readonly kind: 'rerouted'; readonly action: ActionRow }
  | BlockedExecution
  | EndedExecution
  | { readonly kind: 'not_eligible' }
  | { readonly kind: 'already_claimed' }
  | { readonly kind: 'clock_uncertain' }
  | { readonly kind: 'held' };

export type ExecutionReleaseResult =
  | { readonly kind: 'released' }
  | { readonly kind: 'not_eligible' };

export interface ExecutionStart {
  readonly startExecution: (
    input: ExecutionStartInput,
  ) => Effect.Effect<ExecutionStartResult, StorageTransactionError>;
  readonly releaseExecutionStart: (input: {
    readonly actionId: string;
    readonly abandonedBy?: {
      readonly instanceId: string;
      readonly admissionEpoch: number;
      readonly executionGeneration: number;
    };
  }) => Effect.Effect<ExecutionReleaseResult, StorageTransactionError>;
}

type PolicyDocument = Parameters<typeof policyBudgetCapacityRequests>[0]['document'];

export type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

export interface StartContext<
  Dependencies extends FinancialCoordinationDependencies = ExecutionStartDependencies,
> {
  readonly dependencies: Dependencies;
  readonly appendAudit: AppendAudit;
  readonly action: ActionRow;
  readonly plan: StoredPlan;
  readonly nowMilliseconds: number;
  readonly recordedAt: string;
}

export type ExecutionEnding = Pick<ActionTransition, 'state' | 'blocker'> &
  (
    | {
        readonly terminalCause: Exclude<ActionTransition['terminalCause'], 'emergency_stop'>;
        readonly stop?: never;
      }
    | { readonly terminalCause: 'emergency_stop'; readonly stop: HoldingStop }
  );

export type EndingStep = Pick<
  StartContext<FinancialCoordinationDependencies>,
  'dependencies' | 'appendAudit' | 'action' | 'plan' | 'recordedAt'
>;

export interface EndedExecution {
  readonly kind: 'ended';
  readonly action: ActionRow;
}

const KERNEL_ACTOR = 'kernel';

const notEligible = { kind: 'not_eligible' } as const satisfies ExecutionStartResult;

export const restartHoldBlocksUnstartedAction = (
  hold: { readonly held: boolean },
  createdAt: string,
  activatedAt: string,
): boolean => hold.held && !(Date.parse(createdAt) >= Date.parse(activatedAt));

export const executionAudit = (
  start: Pick<StartContext, 'appendAudit' | 'plan' | 'recordedAt'>,
  context: TransactionContext,
  eventType: FinancialAuditEvent,
  evidence: Readonly<Record<string, unknown>>,
): void => {
  start.appendAudit(
    context,
    financialAuditRecord({
      scope: start.plan.workspaceId,
      eventType,
      actorId: KERNEL_ACTOR,
      evidence,
      executionPosture: start.plan.executionPosture,
      recordedAt: start.recordedAt,
    }),
  );
};

const releaseActiveClaim = (
  context: TransactionContext,
  start: Pick<EndingStep, 'dependencies' | 'recordedAt'>,
  actionId: ActionRow['record']['id'],
): void => {
  const { access } = start.dependencies;
  const claim = readActiveClaim(context, { access, actionId });
  if (claim !== null) releaseClaim(context, { access, claim, recordedAt: start.recordedAt });
};

export const endingEvidence = ({ state, terminalCause, blocker, stop }: ExecutionEnding) => ({
  state,
  terminalCause,
  ...(stop === undefined ? {} : { restrictionId: stop.id }),
  ...(terminalCause === 'approval_expired' && blocker !== undefined ? { blocker } : {}),
});

export const endAction = (
  context: TransactionContext,
  start: EndingStep,
  ending: ExecutionEnding,
): EndedExecution => {
  const { access } = start.dependencies;
  const actionId = start.action.record.id;
  const action = transitionAction(context, {
    access,
    actionId,
    expectedVersion: start.action.record.version,
    next: {
      state: ending.state,
      terminalCause: ending.terminalCause,
      pendingReason: null,
      ...(ending.blocker === undefined ? {} : { blocker: ending.blocker }),
    },
    recordedAt: start.recordedAt,
  });
  releaseReservations(context, { access, actionId, recordedAt: start.recordedAt });
  invalidateProposalAssignments(context, { access, actionId, recordedAt: start.recordedAt });
  releaseActiveClaim(context, start, actionId);
  executionAudit(start, context, FINANCIAL_AUDIT_EVENTS.executionEnded, {
    actionId,
    ...endingEvidence(ending),
  });
  return { kind: 'ended', action };
};

type ActionBlocker = NonNullable<ActionRow['blocker']>;

type RollingLimitField = Extract<CapabilityControlField, `limits.rolling${string}`>;

export interface CapabilityControlRequest {
  readonly bindingId: string;
  readonly field: RollingLimitField;
  readonly request: ReservationRequest;
}

export type LiveControlCheck =
  | { readonly kind: 'passed'; readonly requests: readonly CapabilityControlRequest[] }
  | { readonly kind: 'blocked'; readonly blocker: ActionBlocker };

const LIVE_CONTROL_BLOCKER_CODES: readonly unknown[] = [
  'CAPABILITY_CONTROL_WITHDRAWN',
  'VALUATION_WITHDRAWN',
];

export const hasBlockerCode = (blocker: ActionRow['blocker'], codes: readonly unknown[]): boolean =>
  blocker !== null &&
  typeof blocker === 'object' &&
  !Array.isArray(blocker) &&
  codes.includes(blocker.code);

const isLiveControlBlocker = (blocker: ActionRow['blocker']): boolean =>
  hasBlockerCode(blocker, LIVE_CONTROL_BLOCKER_CODES);

export const isBindingBlocker = (blocker: ActionRow['blocker']): boolean =>
  hasBlockerCode(blocker, EXECUTION_PORT_BLOCKERS);

const isClearedAtStart = (blocker: ActionRow['blocker']): boolean =>
  isLiveControlBlocker(blocker) || isBindingBlocker(blocker);

const bindingBlockerMessage = (code: ExecutionPortBlocker, plan: StoredPlan): string => {
  const { bindingId, bindingRevision } = plan.effectFacts;
  switch (code) {
    case 'BINDING_UNAVAILABLE':
      return `binding ${bindingId} is not available`;
    case 'BINDING_DISCONNECTED':
      return `binding ${bindingId} was disconnected`;
    case 'CONNECTOR_REVISION_UNAVAILABLE':
      return `binding ${bindingId} cannot reconcile connector revision ${String(bindingRevision)}`;
    default: {
      const unexpected: never = code;
      throw new TypeError(`unknown binding blocker ${String(unexpected)}`);
    }
  }
};

export const bindingBlocker = (code: ExecutionPortBlocker, plan: StoredPlan): ActionBlocker => ({
  code,
  message: bindingBlockerMessage(code, plan),
  details: { bindingId: plan.effectFacts.bindingId },
});

const blockerReference = (reference: LiveControlReference): Record<string, string> =>
  reference.kind === 'capability_control'
    ? { kind: reference.kind, bindingId: reference.bindingId, field: reference.field }
    : { kind: reference.kind, asset: reference.asset };

export const withdrawnBlocker = (
  control: LiveControlReference,
  controls: readonly LiveControlReference[],
): ActionBlocker => {
  const details = {
    control: blockerReference(control),
    controls: controls.map(blockerReference),
  };
  return control.kind === 'capability_control'
    ? {
        code: 'CAPABILITY_CONTROL_WITHDRAWN',
        message: `${control.field} no longer permits this order`,
        details,
      }
    : {
        code: 'VALUATION_WITHDRAWN',
        message: `the valuation rule for ${control.asset} is no longer enabled`,
        details,
      };
};

export const exhaustedLimitBlocker = ({
  bindingId,
  field,
}: CapabilityControlRequest): ActionBlocker => {
  const control = blockerReference(capabilityControlReference(bindingId, field));
  return {
    code: 'CAPABILITY_CONTROL_WITHDRAWN',
    message: `${field} has no room for this order`,
    details: { control, controls: [control] },
  };
};

const capabilityControlRequests = (
  document: CapabilityControlsDocument,
  facts: EffectFacts,
): CapabilityControlRequest[] => {
  const { rollingNotional, rollingOrderCount } = document.limits;
  const requests: CapabilityControlRequest[] = [];
  if (rollingNotional.kind === 'value') {
    requests.push({
      bindingId: facts.bindingId,
      field: 'limits.rollingNotional',
      request: {
        capacity: {
          kind: 'capability_control',
          ref: capabilityControlCapacityRef(facts.bindingId, 'rollingNotional'),
        },
        notional: facts.worstCaseNotional,
        count: 1,
        notionalLimit: {
          limit: rollingNotional.notional,
          windowMilliseconds: rollingNotional.windowMilliseconds,
        },
      },
    });
  }
  if (rollingOrderCount.kind === 'value') {
    requests.push({
      bindingId: facts.bindingId,
      field: 'limits.rollingOrderCount',
      request: {
        capacity: {
          kind: 'capability_control',
          ref: capabilityControlCapacityRef(facts.bindingId, 'rollingOrderCount'),
        },
        notional: facts.worstCaseNotional,
        count: 1,
        countLimit: {
          limit: rollingOrderCount.count,
          windowMilliseconds: rollingOrderCount.windowMilliseconds,
        },
      },
    });
  }
  return requests;
};

const withoutLiveControls = { kind: 'passed', requests: [] } as const satisfies LiveControlCheck;

export const checkLiveControls = (
  context: TransactionContext,
  input: {
    readonly access: FinancialCoordinationAccess;
    readonly liveControls: { readonly factsFor: LiveControlFactsReader } | undefined;
    readonly plan: StoredPlan;
  },
): LiveControlCheck => {
  const { access, plan } = input;
  const facts = input.liveControls?.factsFor(plan) ?? null;
  if (facts === null) return withoutLiveControls;
  if (
    facts.bindingId !== plan.effectFacts.bindingId ||
    facts.worstCaseNotional !== plan.effectFacts.worstCaseNotional
  ) {
    throw new TypeError('live-control facts must carry the binding and worst case of the plan');
  }
  const failure = liveControlFailure(context, { access, workspaceId: plan.workspaceId, facts });
  if (failure !== null) {
    return { kind: 'blocked', blocker: withdrawnBlocker(failure.control, failure.controls) };
  }
  const read = readCapabilityControls(context, {
    access,
    bindingIds: [facts.bindingId],
    workspaceId: plan.workspaceId,
  })[0];
  if (read?.kind !== 'controls') {
    throw new TypeError(`binding ${facts.bindingId} carries no capability controls`);
  }
  return { kind: 'passed', requests: capabilityControlRequests(read.document, plan.effectFacts) };
};

export const hasRoom = (
  context: TransactionContext,
  input: {
    readonly access: FinancialCoordinationAccess;
    readonly actionId: string;
    readonly request: ReservationRequest;
    readonly now: number;
  },
): boolean => {
  const { request } = input;
  const totals = (windowMilliseconds: number | null) =>
    capacityTotals(context, {
      access: input.access,
      capacity: request.capacity,
      windowMilliseconds,
      now: input.now,
      excludeActionId: input.actionId,
    });
  const notionalFits =
    request.notionalLimit === undefined ||
    compareDecimal(
      addDecimal(totals(request.notionalLimit.windowMilliseconds).notional, request.notional),
      request.notionalLimit.limit,
    ) <= 0;
  const countFits =
    request.countLimit === undefined ||
    totals(request.countLimit.windowMilliseconds).count + request.count <= request.countLimit.limit;
  return notionalFits && countFits;
};

export interface BlockedExecution {
  readonly kind: 'blocked';
  readonly action: ActionRow;
}

export const blockExecution = (
  context: TransactionContext,
  step: EndingStep,
  blocker: ActionBlocker,
): BlockedExecution => {
  const { access } = step.dependencies;
  const { recordedAt } = step;
  const actionId = step.action.record.id;
  const action = recordActionBlocker(context, { access, actionId, blocker, recordedAt });
  const claim = readActiveClaim(context, { access, actionId });
  if (claim !== null) releaseClaim(context, { access, claim, recordedAt });
  const released = releaseReservations(context, { access, actionId, recordedAt });
  if (
    action.record.version !== step.action.record.version ||
    claim !== null ||
    released.length > 0
  ) {
    executionAudit(step, context, FINANCIAL_AUDIT_EVENTS.executionBlocked, { actionId, blocker });
  }
  return { kind: 'blocked', action };
};

const approvalExpired: ExecutionEnding = {
  state: 'cancelled',
  terminalCause: 'approval_expired',
};

const approvalUnproven: ExecutionEnding = {
  ...approvalExpired,
  blocker: {
    code: 'APPROVAL_VALIDITY_MISSING',
    message: 'the approval of this order has no recorded validity, so the order was not sent',
  },
};

const restsOnApproval = {
  pending_selection: false,
  policy_allow: false,
  standing_authorization: false,
  human_approval: true,
} as const satisfies Record<ActionCoverage['kind'], boolean>;

export const approvalEnding = (
  facts: {
    readonly coverageKind: ActionCoverage['kind'];
    readonly approvalValidity: ActionRow['approvalValidity'];
  },
  nowMilliseconds: number,
): ExecutionEnding | null => {
  if (!restsOnApproval[facts.coverageKind]) return null;
  const validity = facts.approvalValidity;
  switch (validity.kind) {
    case 'no_expiry':
      return null;
    case 'expires':
      return Date.parse(validity.validUntil) <= nowMilliseconds ? approvalExpired : null;
    case 'none':
      return approvalUnproven;
    default: {
      const unreachable: never = validity;
      throw new TypeError(`unknown approval validity ${String(unreachable)}`);
    }
  }
};

export type DeadlineOrStop =
  | { readonly kind: 'ended'; readonly ending: ExecutionEnding }
  | { readonly kind: 'held' }
  | { readonly kind: 'clear'; readonly notStopped: NotStopped };

const ended = (ending: ExecutionEnding): DeadlineOrStop => ({ kind: 'ended', ending });

export const deadlineOrStopEnding = (
  context: TransactionContext,
  start: StartContext<FinancialCoordinationDependencies>,
): DeadlineOrStop => {
  const { action, plan, nowMilliseconds } = start;
  if (Date.parse(plan.validUntil) <= nowMilliseconds) {
    return ended({ state: 'plan_stale', terminalCause: 'plan_expired' });
  }
  const approval = approvalEnding(
    { coverageKind: action.record.coverage.kind, approvalValidity: action.approvalValidity },
    nowMilliseconds,
  );
  if (approval !== null) return ended(approval);
  const hold = stopHolding(context, {
    access: start.dependencies.access,
    actionId: action.record.id,
  });
  return hold.kind === 'held' ? hold : { kind: 'clear', notStopped: hold.notStopped };
};

export const policyDeniedEnding = (evaluation: PolicyEvaluation): ExecutionEnding => ({
  state: 'denied',
  terminalCause: 'policy_denied',
  blocker: policyBlocker(evaluation),
});

type CoverageOutcome =
  | {
      readonly kind: 'reserved';
      readonly coverage: ActionCoverage;
      readonly reservations: readonly Reservation[];
    }
  | { readonly kind: 'reroute' }
  | { readonly kind: 'blocked'; readonly blocker: ActionBlocker };

const sameCoverage = (left: ActionCoverage, right: ActionCoverage): boolean =>
  left.kind === right.kind &&
  (left.kind !== 'standing_authorization' ||
    (right.kind === 'standing_authorization' &&
      left.standingAuthorizationId === right.standingAuthorizationId &&
      left.standingAuthorizationVersion === right.standingAuthorizationVersion));

export const proposerSubject = (action: ActionRow): StandingAuthorizationSubject | null =>
  action.principalKind === 'human'
    ? null
    : { principalKind: action.principalKind, principalId: action.principalId };

const selectCoverage = (
  context: TransactionContext,
  start: StartContext,
  input: {
    readonly evaluation: PolicyEvaluation;
    readonly document: PolicyDocument;
    readonly live: Extract<LiveControlCheck, { readonly kind: 'passed' }>;
  },
): CoverageOutcome => {
  const { dependencies, action, plan, nowMilliseconds, recordedAt } = start;
  const { access } = dependencies;
  const actionId = action.record.id;
  const facts = plan.effectFacts;
  const proposer = proposerSubject(action);
  const policyRequests = policyBudgetCapacityRequests({ document: input.document, facts });
  const excludeIds: StandingAuthorizationId[] = [];
  const reserve = (
    coverage: ActionCoverage,
    requests: readonly ReservationRequest[],
  ): CoverageOutcome | null => {
    if (!sameCoverage(coverage, action.record.coverage)) {
      releaseReservations(context, { access, actionId, recordedAt });
    }
    const reserved = reserveCapacity(context, {
      access,
      actionId,
      requests: [...input.live.requests.map((control) => control.request), ...requests],
      now: nowMilliseconds,
      recordedAt,
    });
    if (reserved.kind === 'reserved') {
      return { kind: 'reserved', coverage, reservations: reserved.reservations };
    }
    const exhausted = input.live.requests.find(
      (control) => capacityKey(control.request.capacity) === capacityKey(reserved.capacity),
    );
    return exhausted === undefined
      ? null
      : { kind: 'blocked', blocker: exhaustedLimitBlocker(exhausted) };
  };
  let coverage: ActionCoverage = action.record.coverage;
  for (;;) {
    switch (coverage.kind) {
      case 'human_approval':
        return reserve(coverage, policyRequests) ?? { kind: 'reroute' };
      case 'policy_allow':
        if (input.evaluation.decision !== 'allow') {
          coverage = { kind: 'pending_selection' };
          break;
        }
        return reserve(coverage, policyRequests) ?? { kind: 'reroute' };
      case 'standing_authorization': {
        const grantId = standingAuthorizationId(coverage.standingAuthorizationId);
        const check =
          proposer === null
            ? { kind: 'no_match' as const }
            : checkStandingAuthorizationForCommitment(context, {
                access,
                id: grantId,
                version: coverage.standingAuthorizationVersion,
                facts,
                proposer,
                now: nowMilliseconds,
              });
        const grant =
          check.kind === 'valid'
            ? readStandingAuthorization(context, { access, id: grantId })
            : null;
        const reserved =
          grant === null
            ? null
            : reserve(coverage, [grantCapacityRequest({ grant, facts }), ...policyRequests]);
        if (reserved !== null) return reserved;
        excludeIds.push(grantId);
        coverage = { kind: 'pending_selection' };
        break;
      }
      case 'pending_selection': {
        if (input.evaluation.decision === 'allow') {
          coverage = { kind: 'policy_allow' };
          break;
        }
        const selected =
          proposer === null
            ? null
            : selectStandingAuthorization(context, {
                access,
                facts,
                proposer,
                coverageCutoff: action.coverageCutoff,
                now: nowMilliseconds,
                excludeIds,
                excludeActionId: actionId,
              });
        if (selected === null) return { kind: 'reroute' };
        coverage = {
          kind: 'standing_authorization',
          standingAuthorizationId: selected.id,
          standingAuthorizationVersion: selected.version,
        };
        break;
      }
      default: {
        const unreachable: never = coverage;
        throw new TypeError(`unknown action coverage ${String(unreachable)}`);
      }
    }
  }
};

const reroute = (
  context: TransactionContext,
  start: StartContext,
  claim: ActionClaim,
): ExecutionStartResult => {
  const { dependencies, plan, recordedAt } = start;
  const { access } = dependencies;
  const actionId = start.action.record.id;
  const resolution = resolveProposalRoute(context, {
    access,
    claims: approvalClaimsFor(plan.effectFacts),
  });
  const action = transitionAction(context, {
    access,
    actionId,
    expectedVersion: start.action.record.version,
    next: {
      state: 'awaiting_approval',
      terminalCause: null,
      pendingReason: resolution.kind === 'match' ? null : 'approval_destination_unavailable',
      coverage: { kind: 'human_approval' },
      ...(isClearedAtStart(start.action.blocker) ? { blocker: null } : {}),
    },
    recordedAt,
  });
  const assignment =
    resolution.kind === 'match'
      ? assignForApproval(context, {
          dependencies,
          plan,
          action,
          route: resolution.route,
          cause: 'coverage_reroute',
          recordedAt,
        })
      : null;
  releaseReservations(context, { access, actionId, recordedAt });
  releaseClaim(context, { access, claim, recordedAt });
  executionAudit(start, context, FINANCIAL_AUDIT_EVENTS.executionRerouted, {
    actionId,
    pendingReason: action.record.pendingReason,
    assignmentVersion: assignment === null ? null : assignment.assignmentVersion,
  });
  return { kind: 'rerouted', action };
};

const startOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: ExecutionStartDependencies;
    readonly appendAudit: AppendAudit;
    readonly request: ExecutionStartInput;
    readonly nowMilliseconds: number;
    readonly recordedAt: string;
  },
): ExecutionStartResult => {
  const { dependencies, request, recordedAt } = input;
  const { access } = dependencies;
  const identity = ActionRecordSchema.shape.id.safeParse(request.actionId);
  if (!identity.success) return notEligible;
  const stored = readActionRow(context, access, identity.data);
  if (stored === null || stored.record.state !== 'scheduled') return notEligible;
  if (
    request.restartHold !== undefined &&
    restartHoldBlocksUnstartedAction(
      readRestartHold(context, { access }),
      stored.createdAt,
      request.restartHold.activatedAt,
    )
  ) {
    return { kind: 'held' };
  }
  const plan = readStoredPlan(context, access, stored.record.planId);
  if (plan === null) return notEligible;
  const start: StartContext = {
    dependencies,
    appendAudit: input.appendAudit,
    action: stored,
    plan,
    nowMilliseconds: input.nowMilliseconds,
    recordedAt,
  };
  const early = deadlineOrStopEnding(context, start);
  if (early.kind === 'ended') return endAction(context, start, early.ending);
  if (early.kind === 'held') return { kind: 'held' };
  const eligibility = readClaimEligibility(context, {
    access,
    actionId: stored.record.id,
    admissionEpoch: request.admissionEpoch,
    executionGeneration: request.executionGeneration,
  });
  if (eligibility === 'already_claimed') return { kind: 'already_claimed' };
  if (eligibility === 'not_claimable') return notEligible;
  const resolution = request.portCatalog?.portFor(plan, 'before_attempt') ?? null;
  if (resolution?.kind === 'unavailable') {
    return blockExecution(context, start, bindingBlocker(resolution.blocker, plan));
  }
  const live = checkLiveControls(context, {
    access,
    liveControls: dependencies.liveControls,
    plan,
  });
  if (live.kind === 'blocked') return blockExecution(context, start, live.blocker);
  const exhausted = live.requests.find(
    (control) =>
      !hasRoom(context, {
        access,
        actionId: stored.record.id,
        request: control.request,
        now: input.nowMilliseconds,
      }),
  );
  if (exhausted !== undefined) {
    return blockExecution(context, start, exhaustedLimitBlocker(exhausted));
  }
  const claimed = claimAction(context, {
    access,
    actionId: stored.record.id,
    notStopped: early.notStopped,
    admissionEpoch: request.admissionEpoch,
    executionGeneration: request.executionGeneration,
    instanceId: request.instanceId,
    recordedAt,
  });
  if (claimed.kind === 'already_claimed') return { kind: 'already_claimed' };
  if (claimed.kind === 'not_claimable') return notEligible;
  const { evaluation, document } = evaluateCurrentPolicy(context, {
    access,
    facts: plan.effectFacts,
    pinnedRevision: stored.pinnedPolicyRevision,
    excludeActionId: stored.record.id,
    nowMilliseconds: input.nowMilliseconds,
  });
  if (evaluation.decision === 'deny') {
    return endAction(context, start, policyDeniedEnding(evaluation));
  }
  const outcome = selectCoverage(context, start, {
    evaluation,
    document,
    live,
  });
  if (outcome.kind === 'reroute') return reroute(context, start, claimed.claim);
  if (outcome.kind === 'blocked') return blockExecution(context, start, outcome.blocker);
  const covered = sameCoverage(outcome.coverage, stored.record.coverage)
    ? stored
    : transitionAction(context, {
        access,
        actionId: stored.record.id,
        expectedVersion: stored.record.version,
        next: {
          state: 'scheduled',
          terminalCause: null,
          pendingReason: null,
          coverage: outcome.coverage,
        },
        recordedAt,
      });
  const action = isClearedAtStart(covered.blocker)
    ? recordActionBlocker(context, {
        access,
        actionId: covered.record.id,
        blocker: null,
        recordedAt,
      })
    : covered;
  const coverage = action.record.coverage;
  executionAudit(start, context, FINANCIAL_AUDIT_EVENTS.executionStarted, {
    actionId: action.record.id,
    coverageKind: coverage.kind,
    standingAuthorizationId:
      coverage.kind === 'standing_authorization' ? coverage.standingAuthorizationId : null,
    reservations: outcome.reservations.map((reservation) => ({
      capacityKey: capacityKey(reservation.capacity),
      notional: reservation.notional,
      count: reservation.count,
    })),
  });
  return {
    kind: 'reserved',
    action,
    claim: claimed.claim,
    plan,
    ...(resolution === null ? {} : { port: resolution.port }),
  };
};

const ownUncommittedStart = (
  context: TransactionContext,
  input: {
    readonly dependencies: ExecutionStartDependencies;
    readonly actionId: ActionId;
    readonly abandonedBy: {
      readonly instanceId: string;
      readonly admissionEpoch: number;
      readonly executionGeneration: number;
    };
  },
): boolean => {
  const { access } = input.dependencies;
  const identity = input.actionId;
  const action = readActionRow(context, access, identity);
  if (action === null || action.record.state !== 'scheduled') return false;
  const claim = readActiveClaim(context, { access, actionId: identity });
  if (
    claim === null ||
    claim.instanceId !== input.abandonedBy.instanceId ||
    claim.admissionEpoch !== input.abandonedBy.admissionEpoch ||
    claim.executionGeneration !== input.abandonedBy.executionGeneration
  ) {
    return false;
  }
  const attempts = readActionAttempts(context, { access, actionIds: [identity] }).get(identity);
  return (attempts ?? []).every((attempt) => attempt.kind !== 'submission');
};

export const giveBackStart = (
  context: TransactionContext,
  start: Pick<StartContext, 'appendAudit' | 'plan' | 'recordedAt'> & {
    readonly dependencies: FinancialCoordinationDependencies;
  },
  actionId: ActionId,
): void => {
  const { recordedAt } = start;
  releaseActiveClaim(context, start, actionId);
  releaseReservations(context, { access: start.dependencies.access, actionId, recordedAt });
  executionAudit(start, context, FINANCIAL_AUDIT_EVENTS.executionReleased, { actionId });
};

const releaseOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: ExecutionStartDependencies;
    readonly appendAudit: AppendAudit;
    readonly actionId: ActionId;
    readonly recordedAt: string;
  },
): ExecutionReleaseResult => {
  const { dependencies, recordedAt } = input;
  const { access } = dependencies;
  const identity = input.actionId;
  const action = readActionRow(context, access, identity);
  if (action === null || action.record.state !== 'scheduled') return { kind: 'not_eligible' };
  const plan = readStoredPlan(context, access, action.record.planId);
  if (plan === null) return { kind: 'not_eligible' };
  const { appendAudit } = input;
  giveBackStart(context, { dependencies, appendAudit, plan, recordedAt }, action.record.id);
  return { kind: 'released' };
};

export const asStorageError = (cause: unknown): StorageTransactionError =>
  cause instanceof StorageTransactionError
    ? cause
    : new StorageTransactionError({ kind: 'operation-failed', cause });

export const makeExecutionStart = (dependencies: ExecutionStartDependencies): ExecutionStart => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  return {
    startExecution: (request) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          if (now.kind === 'clock_uncertain') {
            return { kind: 'clock_uncertain' } satisfies ExecutionStartResult;
          }
          return yield* Effect.try({
            try: () =>
              startOnContext(context, {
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
    releaseExecutionStart: ({ actionId, abandonedBy }) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.try({
            try: () => {
              const identity = ActionRecordSchema.shape.id.safeParse(actionId);
              if (!identity.success) {
                return { kind: 'not_eligible' } satisfies ExecutionReleaseResult;
              }
              if (
                abandonedBy !== undefined &&
                !ownUncommittedStart(context, {
                  dependencies,
                  actionId: identity.data,
                  abandonedBy,
                })
              ) {
                return { kind: 'not_eligible' } satisfies ExecutionReleaseResult;
              }
              return releaseOnContext(context, {
                dependencies,
                appendAudit,
                actionId: identity.data,
                recordedAt: now.recordedAt,
              });
            },
            catch: asStorageError,
          });
        }),
      ),
  };
};
