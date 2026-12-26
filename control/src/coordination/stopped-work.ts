import { Effect } from 'effect';
import {
  isExpiringState,
  readActionRow,
  readStoredPlan,
  waitingActionsBefore,
  type WaitingAction,
  type WaitingPosition,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId } from '../actions/index.js';
import {
  readStandings,
  stopHoldingAmong,
  type Standings,
} from '../authority/emergency/assembly.js';
import { attemptRead, type TransactionContext } from '../resources/index.js';
import { asStorageError, endAction, stopEnding, type AppendAudit } from './execution-start.js';
import { financialNow, type FinancialCoordinationDependencies } from './financial-support.js';
import { holdingFailures } from './outcome-recording.js';

type Unplaceable = 'unreadable' | (WaitingAction & { readonly bindingId: null });

export interface StoppedWork {
  readonly ended: readonly WaitingAction[];
  readonly left: readonly (WaitingAction | 'unreadable')[];
}

const HELD_WORK = 'stopped work was not cancelled; it never starts';

const MAXIMUM_ACTIONS_IN_ONE_READ = 100;

const isUnplaceable = (action: WaitingAction | 'unreadable'): action is Unplaceable =>
  action === 'unreadable' || action.bindingId === null;

const isHeld = (
  context: TransactionContext,
  { access }: FinancialCoordinationDependencies,
  standings: Standings,
  { action, position }: WaitingPosition,
): boolean => {
  const actionId = action === 'unreadable' ? String(position) : action.id;
  const holding = attemptRead(context, 'stop', actionId, () => {
    if (isUnplaceable(action)) throw new ActionsStoredFactError({ fact: 'action', id: actionId });
    return stopHoldingAmong(context, standings, { ...action, access, actionId });
  });
  return holding.kind === 'unreadable' || holding.fact !== null;
};

const heldPageBefore = (
  context: TransactionContext,
  dependencies: FinancialCoordinationDependencies,
  position: number,
) => {
  const { access } = dependencies;
  const standings = readStandings(context, access);
  const page = waitingActionsBefore(context, {
    access,
    position,
    limit: MAXIMUM_ACTIONS_IN_ONE_READ,
  });
  return {
    held: page
      .filter((waiting) => isHeld(context, dependencies, standings, waiting))
      .map(({ action }) => action),
    next: page.at(-1)?.position ?? null,
  };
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
  const settle = (action: WaitingAction | 'unreadable') =>
    isUnplaceable(action)
      ? Effect.succeed<StoppedWork>({ ended: [], left: [action] })
      : Effect.andThen(
          Effect.yieldNow,
          holdingFailures(end(action), {
            whenHeld: { ended: [], left: [action] },
            message: HELD_WORK,
            annotations: { actionId: action.id },
          }),
        );
  const heldBefore = (position: number) =>
    resource.read((context) =>
      Effect.try({
        try: () => heldPageBefore(context, dependencies, position),
        catch: asStorageError,
      }),
    );
  return Effect.gen(function* () {
    const results: StoppedWork[] = [];
    let position: number | null = Number.MAX_SAFE_INTEGER;
    while (position !== null) {
      yield* Effect.yieldNow;
      const { held, next }: ReturnType<typeof heldPageBefore> = yield* heldBefore(position);
      results.push(...(yield* Effect.forEach(held, settle)));
      position = next;
    }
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
