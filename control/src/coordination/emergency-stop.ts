import { Effect, Fiber, type Scope } from 'effect';
import { z } from 'zod';
import {
  isExpiringState,
  listUnstartedActions,
  readActionRow,
  readStoredPlan,
  type ActionRow,
  type UnstartedAction,
} from '../actions/assembly.js';
import { ActionsStoredFactError, actionId, type ActionId } from '../actions/index.js';
import {
  emergencyScopeWorkspace,
  EmergencyStoredFactError,
  isStopInForce,
  lookupStopEvent,
  recordStopEvent,
  resolveStopAuthority,
  stopAuthorityHolds,
  type EmergencyEventAuthority,
  type HeldWork,
  type StopInForce,
} from '../authority/emergency/assembly.js';
import {
  isAuditRecordIdTaken,
  stopRequestRecordId,
} from '../authority/emergency/audited-events.js';
import type { MessagingChannelId } from '../authority/messaging/index.js';
import {
  EmergencyScopeSchema,
  emergencyScopeKey,
  placeUnderScope,
  type EmergencyNewStopReason,
  type EmergencyPrincipal,
  type EmergencyScope,
  type ScopePlace,
} from '../authority/emergency/index.js';
import { readAuditChainFrom } from '../audit/assembly.js';
import { canonicalJsonSha256 } from '../contracts/index.js';
import type { StoredValue } from '../contracts/stored-value.js';
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../identity/index.js';
import {
  VerifiedPrincipalContextSchema,
  verifiedPrincipalId,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import {
  asStorageError,
  endAction,
  endedByStop,
  requireEndable,
  type AppendAudit,
} from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialCoordinationAccess,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { holdingFailures } from './outcome-recording.js';

export type EmergencyStopDependencies = FinancialCoordinationDependencies & {
  readonly cancelling: Scope.Scope;
};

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
      readonly restriction: StopInForce;
      readonly cancelledActionIds: readonly ActionId[] | null;
      readonly replayed: boolean;
    }
  | {
      readonly kind: 'needs_new_stop';
      readonly scopeKey: string;
      readonly reason: EmergencyNewStopReason;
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

const EndedByStopSchema = z.object({
  actionId: z.string(),
  restrictionId: z.string().optional(),
});

const HELD_WORK = 'stopped work was not cancelled; it cannot start while the stop is in force';

const UNCOUNTED_WORK = 'what a stop cancelled could not be read from the audit log';

const unknownStop = { kind: 'unknown' } as const;
const needsNewStop = (scopeKey: string, reason: EmergencyNewStopReason) => ({
  kind: 'needs_new_stop' as const,
  scopeKey,
  reason,
});
const forbiddenStop = { kind: 'forbidden' } as const;
const idempotencyMismatch = { kind: 'rejected', reason: 'idempotency-mismatch' } as const;

export const emergencyPrincipal = (principal: VerifiedPrincipalContext): EmergencyPrincipal =>
  principal.kind === 'human-session'
    ? { principalKind: 'human', principalId: principal.humanId }
    : { principalKind: principal.principalKind, principalId: principal.principalId };

const readAction = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  id: ActionId,
): ActionRow => {
  const action = readActionRow(context, access, id);
  if (action === null) throw new ActionsStoredFactError({ fact: 'action', id });
  return action;
};

const unstarted = (action: ActionRow): UnstartedAction => ({
  id: { kind: 'read', value: action.record.id },
  planId: { kind: 'read', value: action.record.planId },
  workspaceId: { kind: 'read', value: action.workspaceId },
  principalKind: { kind: 'read', value: action.principalKind },
  principalId: { kind: 'read', value: action.principalId },
});

const placeAction = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  { action, scope }: { readonly action: UnstartedAction; readonly scope: EmergencyScope },
): ScopePlace =>
  placeUnderScope(scope, {
    ...action,
    readBindingId: () => {
      if (action.planId.kind === 'unreadable') return action.planId;
      try {
        const plan = readStoredPlan(context, access, action.planId.value);
        return plan === null
          ? { kind: 'unreadable' }
          : { kind: 'read', value: plan.effectFacts.bindingId };
      } catch {
        return { kind: 'unreadable' };
      }
    },
  });

const readEndable = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  { id }: UnstartedAction,
): StoredValue<ActionId> => {
  if (id.kind === 'unreadable') return id;
  try {
    requireEndable(context, access, readAction(context, access, id.value));
    return id;
  } catch {
    return { kind: 'unreadable' };
  }
};

const readableIds = (ids: readonly StoredValue<ActionId>[]): readonly ActionId[] =>
  ids.flatMap((id) => (id.kind === 'read' ? [id.value] : []));

export const listHeldUnderStop = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  scope: EmergencyScope,
): HeldWork => {
  const placed = listUnstartedActions(context, { access }).map((action) => ({
    action,
    place: placeAction(context, access, { action, scope }),
  }));
  const inside = placed.filter(({ place }) => place === 'inside').map(({ action }) => action);
  const checked = inside.map((action) => ({
    id: action.id,
    endable: readEndable(context, access, action),
  }));
  const unreadable = checked.filter(({ endable }) => endable.kind === 'unreadable');
  return {
    waitingActionIds: readableIds(checked.map(({ endable }) => endable)),
    unreadableActionIds: readableIds(unreadable.map(({ id }) => id)),
    unreadableActionCount: unreadable.length,
    unplacedActionCount: placed.filter(({ place }) => place === 'unknown').length,
  };
};

const cancelIfStopped = (
  context: TransactionContext,
  step: Pick<StopStep, 'dependencies' | 'appendAudit' | 'recordedAt'>,
  { id, restriction }: { readonly id: ActionId; readonly restriction: StopInForce },
): void => {
  const { access } = step.dependencies;
  const action = readAction(context, access, id);
  if (!isExpiringState(action.record.state)) return;
  if (!isStopInForce(context, access, restriction)) return;
  const { scope } = restriction;
  if (placeAction(context, access, { action: unstarted(action), scope }) !== 'inside') return;
  endAction(context, { ...step, action }, endedByStop(restriction.id));
};

type StopDecision =
  | {
      readonly kind: 'recorded';
      readonly restriction: StopInForce;
      readonly stopRecordId: string;
    }
  | { readonly kind: 'answered'; readonly answer: EmergencyStopResult };

const answered = (answer: EmergencyStopResult): StopDecision => ({ kind: 'answered', answer });

const currentAuthority = (
  context: TransactionContext,
  step: StopStep,
): EmergencyEventAuthority | null => {
  const { access } = step.dependencies;
  const authority =
    step.authority ??
    resolveStopAuthority(context, { access, principal: step.actor, scope: step.scope });
  return authority.kind !== 'none' &&
    stopAuthorityHolds(context, access, { actor: step.actor, scope: step.scope, authority })
    ? authority
    : null;
};

const earlierAnswer = (context: TransactionContext, step: StopStep): EmergencyStopResult | null => {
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
    case 'not-in-force':
      return needsNewStop(emergencyScopeKey(step.scope), use.reason);
    case 'in-force':
      return {
        kind: 'stopped',
        restriction: use.restriction,
        cancelledActionIds: null,
        replayed: true,
      };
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
): StopDecision => {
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
  const requestRecordId = stopRequestRecordId({
    principal: step.actor,
    workspaceId: step.workspaceId,
    idempotencyKey: step.request.idempotencyKey,
  });
  const stopRecord = financialAuditRecord({
    ...(isAuditRecordIdTaken(context, { access, id: requestRecordId })
      ? {}
      : { id: requestRecordId }),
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
  });
  step.appendAudit(context, stopRecord);
  if (!isStopInForce(context, access, restriction)) {
    throw new EmergencyStoredFactError({ fact: 'restriction', id: restriction.scopeKey });
  }
  return { kind: 'recorded', restriction, stopRecordId: stopRecord.id };
};

const decideOnContext = (context: TransactionContext, step: StopStep): StopDecision => {
  const auditWorkspace = emergencyScopeWorkspace(context, {
    access: step.dependencies.access,
    scope: step.scope,
  });
  if (auditWorkspace === null) return answered(unknownStop);
  const earlier = earlierAnswer(context, step);
  if (earlier !== null) return answered(earlier);
  const authority = currentAuthority(context, step);
  if (authority === null) {
    return answered(step.actor.principalKind === 'human' ? forbiddenStop : unknownStop);
  }
  return stopOnContext(context, { ...step, auditWorkspace }, authority);
};

export const makeEmergencyStop = (dependencies: EmergencyStopDependencies): EmergencyStop => {
  const { resource, access, clock, cancelling } = dependencies;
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
  const readOnce = <A>(read: (context: TransactionContext) => A) =>
    resource.read((context) => Effect.try({ try: () => read(context), catch: asStorageError }));
  const cancelWaiting = (
    restriction: StopInForce,
  ): Effect.Effect<'finished' | 'unfinished', StorageTransactionError> =>
    Effect.gen(function* () {
      const { scope } = restriction;
      const covered = yield* readOnce((context) =>
        listUnstartedActions(context, { access })
          .map((action) => ({ action, place: placeAction(context, access, { action, scope }) }))
          .filter(({ place }) => place !== 'outside'),
      );
      const ids = readableIds(
        covered.flatMap(({ action, place }) => (place === 'inside' ? [action.id] : [])),
      );
      const passed = yield* Effect.forEach(ids, (id) =>
        holdingFailures<'finished' | 'unfinished', StorageTransactionError, never>(
          writeAt((context, recordedAt) => {
            cancelIfStopped(
              context,
              { dependencies, appendAudit, recordedAt },
              { id, restriction },
            );
            return 'finished' as const;
          }),
          { whenHeld: 'unfinished', message: HELD_WORK, annotations: { actionId: id } },
        ),
      );
      return ids.length < covered.length || passed.includes('unfinished')
        ? 'unfinished'
        : 'finished';
    });
  const readEnded = (
    context: TransactionContext,
    restriction: StopInForce,
    stopRecordId: string,
  ): readonly ActionId[] =>
    readAuditChainFrom(context, { access, recordId: stopRecordId }).flatMap((record) => {
      if (record.eventType !== FINANCIAL_AUDIT_EVENTS.executionEnded) return [];
      const ended = EndedByStopSchema.parse(record.evidence);
      return ended.restrictionId === restriction.id ? [actionId(ended.actionId)] : [];
    });
  const stoppedAnswer = (
    restriction: StopInForce,
    cancelledActionIds: readonly ActionId[] | null,
  ): EmergencyStopResult => ({
    kind: 'stopped',
    restriction,
    cancelledActionIds,
    replayed: false,
  });
  const answerFor = (
    restriction: StopInForce,
    stopRecordId: string,
    pass: 'finished' | 'unfinished',
  ): Effect.Effect<EmergencyStopResult, StorageTransactionError> =>
    resource.read((context) =>
      Effect.gen(function* () {
        const isInForce = yield* Effect.try({
          try: () => isStopInForce(context, access, restriction),
          catch: asStorageError,
        });
        if (!isInForce) return needsNewStop(restriction.scopeKey, 'lifted');
        if (pass === 'unfinished') return stoppedAnswer(restriction, null);
        const ended = Effect.try({
          try: (): readonly ActionId[] | null => readEnded(context, restriction, stopRecordId),
          catch: asStorageError,
        });
        return stoppedAnswer(
          restriction,
          yield* holdingFailures(ended, { whenHeld: null, message: UNCOUNTED_WORK }),
        );
      }),
    );
  const cancelAndAnswer = (
    restriction: StopInForce,
    stopRecordId: string,
  ): Effect.Effect<EmergencyStopResult, StorageTransactionError> =>
    holdingFailures(
      Effect.gen(function* () {
        const pass = yield* cancelWaiting(restriction);
        return yield* answerFor(restriction, stopRecordId, pass);
      }),
      { whenHeld: stoppedAnswer(restriction, null), message: HELD_WORK },
    );
  const stop = (
    step: (recordedAt: string) => StopStep,
  ): Effect.Effect<EmergencyStopResult, StorageTransactionError> =>
    Effect.gen(function* () {
      const outcome = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const decision = yield* writeAt((context, recordedAt) =>
            decideOnContext(context, step(recordedAt)),
          );
          if (decision.kind === 'answered') return decision;
          const { kind, restriction, stopRecordId } = decision;
          return {
            kind,
            answer: yield* Effect.forkIn(cancelAndAnswer(restriction, stopRecordId), cancelling),
          };
        }),
      );
      return outcome.kind === 'answered' ? outcome.answer : yield* Fiber.join(outcome.answer);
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
