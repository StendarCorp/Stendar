import { Context, Effect, Fiber, Scope } from 'effect';
import type { WaitingAction } from '../actions/assembly.js';
import type { ActionId } from '../actions/index.js';
import {
  emergencyScopeWorkspace,
  lookupStopKey,
  readScopeStanding,
  recordStopEvent,
  resolveStopAuthority,
  stopAuthorityHolds,
  type EmergencyEventAuthority,
  type ScopeStanding,
  type StopInForce,
} from '../authority/emergency/assembly.js';
import type { MessagingChannelId } from '../authority/messaging/index.js';
import {
  EmergencyScopeSchema,
  emergencyScopeKey,
  restrictionAppliesTo,
  type EmergencyNewStopReason,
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
import {
  holdingFailures,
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
} from './financial-support.js';
import { endStoppedWork } from './stopped-work.js';

export type EmergencyStopDependencies = FinancialCoordinationDependencies & {
  readonly cancelling: Context.Context<Scope.Scope>;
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
  readonly endStoppedWork: Effect.Effect<void>;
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

const unknownStop = { kind: 'unknown' } as const;
const forbiddenStop = { kind: 'forbidden' } as const;
const idempotencyMismatch = { kind: 'rejected', reason: 'idempotency-mismatch' } as const;

type StopDecision =
  | { readonly kind: 'recorded' }
  | { readonly kind: 'answered'; readonly answer: EmergencyStopResult };

const answered = (answer: EmergencyStopResult): StopDecision => ({ kind: 'answered', answer });

const UNCONFIRMED_STOP = 'a recorded stop could not be read back';

export const emergencyPrincipal = (principal: VerifiedPrincipalContext): EmergencyPrincipal =>
  principal.kind === 'human-session'
    ? { principalKind: 'human', principalId: principal.humanId }
    : { principalKind: principal.principalKind, principalId: principal.principalId };

const newStopReason = (
  standing: Exclude<ScopeStanding['kind'], 'stopped'>,
  whenUnreadable: EmergencyNewStopReason,
): EmergencyNewStopReason => {
  switch (standing) {
    case 'lifted':
      return 'lifted';
    case 'missing':
      return 'unconfirmed';
    case 'unreadable':
      return whenUnreadable;
  }
};

const inForce = (
  standing: ScopeStanding,
  answer: {
    readonly scope: EmergencyScope;
    readonly cancelledActionIds: readonly ActionId[] | null;
    readonly replayed: boolean;
    readonly whenUnreadable: EmergencyNewStopReason;
  },
): EmergencyStopResult =>
  standing.kind === 'stopped'
    ? {
        kind: 'stopped',
        restriction: standing.restriction,
        cancelledActionIds: answer.cancelledActionIds,
        replayed: answer.replayed,
      }
    : {
        kind: 'needs_new_stop',
        scopeKey: emergencyScopeKey(answer.scope),
        reason: newStopReason(standing.kind, answer.whenUnreadable),
      };

const repeatedAnswer = (
  context: TransactionContext,
  step: StopStep,
): EmergencyStopResult | null => {
  const { access } = step.dependencies;
  const { scope } = step;
  const use = lookupStopKey(context, {
    access,
    principal: step.actor,
    scope,
    workspaceId: step.workspaceId,
    idempotencyKey: step.request.idempotencyKey,
  });
  switch (use) {
    case 'unused':
      return null;
    case 'bound-to-other-scope':
      return idempotencyMismatch;
    case 'recorded':
      return inForce(readScopeStanding(context, access, scope), {
        scope,
        cancelledActionIds: null,
        replayed: true,
        whenUnreadable: 'unreadable',
      });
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
  return { kind: 'recorded' };
};

const decideOnContext = (context: TransactionContext, step: StopStep): StopDecision => {
  const auditWorkspace = emergencyScopeWorkspace(context, {
    access: step.dependencies.access,
    scope: step.scope,
  });
  if (auditWorkspace === null) return answered(unknownStop);
  const repeated = repeatedAnswer(context, step);
  if (repeated !== null) return answered(repeated);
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
    return answered(step.actor.principalKind === 'human' ? forbiddenStop : unknownStop);
  }
  return stopOnContext(context, { ...step, auditWorkspace }, authority);
};

export const makeEmergencyStop = (dependencies: EmergencyStopDependencies): EmergencyStop => {
  const { resource, access, clock, cancelling } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const decide = (step: (recordedAt: string) => StopStep) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const { recordedAt } = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: () => decideOnContext(context, step(recordedAt)),
          catch: asStorageError,
        });
      }),
    );
  const cancelAndAnswer = (scope: EmergencyScope) =>
    Effect.gen(function* () {
      const { ended, left } = yield* endStoppedWork(dependencies, appendAudit);
      const isCovered = (action: WaitingAction | 'unreadable') =>
        action === 'unreadable' ||
        (scope.kind === 'connector' && action.bindingId === null) ||
        restrictionAppliesTo(scope, action);
      const standing = yield* holdingFailures(
        resource.read((context) =>
          Effect.try({
            try: () => readScopeStanding(context, access, scope),
            catch: asStorageError,
          }),
        ),
        { whenHeld: { kind: 'unreadable' }, message: UNCONFIRMED_STOP },
      );
      return inForce(standing, {
        scope,
        cancelledActionIds: left.some(isCovered)
          ? null
          : ended
              .filter(isCovered)
              .map(({ id }) => id)
              .toSorted(),
        replayed: false,
        whenUnreadable: 'unconfirmed',
      });
    });
  const stop = (
    scope: EmergencyScope,
    step: (recordedAt: string) => StopStep,
  ): Effect.Effect<EmergencyStopResult, StorageTransactionError> =>
    Effect.gen(function* () {
      const outcome = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const decision = yield* decide(step);
          return decision.kind === 'answered'
            ? decision
            : {
                kind: decision.kind,
                answer: yield* Effect.forkIn(
                  Effect.provideContext(cancelAndAnswer(scope), cancelling),
                  Context.get(cancelling, Scope.Scope),
                ),
              };
        }),
      );
      return outcome.kind === 'answered' ? outcome.answer : yield* Fiber.join(outcome.answer);
    });
  const emergencyStop: EmergencyStop['emergencyStop'] = (request) => {
    const principal = VerifiedPrincipalContextSchema.safeParse(request.principal);
    const scope = EmergencyScopeSchema.safeParse(request.scope);
    if (!principal.success || !scope.success) return Effect.succeed(unknownStop);
    return stop(scope.data, (recordedAt) => ({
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
    stop({ kind: 'global' }, (recordedAt) => ({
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
  return {
    emergencyStop,
    emergencyStopFromPairedPhone,
    endStoppedWork: Effect.asVoid(endStoppedWork(dependencies, appendAudit)),
  };
};
