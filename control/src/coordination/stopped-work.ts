import { Effect } from 'effect';
import {
  isUnstartedState,
  listUnstartedActions,
  readActionRow,
  type UnstartedAction,
} from '../actions/assembly.js';
import type { ActionId } from '../actions/index.js';
import {
  activeRestrictionsForAction,
  listActiveRestrictions,
  type EmergencyRestriction,
} from '../authority/emergency/assembly.js';
import {
  emergencyScopeKey,
  restrictionAppliesTo,
  type EmergencyScope,
} from '../authority/emergency/index.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import { asStorageError, endAction, endedByStop, type EndingStep } from './execution-start.js';
import {
  financialAuditAppender,
  financialNow,
  type FinancialCoordinationAccess,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { holdingFailures, type FailureReport } from './outcome-recording.js';

const CANCELLATION_BATCH = 50;

interface StoppedWork {
  readonly cancelled: readonly ActionId[];
  readonly complete: boolean;
}

export const unstartedUnderStops = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  scope: EmergencyScope | 'every-scope',
): readonly UnstartedAction[] => {
  const stops = listActiveRestrictions(context, { access }).filter(
    (stop) => scope === 'every-scope' || stop.scopeKey === emergencyScopeKey(scope),
  );
  return stops.length === 0
    ? []
    : listUnstartedActions(context, { access }).filter((action) =>
        stops.some((stop) => restrictionAppliesTo(stop.scope, action)),
      );
};

type RestrictionId = EmergencyRestriction['id'];

const cancelledByStop = (
  context: TransactionContext,
  step: Pick<EndingStep, 'dependencies' | 'appendAudit' | 'recordedAt'>,
  { waiting, stopId }: { readonly waiting: UnstartedAction; readonly stopId: RestrictionId | null },
): boolean => {
  const { access } = step.dependencies;
  const action = readActionRow(context, access, waiting.id);
  if (action === null) return false;
  if (!isUnstartedState(action.record.state)) {
    return action.record.terminalCause === 'emergency_stop';
  }
  const stops = activeRestrictionsForAction(context, { access, ...waiting });
  const stop = stops.find(({ id }) => id === stopId) ?? stops[0];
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

  const readStoppedWork = (
    scope: EmergencyScope | 'every-scope',
    report: FailureReport = 'logged',
  ): Effect.Effect<readonly UnstartedAction[] | null, StorageTransactionError> =>
    holdingFailures<readonly UnstartedAction[] | null, StorageTransactionError, never>(
      resource.read((context) =>
        Effect.try({
          try: () => unstartedUnderStops(context, access, scope),
          catch: asStorageError,
        }),
      ),
      {
        report,
        whenHeld: null,
        message: 'stopped actions were not read; none can start while the stop is in force',
      },
    );

  const cancelStoppedWork = (
    work: readonly UnstartedAction[],
    {
      stopId,
      report = 'logged',
    }: { readonly stopId: RestrictionId | null; readonly report?: FailureReport },
  ): Effect.Effect<StoppedWork, StorageTransactionError> => {
    const cancelTogether = (batch: readonly UnstartedAction[]) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const { recordedAt } = yield* financialNow(context, { clock, access });
          const step = { dependencies, appendAudit, recordedAt };
          return yield* Effect.try({
            try: () =>
              batch
                .filter((waiting) => cancelledByStop(context, step, { waiting, stopId }))
                .map((action) => action.id),
            catch: asStorageError,
          });
        }),
      );

    const cancelAlone = (action: UnstartedAction) =>
      holdingFailures<StoppedWork, StorageTransactionError, never>(
        Effect.map(cancelTogether([action]), (cancelled) => ({ cancelled, complete: true })),
        {
          report,
          whenHeld: { cancelled: [], complete: false },
          message: 'a stopped action was not cancelled; it cannot start while the stop is in force',
          annotations: { actionId: action.id },
        },
      );

    const cancelBatch = (batch: readonly UnstartedAction[]) =>
      Effect.gen(function* () {
        const cancelled = yield* holdingFailures<
          readonly ActionId[] | null,
          StorageTransactionError,
          never
        >(cancelTogether(batch), {
          report,
          whenHeld: null,
          message: 'stopped actions were not cancelled together; each one is cancelled alone',
        });
        return cancelled === null
          ? joined(yield* Effect.forEach(batch, cancelAlone))
          : { cancelled, complete: true };
      });

    return Effect.map(
      Effect.forEach(
        Array.from({ length: Math.ceil(work.length / CANCELLATION_BATCH) }, (_, index) =>
          work.slice(index * CANCELLATION_BATCH, (index + 1) * CANCELLATION_BATCH),
        ),
        (batch) => cancelBatch(batch).pipe(Effect.tap(() => Effect.yieldNow)),
      ),
      joined,
    );
  };

  const finishStoppedWork = Effect.gen(function* () {
    const work = yield* readStoppedWork('every-scope', 'unlogged');
    if (work !== null) yield* cancelStoppedWork(work, { stopId: null, report: 'unlogged' });
  });

  return { readStoppedWork, cancelStoppedWork, finishStoppedWork };
};
