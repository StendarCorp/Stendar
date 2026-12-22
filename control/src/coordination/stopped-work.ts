import { Effect } from 'effect';
import {
  isUnstartedState,
  listUnstartedActions,
  readActionRow,
  type UnstartedAction,
} from '../actions/assembly.js';
import { actionId, type ActionId } from '../actions/index.js';
import { listAuditEvidence, readAuditPosition } from '../audit/assembly.js';
import {
  activeRestrictionsForAction,
  listActiveRestrictions,
  listStopsAfter,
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

const cancelUnderStop = (
  context: TransactionContext,
  step: Pick<EndingStep, 'dependencies' | 'appendAudit' | 'recordedAt'>,
  { waiting, stopId }: { readonly waiting: UnstartedAction; readonly stopId: RestrictionId | null },
): void => {
  const { access } = step.dependencies;
  const action = readActionRow(context, access, waiting.id);
  if (action === null || !isUnstartedState(action.record.state)) return;
  const stops = activeRestrictionsForAction(context, { access, ...waiting });
  const stop = stops.find(({ id }) => id === stopId) ?? stops[0];
  if (stop === undefined) return;
  endAction(context, { ...step, action, plan: action }, endedByStop(stop.id));
};

const actionsEndedBy = (
  context: TransactionContext,
  access: FinancialCoordinationAccess,
  stop: EmergencyRestriction,
): readonly ActionId[] => {
  const stopped = readAuditPosition(context, { access, id: stopAuditRecordId(stop) });
  return stopped === null
    ? []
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

interface EndedStoppedWork {
  readonly cancelledActionIds: readonly ActionId[];
  readonly complete: boolean;
}

export const makeStoppedWork = (dependencies: FinancialCoordinationDependencies) => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });

  const readOnce = <A>(read: (context: TransactionContext) => A) =>
    resource.read((context) => Effect.try({ try: () => read(context), catch: asStorageError }));

  const readUnstarted = (scope: EmergencyScope) =>
    holdingFailures<readonly UnstartedAction[] | null, StorageTransactionError, never>(
      readOnce((context) => unstartedUnderStops(context, access, scope)),
      {
        whenHeld: null,
        message: 'stopped actions were not read; none can start while the stop is in force',
      },
    );

  const cancelWork = (
    work: readonly UnstartedAction[],
    { stopId, report }: { readonly stopId: RestrictionId | null; readonly report: FailureReport },
  ): Effect.Effect<void, StorageTransactionError> => {
    const cancelTogether = (batch: readonly UnstartedAction[]) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const { recordedAt } = yield* financialNow(context, { clock, access });
          const step = { dependencies, appendAudit, recordedAt };
          yield* Effect.try({
            try: () => {
              for (const waiting of batch) cancelUnderStop(context, step, { waiting, stopId });
            },
            catch: asStorageError,
          });
        }),
      );

    const cancelAlone = (action: UnstartedAction) =>
      holdingFailures(cancelTogether([action]), {
        report,
        whenHeld: undefined,
        message: 'a stopped action was not cancelled; it cannot start while the stop is in force',
        annotations: { actionId: action.id },
      });

    const cancelBatch = (batch: readonly UnstartedAction[]) =>
      Effect.gen(function* () {
        const ended = yield* holdingFailures(Effect.as(cancelTogether(batch), true), {
          report,
          whenHeld: false,
          message: 'stopped actions were not cancelled together; each one is cancelled alone',
        });
        if (!ended) yield* Effect.forEach(batch, cancelAlone, { discard: true });
        yield* Effect.yieldNow;
      });

    return Effect.forEach(
      Array.from({ length: Math.ceil(work.length / CANCELLATION_BATCH) }, (_, index) =>
        work.slice(index * CANCELLATION_BATCH, (index + 1) * CANCELLATION_BATCH),
      ),
      cancelBatch,
      { discard: true },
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
              if (stopped === null || !hasUnrecordedCompletion(context, access, stop)) return;
              appendAudit(context, {
                ...financialAuditRecord({
                  scope: stopped.scope,
                  eventType: FINANCIAL_AUDIT_EVENTS.emergencyCancellationCompleted,
                  actorId: KERNEL_ACTOR,
                  evidence: {
                    restrictionId: stop.id,
                    scopeKey: stop.scopeKey,
                    cancelledActionCount: actionsEndedBy(context, access, stop).length,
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
      const complete = left?.length === 0;
      if (complete) yield* recordCompletion(stop, 'logged');
      return yield* holdingFailures(
        Effect.map(
          readOnce((context) => actionsEndedBy(context, access, stop)),
          (cancelledActionIds): EndedStoppedWork => ({ cancelledActionIds, complete }),
        ),
        {
          whenHeld: { cancelledActionIds: [], complete: false },
          message: 'the actions a stop cancelled were not read; the audit log names them',
        },
      );
    });

  let settledThrough = 0;
  let lastPass: string | null = '';

  const readUnsettledStops = (context: TransactionContext): readonly EmergencyRestriction[] => {
    const recent = listStopsAfter(context, { access, sequence: settledThrough });
    const unsettled = recent.filter((stop) => hasUnrecordedCompletion(context, access, stop));
    const [oldest] = unsettled;
    settledThrough =
      oldest === undefined ? (recent.at(-1)?.sequence ?? settledThrough) : oldest.sequence - 1;
    return unsettled;
  };

  const withoutWaitingWork = (
    context: TransactionContext,
    stops: readonly EmergencyRestriction[],
  ): readonly EmergencyRestriction[] => {
    const left = unstartedUnderStops(context, access, 'every-scope');
    const active = new Set(
      listActiveRestrictions(context, { access }).map(({ scopeKey }) => scopeKey),
    );
    return stops.filter(
      (stop) =>
        !active.has(stop.scopeKey) ||
        !left.some((action) => restrictionAppliesTo(stop.scope, action)),
    );
  };

  const readPass = <A>(read: (context: TransactionContext) => A, report: FailureReport) =>
    holdingFailures<A | null, StorageTransactionError, never>(readOnce(read), {
      report,
      whenHeld: null,
      message: 'stopped actions were not read; none can start while the stop is in force',
    });

  const finishStoppedWork = Effect.gen(function* () {
    const pass = yield* readPass(
      (context) => ({
        unsettled: readUnsettledStops(context),
        work: unstartedUnderStops(context, access, 'every-scope'),
      }),
      lastPass === null ? 'unlogged' : 'logged',
    );
    if (pass === null) {
      lastPass = null;
      return;
    }
    const seen = [...pass.unsettled, ...pass.work].map(({ id }) => id).join();
    const report = seen === lastPass ? 'unlogged' : 'logged';
    lastPass = seen;
    yield* cancelWork(pass.work, { stopId: null, report });
    if (pass.unsettled.length === 0) return;
    const settled = yield* readPass(
      (context) => withoutWaitingWork(context, pass.unsettled),
      report,
    );
    yield* Effect.forEach(settled ?? [], (stop) => recordCompletion(stop, report), {
      discard: true,
    });
  });

  return { endStoppedWork, finishStoppedWork };
};
