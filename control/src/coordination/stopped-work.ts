import { Effect } from 'effect';
import {
  isExpiringState,
  readActionRow,
  readPlanOfAction,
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
import {
  attemptRead,
  damaged,
  holdingFailures,
  type TransactionContext,
} from '../resources/index.js';
import { asStorageError, endAction, stopEnding, type AppendAudit } from './execution-start.js';
import { financialNow, type FinancialCoordinationDependencies } from './financial-support.js';

type Unplaceable = 'unreadable' | (WaitingAction & { readonly bindingId: null });

export interface StoppedWork {
  readonly ended: readonly WaitingAction[];
  readonly left: readonly (WaitingAction | 'unreadable')[];
}

const HELD_WORK = 'stopped work was not cancelled; it never starts';

const MAXIMUM_ACTIONS_IN_ONE_READ = 100;

const isUnplaceable = (action: WaitingAction | 'unreadable'): action is Unplaceable =>
  action === 'unreadable' || action.bindingId === null;

type HeldWork = { readonly action: WaitingAction | 'unreadable'; readonly canEnd: boolean };

const heldWork = (
  context: TransactionContext,
  { access }: FinancialCoordinationDependencies,
  standings: Standings,
  { action }: WaitingPosition,
): readonly HeldWork[] => {
  if (isUnplaceable(action)) return [{ action, canEnd: false }];
  const holding = attemptRead(
    () => stopHoldingAmong(context, standings, { ...action, access, actionId: action.id }),
    { actionId: action.id },
  );
  if (holding.kind === 'read' && holding.fact === null) return [];
  return [{ action, canEnd: holding.kind === 'read' }];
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
    held: page.flatMap((waiting) => heldWork(context, dependencies, standings, waiting)),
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
  if (action === null) {
    throw damaged(context, 'action', new ActionsStoredFactError({ fact: 'action', id }), {
      actionId: id,
    });
  }
  if (!isExpiringState(action.record.state)) return false;
  const plan = readPlanOfAction(context, access, action);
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
  const settle = ({ action, canEnd }: HeldWork) =>
    !canEnd || isUnplaceable(action)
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
