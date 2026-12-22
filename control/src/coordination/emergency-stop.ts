import { Effect } from 'effect';
import type { UnstartedAction } from '../actions/assembly.js';
import type { ActionId } from '../actions/index.js';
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
import { asStorageError, type AppendAudit } from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { holdingFailures } from './outcome-recording.js';
import { makeStoppedWork } from './stopped-work.js';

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
      readonly cancellationComplete: boolean;
      readonly replayed: false;
    }
  | {
      readonly kind: 'stopped';
      readonly restriction: EmergencyRestriction;
      readonly cancelledActionIds: null;
      readonly cancellationComplete: boolean;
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

interface StopInForce {
  readonly kind: 'in_force';
  readonly restriction: EmergencyRestriction;
  readonly replayed: boolean;
  readonly auditWorkspace: string;
}

type StopDecision = StopInForce | Exclude<EmergencyStopResult, { readonly kind: 'stopped' }>;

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

const lookupStop = (context: TransactionContext, step: RecognizedStopStep): StopDecision | null => {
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
            kind: 'in_force',
            restriction: use.restriction,
            replayed: true,
            auditWorkspace: step.auditWorkspace,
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
): StopInForce => {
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
  return { kind: 'in_force', restriction, replayed: false, auditWorkspace: step.auditWorkspace };
};

const decideOnContext = (context: TransactionContext, step: StopStep): StopDecision => {
  const auditWorkspace = emergencyScopeWorkspace(context, {
    access: step.dependencies.access,
    scope: step.scope,
  });
  if (auditWorkspace === null) return unknownStop;
  const recognized = { ...step, auditWorkspace };
  const replay = lookupStop(context, recognized);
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
  return stopOnContext(context, recognized, authority);
};

export const makeEmergencyStop = (dependencies: EmergencyStopDependencies): EmergencyStop => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const { cancelStoppedWork, readStoppedWork } = makeStoppedWork(dependencies);

  const recordHeldWork = (
    { restriction, auditWorkspace }: StopInForce,
    actorId: string | null,
    held: readonly UnstartedAction[] | null,
  ) =>
    holdingFailures(
      resource.write((context) =>
        Effect.gen(function* () {
          const { recordedAt } = yield* financialNow(context, { clock, access });
          yield* Effect.try({
            try: () => {
              appendAudit(
                context,
                financialAuditRecord({
                  scope: auditWorkspace,
                  eventType: FINANCIAL_AUDIT_EVENTS.emergencyWorkHeld,
                  actorId,
                  evidence: {
                    restrictionId: restriction.id,
                    scopeKey: restriction.scopeKey,
                    unstartedActionCount: held?.length ?? null,
                  },
                  recordedAt,
                }),
              );
            },
            catch: asStorageError,
          });
        }),
      ),
      { whenHeld: undefined, message: 'the number of actions a stop holds was not recorded' },
    );

  const stop = (
    step: (recordedAt: string) => StopStep,
  ): Effect.Effect<EmergencyStopResult, StorageTransactionError> =>
    Effect.gen(function* () {
      const decision = yield* resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.try({
            try: () => decideOnContext(context, step(now.recordedAt)),
            catch: asStorageError,
          });
        }),
      );
      if (decision.kind !== 'in_force') return decision;
      const { restriction, replayed } = decision;
      const held = yield* readStoppedWork(restriction.scope);
      if (!replayed || held === null || held.length > 0) {
        yield* recordHeldWork(decision, restriction.actor.principalId, held);
      }
      const work =
        held === null
          ? { cancelled: [], complete: false }
          : yield* cancelStoppedWork(held, { stopId: restriction.id });
      const stopped = {
        kind: 'stopped',
        restriction,
        cancellationComplete: work.complete,
      } as const;
      return replayed
        ? { ...stopped, cancelledActionIds: null, replayed }
        : { ...stopped, cancelledActionIds: work.cancelled, replayed };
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
