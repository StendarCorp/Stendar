import { Effect } from 'effect';
import {
  isExpiringState,
  listUnstartedActionIds,
  readActionRow,
  readStoredPlan,
  type ActionRow,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId, type StoredPlan } from '../actions/index.js';
import {
  emergencyScopeWorkspace,
  latestEventForScope,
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
  type EmergencyActionSubject,
  type EmergencyPrincipal,
  type EmergencyScope,
} from '../authority/emergency/index.js';
import { canonicalJsonSha256 } from '../contracts/index.js';
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../identity/index.js';
import {
  VerifiedPrincipalContextSchema,
  verifiedPrincipalId,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import { asStorageError, endAction, endedByStop, type AppendAudit } from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialCoordinationAccess,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { holdingFailures } from './outcome-recording.js';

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
      readonly cancelledActionIds: readonly ActionId[] | null;
      readonly replayed: boolean;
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

export const PAIRED_PHONE_STOP_CONTRACT = 'paired-phone.emergency-stop.v1' as const;

export const PAIRED_PHONE_STOP_CONTRACT_DIGEST = canonicalJsonSha256({
  route: PAIRED_PHONE_STOP_CONTRACT,
});

const HELD_WORK = 'stopped work was not cancelled; it cannot start while the stop is in force';

const unknownStop = { kind: 'unknown' } as const;
const forbiddenStop = { kind: 'forbidden' } as const;
const idempotencyMismatch = { kind: 'rejected', reason: 'idempotency-mismatch' } as const;

export const emergencyPrincipal = (principal: VerifiedPrincipalContext): EmergencyPrincipal =>
  principal.kind === 'human-session'
    ? { principalKind: 'human', principalId: principal.humanId }
    : { principalKind: principal.principalKind, principalId: principal.principalId };

const readSubject = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  id: ActionId,
): {
  readonly action: ActionRow;
  readonly plan: StoredPlan;
  readonly subject: EmergencyActionSubject;
} => {
  const action = readActionRow(context, access, id);
  if (action === null) throw new ActionsStoredFactError({ fact: 'action', id });
  const plan = readStoredPlan(context, access, action.record.planId);
  if (plan === null) throw new ActionsStoredFactError({ fact: 'plan', id: action.record.planId });
  return {
    action,
    plan,
    subject: {
      workspaceId: plan.workspaceId,
      bindingId: plan.effectFacts.bindingId,
      principalKind: action.principalKind,
      principalId: action.principalId,
    },
  };
};

const placeUnderStop = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  { id, scope }: { readonly id: ActionId; readonly scope: EmergencyScope },
): { readonly kind: 'inside' | 'outside' | 'unreadable' } => {
  try {
    const { subject } = readSubject(context, access, id);
    return { kind: restrictionAppliesTo(scope, subject) ? 'inside' : 'outside' };
  } catch {
    return { kind: 'unreadable' };
  }
};

export const listWaitingUnderStop = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  scope: EmergencyScope,
): readonly ActionId[] =>
  listUnstartedActionIds(context, { access }).filter(
    (id) => placeUnderStop(context, access, { id, scope }).kind !== 'outside',
  );

const cancelIfStopped = (
  context: TransactionContext,
  step: Pick<StopStep, 'dependencies' | 'appendAudit' | 'recordedAt'>,
  { id, scopeKey }: { readonly id: ActionId; readonly scopeKey: string },
): readonly ActionId[] => {
  const { access } = step.dependencies;
  const { action, plan, subject } = readSubject(context, access, id);
  if (!isExpiringState(action.record.state)) return [];
  const latest = latestEventForScope(context, access, scopeKey);
  if (latest?.event !== 'stop' || !restrictionAppliesTo(latest.scope, subject)) return [];
  endAction(context, { ...step, action, plan }, endedByStop(latest.id));
  return [id];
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
  return {
    kind: 'stopped',
    restriction,
    cancelledActionIds: null,
    replayed: false,
  };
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
  const writeAt = <A>(write: (context: TransactionContext, recordedAt: string) => A) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const { recordedAt } = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: () => write(context, recordedAt),
          catch: asStorageError,
        });
      }),
    );
  const cancelWaiting = (
    scopeKey: string,
  ): Effect.Effect<readonly ActionId[] | null, StorageTransactionError> =>
    holdingFailures(
      Effect.gen(function* () {
        const waiting = yield* resource.read((context) =>
          Effect.try({
            try: () => listUnstartedActionIds(context, { access }),
            catch: asStorageError,
          }),
        );
        const ended = yield* Effect.forEach(waiting, (id) =>
          holdingFailures<readonly ActionId[] | null, StorageTransactionError, never>(
            writeAt((context, recordedAt) =>
              cancelIfStopped(context, { dependencies, appendAudit, recordedAt }, { id, scopeKey }),
            ),
            { whenHeld: null, message: HELD_WORK, annotations: { actionId: id } },
          ),
        );
        return ended.includes(null) ? null : ended.flatMap((ids) => ids ?? []);
      }),
      { whenHeld: null, message: HELD_WORK },
    );
  const stop = (
    step: (recordedAt: string) => StopStep,
  ): Effect.Effect<EmergencyStopResult, StorageTransactionError> =>
    Effect.gen(function* () {
      const decision = yield* writeAt((context, recordedAt) =>
        decideOnContext(context, step(recordedAt)),
      );
      if (decision.kind !== 'stopped') return decision;
      const cancelledActionIds = yield* cancelWaiting(decision.restriction.scopeKey);
      return decision.replayed ? decision : { ...decision, cancelledActionIds };
    });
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
