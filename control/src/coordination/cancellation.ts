import { Effect } from 'effect';
import {
  checkWithdrawal,
  classifyIdempotency,
  grantActionScopedAccess,
  insertIdempotencyBinding,
  listAttemptsForAction,
  lookupIdempotencyBinding,
  markCancellationAttemptRecorded,
  readActionRow,
  readActiveClaim,
  readCancellationRequest,
  readPlanOfAction,
  recordActionBlocker,
  recordCancellationAttempt,
  recordCancellationRequest,
  releaseClaim,
  resolveCancellationRequest,
  transitionAction,
  type ActionRow,
} from '../actions/assembly.js';
import {
  ACTION_CANCEL_OPERATION,
  ACTION_WITHDRAW_OPERATION,
  ActionsStoredFactError,
  CancellationRequestSchema,
  isTerminalActionState,
  type ActionAttempt,
  type ActionId,
  type ActionPrincipal,
  type ActionScopedAccess,
  type CancellationRequest,
  type CancellationRequestId,
  type EffectExecutionPort,
  type ExecutionPortBlocker,
  type ExecutionPortCatalog,
  type IdempotencyTarget,
  type StoredPlan,
} from '../actions/index.js';
import { invalidateProposalAssignments } from '../authority/proposals/assembly.js';
import { releaseReservations } from '../authority/reservations/assembly.js';
import { canonicalJsonSha256 } from '../contracts/index.js';
import {
  VerifiedPrincipalContextSchema,
  verifiedPrincipalId,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  damaged,
  type StorageTransactionError,
  type TransactionContext,
} from '../resources/index.js';
import {
  asStorageError,
  executionAudit,
  isBindingBlocker,
  type AppendAudit,
} from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialAuditEvent,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import {
  boundedPortCall,
  refreshPortCatalog,
  resolvePortForPlan,
  type InFlightPortCalls,
  type OutcomeRecording,
  type OutcomeRecordingResult,
} from './outcome-recording.js';
import { recordedProviderOrderRef } from './reconciliation.js';

type StopOperation = typeof ACTION_CANCEL_OPERATION | typeof ACTION_WITHDRAW_OPERATION;

export type CancellationDependencies = FinancialCoordinationDependencies;

export interface ActionStopInput {
  readonly principal: unknown;
  readonly actionId: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
}

interface UnknownAction {
  readonly kind: 'unknown';
}

interface IdempotencyMismatch {
  readonly kind: 'rejected';
  readonly reason: 'idempotency-mismatch';
}

interface CancellationRecords {
  readonly kind: 'stopped' | 'requested' | 'already_open';
  readonly request: CancellationRequest;
  readonly action: ActionRow;
}

export type CancellationResult =
  | (CancellationRecords & { readonly replayed: boolean })
  | { readonly kind: 'terminal'; readonly action: ActionRow }
  | UnknownAction
  | IdempotencyMismatch;

export type WithdrawalResult =
  | { readonly kind: 'withdrawn'; readonly action: ActionRow; readonly replayed: boolean }
  | { readonly kind: 'not_withdrawable'; readonly action: ActionRow }
  | UnknownAction
  | IdempotencyMismatch;

export interface Cancellation {
  readonly requestCancellation: (
    input: ActionStopInput,
  ) => Effect.Effect<CancellationResult, StorageTransactionError>;
  readonly withdrawProposal: (
    input: ActionStopInput,
  ) => Effect.Effect<WithdrawalResult, StorageTransactionError>;
}

interface StopStep {
  readonly dependencies: CancellationDependencies;
  readonly appendAudit: AppendAudit;
  readonly principal: VerifiedPrincipalContext;
  readonly request: ActionStopInput;
  readonly recordedAt: string;
}

type BindingLookup =
  | { readonly kind: 'new' }
  | { readonly kind: 'replay'; readonly target: IdempotencyTarget }
  | IdempotencyMismatch;

const unknownAction = { kind: 'unknown' } as const satisfies UnknownAction;
const idempotencyMismatch = {
  kind: 'rejected',
  reason: 'idempotency-mismatch',
} as const satisfies IdempotencyMismatch;

const actionPrincipal = (principal: VerifiedPrincipalContext): ActionPrincipal =>
  principal.kind === 'human-session'
    ? { kind: 'human', id: principal.humanId }
    : { kind: principal.principalKind, id: principal.principalId };

const intentDigest = (request: ActionStopInput): string =>
  canonicalJsonSha256({ actionId: request.actionId });

const lookupBinding = (
  context: TransactionContext,
  step: StopStep,
  operationId: StopOperation,
): BindingLookup => {
  const { principal, request } = step;
  const binding = lookupIdempotencyBinding(context, {
    access: step.dependencies.access,
    principal: actionPrincipal(principal),
    workspaceId: principal.workspaceId,
    operationId,
    idempotencyKey: request.idempotencyKey,
  });
  const classification = classifyIdempotency(binding, {
    operationContractDigest: request.operationContractDigest,
    intentDigest: intentDigest(request),
  });
  return classification.kind === 'conflict' ? idempotencyMismatch : classification;
};

const bindTarget = (
  context: TransactionContext,
  step: StopStep,
  operationId: StopOperation,
  target: IdempotencyTarget,
): void => {
  const { principal, request } = step;
  insertIdempotencyBinding(context, {
    access: step.dependencies.access,
    binding: {
      principal: actionPrincipal(principal),
      workspaceId: principal.workspaceId,
      operationId,
      operationContractDigest: request.operationContractDigest,
      idempotencyKey: request.idempotencyKey,
      intentDigest: intentDigest(request),
      target,
      callerRequestId: request.callerRequestId,
      createdAt: step.recordedAt,
    },
  });
};

const appendStopAudit = (
  context: TransactionContext,
  step: StopStep,
  input: {
    readonly eventType: FinancialAuditEvent;
    readonly action: ActionRow;
    readonly evidence: Readonly<Record<string, unknown>>;
  },
): void => {
  step.appendAudit(
    context,
    financialAuditRecord({
      scope: input.action.workspaceId,
      eventType: input.eventType,
      actorId: verifiedPrincipalId(step.principal),
      evidence: input.evidence,
      executionPosture: input.action.executionPosture,
      recordedAt: step.recordedAt,
    }),
  );
};

const requireAction = (context: TransactionContext, step: StopStep, id: ActionId): ActionRow => {
  const action = readActionRow(context, step.dependencies.access, id);
  if (action === null)
    throw damaged(context, 'action', new ActionsStoredFactError({ fact: 'action', id }));
  return action;
};

const stopAction = (
  context: TransactionContext,
  step: StopStep,
  input: {
    readonly action: ActionRow;
    readonly terminalCause: 'cancellation_requested' | 'requester_withdrawn';
  },
): ActionRow => {
  const { access } = step.dependencies;
  const { recordedAt } = step;
  const actionId = input.action.record.id;
  const action = transitionAction(context, {
    access,
    actionId,
    expectedVersion: input.action.record.version,
    next: { state: 'cancelled', terminalCause: input.terminalCause, pendingReason: null },
    recordedAt,
  });
  releaseReservations(context, { access, actionId, recordedAt });
  invalidateProposalAssignments(context, { access, actionId, recordedAt });
  const claim = readActiveClaim(context, { access, actionId });
  if (claim !== null) releaseClaim(context, { access, claim, recordedAt });
  return action;
};

const replayedCancellation = (
  context: TransactionContext,
  step: StopStep,
  target: IdempotencyTarget,
): CancellationResult => {
  if (target.kind !== 'cancellation_request') {
    throw damaged(
      context,
      'repeated request',
      new ActionsStoredFactError({
        fact: 'idempotency_binding',
        id: step.request.idempotencyKey,
      }),
    );
  }
  const request = readCancellationRequest(context, step.dependencies.access, target.id);
  if (request === null) {
    throw damaged(
      context,
      'repeated request',
      new ActionsStoredFactError({
        fact: 'idempotency_binding',
        id: step.request.idempotencyKey,
      }),
    );
  }
  return {
    kind: request.state === 'stopped_before_attempt' ? 'stopped' : 'requested',
    request,
    action: requireAction(context, step, request.actionId),
    replayed: true,
  };
};

const acceptCancellation = (
  context: TransactionContext,
  step: StopStep,
  records: CancellationRecords,
): CancellationResult => {
  bindTarget(context, step, ACTION_CANCEL_OPERATION, {
    kind: 'cancellation_request',
    id: records.request.id,
  });
  appendStopAudit(context, step, {
    eventType: FINANCIAL_AUDIT_EVENTS.cancellationRequested,
    action: records.action,
    evidence: {
      actionId: records.action.record.id,
      requestId: records.request.id,
      result: records.kind,
    },
  });
  return { ...records, replayed: false };
};

const cancelOnContext = (context: TransactionContext, step: StopStep): CancellationResult => {
  const lookup = lookupBinding(context, step, ACTION_CANCEL_OPERATION);
  if (lookup.kind === 'rejected') return lookup;
  if (lookup.kind === 'replay') return replayedCancellation(context, step, lookup.target);
  const recorded = recordCancellationRequest(context, {
    access: step.dependencies.access,
    actionId: step.request.actionId,
    requester: step.principal,
    callerRequestId: step.request.callerRequestId,
    recordedAt: step.recordedAt,
  });
  switch (recorded.kind) {
    case 'unknown':
    case 'terminal':
      return recorded;
    case 'before_attempt':
      return acceptCancellation(context, step, {
        kind: 'stopped',
        request: recorded.request,
        action: stopAction(context, step, {
          action: requireAction(context, step, recorded.request.actionId),
          terminalCause: 'cancellation_requested',
        }),
      });
    case 'after_attempt':
      return acceptCancellation(context, step, {
        kind: 'requested',
        request: recorded.request,
        action: requireAction(context, step, recorded.request.actionId),
      });
    case 'already_open':
      return acceptCancellation(context, step, {
        kind: 'already_open',
        request: recorded.request,
        action: requireAction(context, step, recorded.request.actionId),
      });
    default: {
      const unreachable: never = recorded;
      throw new TypeError(`unknown cancellation request result ${String(unreachable)}`);
    }
  }
};

const withdrawOnContext = (context: TransactionContext, step: StopStep): WithdrawalResult => {
  const lookup = lookupBinding(context, step, ACTION_WITHDRAW_OPERATION);
  if (lookup.kind === 'rejected') return lookup;
  if (lookup.kind === 'replay') {
    if (lookup.target.kind !== 'action') {
      throw damaged(
        context,
        'repeated request',
        new ActionsStoredFactError({
          fact: 'idempotency_binding',
          id: step.request.idempotencyKey,
        }),
      );
    }
    return {
      kind: 'withdrawn',
      action: requireAction(context, step, lookup.target.id),
      replayed: true,
    };
  }
  const check = checkWithdrawal(context, {
    access: step.dependencies.access,
    principal: step.principal,
    actionId: step.request.actionId,
  });
  if (check.kind !== 'allowed') return check;
  const action = stopAction(context, step, {
    action: check.action,
    terminalCause: 'requester_withdrawn',
  });
  bindTarget(context, step, ACTION_WITHDRAW_OPERATION, { kind: 'action', id: action.record.id });
  appendStopAudit(context, step, {
    eventType: FINANCIAL_AUDIT_EVENTS.withdrawn,
    action,
    evidence: { actionId: action.record.id },
  });
  return { kind: 'withdrawn', action, replayed: false };
};

export const makeCancellation = (dependencies: CancellationDependencies): Cancellation => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const run = <A>(
    request: ActionStopInput,
    onContext: (context: TransactionContext, step: StopStep) => A,
  ): Effect.Effect<A | UnknownAction, StorageTransactionError> => {
    const parsed = VerifiedPrincipalContextSchema.safeParse(request.principal);
    if (!parsed.success) return Effect.succeed(unknownAction);
    return resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: () =>
            onContext(context, {
              dependencies,
              appendAudit,
              principal: parsed.data,
              request,
              recordedAt: now.recordedAt,
            }),
          catch: asStorageError,
        });
      }),
    );
  };
  return {
    requestCancellation: (request) => run(request, cancelOnContext),
    withdrawProposal: (request) => run(request, withdrawOnContext),
  };
};

export interface CancellationAttemptDependencies extends FinancialCoordinationDependencies {
  readonly ports: readonly EffectExecutionPort[];
  readonly portCatalog?: ExecutionPortCatalog;
  readonly inFlight: InFlightPortCalls;
  readonly commitOutcome: OutcomeRecording['commitOutcome'];
  readonly providerRequests?: boolean;
}

export interface CancellationAttemptInput {
  readonly requestId: string;
  readonly executionGeneration: number;
}

export type CancellationAttemptRunResult =
  | { readonly kind: 'completed'; readonly action: ActionRow }
  | { readonly kind: 'ambiguous'; readonly action: ActionRow }
  | { readonly kind: 'too_late'; readonly action: ActionRow }
  | {
      readonly kind: 'outcome_refused';
      readonly reason: Extract<
        OutcomeRecordingResult['kind'],
        'clock_uncertain' | 'stale_generation'
      >;
    }
  | { readonly kind: 'stale_generation' }
  | { readonly kind: 'not_eligible' }
  | { readonly kind: 'deferred' }
  | {
      readonly kind: 'binding_unavailable';
      readonly blocker: ExecutionPortBlocker;
    }
  | { readonly kind: 'clock_uncertain' };

export interface CancellationAttempt {
  readonly runCancellationAttempt: (
    input: CancellationAttemptInput,
  ) => Effect.Effect<CancellationAttemptRunResult, StorageTransactionError>;
}

interface ProviderCancelRequest {
  readonly providerOrderRef: string | null;
  readonly attemptRecordedAt: string;
}

interface RecordedCancellationAttempt {
  readonly kind: 'recorded';
  readonly requestId: CancellationRequestId;
  readonly attempt: ActionAttempt;
  readonly plan: StoredPlan;
  readonly port: EffectExecutionPort;
  readonly providerRequest: ProviderCancelRequest | null;
}

type AttemptRecording =
  | RecordedCancellationAttempt
  | Extract<
      CancellationAttemptRunResult,
      {
        readonly kind:
          | 'too_late'
          | 'stale_generation'
          | 'not_eligible'
          | 'clock_uncertain'
          | 'binding_unavailable';
      }
    >;

interface AttemptStep {
  readonly dependencies: CancellationAttemptDependencies;
  readonly appendAudit: AppendAudit;
  readonly requestId: CancellationRequestId;
  readonly executionGeneration: number;
  readonly recordedAt: string;
}

const attemptNotEligible = { kind: 'not_eligible' } as const satisfies CancellationAttemptRunResult;

const providerCancelRequest = (
  context: TransactionContext,
  access: CancellationAttemptDependencies['access'],
  actionId: ActionId,
): ProviderCancelRequest => {
  const submission = listAttemptsForAction(context, { access, actionId }).find(
    (attempt) => attempt.kind === 'submission',
  );
  if (submission === undefined)
    throw damaged(
      context,
      'attempt',
      new ActionsStoredFactError({ fact: 'attempt', id: actionId }),
    );
  return {
    providerOrderRef: recordedProviderOrderRef(context, access, actionId),
    attemptRecordedAt: submission.createdAt,
  };
};

const recordAttemptOnContext = (
  context: TransactionContext,
  step: AttemptStep,
): AttemptRecording => {
  const { dependencies, recordedAt } = step;
  const { access } = dependencies;
  const request = readCancellationRequest(context, access, step.requestId);
  if (request === null || request.state !== 'awaiting_attempt') return attemptNotEligible;
  const action = readActionRow(context, access, request.actionId);
  if (action === null)
    throw damaged(
      context,
      'action',
      new ActionsStoredFactError({ fact: 'action', id: request.actionId }),
    );
  const plan = readPlanOfAction(context, access, action);
  const audit = { appendAudit: step.appendAudit, plan, recordedAt };
  const actionId = action.record.id;
  if (isTerminalActionState(action.record.state)) {
    const resolved = resolveCancellationRequest(context, {
      access,
      requestId: request.id,
      outcome: 'too_late',
      recordedAt,
    });
    if (resolved.kind !== 'resolved') {
      throw new TypeError('an awaiting cancellation request refused its too_late resolution');
    }
    executionAudit(audit, context, FINANCIAL_AUDIT_EVENTS.cancellationResolved, {
      actionId,
      requestId: request.id,
      outcome: 'too_late',
    });
    return { kind: 'too_late', action };
  }
  const resolution = resolvePortForPlan({
    ports: dependencies.ports,
    portCatalog: dependencies.portCatalog,
    plan,
    stage: listAttemptsForAction(context, { access, actionId }).some(
      (attempt) => attempt.kind === 'submission',
    )
      ? 'after_attempt'
      : 'before_attempt',
  });
  if (resolution.kind === 'unavailable') {
    return { kind: 'binding_unavailable', blocker: resolution.blocker };
  }
  const { port } = resolution;
  if (isBindingBlocker(action.blocker)) {
    recordActionBlocker(context, { access, actionId, blocker: null, recordedAt });
    executionAudit(audit, context, FINANCIAL_AUDIT_EVENTS.executionUnblocked, { actionId });
  }
  const recorded = recordCancellationAttempt(context, {
    access,
    actionId,
    executionGeneration: step.executionGeneration,
    recordedAt,
  });
  if (recorded.kind !== 'recorded') return { kind: recorded.kind };
  const marked = markCancellationAttemptRecorded(context, {
    access,
    requestId: request.id,
    attemptId: recorded.attempt.id,
    recordedAt,
  });
  if (marked.kind !== 'recorded') {
    throw new TypeError('an awaiting cancellation request refused its recorded attempt');
  }
  executionAudit(audit, context, FINANCIAL_AUDIT_EVENTS.cancellationAttempted, {
    actionId,
    requestId: request.id,
    attemptId: recorded.attempt.id,
    ordinal: recorded.attempt.ordinal,
  });
  const providerRequest =
    dependencies.providerRequests === true && port.cancelWithRequest !== undefined
      ? providerCancelRequest(context, access, actionId)
      : null;
  return {
    kind: 'recorded',
    requestId: request.id,
    attempt: recorded.attempt,
    plan,
    port,
    providerRequest,
  };
};

const portCancel = (recorded: RecordedCancellationAttempt, access: ActionScopedAccess) => {
  const { port, plan, providerRequest } = recorded;
  const { cancelWithRequest } = port;
  return providerRequest === null || cancelWithRequest === undefined
    ? port.cancel(plan, access)
    : cancelWithRequest(plan, access, providerRequest);
};

const resolveAmbiguousOnContext = (
  context: TransactionContext,
  input: {
    readonly access: CancellationAttemptDependencies['access'];
    readonly appendAudit: AppendAudit;
    readonly recorded: RecordedCancellationAttempt;
    readonly recordedAt: string;
  },
): CancellationRequest['state'] | null => {
  const { recorded, recordedAt } = input;
  const resolved = resolveCancellationRequest(context, {
    access: input.access,
    requestId: recorded.requestId,
    outcome: 'ambiguous',
    recordedAt,
  });
  if (resolved.kind !== 'resolved') {
    return readCancellationRequest(context, input.access, recorded.requestId)?.state ?? null;
  }
  executionAudit(
    { appendAudit: input.appendAudit, plan: recorded.plan, recordedAt },
    context,
    FINANCIAL_AUDIT_EVENTS.cancellationResolved,
    { actionId: recorded.attempt.actionId, requestId: recorded.requestId, outcome: 'ambiguous' },
  );
  return resolved.request.state;
};

const committedOutcome = (
  committed: OutcomeRecordingResult,
  kind: 'completed' | 'ambiguous',
): Effect.Effect<CancellationAttemptRunResult> => {
  switch (committed.kind) {
    case 'recorded':
    case 'unchanged':
      return Effect.succeed({ kind, action: committed.action });
    case 'clock_uncertain':
    case 'stale_generation':
      return Effect.succeed({ kind: 'outcome_refused', reason: committed.kind });
    case 'unknown':
      return Effect.die(new TypeError('the outcome commit lost the attempted action'));
    default: {
      const unreachable: never = committed;
      return Effect.die(new TypeError(`unknown outcome commit result ${String(unreachable)}`));
    }
  }
};

export const makeCancellationAttempt = (
  dependencies: CancellationAttemptDependencies,
): CancellationAttempt => {
  const { resource, access, clock, inFlight } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const recordAttempt = (requestId: CancellationRequestId, executionGeneration: number) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        if (now.kind === 'clock_uncertain') {
          return { kind: 'clock_uncertain' } satisfies AttemptRecording;
        }
        return yield* Effect.try({
          try: () =>
            recordAttemptOnContext(context, {
              dependencies,
              appendAudit,
              requestId,
              executionGeneration,
              recordedAt: now.recordedAt,
            }),
          catch: asStorageError,
        });
      }),
    );
  const resolveAmbiguous = (recorded: RecordedCancellationAttempt) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: () =>
            resolveAmbiguousOnContext(context, {
              access,
              appendAudit,
              recorded,
              recordedAt: now.recordedAt,
            }),
          catch: asStorageError,
        });
      }),
    );
  const attemptCancellation = (requestId: CancellationRequestId, executionGeneration: number) =>
    Effect.gen(function* () {
      const recorded = yield* recordAttempt(requestId, executionGeneration);
      if (recorded.kind !== 'recorded') return recorded;
      const { attempt, plan } = recorded;
      const scoped = grantActionScopedAccess(attempt, plan.effectFacts.bindingId);
      const called = yield* boundedPortCall(portCancel(recorded, scoped));
      if (called.kind === 'evidence') {
        const committed = yield* dependencies.commitOutcome({
          actionId: attempt.actionId,
          attemptId: attempt.id,
          evidence: called.evidence,
          uncertain: false,
          executionGeneration,
        });
        return yield* committedOutcome(committed, 'completed');
      }
      const committed = yield* dependencies.commitOutcome({
        actionId: attempt.actionId,
        attemptId: attempt.id,
        evidence: [],
        uncertain: true,
        executionGeneration,
      });
      switch (committed.kind) {
        case 'clock_uncertain':
        case 'stale_generation':
          return {
            kind: 'outcome_refused',
            reason: committed.kind,
          } satisfies CancellationAttemptRunResult;
        case 'unknown':
          return yield* Effect.die(new TypeError('the outcome commit lost the attempted action'));
        case 'recorded':
        case 'unchanged': {
          if (committed.action.record.state !== 'reconciliation_required') {
            return yield* Effect.die(
              new TypeError('an uncertain cancellation left the action outside reconciliation'),
            );
          }
          const requestState = yield* resolveAmbiguous(recorded);
          if (requestState !== 'ambiguous') {
            return yield* Effect.die(
              new TypeError('an uncertain cancellation did not leave its request ambiguous'),
            );
          }
          return {
            kind: 'ambiguous',
            action: committed.action,
          } satisfies CancellationAttemptRunResult;
        }
        default: {
          const unreachable: never = committed;
          return yield* Effect.die(
            new TypeError(`unknown outcome commit result ${String(unreachable)}`),
          );
        }
      }
    });
  return {
    runCancellationAttempt: (input) => {
      const identity = CancellationRequestSchema.shape.id.safeParse(input.requestId);
      if (!identity.success) return Effect.succeed(attemptNotEligible);
      const requestId = identity.data;
      return Effect.gen(function* () {
        const request = yield* resource.read((context) =>
          Effect.try({
            try: () => readCancellationRequest(context, access, requestId),
            catch: asStorageError,
          }),
        );
        if (request === null || request.state !== 'awaiting_attempt') return attemptNotEligible;
        yield* refreshPortCatalog(dependencies.portCatalog);
        const ran = yield* inFlight.runExclusive(
          request.actionId,
          attemptCancellation(requestId, input.executionGeneration),
        );
        return ran.kind === 'in_flight'
          ? ({ kind: 'deferred' } satisfies CancellationAttemptRunResult)
          : ran.value;
      });
    },
  };
};
