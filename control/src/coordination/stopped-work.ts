import { Effect } from 'effect';
import { listUnstartedActions, readActionRow, readUnstartedAction } from '../actions/assembly.js';
import { actionId, type ActionId } from '../actions/index.js';
import { listAuditEvidence, readAuditPosition } from '../audit/assembly.js';
import {
  listActiveRestrictions,
  listStopsAfter,
  type EmergencyRestriction,
  type RecordedStops,
} from '../authority/emergency/assembly.js';
import {
  emergencyScopeKey,
  placeInScope,
  type EmergencyScope,
  type ScopePlacement,
} from '../authority/emergency/index.js';
import {
  annotateLog,
  type StorageTransactionError,
  type TransactionContext,
} from '../resources/index.js';
import { asStorageError, endAction, endedByStop, type EndingStep } from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialCoordinationAccess,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { holdingFailures, type FailureReport } from './outcome-recording.js';

const CANCELLATION_BATCH = 50;
const KERNEL_ACTOR = 'kernel';

export const stopAuditRecordId = (stop: Pick<EmergencyRestriction, 'id'>): string =>
  `authority-emergency-stopped-${stop.id}`;

const completionAuditRecordId = (stop: Pick<EmergencyRestriction, 'id'>): string =>
  `authority-emergency-cancellation-completed-${stop.id}`;

export interface WaitingAction {
  readonly id: ActionId;
  readonly placement: Exclude<ScopePlacement, 'outside'>;
}

export const unstartedUnderStops = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  scope: EmergencyScope | 'every-scope',
): readonly WaitingAction[] => {
  const stops = listActiveRestrictions(context, { access }).filter(
    (stop) => scope === 'every-scope' || stop.scopeKey === emergencyScopeKey(scope),
  );
  if (stops.length === 0) return [];
  return listUnstartedActions(context, { access }).flatMap((action): readonly WaitingAction[] => {
    const placements = new Set(stops.map((stop) => placeInScope(stop.scope, action)));
    if (placements.has('inside')) return [{ id: action.id, placement: 'inside' }];
    return placements.has('unreadable') ? [{ id: action.id, placement: 'unreadable' }] : [];
  });
};

type RestrictionId = EmergencyRestriction['id'];

const cancelUnderStop = (
  context: TransactionContext,
  step: Pick<EndingStep, 'dependencies' | 'appendAudit' | 'recordedAt'>,
  { id, stopId }: { readonly id: ActionId; readonly stopId: RestrictionId | null },
): void => {
  const { access } = step.dependencies;
  const waiting = readUnstartedAction(context, { access, id });
  if (waiting === null) return;
  const stops = listActiveRestrictions(context, { access }).filter(
    (stop) => placeInScope(stop.scope, waiting) === 'inside',
  );
  const stop = stops.find((active) => active.id === stopId) ?? stops[0];
  const action = readActionRow(context, access, id);
  if (stop === undefined || action === null) return;
  endAction(context, { ...step, action, plan: action }, endedByStop(stop.id));
};

const actionsEndedBy = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  stop: EmergencyRestriction,
): readonly ActionId[] | null => {
  const stopped = readAuditPosition(context, { access, id: stopAuditRecordId(stop) });
  return stopped === null
    ? null
    : listAuditEvidence(context, {
        access,
        eventType: FINANCIAL_AUDIT_EVENTS.executionEnded,
        afterOrdinal: stopped.ordinal,
        where: { field: 'restrictionId', value: stop.id },
        field: 'actionId',
      }).map(actionId);
};

const hasUnrecordedCompletion = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  stop: EmergencyRestriction,
): boolean =>
  readAuditPosition(context, { access, id: stopAuditRecordId(stop) }) !== null &&
  readAuditPosition(context, { access, id: completionAuditRecordId(stop) }) === null;

export interface EndedStoppedWork {
  readonly cancelledActionIds: readonly ActionId[] | null;
  readonly heldActionIds: readonly ActionId[] | null;
}

const UNREAD_WORK = 'stopped actions were not read; none can start while the stop is in force';

export const makeStoppedWork = (dependencies: FinancialCoordinationDependencies) => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });

  const readOnce = <A>(read: (context: TransactionContext) => A) =>
    resource.read((context) => Effect.try({ try: () => read(context), catch: asStorageError }));

  const readUnstarted = (scope: EmergencyScope) =>
    holdingFailures<readonly WaitingAction[] | null, StorageTransactionError, never>(
      readOnce((context) => unstartedUnderStops(context, access, scope)),
      { whenHeld: null, message: UNREAD_WORK },
    );

  const cancelWork = (
    work: readonly WaitingAction[],
    { stopId, report }: { readonly stopId: RestrictionId | null; readonly report: FailureReport },
  ): Effect.Effect<void, StorageTransactionError> => {
    const cancelTogether = (batch: readonly ActionId[]) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const { recordedAt } = yield* financialNow(context, { clock, access });
          const step = { dependencies, appendAudit, recordedAt };
          yield* Effect.try({
            try: () => {
              for (const id of batch) cancelUnderStop(context, step, { id, stopId });
            },
            catch: asStorageError,
          });
        }),
      );

    const cancelAlone = (id: ActionId) =>
      holdingFailures(cancelTogether([id]), {
        report,
        whenHeld: undefined,
        message: 'a stopped action was not cancelled; it cannot start while the stop is in force',
        annotations: { actionId: id },
      });

    const cancelBatch = (batch: readonly ActionId[]) =>
      Effect.gen(function* () {
        const ended = yield* holdingFailures(Effect.as(cancelTogether(batch), true), {
          report,
          whenHeld: false,
          message: 'stopped actions were not cancelled together; each one is cancelled alone',
        });
        if (!ended) yield* Effect.forEach(batch, cancelAlone, { discard: true });
        yield* Effect.yieldNow;
      });

    const inside = work.filter(({ placement }) => placement === 'inside').map(({ id }) => id);
    const unreadable = report === 'logged' ? work.filter((it) => it.placement !== 'inside') : [];
    return Effect.forEach(
      unreadable,
      ({ id }) =>
        Effect.logWarning(
          'an action does not show whether a stop covers it; it is held and not cancelled',
        ).pipe(annotateLog({ actionId: id })),
      { discard: true },
    ).pipe(
      Effect.andThen(
        Effect.forEach(
          Array.from({ length: Math.ceil(inside.length / CANCELLATION_BATCH) }, (_, index) =>
            inside.slice(index * CANCELLATION_BATCH, (index + 1) * CANCELLATION_BATCH),
          ),
          cancelBatch,
          { discard: true },
        ),
      ),
    );
  };

  const recordCompletion = (stop: EmergencyRestriction, report: FailureReport) =>
    holdingFailures(
      resource.write((context) =>
        Effect.gen(function* () {
          const { recordedAt } = yield* financialNow(context, { clock, access });
          yield* Effect.try({
            try: () => {
              const stopped = readAuditPosition(context, { access, id: stopAuditRecordId(stop) });
              const ended = actionsEndedBy(context, access, stop);
              if (stopped === null || ended === null) return;
              if (!hasUnrecordedCompletion(context, access, stop)) return;
              appendAudit(context, {
                ...financialAuditRecord({
                  scope: stopped.scope,
                  eventType: FINANCIAL_AUDIT_EVENTS.emergencyCancellationCompleted,
                  actorId: KERNEL_ACTOR,
                  evidence: {
                    restrictionId: stop.id,
                    scopeKey: stop.scopeKey,
                    cancelledActionCount: ended.length,
                  },
                  recordedAt,
                }),
                id: completionAuditRecordId(stop),
              });
            },
            catch: asStorageError,
          });
        }),
      ),
      {
        report,
        whenHeld: undefined,
        message:
          'the end of the cancelling under a stop was not recorded; the next pass records it',
      },
    );

  const endStoppedWork = (
    stop: EmergencyRestriction,
  ): Effect.Effect<EndedStoppedWork, StorageTransactionError> =>
    Effect.gen(function* () {
      const work = yield* readUnstarted(stop.scope);
      if (work !== null) yield* cancelWork(work, { stopId: stop.id, report: 'logged' });
      const left = work === null ? null : yield* readUnstarted(stop.scope);
      if (left?.length === 0) yield* recordCompletion(stop, 'logged');
      const cancelledActionIds = yield* holdingFailures<
        readonly ActionId[] | null,
        StorageTransactionError,
        never
      >(
        readOnce((context) => actionsEndedBy(context, access, stop)),
        {
          whenHeld: null,
          message: 'the actions a stop cancelled were not read; the audit log names them',
        },
      );
      const named =
        stop.actor.principalKind === 'human' ||
        left?.every(({ placement }) => placement === 'inside') === true;
      return {
        cancelledActionIds,
        heldActionIds: named ? (left?.map(({ id }) => id) ?? null) : null,
      };
    });

  const passRead = <A>(read: (context: TransactionContext) => A, message: string) => {
    let failed = false;
    return Effect.suspend(() =>
      holdingFailures<A | null, StorageTransactionError, never>(readOnce(read), {
        report: failed ? 'unlogged' : 'logged',
        whenHeld: null,
        message,
      }),
    ).pipe(
      Effect.tap((answer) =>
        Effect.sync(() => {
          failed = answer === null;
        }),
      ),
    );
  };

  const reportOnce = () => {
    let last = '';
    return (state: string): FailureReport => {
      const report = state === last ? 'unlogged' : 'logged';
      last = state;
      return report;
    };
  };

  let settledThrough = 0;
  const reportWork = reportOnce();
  const reportUnsettled = reportOnce();
  const reportUnreadable = reportOnce();

  const readUnsettledStops = (context: TransactionContext): RecordedStops => {
    const recent = listStopsAfter(context, { access, sequence: settledThrough });
    const unsettled = recent.stops.filter((stop) => hasUnrecordedCompletion(context, access, stop));
    const [oldest] = unsettled;
    settledThrough =
      oldest === undefined
        ? (recent.stops.at(-1)?.sequence ?? settledThrough)
        : oldest.sequence - 1;
    return { stops: unsettled, unreadable: recent.unreadable };
  };

  const readSettledStops = (context: TransactionContext) => {
    const { stops, unreadable } = readUnsettledStops(context);
    if (stops.length === 0) return { settled: [], unreadable };
    const waiting = listUnstartedActions(context, { access });
    const active = new Set(
      listActiveRestrictions(context, { access }).map(({ scopeKey }) => scopeKey),
    );
    return {
      settled: stops.filter(
        (stop) =>
          !active.has(stop.scopeKey) ||
          waiting.every((action) => placeInScope(stop.scope, action) === 'outside'),
      ),
      unreadable,
    };
  };

  const readWaiting = passRead(
    (context) => unstartedUnderStops(context, access, 'every-scope'),
    UNREAD_WORK,
  );
  const readSettled = passRead(
    readSettledStops,
    'recorded stops were not read; the next pass records the end of their cancelling',
  );

  const finishStoppedWork = Effect.gen(function* () {
    const work = yield* readWaiting;
    if (work !== null) {
      const report = reportWork(work.map(({ id }) => id).join());
      yield* cancelWork(work, { stopId: null, report });
    }
    const recorded = yield* readSettled;
    if (recorded === null) return;
    const { settled, unreadable } = recorded;
    if (reportUnreadable(unreadable.map(({ id }) => id).join()) === 'logged') {
      yield* Effect.forEach(
        unreadable,
        (failure) =>
          Effect.logWarning(
            'a recorded stop was not read, so the end of its cancelling is not recorded',
            failure,
          ),
        { discard: true },
      );
    }
    const report = reportUnsettled(settled.map(({ id }) => id).join());
    yield* Effect.forEach(settled, (stop) => recordCompletion(stop, report), { discard: true });
  });

  return { endStoppedWork, finishStoppedWork };
};
