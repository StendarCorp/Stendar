import { Effect } from 'effect';
import {
  grantReadOnlyAccess,
  listActionsInStates,
  listOpenCancellationRequests,
  readRestartHold,
  type ActionRow,
} from '../actions/assembly.js';
import type {
  CancellationRequest,
  EffectExecutionPort,
  ExecutionPortCatalog,
} from '../actions/index.js';
import {
  annotateLog,
  attemptRead,
  holdingFailures,
  makeSurvivingPasses,
  readableAmong,
  type StorageTransactionError,
} from '../resources/index.js';
import type { CancellationAttempt } from './cancellation.js';
import type { Commitment } from './commitment.js';
import {
  asStorageError,
  restartHoldBlocksUnstartedAction,
  type ExecutionStart,
} from './execution-start.js';
import type { FinancialCoordinationDependencies } from './financial-support.js';
import {
  boundedPortCall,
  boundedPreparation,
  portForPlan,
  refreshPortCatalog,
  type InFlightPortCalls,
  type OutcomeRecording,
  type OutcomeRecordingInput,
  type OutcomeRecordingResult,
} from './outcome-recording.js';

export const ACTION_WORKER_IDLE_POLL_MILLISECONDS = 250;

export interface ActionWorkerDependencies extends FinancialCoordinationDependencies {
  readonly ports: readonly EffectExecutionPort[];
  readonly portCatalog?: ExecutionPortCatalog;
  readonly inFlight: InFlightPortCalls;
  readonly executionStart: ExecutionStart;
  readonly commitment: Commitment;
  readonly commitOutcome: OutcomeRecording['commitOutcome'];
  readonly cancellationAttempt: CancellationAttempt;
}

export interface ActionWorkerInput {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
  readonly instanceId: string;
  readonly activatedAt: string;
}

export interface ActionWorkerPassResult {
  readonly advanced: number;
  readonly cancellationsRun: number;
}

export interface ActionWorker {
  readonly runActionWorkerPass: (
    input: ActionWorkerInput,
  ) => Effect.Effect<ActionWorkerPassResult, StorageTransactionError>;
  readonly runActionWorker: (input: ActionWorkerInput) => Effect.Effect<never>;
}

type Advancement = { readonly kind: 'advanced' } | { readonly kind: 'held' };

export const makeActionWorker = (dependencies: ActionWorkerDependencies): ActionWorker => {
  const { resource, access, ports, inFlight } = dependencies;
  const { executionStart, commitment, commitOutcome, cancellationAttempt } = dependencies;
  const { portCatalog } = dependencies;
  const commitOutcomeOnceTrusted = (
    outcome: OutcomeRecordingInput,
  ): Effect.Effect<
    Exclude<OutcomeRecordingResult, { readonly kind: 'clock_uncertain' }>,
    StorageTransactionError
  > =>
    Effect.flatMap(commitOutcome(outcome), (committed) =>
      committed.kind === 'clock_uncertain'
        ? Effect.sleep(ACTION_WORKER_IDLE_POLL_MILLISECONDS).pipe(
            Effect.andThen(Effect.suspend(() => commitOutcomeOnceTrusted(outcome))),
          )
        : Effect.succeed(committed),
    );
  const recordSubmission = (outcome: OutcomeRecordingInput) =>
    Effect.gen(function* () {
      const committed = yield* commitOutcomeOnceTrusted(outcome);
      switch (committed.kind) {
        case 'recorded':
        case 'unchanged':
          return;
        case 'stale_generation':
          return yield* Effect.logWarning(
            'a later runtime took over before the submission outcome was recorded; reconciliation looks the order up',
          ).pipe(annotateLog({ actionId: outcome.actionId }));
        case 'unknown':
          return yield* Effect.die(new TypeError('the outcome commit lost the submitted action'));
        default: {
          const unreachable: never = committed;
          return yield* Effect.die(
            new TypeError(`unknown outcome commit result ${String(unreachable)}`),
          );
        }
      }
    });
  const advance = (action: ActionRow, input: ActionWorkerInput) =>
    Effect.gen(function* () {
      const actionId = action.record.id;
      const start = yield* executionStart.startExecution({
        actionId,
        admissionEpoch: input.admissionEpoch,
        executionGeneration: input.executionGeneration,
        instanceId: input.instanceId,
        restartHold: { activatedAt: input.activatedAt },
        ...(portCatalog === undefined ? {} : { portCatalog }),
      });
      if (start.kind === 'held') return { kind: 'held' } satisfies Advancement;
      if (start.kind === 'already_claimed') {
        yield* executionStart.releaseExecutionStart({
          actionId,
          abandonedBy: {
            instanceId: input.instanceId,
            admissionEpoch: input.admissionEpoch,
            executionGeneration: input.executionGeneration,
          },
        });
        return { kind: 'advanced' } satisfies Advancement;
      }
      if (start.kind !== 'reserved') return { kind: 'advanced' } satisfies Advancement;
      const { plan, claim, port: resolvedPort } = start;
      let attemptCommitted = false;
      const releaseStart = Effect.asVoid(executionStart.releaseExecutionStart({ actionId }));
      yield* Effect.gen(function* () {
        const port = resolvedPort ?? (yield* Effect.sync(() => portForPlan(ports, plan)));
        const prepared = yield* boundedPreparation(
          Effect.suspend(() => port.prepare(plan, grantReadOnlyAccess(port.bindingId))),
        );
        if (prepared.kind === 'stale') {
          yield* commitment.abandonBeforeAttempt({ actionId, claim });
          return;
        }
        if (prepared.kind === 'unavailable') {
          yield* releaseStart;
          return;
        }
        const committed = yield* commitment.commitAttempt({
          actionId,
          claim,
          bindingId: port.bindingId,
        });
        if (committed.kind === 'clock_uncertain') {
          yield* releaseStart;
          return;
        }
        if (committed.kind !== 'committed') return;
        attemptCommitted = true;
        const submitted = yield* boundedPortCall(
          Effect.suspend(() => port.submit(plan, committed.access)),
        );
        yield* recordSubmission({
          actionId,
          attemptId: committed.attempt.id,
          evidence: submitted.kind === 'evidence' ? submitted.evidence : [],
          uncertain: submitted.kind !== 'evidence',
          executionGeneration: input.executionGeneration,
        });
      }).pipe(
        Effect.tapError(() => (attemptCommitted ? Effect.void : releaseStart)),
        Effect.catchDefect((defect) =>
          (attemptCommitted ? Effect.void : releaseStart).pipe(Effect.andThen(Effect.die(defect))),
        ),
        Effect.onInterrupt(() => (attemptCommitted ? Effect.void : releaseStart)),
      );
      return { kind: 'advanced' } satisfies Advancement;
    });
  const advanceHoldingFailures = (action: ActionRow, input: ActionWorkerInput) =>
    holdingFailures(
      refreshPortCatalog(portCatalog).pipe(
        Effect.andThen(inFlight.runExclusive(action.record.id, advance(action, input))),
        Effect.map((ran) => ran.kind === 'ran' && ran.value.kind === 'advanced'),
      ),
      {
        whenHeld: false,
        message: 'action advance failed; the action stays held',
        annotations: { actionId: action.record.id },
      },
    );
  const cancelHoldingFailures = (request: CancellationRequest, input: ActionWorkerInput) =>
    holdingFailures(
      cancellationAttempt
        .runCancellationAttempt({
          requestId: request.id,
          executionGeneration: input.executionGeneration,
        })
        .pipe(Effect.as(true)),
      {
        whenHeld: false,
        message: 'cancellation attempt failed; later requests in the pass still run',
        annotations: { actionId: request.actionId, cancellationRequestId: request.id },
      },
    );
  const runActionWorkerPass = (input: ActionWorkerInput) =>
    Effect.gen(function* () {
      yield* refreshPortCatalog(portCatalog);
      const pending = yield* resource.read((context) =>
        Effect.try({
          try: () => ({
            actions: readableAmong(listActionsInStates(context, { access, states: ['scheduled'] })),
            requests: readableAmong(listOpenCancellationRequests(context, { access })),
            hold: attemptRead(() => readRestartHold(context, { access })),
          }),
          catch: asStorageError,
        }),
      );
      let advanced = 0;
      for (const action of pending.actions) {
        if (
          pending.hold.kind === 'unreadable' ||
          restartHoldBlocksUnstartedAction(pending.hold.fact, action.createdAt, input.activatedAt)
        ) {
          continue;
        }
        if (yield* advanceHoldingFailures(action, input)) advanced += 1;
      }
      let cancellationsRun = 0;
      for (const request of pending.requests) {
        if (request.state !== 'awaiting_attempt') continue;
        if (yield* cancelHoldingFailures(request, input)) cancellationsRun += 1;
      }
      return { advanced, cancellationsRun } satisfies ActionWorkerPassResult;
    });
  return {
    runActionWorkerPass,
    runActionWorker: (input) => {
      const surviving = makeSurvivingPasses();
      return Effect.forever(
        surviving(Effect.asVoid(runActionWorkerPass(input)), {
          whenFailed: undefined,
          message: 'the pass that starts actions failed; the next pass retries',
        }).pipe(Effect.andThen(Effect.sleep(ACTION_WORKER_IDLE_POLL_MILLISECONDS))),
      );
    },
  };
};
