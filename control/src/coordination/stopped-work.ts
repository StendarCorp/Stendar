import { Effect } from 'effect';
import {
  isUnstartedState,
  listUnstartedActions,
  readActionRow,
  readActiveClaim,
  readStoredPlan,
  type UnstartedAction,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId } from '../actions/index.js';
import {
  activeRestrictionsForAction,
  listActiveRestrictions,
} from '../authority/emergency/assembly.js';
import {
  emergencyScopeKey,
  restrictionAppliesTo,
  type EmergencyScope,
} from '../authority/emergency/index.js';
import { listActiveReservations } from '../authority/reservations/assembly.js';
import { ReservationStoredFactError } from '../authority/reservations/index.js';
import { StorageTransactionError, type TransactionContext } from '../resources/index.js';
import { asStorageError, endAction, endedByStop, type EndingStep } from './execution-start.js';
import {
  financialAuditAppender,
  financialNow,
  type FinancialCoordinationAccess,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { holdingFailures } from './outcome-recording.js';

const CANCELLATION_BATCH = 50;

interface StoppedWork {
  readonly cancelled: readonly ActionId[];
  readonly complete: boolean;
}

export type ResumeAttempt<A> =
  | { readonly kind: 'work_waiting'; readonly work: readonly UnstartedAction[] }
  | { readonly kind: 'answered'; readonly answer: A };

export const listStoppedWork = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  scopes: readonly EmergencyScope[],
): readonly UnstartedAction[] =>
  scopes.length === 0
    ? []
    : listUnstartedActions(context, { access }).filter((action) =>
        scopes.some((scope) => restrictionAppliesTo(scope, action)),
      );

type StartFacts = 'readable' | 'unreadable';

const readStartFacts = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  actionId: ActionId,
): StartFacts => {
  try {
    const action = readActionRow(context, access, actionId);
    readActiveClaim(context, { access, actionId });
    listActiveReservations(context, { access, actionId });
    return action === null || readStoredPlan(context, access, action.record.planId) === null
      ? 'unreadable'
      : 'readable';
  } catch (cause) {
    if (cause instanceof ActionsStoredFactError || cause instanceof ReservationStoredFactError) {
      return 'unreadable';
    }
    throw cause;
  }
};

export const startableStoppedWork = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  scope?: EmergencyScope,
): readonly UnstartedAction[] => {
  const stopped = listActiveRestrictions(context, { access })
    .map((restriction) => restriction.scope)
    .filter(
      (active) => scope === undefined || emergencyScopeKey(active) === emergencyScopeKey(scope),
    );
  return listStoppedWork(context, access, stopped).filter(
    (action) => readStartFacts(context, access, action.id) === 'readable',
  );
};

const cancelledByStop = (
  context: TransactionContext,
  step: Pick<EndingStep, 'dependencies' | 'appendAudit' | 'recordedAt'>,
  waiting: UnstartedAction,
): boolean => {
  const { access } = step.dependencies;
  const action = readActionRow(context, access, waiting.id);
  if (action === null) return false;
  if (!isUnstartedState(action.record.state)) {
    return action.record.terminalCause === 'emergency_stop';
  }
  const stop = activeRestrictionsForAction(context, { access, ...waiting })[0];
  if (stop === undefined) return false;
  endAction(context, { ...step, action, plan: action }, endedByStop(stop.id));
  return true;
};

const joined = (parts: readonly StoppedWork[]): StoppedWork => ({
  cancelled: parts.flatMap((part) => part.cancelled),
  complete: parts.every((part) => part.complete),
});

export const makeStoppedWork = (dependencies: FinancialCoordinationDependencies) => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });

  const cancelTogether = (batch: readonly UnstartedAction[]) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const { recordedAt } = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: () =>
            batch
              .filter((action) =>
                cancelledByStop(context, { dependencies, appendAudit, recordedAt }, action),
              )
              .map((action) => action.id),
          catch: asStorageError,
        });
      }),
    );

  const cancelAlone = (
    action: UnstartedAction,
  ): Effect.Effect<StoppedWork, StorageTransactionError> =>
    holdingFailures(
      Effect.map(
        cancelTogether([action]),
        (cancelled): StoppedWork => ({ cancelled, complete: true }),
      ),
      {
        whenHeld: { cancelled: [], complete: false },
        message: 'a stopped action was not cancelled; it cannot start while the stop is in force',
        annotations: { actionId: action.id },
      },
    );

  const cancelBatch = (batch: readonly UnstartedAction[]) =>
    Effect.gen(function* () {
      const cancelled = yield* holdingFailures(cancelTogether(batch), {
        whenHeld: null,
        message: 'stopped actions were not cancelled together; each one is cancelled alone',
      });
      return cancelled === null
        ? joined(yield* Effect.forEach(batch, cancelAlone))
        : { cancelled, complete: true };
    });

  const cancelStoppedWork = (
    work: readonly UnstartedAction[],
  ): Effect.Effect<StoppedWork, StorageTransactionError> =>
    Effect.map(
      Effect.forEach(
        Array.from({ length: Math.ceil(work.length / CANCELLATION_BATCH) }, (_, index) =>
          work.slice(index * CANCELLATION_BATCH, (index + 1) * CANCELLATION_BATCH),
        ),
        (batch) => cancelBatch(batch).pipe(Effect.tap(() => Effect.yieldNow)),
      ),
      joined,
    );

  const finishStoppedWork = holdingFailures(
    Effect.flatMap(
      resource.read((context) =>
        Effect.try({
          try: () => startableStoppedWork(context, access),
          catch: asStorageError,
        }),
      ),
      (work) => Effect.asVoid(cancelStoppedWork(work)),
    ),
    {
      whenHeld: undefined,
      message: 'stopped actions were not read; none can start while the stop is in force',
    },
  );

  const afterStoppedWorkEnds = <A>(
    attempt: Effect.Effect<ResumeAttempt<A>, StorageTransactionError>,
  ): Effect.Effect<A, StorageTransactionError> =>
    Effect.gen(function* () {
      const attempted = yield* attempt;
      if (attempted.kind === 'answered') return attempted.answer;
      const { complete } = yield* cancelStoppedWork(attempted.work);
      if (!complete) {
        return yield* new StorageTransactionError({
          kind: 'operation-failed',
          cause: new Error('stopped actions could still start, so the stop stays in force'),
        });
      }
      return yield* afterStoppedWorkEnds(attempt);
    });

  return { afterStoppedWorkEnds, cancelStoppedWork, finishStoppedWork };
};
