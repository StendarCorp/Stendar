import { Effect } from 'effect';
import { z } from 'zod';
import {
  grantReadOnlyAccess,
  listActionsInStates,
  listAttemptsForAction,
  proveAbsence,
  provenAbsenceHolds,
  readActionRow,
  readActiveClaim,
  readEvidenceForAction,
  readLatestCancellationRequest,
  readPlanOfAction,
  readUnresolvedCancellationRequest,
  recordActionBlocker,
  recordActionOutcome,
  releaseClaim,
  resolveCancellationRequest,
  type ActionRow,
  type ProvenAbsence,
} from '../actions/assembly.js';
import {
  ActionsStoredFactError,
  RECONCILING_ACTION_STATES,
  type ActionAttempt,
  type ActionId,
  type CancellationRequest,
  type EffectExecutionPort,
  type ExecutionPortCatalog,
  type ExecutionPortResolution,
  type LookupResult,
  type LookupResultV2,
  type OutcomeInterpretation,
  type StoredPlan,
} from '../actions/index.js';
import { invalidateProposalAssignments } from '../authority/proposals/assembly.js';
import { releaseReservations } from '../authority/reservations/assembly.js';
import { canonicalJsonStringify, parseDecimal } from '../contracts/index.js';
import {
  attemptRead,
  damaged,
  holdingFailures,
  makeSurvivingPasses,
  readableAmong,
  type StorageTransactionError,
  type TransactionContext,
} from '../resources/index.js';
import {
  asStorageError,
  bindingBlocker,
  executionAudit,
  isBindingBlocker,
  type AppendAudit,
} from './execution-start.js';
import type { Expiry } from './expiry.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialNow,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import {
  ACTION_PORT_CALL_TIMEOUT_MILLISECONDS,
  refreshPortCatalog,
  resolvePortForPlan,
  type InFlightPortCalls,
  type OutcomeRecording,
} from './outcome-recording.js';

export const RECONCILIATION_INTERVAL_MILLISECONDS = 1_000;

export interface ReconciliationDependencies extends FinancialCoordinationDependencies {
  readonly ports: readonly EffectExecutionPort[];
  readonly portCatalog?: ExecutionPortCatalog;
  readonly commitOutcome: OutcomeRecording['commitOutcome'];
  readonly inFlight: InFlightPortCalls;
  readonly providerRequests?: boolean;
}

export interface ReconcileInput {
  readonly executionGeneration: number;
}

export interface ReconcileResult {
  readonly lookups: number;
  readonly recorded: number;
  readonly refused: number;
  readonly skipped: number;
}

export interface ReconciliationLoopInput extends ReconcileInput {
  readonly expireOnce: Expiry['expireOnce'];
}

export interface Reconciliation {
  readonly reconcileOnce: (
    input: ReconcileInput,
  ) => Effect.Effect<ReconcileResult, StorageTransactionError>;
  readonly runReconciliationLoop: (input: ReconciliationLoopInput) => Effect.Effect<never>;
}

interface ReconciliationTarget {
  readonly action: ActionRow;
  readonly plan: StoredPlan;
  readonly submission: ActionAttempt;
  readonly cancellation: ActionAttempt | null;
}

interface TargetTally {
  lookups: number;
  recorded: number;
  refused: number;
}

const zero = parseDecimal('0');

type UnacceptedClose =
  | { readonly kind: 'closed' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'stale_generation' };

const submissionAttemptOf = (
  context: TransactionContext,
  access: ReconciliationDependencies['access'],
  actionId: ActionId,
): ActionAttempt => {
  const submission = listAttemptsForAction(context, { access, actionId }).find(
    (attempt) => attempt.kind === 'submission',
  );
  const action = readActionRow(context, access, actionId);
  if (submission === undefined || submission.executionPosture !== action?.executionPosture)
    throw damaged(
      context,
      'attempt',
      new ActionsStoredFactError({ fact: 'attempt', id: actionId }),
    );
  return submission;
};

const lookedUpCancellationStates: ReadonlySet<CancellationRequest['state']> = new Set([
  'attempt_recorded',
  'pending',
  'ambiguous',
]);

const cancellationAttemptOf = (
  context: TransactionContext,
  access: ReconciliationDependencies['access'],
  actionId: ActionId,
): ActionAttempt | null => {
  const request = readUnresolvedCancellationRequest(context, { access, actionId });
  if (request === null || request.attemptId === null) return null;
  if (!lookedUpCancellationStates.has(request.state)) return null;
  const attempt = listAttemptsForAction(context, { access, actionId }).find(
    (candidate) => candidate.id === request.attemptId,
  );
  if (attempt === undefined) {
    throw damaged(
      context,
      'attempt',
      new ActionsStoredFactError({ fact: 'attempt', id: request.attemptId }),
    );
  }
  return attempt;
};

const closeProvenAbsentOnContext = (
  context: TransactionContext,
  input: {
    readonly access: ReconciliationDependencies['access'];
    readonly appendAudit: AppendAudit;
    readonly actionId: ActionId;
    readonly executionGeneration: number;
    readonly absence: ProvenAbsence;
    readonly recordedAt: string;
  },
): UnacceptedClose => {
  const { access, actionId, recordedAt } = input;
  const request = readLatestCancellationRequest(context, { access, actionId });
  const action = readActionRow(context, access, actionId);
  if (action === null || action.record.state !== 'reconciliation_required') {
    return { kind: 'absent' };
  }
  const plan = readPlanOfAction(context, access, action);
  const recorded = readEvidenceForAction(context, { access, actionId });
  if (
    !provenAbsenceHolds(input.absence, submissionAttemptOf(context, access, actionId), recorded)
  ) {
    return { kind: 'absent' };
  }
  const interpretation = {
    status: request === null ? 'failed_before_acceptance' : 'cancelled_before_fill',
    financialResult: action.record.financialResult,
    objectiveMet: action.record.objectiveMet,
    exposure: { kind: 'resolved', actualNotional: zero, actualCount: 0 },
    cancellation: 'none',
    books: null,
    observations: null,
  } satisfies OutcomeInterpretation;
  const outcome = recordActionOutcome(context, {
    access,
    actionId,
    expectedVersion: action.record.version,
    executionGeneration: input.executionGeneration,
    interpretation,
    recordedAt,
  });
  if (outcome.kind === 'stale_generation') return outcome;
  if (outcome.kind !== 'recorded') return { kind: 'absent' };
  releaseReservations(context, { access, actionId, recordedAt });
  invalidateProposalAssignments(context, { access, actionId, recordedAt });
  const claim = readActiveClaim(context, { access, actionId });
  if (claim !== null) releaseClaim(context, { access, claim, recordedAt });
  executionAudit(
    { appendAudit: input.appendAudit, plan, recordedAt },
    context,
    FINANCIAL_AUDIT_EVENTS.outcomeRecorded,
    {
      actionId,
      requestId: request?.id ?? null,
      previousState: action.record.state,
      state: outcome.action.record.state,
      terminalCause: outcome.action.record.terminalCause,
      reason: 'submission_not_found',
    },
  );
  const unresolved = readUnresolvedCancellationRequest(context, { access, actionId });
  if (unresolved !== null) {
    const resolved = resolveCancellationRequest(context, {
      access,
      requestId: unresolved.id,
      outcome: 'confirmed',
      recordedAt,
    });
    if (resolved.kind === 'resolved') {
      executionAudit(
        { appendAudit: input.appendAudit, plan, recordedAt },
        context,
        FINANCIAL_AUDIT_EVENTS.cancellationResolved,
        {
          actionId,
          requestId: unresolved.id,
          outcome: resolved.request.state,
          reason: 'submission_not_found',
        },
      );
    }
  }
  return { kind: 'closed' };
};

const unavailableLookup = { kind: 'unavailable' } as const satisfies LookupResult;

const RecordedOrderRefSchema = z.looseObject({
  orderRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u),
});

export const recordedProviderOrderRef = (
  context: TransactionContext,
  access: ReconciliationDependencies['access'],
  actionId: ActionId,
): string | null => {
  let latest: { readonly orderRef: string; readonly recordedAt: number } | null = null;
  for (const recorded of readEvidenceForAction(context, { access, actionId })) {
    if (recorded.evidence.kind !== 'submission_accepted') continue;
    const parsed = RecordedOrderRefSchema.safeParse(recorded.evidence.payload);
    if (!parsed.success) continue;
    const recordedAt = Date.parse(recorded.recordedAt);
    if (latest === null || recordedAt >= latest.recordedAt) {
      latest = { orderRef: parsed.data.orderRef, recordedAt };
    }
  }
  return latest?.orderRef ?? null;
};

const lookedUpAsReconciliation = (result: LookupResultV2): LookupResult =>
  result.kind === 'mismatch' ? unavailableLookup : result;

const boundedLookup = (call: Effect.Effect<LookupResult>): Effect.Effect<LookupResult> =>
  call.pipe(
    Effect.catchDefect(() => Effect.succeed<LookupResult>(unavailableLookup)),
    Effect.timeoutOrElse({
      duration: ACTION_PORT_CALL_TIMEOUT_MILLISECONDS,
      orElse: () => Effect.succeed<LookupResult>(unavailableLookup),
    }),
  );

const reconcilingStates: ReadonlySet<ActionRow['record']['state']> = new Set(
  RECONCILING_ACTION_STATES,
);

export const makeReconciliation = (dependencies: ReconciliationDependencies): Reconciliation => {
  const { resource, access, clock, ports, portCatalog, inFlight, commitOutcome, providerRequests } =
    dependencies;
  const portAfterAttempt = (plan: StoredPlan): ExecutionPortResolution =>
    resolvePortForPlan({ ports, portCatalog, plan, stage: 'after_attempt' });
  const appendAudit = financialAuditAppender({ resource, access });

  const readTargets = resource.read((context) =>
    Effect.try({
      try: () => {
        const actions = listActionsInStates(context, { access, states: RECONCILING_ACTION_STATES });
        return readableAmong(
          readableAmong(actions).map((action) => {
            const actionId = action.record.id;
            return attemptRead(
              (): ReconciliationTarget => ({
                action,
                plan: readPlanOfAction(context, access, action),
                submission: submissionAttemptOf(context, access, actionId),
                cancellation: cancellationAttemptOf(context, access, actionId),
              }),
              { actionId },
            );
          }),
        );
      },
      catch: asStorageError,
    }),
  );

  const recordedOrderRef = (actionId: ActionId) =>
    resource.read((context) =>
      Effect.try({
        try: () => recordedProviderOrderRef(context, access, actionId),
        catch: asStorageError,
      }),
    );

  const lookup = (port: EffectExecutionPort, plan: StoredPlan, attempt: ActionAttempt) =>
    Effect.suspend(() => {
      const readOnly = grantReadOnlyAccess(port.bindingId);
      const { lookupWithRequest } = port;
      if (providerRequests !== true || lookupWithRequest === undefined) {
        return boundedLookup(
          Effect.suspend(() => port.lookup(plan, readOnly, attempt.correlationId)),
        );
      }
      return Effect.flatMap(recordedOrderRef(attempt.actionId), (providerOrderRef) =>
        boundedLookup(
          Effect.suspend(() =>
            lookupWithRequest(plan, readOnly, {
              correlationId: attempt.correlationId,
              providerOrderRef,
              attemptRecordedAt: attempt.createdAt,
              referenceSource: 'recorded_evidence',
            }),
          ).pipe(Effect.map(lookedUpAsReconciliation)),
        ),
      );
    });

  const closeProvenAbsent = (
    actionId: ActionId,
    executionGeneration: number,
    absence: ProvenAbsence,
  ) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        if (now.kind === 'clock_uncertain') return { kind: 'clock_uncertain' } as const;
        return yield* Effect.try({
          try: () =>
            closeProvenAbsentOnContext(context, {
              access,
              appendAudit,
              actionId,
              executionGeneration,
              absence,
              recordedAt: now.recordedAt,
            }),
          catch: asStorageError,
        });
      }),
    );

  const recordTargetBlocker = (
    target: ReconciliationTarget,
    blocker: ReturnType<typeof bindingBlocker> | null,
  ) =>
    canonicalJsonStringify(target.action.blocker) === canonicalJsonStringify(blocker)
      ? Effect.void
      : resource.write((context) =>
          Effect.gen(function* () {
            const now = yield* financialNow(context, { clock, access });
            if (now.kind === 'clock_uncertain') return;
            yield* Effect.try({
              try: () => {
                const actionId = target.action.record.id;
                const stored = readActionRow(context, access, actionId);
                if (stored === null || !reconcilingStates.has(stored.record.state)) return;
                const recorded = recordActionBlocker(context, {
                  access,
                  actionId,
                  blocker,
                  recordedAt: now.recordedAt,
                });
                if (recorded.record.version === stored.record.version) return;
                const start = { appendAudit, plan: target.plan, recordedAt: now.recordedAt };
                if (blocker === null) {
                  executionAudit(start, context, FINANCIAL_AUDIT_EVENTS.executionUnblocked, {
                    actionId,
                  });
                  return;
                }
                executionAudit(start, context, FINANCIAL_AUDIT_EVENTS.executionBlocked, {
                  actionId,
                  blocker,
                });
              },
              catch: asStorageError,
            });
          }),
        );

  const recordFound = (
    port: EffectExecutionPort,
    target: ReconciliationTarget,
    attempt: ActionAttempt,
    input: ReconcileInput,
    tally: TargetTally,
  ) =>
    Effect.gen(function* () {
      const found = yield* lookup(port, target.plan, attempt);
      tally.lookups += 1;
      if (found.kind !== 'found') return found;
      const committed = yield* commitOutcome({
        actionId: target.action.record.id,
        attemptId: attempt.id,
        evidence: found.evidence,
        uncertain: false,
        executionGeneration: input.executionGeneration,
      });
      if (committed.kind === 'recorded') tally.recorded += 1;
      return found;
    });

  const submissionOutcomeMissing = (actionId: ActionId) =>
    resource.read((context) =>
      Effect.try({
        try: () =>
          readActionRow(context, access, actionId)?.record.state === 'executing' &&
          readEvidenceForAction(context, { access, actionId }).length === 0,
        catch: asStorageError,
      }),
    );

  const withSubmissionOutcome = (
    target: ReconciliationTarget,
    input: ReconcileInput,
    tally: TargetTally,
  ) =>
    Effect.gen(function* () {
      const actionId = target.action.record.id;
      if (!(yield* submissionOutcomeMissing(actionId))) return target;
      const committed = yield* commitOutcome({
        actionId,
        attemptId: target.submission.id,
        evidence: [],
        uncertain: true,
        executionGeneration: input.executionGeneration,
      });
      if (committed.kind !== 'recorded') return target;
      tally.recorded += 1;
      return { ...target, action: committed.action };
    });

  const reconcileTarget = (
    target: ReconciliationTarget,
    input: ReconcileInput,
    tally: TargetTally,
  ) =>
    Effect.gen(function* () {
      const resolution = portAfterAttempt(target.plan);
      if (resolution.kind === 'unavailable') {
        yield* recordTargetBlocker(
          yield* withSubmissionOutcome(target, input, tally),
          bindingBlocker(resolution.blocker, target.plan),
        );
        return;
      }
      if (isBindingBlocker(target.action.blocker)) yield* recordTargetBlocker(target, null);
      const { port } = resolution;
      const found = yield* recordFound(port, target, target.submission, input, tally);
      const { action } =
        found.kind === 'found' ? target : yield* withSubmissionOutcome(target, input, tally);
      const absence = proveAbsence({
        plan: target.plan,
        attempt: target.submission,
        lookup: found,
      });
      if (absence !== null && action.record.state === 'reconciliation_required') {
        const closed = yield* closeProvenAbsent(
          target.action.record.id,
          input.executionGeneration,
          absence,
        );
        if (closed.kind === 'closed') tally.recorded += 1;
        else if (closed.kind !== 'absent') tally.refused += 1;
      }
      if (target.cancellation !== null) {
        yield* recordFound(port, target, target.cancellation, input, tally);
      }
    });

  const reconcileOnce: Reconciliation['reconcileOnce'] = (input) =>
    Effect.gen(function* () {
      yield* refreshPortCatalog(portCatalog);
      const targets = yield* readTargets;
      const tally: TargetTally = { lookups: 0, recorded: 0, refused: 0 };
      let skipped = 0;
      for (const target of targets) {
        const actionId = target.action.record.id;
        const inFlightElsewhere = yield* holdingFailures(
          inFlight
            .runExclusive(actionId, reconcileTarget(target, input, tally))
            .pipe(Effect.map((ran) => ran.kind === 'in_flight')),
          {
            whenHeld: false,
            message: 'reconciliation target failed; later targets in the pass still run',
            annotations: { actionId },
          },
        );
        if (inFlightElsewhere) skipped += 1;
      }
      return { ...tally, skipped };
    });

  return {
    reconcileOnce,
    runReconciliationLoop: ({ executionGeneration, expireOnce }) => {
      const surviving = makeSurvivingPasses();
      return Effect.forever(
        surviving(Effect.asVoid(reconcileOnce({ executionGeneration })), {
          whenFailed: undefined,
          message: 'the pass that looks up outcomes failed; the next pass retries',
        }).pipe(
          Effect.andThen(
            surviving(Effect.asVoid(expireOnce()), {
              whenFailed: undefined,
              message: 'the pass that ends expired actions failed; the next pass retries',
            }),
          ),
          Effect.andThen(Effect.sleep(RECONCILIATION_INTERVAL_MILLISECONDS)),
        ),
      );
    },
  };
};
