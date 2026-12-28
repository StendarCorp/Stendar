import { Effect } from 'effect';
import {
  listNonTerminalActions,
  readActiveClaim,
  readStoredPlan,
  releaseClaim,
  transitionAction,
  type ActionRow,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId, type StoredPlan } from '../actions/index.js';
import {
  emergencyScopeWorkspace,
  lookupStopEvent,
  recordStopEvent,
  resolveStopAuthority,
  stopAuthorityHolds,
  type EmergencyEventAuthority,
  type EmergencyRestriction,
} from '../authority/emergency/assembly.js';
import type { MessagingChannelId } from '../authority/messaging/index.js';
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
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../identity/index.js';
import {
  VerifiedPrincipalContextSchema,
  verifiedPrincipalId,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import { asStorageError, executionAudit, type AppendAudit } from './execution-start.js';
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

export interface PairedPhoneStopInput {
  readonly humanId: HumanId;
  readonly messagingChannelId: MessagingChannelId;
  readonly phoneName: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
}

export interface EmergencyStop {
  readonly emergencyStop: (
    input: EmergencyStopInput,
  ) => Effect.Effect<EmergencyStopResult, StorageTransactionError>;
  readonly emergencyStopFromPairedPhone: (
    input: PairedPhoneStopInput,
  ) => Effect.Effect<EmergencyStopResult, StorageTransactionError>;
}

interface StopRequest {
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
}

interface StopStep {
  readonly dependencies: EmergencyStopDependencies;
  readonly appendAudit: AppendAudit;
  readonly workspaceId: string;
  readonly actorId: string | null;
  readonly actor: EmergencyPrincipal;
  readonly scope: EmergencyScope;
  readonly request: StopRequest;
  readonly authority: EmergencyEventAuthority | null;
  readonly phone: { readonly messagingChannelId: MessagingChannelId; readonly name: string } | null;
  readonly recordedAt: string;
}

type RecognizedStopStep = StopStep & { readonly auditWorkspace: string };

const UNSTARTED_STATES: ReadonlySet<ActionRow['record']['state']> = new Set([
  'awaiting_approval',
  'scheduled',
]);

export const PAIRED_PHONE_STOP_CONTRACT = 'paired-phone.emergency-stop.v1' as const;

export const PAIRED_PHONE_STOP_CONTRACT_DIGEST = canonicalJsonSha256({
  route: PAIRED_PHONE_STOP_CONTRACT,
});

const unknownStop = { kind: 'unknown' } as const;
const forbiddenStop = { kind: 'forbidden' } as const;
const idempotencyMismatch = { kind: 'rejected', reason: 'idempotency-mismatch' } as const;

export const emergencyPrincipal = (principal: VerifiedPrincipalContext): EmergencyPrincipal =>
  principal.kind === 'human-session'
    ? { principalKind: 'human', principalId: principal.humanId }
    : { principalKind: principal.principalKind, principalId: principal.principalId };

const compareIds = (left: ActionId, right: ActionId): number =>
  left < right ? -1 : left > right ? 1 : 0;

interface UnstartedAction {
  readonly action: ActionRow;
  readonly plan: StoredPlan;
}

const listUnstarted = (context: TransactionContext, step: StopStep): ActionRow[] =>
  listNonTerminalActions(context, { access: step.dependencies.access })
    .filter((action) => UNSTARTED_STATES.has(action.record.state))
    .sort((left, right) => compareIds(left.record.id, right.record.id));

const planInScope = (
  context: TransactionContext,
  step: StopStep,
  action: ActionRow,
): StoredPlan | null => {
  const plan = readStoredPlan(context, step.dependencies.access, action.record.planId);
  if (plan === null) {
    throw new ActionsStoredFactError({ fact: 'plan', id: action.record.planId });
  }
  return restrictionAppliesTo(step.scope, {
    workspaceId: plan.workspaceId,
    bindingId: plan.effectFacts.bindingId,
    principalKind: action.principalKind,
    principalId: action.principalId,
  })
    ? plan
    : null;
};

const cancelUnstarted = (
  context: TransactionContext,
  step: Pick<StopStep, 'dependencies' | 'appendAudit' | 'recordedAt'>,
  { action, plan }: UnstartedAction,
  restrictionId: EmergencyRestriction['id'],
): ActionId => {
  const { access } = step.dependencies;
  const { recordedAt } = step;
  const actionId = action.record.id;
  const { record } = transitionAction(context, {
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
  executionAudit({ ...step, plan }, context, FINANCIAL_AUDIT_EVENTS.executionEnded, {
    actionId,
    state: record.state,
    terminalCause: record.terminalCause,
    restrictionId,
  });
  return actionId;
};

const lookupStop = (context: TransactionContext, step: StopStep): EmergencyStopResult | null => {
  const use = lookupStopEvent(context, {
    access: step.dependencies.access,
    principal: step.actor,
    scope: step.scope,
    workspaceId: step.workspaceId,
    idempotencyKey: step.request.idempotencyKey,
  });
  switch (use.kind) {
    case 'unused':
      return null;
    case 'bound-to-other-scope':
      return idempotencyMismatch;
    case 'recorded':
      return use.restriction.idempotency.intentDigest ===
        canonicalJsonSha256({ scopeKey: emergencyScopeKey(step.scope) }) &&
        use.restriction.idempotency.operationContractDigest === step.request.operationContractDigest
        ? {
            kind: 'stopped',
            restriction: use.restriction,
            cancelledActionIds: null,
            replayed: true,
          }
        : idempotencyMismatch;
    default: {
      const unreachable: never = use;
      throw new TypeError(`unknown stop key use ${String(unreachable)}`);
    }
  }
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
      workspaceId: step.workspaceId,
      operationContractDigest: step.request.operationContractDigest,
      idempotencyKey: step.request.idempotencyKey,
      callerRequestId: step.request.callerRequestId,
    },
    recordedAt: step.recordedAt,
  });
  access.execute(context, 'SAVEPOINT emergency_stop_records');
  step.appendAudit(
    context,
    financialAuditRecord({
      scope: step.auditWorkspace,
      eventType: FINANCIAL_AUDIT_EVENTS.emergencyStopped,
      actorId: step.actorId,
      evidence: {
        restrictionId: restriction.id,
        scopeKey: restriction.scopeKey,
        authoritySource: authority.kind,
        ...(step.phone === null
          ? {}
          : { messagingChannelId: step.phone.messagingChannelId, phoneName: step.phone.name }),
      },
      recordedAt: step.recordedAt,
    }),
  );
  const cancelledActionIds = listUnstarted(context, step).flatMap((action) => {
    const plan = planInScope(context, step, action);
    return plan === null ? [] : [cancelUnstarted(context, step, { action, plan }, restriction.id)];
  });
  access.execute(context, 'RELEASE emergency_stop_records');
  return { kind: 'stopped', restriction, cancelledActionIds, replayed: false };
};

const decideOnContext = (context: TransactionContext, step: StopStep): EmergencyStopResult => {
  const auditWorkspace = emergencyScopeWorkspace(context, {
    access: step.dependencies.access,
    scope: step.scope,
  });
  if (auditWorkspace === null) return unknownStop;
  const replay = lookupStop(context, step);
  if (replay !== null) return replay;
  const authority =
    step.authority ??
    resolveStopAuthority(context, {
      access: step.dependencies.access,
      principal: step.actor,
      scope: step.scope,
    });
  if (
    authority.kind === 'none' ||
    !stopAuthorityHolds(context, step.dependencies.access, {
      actor: step.actor,
      scope: step.scope,
      authority,
    })
  ) {
    return step.actor.principalKind === 'human' ? forbiddenStop : unknownStop;
  }
  return stopOnContext(context, { ...step, auditWorkspace }, authority);
};

export const makeEmergencyStop = (dependencies: EmergencyStopDependencies): EmergencyStop => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const stop = (
    step: (recordedAt: string) => StopStep,
  ): Effect.Effect<EmergencyStopResult, StorageTransactionError> =>
    resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: () => decideOnContext(context, step(now.recordedAt)),
          catch: asStorageError,
        });
      }),
    );
  const emergencyStop: EmergencyStop['emergencyStop'] = (request) => {
    const principal = VerifiedPrincipalContextSchema.safeParse(request.principal);
    const scope = EmergencyScopeSchema.safeParse(request.scope);
    if (!principal.success || !scope.success) return Effect.succeed(unknownStop);
    return stop((recordedAt) => ({
      dependencies,
      appendAudit,
      workspaceId: principal.data.workspaceId,
      actorId: verifiedPrincipalId(principal.data),
      actor: emergencyPrincipal(principal.data),
      scope: scope.data,
      request,
      authority: null,
      phone: null,
      recordedAt,
    }));
  };
  const emergencyStopFromPairedPhone: EmergencyStop['emergencyStopFromPairedPhone'] = (request) =>
    stop((recordedAt) => ({
      dependencies,
      appendAudit,
      workspaceId: DEFAULT_WORKSPACE_ID,
      actorId: request.humanId,
      actor: { principalKind: 'human', principalId: request.humanId },
      scope: { kind: 'global' },
      request: {
        idempotencyKey: request.idempotencyKey,
        callerRequestId: request.callerRequestId,
        operationContractDigest: PAIRED_PHONE_STOP_CONTRACT_DIGEST,
      },
      authority: { kind: 'paired_phone', messagingChannelId: request.messagingChannelId },
      phone: { messagingChannelId: request.messagingChannelId, name: request.phoneName },
      recordedAt,
    }));
  return { emergencyStop, emergencyStopFromPairedPhone };
};
