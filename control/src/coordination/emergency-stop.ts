import { Effect } from 'effect';
import {
  listNonTerminalActions,
  readActiveClaim,
  readStoredPlan,
  releaseClaim,
  transitionAction,
  type ActionRow,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId } from '../actions/index.js';
import {
  emergencyScopeWorkspace,
  lookupEmergencyEvent,
  recordStopEvent,
  resolveStopAuthority,
  type EmergencyEvent,
  type EmergencyEventAuthority,
  type EmergencyRestriction,
} from '../authority/emergency/assembly.js';
import {
  EmergencyScopeSchema,
  emergencyScopeKey,
  restrictionAppliesTo,
  type EmergencyPrincipal,
  type EmergencyScope,
} from '../authority/emergency/index.js';
import { invalidateProposalAssignments } from '../authority/proposals/assembly.js';
import { releaseReservations } from '../authority/reservations/assembly.js';
import { canonicalJsonSha256 } from '../contracts/index.js';
import {
  VerifiedPrincipalContextSchema,
  verifiedPrincipalId,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import { asStorageError, type AppendAudit } from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialCoordinationDependencies,
} from './financial-support.js';

export type EmergencyStopDependencies = FinancialCoordinationDependencies;

export interface EmergencyStopInput {
  readonly principal: unknown;
  readonly scope: unknown;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
}

export type EmergencyStopResult =
  | {
      readonly kind: 'stopped';
      readonly restriction: EmergencyRestriction;
      readonly cancelledActionIds: readonly ActionId[];
      readonly replayed: false;
    }
  | {
      readonly kind: 'stopped';
      readonly restriction: EmergencyRestriction;
      readonly cancelledActionIds: null;
      readonly replayed: true;
    }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'rejected'; readonly reason: 'idempotency-mismatch' };

export interface EmergencyStop {
  readonly emergencyStop: (
    input: EmergencyStopInput,
  ) => Effect.Effect<EmergencyStopResult, StorageTransactionError>;
}

interface StopStep {
  readonly dependencies: EmergencyStopDependencies;
  readonly appendAudit: AppendAudit;
  readonly principal: VerifiedPrincipalContext;
  readonly actor: EmergencyPrincipal;
  readonly scope: EmergencyScope;
  readonly request: EmergencyStopInput;
  readonly recordedAt: string;
}

type RecognizedStopStep = StopStep & { readonly auditWorkspace: string };

const UNSTARTED_STATES: ReadonlySet<ActionRow['record']['state']> = new Set([
  'awaiting_approval',
  'scheduled',
]);

const unknownStop = { kind: 'unknown' } as const;
const forbiddenStop = { kind: 'forbidden' } as const;
const idempotencyMismatch = { kind: 'rejected', reason: 'idempotency-mismatch' } as const;

export const emergencyPrincipal = (principal: VerifiedPrincipalContext): EmergencyPrincipal =>
  principal.kind === 'human-session'
    ? { principalKind: 'human', principalId: principal.humanId }
    : { principalKind: principal.principalKind, principalId: principal.principalId };

const isStopEvent = (event: EmergencyEvent): event is EmergencyRestriction =>
  event.event === 'stop';

const compareIds = (left: ActionId, right: ActionId): number =>
  left < right ? -1 : left > right ? 1 : 0;

const unstartedInScope = (context: TransactionContext, step: StopStep): ActionRow[] => {
  const { access } = step.dependencies;
  return listNonTerminalActions(context, { access })
    .filter((action) => UNSTARTED_STATES.has(action.record.state))
    .filter((action) => {
      const plan = readStoredPlan(context, access, action.record.planId);
      if (plan === null) {
        throw new ActionsStoredFactError({ fact: 'plan', id: action.record.planId });
      }
      return restrictionAppliesTo(step.scope, {
        workspaceId: plan.workspaceId,
        bindingId: plan.effectFacts.bindingId,
        principalKind: action.principalKind,
        principalId: action.principalId,
      });
    })
    .sort((left, right) => compareIds(left.record.id, right.record.id));
};

const cancelUnstarted = (context: TransactionContext, step: StopStep, action: ActionRow): void => {
  const { access } = step.dependencies;
  const { recordedAt } = step;
  const actionId = action.record.id;
  transitionAction(context, {
    access,
    actionId,
    expectedVersion: action.record.version,
    next: { state: 'cancelled', terminalCause: 'emergency_stop', pendingReason: null },
    recordedAt,
  });
  releaseReservations(context, { access, actionId, recordedAt });
  invalidateProposalAssignments(context, { access, actionId, recordedAt });
  const claim = readActiveClaim(context, { access, actionId });
  if (claim !== null) releaseClaim(context, { access, claim, recordedAt });
};

const lookupStop = (context: TransactionContext, step: StopStep): EmergencyStopResult | null => {
  const existing = lookupEmergencyEvent(context, {
    access: step.dependencies.access,
    principal: step.actor,
    workspaceId: step.principal.workspaceId,
    operationContractDigest: step.request.operationContractDigest,
    idempotencyKey: step.request.idempotencyKey,
  });
  if (existing === null) return null;
  const intentDigest = canonicalJsonSha256({ scopeKey: emergencyScopeKey(step.scope) });
  return isStopEvent(existing) && existing.idempotency.intentDigest === intentDigest
    ? { kind: 'stopped', restriction: existing, cancelledActionIds: null, replayed: true }
    : idempotencyMismatch;
};

const stopOnContext = (
  context: TransactionContext,
  step: RecognizedStopStep,
  authority: EmergencyEventAuthority,
): EmergencyStopResult => {
  const { access } = step.dependencies;
  const restriction = recordStopEvent(context, {
    access,
    scope: step.scope,
    actor: step.actor,
    authority,
    idempotency: {
      workspaceId: step.principal.workspaceId,
      operationContractDigest: step.request.operationContractDigest,
      idempotencyKey: step.request.idempotencyKey,
      callerRequestId: step.request.callerRequestId,
    },
    recordedAt: step.recordedAt,
  });
  const unstarted = unstartedInScope(context, step);
  for (const action of unstarted) cancelUnstarted(context, step, action);
  step.appendAudit(
    context,
    financialAuditRecord({
      scope: step.auditWorkspace,
      eventType: FINANCIAL_AUDIT_EVENTS.emergencyStopped,
      actorId: verifiedPrincipalId(step.principal),
      evidence: {
        restrictionId: restriction.id,
        scopeKey: restriction.scopeKey,
        authoritySource: authority.kind,
        cancelled: unstarted.map((action) => ({
          actionId: action.record.id,
          executionPosture: action.executionPosture,
        })),
      },
      recordedAt: step.recordedAt,
    }),
  );
  return {
    kind: 'stopped',
    restriction,
    cancelledActionIds: unstarted.map((action) => action.record.id),
    replayed: false,
  };
};

const decideOnContext = (context: TransactionContext, step: StopStep): EmergencyStopResult => {
  const auditWorkspace = emergencyScopeWorkspace(context, {
    access: step.dependencies.access,
    scope: step.scope,
  });
  if (auditWorkspace === null) return unknownStop;
  const authority = resolveStopAuthority(context, {
    access: step.dependencies.access,
    principal: step.actor,
    scope: step.scope,
  });
  if (authority.kind === 'none') {
    return step.actor.principalKind === 'human' ? forbiddenStop : unknownStop;
  }
  return (
    lookupStop(context, step) ?? stopOnContext(context, { ...step, auditWorkspace }, authority)
  );
};

export const makeEmergencyStop = (dependencies: EmergencyStopDependencies): EmergencyStop => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const emergencyStop: EmergencyStop['emergencyStop'] = (request) => {
    const principal = VerifiedPrincipalContextSchema.safeParse(request.principal);
    const scope = EmergencyScopeSchema.safeParse(request.scope);
    if (!principal.success || !scope.success) return Effect.succeed(unknownStop);
    return resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: () =>
            decideOnContext(context, {
              dependencies,
              appendAudit,
              principal: principal.data,
              actor: emergencyPrincipal(principal.data),
              scope: scope.data,
              request,
              recordedAt: now.recordedAt,
            }),
          catch: asStorageError,
        });
      }),
    );
  };
  return { emergencyStop };
};
