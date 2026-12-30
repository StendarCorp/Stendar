import { Effect } from 'effect';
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
import { holdingFailures } from './outcome-recording.js';
import { makeStoppedWork } from './stopped-work.js';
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

export interface NothingRecorded {
  readonly kind: 'nothing_recorded';
  readonly scopeKey: string;
}

export type EmergencyStopResult =
  | {
      readonly kind: 'stopped';
      readonly restriction: EmergencyRestriction;
      readonly cancelledActionIds: readonly ActionId[];
      readonly coversUnlistedActions: boolean;
      readonly replayed: false;
    }
  | {
      readonly kind: 'stopped';
      readonly restriction: EmergencyRestriction;
      readonly cancelledActionIds: null;
      readonly coversUnlistedActions: null;
      readonly replayed: true;
    }
  | { readonly kind: 'needs_new_stop'; readonly scopeKey: string }
  | NothingRecorded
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

interface RecordedStop {
  readonly kind: 'recorded';
  readonly restriction: EmergencyRestriction;
}

type StopRequestStep = Omit<StopStep, 'recordedAt'>;
type RecognizedStopStep = StopStep & { readonly auditWorkspace: string };

export const PAIRED_PHONE_STOP_CONTRACT = 'paired-phone.emergency-stop.v1' as const;

export const PAIRED_PHONE_STOP_CONTRACT_DIGEST = canonicalJsonSha256({
  route: PAIRED_PHONE_STOP_CONTRACT,
});

export const PAIRED_PHONE_STOP_SCOPE = { kind: 'global' } as const satisfies EmergencyScope;

const unknownStop = { kind: 'unknown' } as const;
const forbiddenStop = { kind: 'forbidden' } as const;
const idempotencyMismatch = { kind: 'rejected', reason: 'idempotency-mismatch' } as const;

export const emergencyPrincipal = (principal: VerifiedPrincipalContext): EmergencyPrincipal =>
  principal.kind === 'human-session'
    ? { principalKind: 'human', principalId: principal.humanId }
    : { principalKind: principal.principalKind, principalId: principal.principalId };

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
    case 'in-force':
      return {
        kind: 'stopped',
        restriction: use.restriction,
        cancelledActionIds: null,
        coversUnlistedActions: null,
        replayed: true,
      };
    case 'lifted':
      return { kind: 'needs_new_stop', scopeKey: emergencyScopeKey(step.scope) };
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
): RecordedStop => {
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
  access.execute(context, 'RELEASE emergency_stop_records');
  return { kind: 'recorded', restriction };
};

const decideOnContext = (
  context: TransactionContext,
  step: StopStep,
): EmergencyStopResult | RecordedStop => {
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

export const answeringNothingRecorded =
  (scope: EmergencyScope) =>
  <A, R>(
    program: Effect.Effect<A, StorageTransactionError, R>,
  ): Effect.Effect<A | NothingRecorded, StorageTransactionError, R> =>
    program.pipe(
      Effect.catch((failure) =>
        failure.stored === 'nothing'
          ? holdingFailures<NothingRecorded, StorageTransactionError, never>(Effect.fail(failure), {
              whenHeld: { kind: 'nothing_recorded', scopeKey: emergencyScopeKey(scope) },
              message: 'emergency stop was not recorded; it stopped nothing',
            })
          : Effect.fail(failure),
      ),
    );

export const makeEmergencyStop = (dependencies: EmergencyStopDependencies): EmergencyStop => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const { endFirstWorkOf } = makeStoppedWork(dependencies);
  const decide = (
    step: StopRequestStep,
  ): Effect.Effect<EmergencyStopResult | RecordedStop, StorageTransactionError> =>
    resource
      .write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.try({
            try: () => decideOnContext(context, { ...step, recordedAt: now.recordedAt }),
            catch: asStorageError,
          });
        }),
      )
      .pipe(answeringNothingRecorded(step.scope));
  const stop = (
    step: StopRequestStep,
  ): Effect.Effect<EmergencyStopResult, StorageTransactionError> =>
    Effect.gen(function* () {
      const decided = yield* decide(step);
      if (decided.kind !== 'recorded') return decided;
      const { restriction } = decided;
      const ended = yield* endFirstWorkOf(restriction.id);
      return {
        kind: 'stopped',
        restriction,
        cancelledActionIds: ended.actionIds,
        coversUnlistedActions: !ended.isComplete,
        replayed: false,
      };
    });
  const emergencyStop: EmergencyStop['emergencyStop'] = (request) => {
    const principal = VerifiedPrincipalContextSchema.safeParse(request.principal);
    const scope = EmergencyScopeSchema.safeParse(request.scope);
    if (!principal.success || !scope.success) return Effect.succeed(unknownStop);
    return stop({
      dependencies,
      appendAudit,
      workspaceId: principal.data.workspaceId,
      actorId: verifiedPrincipalId(principal.data),
      actor: emergencyPrincipal(principal.data),
      scope: scope.data,
      request,
      authority: null,
      phone: null,
    });
  };
  const emergencyStopFromPairedPhone: EmergencyStop['emergencyStopFromPairedPhone'] = (request) =>
    stop({
      dependencies,
      appendAudit,
      workspaceId: DEFAULT_WORKSPACE_ID,
      actorId: request.humanId,
      actor: { principalKind: 'human', principalId: request.humanId },
      scope: PAIRED_PHONE_STOP_SCOPE,
      request: {
        idempotencyKey: request.idempotencyKey,
        callerRequestId: request.callerRequestId,
        operationContractDigest: PAIRED_PHONE_STOP_CONTRACT_DIGEST,
      },
      authority: { kind: 'paired_phone', messagingChannelId: request.messagingChannelId },
      phone: { messagingChannelId: request.messagingChannelId, name: request.phoneName },
    });
  return { emergencyStop, emergencyStopFromPairedPhone };
};
