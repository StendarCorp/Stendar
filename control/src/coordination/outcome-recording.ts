import { Cause, Effect } from 'effect';
import {
  appendOutcomeEvidence,
  listAttemptsForAction,
  listCancellationRequestsForAction,
  readActionRow,
  readActiveClaim,
  readEvidenceForAction,
  readStoredPlan,
  recordActionOutcome,
  releaseClaim,
  resolveCancellationRequest,
  uncertainInterpretation,
  type ActionRow,
  type OutcomeEvidenceAppendResult,
} from '../actions/assembly.js';
import {
  ActionRecordSchema,
  CANCELLATION_EVIDENCE_KINDS,
  isTerminalActionState,
  type ActionAttempt,
  type ActionState,
  type AttemptId,
  type CancellationRequest,
  type CancellationRequestOutcome,
  type EffectExecutionPort,
  type ExecutionPortCatalog,
  type ExecutionPortResolution,
  type ExecutionPortStage,
  type ExecutionUncertain,
  type OutcomeInterpretation,
  type PreparationResult,
  type ProviderEvidence,
  type RecordedOutcomeEvidence,
  type StoredPlan,
} from '../actions/index.js';
import {
  commitActualUsage,
  listActiveReservations,
  listReservationsForAction,
  recordContradictingUsage,
  releaseReservations,
  sumUsageForAction,
} from '../authority/reservations/assembly.js';
import {
  capacityKey,
  type CapacityTotals,
  type Reservation,
} from '../authority/reservations/index.js';
import { applyExchangeConsequences, publishObservations } from '../books/assembly.js';
import type { ContradictionId, ExchangeFillOutcome } from '../books/index.js';
import {
  addDecimal,
  compareDecimal,
  compareObservationInstants,
  multiplyDecimal,
  parseDecimal,
  subtractDecimal,
  type Decimal,
} from '../contracts/index.js';
import { readCurrentExecutionGeneration } from '../lifecycle/assembly.js';
import {
  annotateLog,
  type HeldLogAnnotations,
  type StorageTransactionError,
  type TransactionContext,
} from '../resources/index.js';
import { asStorageError, executionAudit, type AppendAudit } from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialNow,
  type FinancialCoordinationAccess,
  type FinancialCoordinationDependencies,
} from './financial-support.js';

export const ACTION_PORT_CALL_TIMEOUT_MILLISECONDS = 10_000;

const unavailablePreparation = { kind: 'unavailable' } as const satisfies PreparationResult;

export const boundedPreparation = (call: Effect.Effect<PreparationResult>) =>
  call.pipe(
    Effect.catchDefect(() => Effect.succeed<PreparationResult>(unavailablePreparation)),
    Effect.timeoutOrElse({
      duration: ACTION_PORT_CALL_TIMEOUT_MILLISECONDS,
      orElse: () => Effect.succeed<PreparationResult>(unavailablePreparation),
    }),
  );

export const portForPlan = (
  ports: readonly EffectExecutionPort[],
  plan: StoredPlan,
): EffectExecutionPort => {
  const port = ports.find(
    (candidate) =>
      candidate.effectType === plan.effectType &&
      candidate.bindingId === plan.effectFacts.bindingId,
  );
  if (port === undefined) {
    throw new TypeError(
      `no execution port serves effect type ${plan.effectType} on binding ${plan.effectFacts.bindingId}`,
    );
  }
  return port;
};

export const resolvePortForPlan = (input: {
  readonly ports: readonly EffectExecutionPort[];
  readonly portCatalog: ExecutionPortCatalog | undefined;
  readonly plan: StoredPlan;
  readonly stage: ExecutionPortStage;
}): ExecutionPortResolution =>
  input.portCatalog === undefined
    ? { kind: 'port', port: portForPlan(input.ports, input.plan) }
    : input.portCatalog.portFor(input.plan, input.stage);

export const refreshPortCatalog = (portCatalog: ExecutionPortCatalog | undefined) =>
  portCatalog === undefined ? Effect.void : portCatalog.refresh();

export type BoundedPortCallResult =
  | { readonly kind: 'evidence'; readonly evidence: readonly ProviderEvidence[] }
  | { readonly kind: 'uncertain'; readonly reason: string };

export const boundedPortCall = <R>(
  call: Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain, R>,
): Effect.Effect<BoundedPortCallResult, never, R> =>
  call.pipe(
    Effect.map((evidence): BoundedPortCallResult => ({ kind: 'evidence', evidence })),
    Effect.catchTag('ExecutionUncertain', (failure) =>
      Effect.succeed<BoundedPortCallResult>({ kind: 'uncertain', reason: failure.reason }),
    ),
    Effect.catchDefect(() =>
      Effect.succeed<BoundedPortCallResult>({ kind: 'uncertain', reason: 'port_defect' }),
    ),
    Effect.timeoutOrElse({
      duration: ACTION_PORT_CALL_TIMEOUT_MILLISECONDS,
      orElse: () =>
        Effect.succeed<BoundedPortCallResult>({ kind: 'uncertain', reason: 'port_timeout' }),
    }),
  );

export type InFlightPortCallResult<A> =
  | { readonly kind: 'in_flight' }
  | { readonly kind: 'ran'; readonly value: A };

export interface InFlightPortCalls {
  readonly runExclusive: <A, E, R>(
    actionId: string,
    program: Effect.Effect<A, E, R>,
  ) => Effect.Effect<InFlightPortCallResult<A>, E, R>;
  readonly isInFlight: (actionId: string) => boolean;
}

export const makeInFlightPortCalls = (): InFlightPortCalls => {
  const running = new Set<string>();
  return {
    runExclusive: <A, E, R>(actionId: string, program: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend((): Effect.Effect<InFlightPortCallResult<A>, E, R> => {
          if (running.has(actionId)) return Effect.succeed({ kind: 'in_flight' });
          running.add(actionId);
          return restore(program).pipe(
            Effect.map((value): InFlightPortCallResult<A> => ({ kind: 'ran', value })),
            Effect.ensuring(
              Effect.sync(() => {
                running.delete(actionId);
              }),
            ),
          );
        }),
      ),
    isInFlight: (actionId) => running.has(actionId),
  };
};

export const holdingFailures = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  hold: {
    readonly whenHeld: A;
    readonly message: string;
    readonly annotations?: HeldLogAnnotations;
  },
): Effect.Effect<A, E, R> =>
  program.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning(hold.message, cause).pipe(
            annotateLog({ ...hold.annotations }),
            Effect.as(hold.whenHeld),
          ),
    ),
  );

export interface OutcomeRecordingDependencies extends FinancialCoordinationDependencies {
  readonly ports: readonly EffectExecutionPort[];
  readonly portCatalog?: ExecutionPortCatalog;
}

export interface OutcomeRecordingInput {
  readonly actionId: string;
  readonly attemptId: AttemptId;
  readonly evidence: readonly ProviderEvidence[];
  readonly uncertain: boolean;
  readonly executionGeneration: number;
}

export type OutcomeRecordingResult =
  | { readonly kind: 'recorded'; readonly action: ActionRow }
  | { readonly kind: 'unchanged'; readonly action: ActionRow }
  | { readonly kind: 'stale_generation' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'clock_uncertain' };

export interface OutcomeRecording {
  readonly commitOutcome: (
    input: OutcomeRecordingInput,
  ) => Effect.Effect<OutcomeRecordingResult, StorageTransactionError>;
}

interface RecordingStep {
  readonly context: TransactionContext;
  readonly dependencies: OutcomeRecordingDependencies;
  readonly appendAudit: AppendAudit;
  readonly request: OutcomeRecordingInput;
  readonly action: ActionRow;
  readonly plan: StoredPlan;
  readonly appended: OutcomeEvidenceAppendResult;
  readonly recordedAt: string;
}

const unknownAction = { kind: 'unknown' } as const satisfies OutcomeRecordingResult;
const staleGeneration = { kind: 'stale_generation' } as const satisfies OutcomeRecordingResult;
const zero = parseDecimal('0');

const generationReads = (access: FinancialCoordinationAccess) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) => {
    const row = access.queryRows(context, sql, parameters)[0];
    return row === undefined ? undefined : Object.values(row)[0];
  },
});

const recordedEvidence = (step: RecordingStep): readonly RecordedOutcomeEvidence[] =>
  readEvidenceForAction(step.context, {
    access: step.dependencies.access,
    actionId: step.action.record.id,
  });

const interpret = (
  step: RecordingStep,
  recorded: readonly RecordedOutcomeEvidence[],
): OutcomeInterpretation => {
  if (step.request.uncertain) return uncertainInterpretation(step.action);
  const evidence = recorded.map((item) => item.evidence);
  const resolution = resolvePortForPlan({
    ports: step.dependencies.ports,
    portCatalog: step.dependencies.portCatalog,
    plan: step.plan,
    stage: 'after_attempt',
  });
  return resolution.kind === 'port'
    ? resolution.port.interpret(step.plan, evidence)
    : uncertainInterpretation(step.action);
};

const fillNotionals = (
  books: NonNullable<OutcomeInterpretation['books']>,
): ReadonlyMap<string, Decimal> =>
  new Map(
    books.fills.map((fill) => [
      fill.providerFillRef,
      addDecimal(multiplyDecimal(fill.quantity, fill.price, 'ceiling'), fill.fee.amount),
    ]),
  );

const summedFillNotional = (
  books: NonNullable<OutcomeInterpretation['books']>,
  fills: readonly ExchangeFillOutcome[],
  include: (outcome: ExchangeFillOutcome) => boolean,
): Decimal => {
  const notionals = fillNotionals(books);
  return fills.reduce((total, outcome) => {
    if (!include(outcome)) return total;
    const notional = notionals.get(outcome.providerFillRef);
    if (notional === undefined) {
      throw new TypeError(`recorded fill ${outcome.providerFillRef} has no books price`);
    }
    return addDecimal(total, notional);
  }, zero);
};

const insertedFillNotional = (
  books: NonNullable<OutcomeInterpretation['books']>,
  fills: readonly ExchangeFillOutcome[],
): Decimal => summedFillNotional(books, fills, (outcome) => outcome.kind === 'recorded');

const storedFillNotional = (
  books: NonNullable<OutcomeInterpretation['books']>,
  fills: readonly ExchangeFillOutcome[],
): Decimal => summedFillNotional(books, fills, (outcome) => outcome.kind !== 'contradiction');

const applyBooks = (
  step: RecordingStep,
  interpretation: OutcomeInterpretation,
): {
  readonly contradictionIds: readonly ContradictionId[];
  readonly recordedFills: readonly ExchangeFillOutcome[];
} => {
  const { context, recordedAt } = step;
  const { access } = step.dependencies;
  const contradictionIds = new Set<ContradictionId>();
  let recordedFills: readonly ExchangeFillOutcome[] = [];
  if (interpretation.books !== null) {
    const applied = applyExchangeConsequences(context, {
      access,
      consequences: interpretation.books,
      recordedAt,
    });
    for (const id of applied.contradictionIds) contradictionIds.add(id);
    recordedFills = applied.fills;
  }
  if (interpretation.observations !== null) {
    const published = publishObservations(context, {
      access,
      batch: interpretation.observations,
      recordedAt,
    });
    for (const id of published.contradictionIds) contradictionIds.add(id);
  }
  return { contradictionIds: [...contradictionIds], recordedFills };
};

const latestReservationPerCapacity = (
  reservations: readonly Reservation[],
): readonly Reservation[] => [
  ...new Map(
    reservations.map((reservation) => [capacityKey(reservation.capacity), reservation]),
  ).values(),
];

const capacityHasRecordedUsage = (history: CapacityTotals): boolean =>
  compareDecimal(history.notional, zero) === 1 || history.count > 0;

const usageCharge = (
  exposure: OutcomeInterpretation['exposure'],
  history: CapacityTotals,
  insertedNotional: Decimal,
): { readonly notional: Decimal; readonly count: number } | null => {
  if (exposure.kind === 'resolved') {
    if (compareDecimal(exposure.actualNotional, history.notional) !== 1) return null;
    return {
      notional: subtractDecimal(exposure.actualNotional, history.notional),
      count: Math.max(exposure.actualCount - history.count, 0),
    };
  }
  return { notional: insertedNotional, count: history.count === 0 ? 1 : 0 };
};

const recordUsageAboveHistory = (
  step: RecordingStep,
  interpretation: OutcomeInterpretation,
  insertedNotional: Decimal,
) => {
  const { exposure } = interpretation;
  if (exposure.kind !== 'resolved' && compareDecimal(insertedNotional, zero) !== 1) return;
  const { context, recordedAt } = step;
  const { access } = step.dependencies;
  const actionId = step.action.record.id;
  const histories = latestReservationPerCapacity(
    listReservationsForAction(context, { access, actionId }),
  ).map((reservation) => ({
    reservation,
    history: sumUsageForAction(context, {
      access,
      actionId,
      capacity: reservation.capacity,
    }),
  }));
  const someCapacityHasUsage = histories.some(({ history }) => capacityHasRecordedUsage(history));
  for (const { reservation, history } of histories) {
    if (someCapacityHasUsage && !capacityHasRecordedUsage(history)) continue;
    const charge = usageCharge(exposure, history, insertedNotional);
    if (charge === null || compareDecimal(charge.notional, zero) !== 1) continue;
    recordContradictingUsage(context, {
      access,
      actionId,
      capacity: reservation.capacity,
      notional: charge.notional,
      count: charge.count,
      ...(reservation.notionalLimit === null ? {} : { notionalLimit: reservation.notionalLimit }),
      ...(reservation.countLimit === null ? {} : { countLimit: reservation.countLimit }),
      recordedAt,
    });
  }
};

const recordOpenFillShortfall = (
  step: RecordingStep,
  books: NonNullable<OutcomeInterpretation['books']>,
  fills: readonly ExchangeFillOutcome[],
) => {
  if (!fills.some((outcome) => outcome.kind === 'recorded')) return;
  const covered = storedFillNotional(books, fills);
  if (compareDecimal(covered, zero) !== 1) return;
  const { context, recordedAt } = step;
  const { access } = step.dependencies;
  const actionId = step.action.record.id;
  for (const reservation of listActiveReservations(context, { access, actionId })) {
    const history = sumUsageForAction(context, {
      access,
      actionId,
      capacity: reservation.capacity,
    });
    const held = addDecimal(reservation.notional, history.notional);
    if (compareDecimal(covered, held) !== 1) continue;
    recordContradictingUsage(context, {
      access,
      actionId,
      capacity: reservation.capacity,
      notional: subtractDecimal(covered, held),
      count: 0,
      ...(reservation.notionalLimit === null ? {} : { notionalLimit: reservation.notionalLimit }),
      ...(reservation.countLimit === null ? {} : { countLimit: reservation.countLimit }),
      recordedAt,
    });
  }
};

const applyReservationConsequences = (
  step: RecordingStep,
  interpretation: OutcomeInterpretation,
): void => {
  const { exposure } = interpretation;
  if (exposure.kind === 'open') return;
  const { context, recordedAt } = step;
  const { access } = step.dependencies;
  const actionId = step.action.record.id;
  if (compareDecimal(exposure.actualNotional, zero) === 0 && exposure.actualCount === 0) {
    releaseReservations(context, { access, actionId, recordedAt });
    return;
  }
  commitActualUsage(context, {
    access,
    actionId,
    actual: { notional: exposure.actualNotional, count: exposure.actualCount },
    recordedAt,
  });
};

const isCancellationAnswer = ({ evidence }: RecordedOutcomeEvidence): boolean =>
  CANCELLATION_EVIDENCE_KINDS.some((kind) => kind === evidence.kind);

const lastAttemptBefore = (
  attempts: readonly ActionAttempt[],
  { attemptKind, attemptOrdinal, recordedAt }: RecordedOutcomeEvidence,
): number =>
  attemptKind === 'cancellation'
    ? attemptOrdinal
    : Math.max(
        0,
        ...attempts
          .filter(
            ({ kind, createdAt }) =>
              kind === 'cancellation' && compareObservationInstants(createdAt, recordedAt) !== 1,
          )
          .map(({ ordinal }) => ordinal),
      );

const answeredAttempts = (
  attempts: readonly ActionAttempt[],
  recorded: readonly RecordedOutcomeEvidence[],
): ReadonlyMap<RecordedOutcomeEvidence, number> => {
  const answers = recorded
    .filter(isCancellationAnswer)
    .map((item) => ({ item, ordinal: lastAttemptBefore(attempts, item) }));
  return new Map(
    answers.map(({ item }) => [
      item,
      Math.min(
        ...answers
          .filter((copy) => copy.item.evidence.digest === item.evidence.digest)
          .map(({ ordinal }) => ordinal),
      ),
    ]),
  );
};

const cancellationOutcome = (
  cancellation: OutcomeInterpretation['cancellation'],
  state: ActionState,
): CancellationRequestOutcome | null => {
  switch (cancellation) {
    case 'rejected':
    case 'pending':
    case 'confirmed':
    case 'ambiguous':
      return cancellation;
    case 'irreversible':
      return 'too_late';
    case 'none':
      return isTerminalActionState(state) ? 'too_late' : null;
    default: {
      const unreachable: never = cancellation;
      throw new TypeError(`unknown outcome cancellation ${String(unreachable)}`);
    }
  }
};

const requestOutcomes = (
  step: RecordingStep,
  recorded: readonly RecordedOutcomeEvidence[],
  state: ActionState,
): readonly {
  readonly request: CancellationRequest;
  readonly outcome: CancellationRequestOutcome;
}[] => {
  const { context } = step;
  const input = { access: step.dependencies.access, actionId: step.action.record.id };
  const requests = listCancellationRequestsForAction(context, input);
  if (requests.length === 0) return [];
  const attempts = listAttemptsForAction(context, input);
  const answered = answeredAttempts(attempts, recorded);
  return requests.flatMap((request, index) => {
    const attempt = attempts.find(({ id }) => id === request.attemptId);
    const cancellation =
      attempt === undefined
        ? 'none'
        : interpret(
            step,
            recorded.filter((item) => (answered.get(item) ?? attempt.ordinal) === attempt.ordinal),
          ).cancellation;
    const outcome = cancellationOutcome(cancellation, state);
    const reopensOlderRequest = outcome === 'pending' && index < requests.length - 1;
    return outcome === null || outcome === request.state || reopensOlderRequest
      ? []
      : [{ request, outcome }];
  });
};

const resolveCancellations = (
  step: RecordingStep,
  input: {
    readonly recorded: readonly RecordedOutcomeEvidence[];
    readonly interpretation: OutcomeInterpretation;
    readonly state: ActionState;
  },
): boolean => {
  if (input.interpretation.status === 'uncertain') return false;
  const { context, recordedAt } = step;
  const { access } = step.dependencies;
  const actionId = step.action.record.id;
  let changed = false;
  for (const { request, outcome } of requestOutcomes(step, input.recorded, input.state)) {
    const resolved = resolveCancellationRequest(context, {
      access,
      requestId: request.id,
      outcome,
      recordedAt,
    });
    if (resolved.kind !== 'resolved') continue;
    executionAudit(step, context, FINANCIAL_AUDIT_EVENTS.cancellationResolved, {
      actionId,
      requestId: request.id,
      outcome: resolved.request.state,
    });
    changed = true;
  }
  return changed;
};

const releaseTerminalClaim = (step: RecordingStep, state: ActionState): void => {
  if (!isTerminalActionState(state)) return;
  const { context, recordedAt } = step;
  const { access } = step.dependencies;
  const claim = readActiveClaim(context, { access, actionId: step.action.record.id });
  if (claim !== null) releaseClaim(context, { access, claim, recordedAt });
};

const outcomeAudit = (
  step: RecordingStep,
  input: {
    readonly action: ActionRow;
    readonly interpretation: OutcomeInterpretation;
    readonly contradictionIds: readonly ContradictionId[];
    readonly afterTerminal: boolean;
  },
): void => {
  const { financialResult, objectiveMet } = input.action.record;
  executionAudit(step, step.context, FINANCIAL_AUDIT_EVENTS.outcomeRecorded, {
    actionId: step.action.record.id,
    attemptId: step.request.attemptId,
    previousState: step.action.record.state,
    state: input.action.record.state,
    filledQuantity: financialResult?.filledQuantity ?? null,
    unfilledQuantity: financialResult?.unfilledQuantity ?? null,
    incurredFees: financialResult?.incurredFees ?? null,
    objectiveMet,
    cancellation: input.interpretation.cancellation,
    contradictionIds: input.contradictionIds,
    appendedEvidence: step.appended.appended,
    duplicateEvidence: step.appended.duplicates,
    afterTerminal: input.afterTerminal,
  });
};

const recordAfterTerminal = (step: RecordingStep): OutcomeRecordingResult => {
  const recorded = recordedEvidence(step);
  const interpretation = interpret(step, recorded);
  const applied = applyBooks(step, interpretation);
  recordUsageAboveHistory(
    step,
    interpretation,
    interpretation.books === null
      ? zero
      : insertedFillNotional(interpretation.books, applied.recordedFills),
  );
  if (applied.contradictionIds.length === 0) {
    resolveCancellations(step, { recorded, interpretation, state: step.action.record.state });
  }
  if (step.appended.appended > 0) {
    outcomeAudit(step, {
      action: step.action,
      interpretation,
      contradictionIds: applied.contradictionIds,
      afterTerminal: true,
    });
  }
  return { kind: 'unchanged', action: step.action };
};

const recordOnTransaction = (step: RecordingStep): OutcomeRecordingResult => {
  const { context, recordedAt, request } = step;
  const { access } = step.dependencies;
  const recorded = recordedEvidence(step);
  const interpreted = interpret(step, recorded);
  const applied = applyBooks(step, interpreted);
  const interpretation =
    applied.contradictionIds.length > 0 ? uncertainInterpretation(step.action) : interpreted;
  const outcome = recordActionOutcome(context, {
    access,
    actionId: step.action.record.id,
    expectedVersion: step.action.record.version,
    executionGeneration: request.executionGeneration,
    interpretation,
    recordedAt,
  });
  if (outcome.kind === 'stale_generation') {
    throw new TypeError('the execution generation changed inside the outcome transaction');
  }
  const state = outcome.action.record.state;
  if (outcome.kind === 'recorded') applyReservationConsequences(step, interpretation);
  if (interpretation.exposure.kind === 'open' && interpreted.books !== null) {
    recordOpenFillShortfall(step, interpreted.books, applied.recordedFills);
  }
  const cancellationResolved = resolveCancellations(step, { recorded, interpretation, state });
  releaseTerminalClaim(step, state);
  if (outcome.kind === 'recorded' || cancellationResolved || step.appended.appended > 0) {
    outcomeAudit(step, {
      action: outcome.action,
      interpretation,
      contradictionIds: applied.contradictionIds,
      afterTerminal: false,
    });
  }
  return { kind: outcome.kind, action: outcome.action };
};

const commitOnContext = (
  context: TransactionContext,
  input: {
    readonly dependencies: OutcomeRecordingDependencies;
    readonly appendAudit: AppendAudit;
    readonly request: OutcomeRecordingInput;
    readonly recordedAt: string;
  },
): OutcomeRecordingResult => {
  const { dependencies, request, recordedAt } = input;
  const { access } = dependencies;
  const identity = ActionRecordSchema.shape.id.safeParse(request.actionId);
  if (!identity.success) return unknownAction;
  const action = readActionRow(context, access, identity.data);
  if (action === null) return unknownAction;
  const plan = readStoredPlan(context, access, action.record.planId);
  if (plan === null) return unknownAction;
  const generation = readCurrentExecutionGeneration(context, { access: generationReads(access) });
  if (generation !== request.executionGeneration) return staleGeneration;
  const appended = appendOutcomeEvidence(context, {
    access,
    attemptId: request.attemptId,
    evidence: request.evidence,
    recordedAt,
  });
  const step: RecordingStep = {
    context,
    dependencies,
    appendAudit: input.appendAudit,
    request,
    action,
    plan,
    appended,
    recordedAt,
  };
  return isTerminalActionState(action.record.state)
    ? recordAfterTerminal(step)
    : recordOnTransaction(step);
};

export const makeOutcomeRecording = (
  dependencies: OutcomeRecordingDependencies,
): OutcomeRecording => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  return {
    commitOutcome: (request) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          if (now.kind === 'clock_uncertain') {
            return { kind: 'clock_uncertain' } satisfies OutcomeRecordingResult;
          }
          return yield* Effect.try({
            try: () =>
              commitOnContext(context, {
                dependencies,
                appendAudit,
                request,
                recordedAt: now.recordedAt,
              }),
            catch: asStorageError,
          });
        }),
      ),
  };
};
