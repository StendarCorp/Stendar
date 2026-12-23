import { Effect } from 'effect';
import {
  isExpiringState,
  listWaitingActions,
  readActionRow,
  readStoredPlan,
  type WaitingAction,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId } from '../actions/index.js';
import { stopHolding } from '../authority/emergency/assembly.js';
import type { TransactionContext } from '../resources/index.js';
import { asStorageError, endAction, stopEnding, type AppendAudit } from './execution-start.js';
import { financialNow, type FinancialCoordinationDependencies } from './financial-support.js';
import { holdingFailures } from './outcome-recording.js';

type Unplaceable = 'unreadable' | (WaitingAction & { readonly bindingId: null });

export interface StoppedWork {
  readonly ended: readonly WaitingAction[];
  readonly left: readonly (WaitingAction | 'unreadable')[];
}

const HELD_WORK = 'stopped work was not cancelled; it never starts';

const isUnplaceable = (action: WaitingAction | 'unreadable'): action is Unplaceable =>
  action === 'unreadable' || action.bindingId === null;

const isHeld = (
  context: TransactionContext,
  { access }: FinancialCoordinationDependencies,
  { id, ...subject }: WaitingAction,
): boolean => {
  try {
    return stopHolding(context, { access, actionId: id, ...subject }) !== null;
  } catch {
    return true;
  }
};

const endIfStopped = (
  context: TransactionContext,
  step: {
    readonly dependencies: FinancialCoordinationDependencies;
    readonly appendAudit: AppendAudit;
    readonly recordedAt: string;
  },
  id: ActionId,
): boolean => {
  const { access } = step.dependencies;
  const action = readActionRow(context, access, id);
  if (action === null) throw new ActionsStoredFactError({ fact: 'action', id });
  if (!isExpiringState(action.record.state)) return false;
  const plan = readStoredPlan(context, access, action.record.planId);
  if (plan === null) throw new ActionsStoredFactError({ fact: 'plan', id: action.record.planId });
  const ending = stopEnding(context, { ...step, action, plan });
  if (ending === null) return false;
  endAction(context, { ...step, action, plan }, ending);
  return true;
};

export const endStoppedWork = (
  dependencies: FinancialCoordinationDependencies,
  appendAudit: AppendAudit,
): Effect.Effect<StoppedWork> => {
  const { resource, access, clock } = dependencies;
  const end = (action: WaitingAction) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const { recordedAt } = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: (): StoppedWork => ({
            ended: endIfStopped(context, { dependencies, appendAudit, recordedAt }, action.id)
              ? [action]
              : [],
            left: [],
          }),
          catch: asStorageError,
        });
      }),
    );
  return Effect.gen(function* () {
    const waiting = yield* resource.read((context) =>
      Effect.try({
        try: () =>
          listWaitingActions(context, { access }).filter(
            (action) => isUnplaceable(action) || isHeld(context, dependencies, action),
          ),
        catch: asStorageError,
      }),
    );
    const results = yield* Effect.forEach(waiting, (action) =>
      isUnplaceable(action)
        ? Effect.succeed<StoppedWork>({ ended: [], left: [action] })
        : Effect.andThen(
            Effect.yieldNow,
            holdingFailures(end(action), {
              whenHeld: { ended: [], left: [action] },
              message: HELD_WORK,
              annotations: { actionId: action.id },
            }),
          ),
    );
    return {
      ended: results.flatMap(({ ended }) => ended),
      left: results.flatMap(({ left }) => left),
    };
  }).pipe(
    (work) =>
      holdingFailures(work, { whenHeld: { ended: [], left: ['unreadable'] }, message: HELD_WORK }),
    Effect.orDie,
  );
};
