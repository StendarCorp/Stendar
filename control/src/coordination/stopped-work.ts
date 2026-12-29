import { Effect } from 'effect';
import {
  isExpiringState,
  listExpiringActionIds,
  readActionRow,
  readStoredPlan,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId } from '../actions/index.js';
import {
  isSurelyFree,
  isUnreadableStop,
  stopHolding,
  stopQuestion,
} from '../authority/emergency/assembly.js';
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

const mayBeHeld = (question: ReturnType<typeof stopQuestion>, id: string): boolean => {
  try {
    return !isSurelyFree(question(id));
  } catch (cause) {
    if (isUnreadableStop(cause)) throw cause;
    return true;
  }
};

export const makeStoppedWork = (dependencies: FinancialCoordinationDependencies): StoppedWork => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const failing = new Set<string>();
  let position = '';

  const warningOnce = <A, B, E>(
    program: Effect.Effect<A, E>,
    held: {
      readonly subject: string;
      readonly whenHeld: B;
      readonly message: string;
      readonly annotations?: { readonly actionId: string };
    },
  ): Effect.Effect<A | B> =>
    program.pipe(
      Effect.tap(() => Effect.sync(() => failing.delete(held.subject))),
      Effect.catchCause((cause) => {
        if (failing.has(held.subject)) return Effect.succeed(held.whenHeld);
        failing.add(held.subject);
        return Effect.orDie(holdingFailures<A | B, E, never>(Effect.failCause(cause), held));
      }),
    );

  const endOnContext = (context: TransactionContext, id: string, recordedAt: string): Ending => {
    const action = readActionRow(context, access, id);
    if (action === null) return endedElsewhere;
    const { record } = action;
    if (!isExpiringState(record.state)) {
      return record.terminalCause === 'emergency_stop'
        ? { kind: 'ended', id: record.id }
        : endedElsewhere;
    }
    const hold = stopHolding(context, { access, actionId: record.id });
    if (hold.kind === 'free') return endedElsewhere;
    const plan = readStoredPlan(context, access, record.planId);
    if (plan === null) throw new ActionsStoredFactError({ fact: 'plan', id: record.planId });
    access.execute(context, 'SAVEPOINT ended_action');
    endAction(
      context,
      { dependencies, appendAudit, action, plan, recordedAt },
      { state: 'cancelled', terminalCause: 'emergency_stop', stop: hold.stop },
    );
    access.execute(context, 'RELEASE ended_action');
    return { kind: 'ended', id: record.id };
  };

  const end = (id: string) =>
    Effect.andThen(
      Effect.yieldNow,
      warningOnce(
        resource.write((context) =>
          Effect.gen(function* () {
            const { recordedAt } = yield* financialNow(context, { clock, access });
            return yield* Effect.try({
              try: () => endOnContext(context, id, recordedAt),
              catch: asStorageError,
            });
          }),
        ),
        {
          subject: id,
          whenHeld: notEnded,
          message: 'stopped work was not cancelled; it cannot start',
          annotations: { actionId: id },
        },
      ),
    );

  const waitingPage = (after: string, stopId?: EmergencyRestrictionId) =>
    warningOnce(
      resource.read((context) =>
        Effect.try({
          try: () => {
            const limit = WAITING_ACTIONS_IN_A_ROUND;
            const waiting = listExpiringActionIds(context, { access, after, limit });
            const question = stopQuestion(context, access, stopId);
            return {
              held: waiting.filter((id) => mayBeHeld(question, id)),
              last: waiting.length < limit ? '' : (waiting.at(-1) ?? ''),
            };
          },
          catch: asStorageError,
        }),
      ),
      {
        subject: 'the list of waiting work',
        whenHeld: null,
        message: 'stopped work was not listed; it cannot start',
      },
    );

  return {
    endFirstWorkOf: (stopId) =>
      Effect.gen(function* () {
        const held: string[] = [];
        let after = '';
        let pages = 0;
        do {
          yield* Effect.yieldNow;
          const page = yield* waitingPage(after, stopId);
          if (page === null) return { actionIds: [], isComplete: false };
          held.push(...page.held);
          after = page.last;
          pages += 1;
        } while (
          after !== '' &&
          pages < PAGES_BEFORE_THE_ANSWER &&
          held.length <= MAXIMUM_LISTED_CANCELLED_ACTIONS
        );
        const first = held.slice(0, MAXIMUM_LISTED_CANCELLED_ACTIONS);
        const endings = yield* Effect.forEach(first, end);
        return {
          actionIds: endings.flatMap((ending) => (ending.kind === 'ended' ? [ending.id] : [])),
          isComplete:
            after === '' &&
            held.length === first.length &&
            endings.every(({ kind }) => kind !== 'failed'),
        };
      }),
    endHeldWork: Effect.gen(function* () {
      const page = yield* waitingPage(position);
      if (page === null) return;
      position = page.last;
      yield* Effect.forEach(page.held, end, { discard: true });
    }),
  };
};
