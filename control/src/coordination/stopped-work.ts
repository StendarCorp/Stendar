import { Effect } from 'effect';
import {
  isExpiringState,
  listExpiringActionIds,
  readActionRow,
  readStoredPlan,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId } from '../actions/index.js';
import { recordedStops } from '../authority/emergency/assembly.js';
import {
  MAXIMUM_LISTED_CANCELLED_ACTIONS,
  type EmergencyRestrictionId,
} from '../authority/emergency/index.js';
import type { TransactionContext } from '../resources/index.js';
import { asStorageError, endAction } from './execution-start.js';
import {
  financialAuditAppender,
  financialNow,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { holdingFailures } from './outcome-recording.js';

export const WAITING_ACTIONS_IN_A_ROUND = 100;
const PAGES_BEFORE_THE_ANSWER = 10;
const FROM_THE_NEWEST = Number.MAX_SAFE_INTEGER;

export interface EndedWork {
  readonly actionIds: readonly ActionId[];
  readonly isComplete: boolean;
}

export interface StoppedWork {
  readonly endFirstWorkOf: (stopId: EmergencyRestrictionId) => Effect.Effect<EndedWork>;
  readonly endHeldWork: Effect.Effect<void>;
}

type Ending = { readonly kind: 'ended'; readonly id: ActionId } | { readonly kind: 'elsewhere' };

const endedElsewhere = { kind: 'elsewhere' } as const satisfies Ending;
const notEnded = { kind: 'failed' } as const;

const holdOf = (read: () => unknown): { readonly kind: 'held' | 'free' | 'unreadable' } => {
  try {
    return { kind: read() === undefined ? 'free' : 'held' };
  } catch {
    return { kind: 'unreadable' };
  }
};

export const makeStoppedWork = (dependencies: FinancialCoordinationDependencies): StoppedWork => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const failing = new Set<string>();
  let position = FROM_THE_NEWEST;

  const warningOnce = <A, B, E>(
    program: Effect.Effect<A, E>,
    held: {
      readonly subject: string;
      readonly whenHeld: B;
      readonly annotations?: { readonly actionId: string };
    },
  ): Effect.Effect<A | B> =>
    program.pipe(
      Effect.tap(() => Effect.sync(() => failing.delete(held.subject))),
      Effect.catchCause((cause) => {
        if (failing.has(held.subject)) return Effect.succeed(held.whenHeld);
        failing.add(held.subject);
        return Effect.orDie(
          holdingFailures<A | B, E, never>(Effect.failCause(cause), {
            ...held,
            message: 'stopped work was not cancelled; it cannot start',
          }),
        );
      }),
    );

  const endOnContext = (
    context: TransactionContext,
    holding: ReturnType<typeof recordedStops>,
    id: string,
    recordedAt: string,
    stopId?: EmergencyRestrictionId,
  ): Ending => {
    const action = readActionRow(context, access, id);
    if (action === null) return endedElsewhere;
    const { record } = action;
    const isOpen = isExpiringState(record.state);
    if (!isOpen && record.terminalCause !== 'emergency_stop') return endedElsewhere;
    if (stopId !== undefined && holding(record.id, stopId) === undefined) return endedElsewhere;
    if (!isOpen) return { kind: 'ended', id: record.id };
    const stop = holding(record.id);
    if (stop === undefined) return endedElsewhere;
    const plan = readStoredPlan(context, access, record.planId);
    if (plan === null) throw new ActionsStoredFactError({ fact: 'plan', id: record.planId });
    access.execute(context, 'SAVEPOINT ended_action');
    endAction(
      context,
      { dependencies, appendAudit, action, plan, recordedAt },
      { state: 'cancelled', terminalCause: 'emergency_stop', stop },
    );
    access.execute(context, 'RELEASE ended_action');
    return { kind: 'ended', id: record.id };
  };

  const end = (id: string, stopId?: EmergencyRestrictionId) =>
    Effect.gen(function* () {
      yield* Effect.yieldNow;
      let isReached = false;
      const ending = yield* Effect.exit(
        resource.write((context) =>
          Effect.gen(function* () {
            const { recordedAt } = yield* financialNow(context, { clock, access });
            return yield* Effect.try({
              try: () => {
                const holding = recordedStops(context, access);
                isReached = true;
                return endOnContext(context, holding, id, recordedAt, stopId);
              },
              catch: asStorageError,
            });
          }),
        ),
      );
      if (!isReached) return yield* ending;
      return yield* warningOnce(ending, {
        subject: id,
        whenHeld: notEnded,
        annotations: { actionId: id },
      });
    });

  const whole = <A, B, E>(round: Effect.Effect<A, E>, whenHeld: B) =>
    warningOnce(round, { subject: 'all stopped work', whenHeld });

  const waitingPage = (before: number, stopId?: EmergencyRestrictionId) =>
    resource.read((context) =>
      Effect.try({
        try: () => {
          const limit = WAITING_ACTIONS_IN_A_ROUND;
          const waiting = listExpiringActionIds(context, { access, before, limit });
          if (waiting.length === 0) return { held: [], last: FROM_THE_NEWEST };
          const holding = recordedStops(context, access);
          return {
            held: waiting
              .map(({ id }) => id)
              .filter((id) => holdOf(() => holding(id, stopId)).kind !== 'free'),
            last: (waiting.length < limit ? undefined : waiting.at(-1)?.place) ?? FROM_THE_NEWEST,
          };
        },
        catch: asStorageError,
      }),
    );

  return {
    endFirstWorkOf: (stopId) =>
      whole(
        Effect.gen(function* () {
          const held: string[] = [];
          let before = FROM_THE_NEWEST;
          let pages = 0;
          do {
            yield* Effect.yieldNow;
            const page = yield* waitingPage(before, stopId);
            held.push(...page.held);
            before = page.last;
            pages += 1;
          } while (
            before !== FROM_THE_NEWEST &&
            pages < PAGES_BEFORE_THE_ANSWER &&
            held.length <= MAXIMUM_LISTED_CANCELLED_ACTIONS
          );
          const first = held.slice(0, MAXIMUM_LISTED_CANCELLED_ACTIONS);
          const endings = yield* Effect.forEach(first, (id) => end(id, stopId));
          return {
            actionIds: endings.flatMap((ending) => (ending.kind === 'ended' ? [ending.id] : [])),
            isComplete:
              before === FROM_THE_NEWEST &&
              held.length === first.length &&
              endings.every(({ kind }) => kind !== 'failed'),
          };
        }),
        { actionIds: [], isComplete: false },
      ),
    endHeldWork: whole(
      Effect.gen(function* () {
        const page = yield* waitingPage(position);
        yield* Effect.forEach(page.held, (id) => end(id), { discard: true });
        position = page.last;
      }),
      undefined,
    ),
  };
};
