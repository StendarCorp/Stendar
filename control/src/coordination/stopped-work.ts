import { Cause, Effect } from 'effect';
import {
  EXPIRING_ACTION_STATES,
  isExpiringState,
  readActionRow,
  readStoredPlan,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type ActionId } from '../actions/index.js';
import {
  stopHolding,
  waitingActionsAfter,
  waitingActionsCoveredBy,
} from '../authority/emergency/assembly.js';
import {
  MAXIMUM_LISTED_CANCELLED_ACTIONS,
  type EmergencyRestrictionId,
} from '../authority/emergency/index.js';
import type { TransactionContext } from '../resources/index.js';
import { asStorageError, endAction, stopEnding } from './execution-start.js';
import {
  financialAuditAppender,
  financialNow,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { holdingFailures } from './outcome-recording.js';

export const WAITING_ACTIONS_IN_A_ROUND = 100;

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

const listing = 'the list of waiting work';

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
        if (Cause.hasInterrupts(cause)) return Effect.orDie(Effect.failCause(cause));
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
    if (
      hold.stop.scopeKey.startsWith('connector:') &&
      readStoredPlan(context, access, record.planId) === null
    ) {
      throw new ActionsStoredFactError({ fact: 'plan', id: record.planId });
    }
    access.execute(context, 'SAVEPOINT ended_action');
    endAction(context, { dependencies, appendAudit, action, recordedAt }, stopEnding(hold.stop));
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

  const read = <A>(query: (context: TransactionContext) => A) =>
    warningOnce(
      resource.read((context) => Effect.try({ try: () => query(context), catch: asStorageError })),
      {
        subject: listing,
        whenHeld: null,
        message: 'stopped work was not listed; it cannot start',
      },
    );

  return {
    endFirstWorkOf: (stopId) =>
      Effect.gen(function* () {
        const covered = yield* read((context) =>
          waitingActionsCoveredBy(context, {
            access,
            stopId,
            states: EXPIRING_ACTION_STATES,
            limit: MAXIMUM_LISTED_CANCELLED_ACTIONS + 1,
          }),
        );
        if (covered === null) return { actionIds: [], isComplete: false };
        const first = covered.slice(0, MAXIMUM_LISTED_CANCELLED_ACTIONS);
        const endings = yield* Effect.forEach(first, end);
        return {
          actionIds: endings.flatMap((ending) => (ending.kind === 'ended' ? [ending.id] : [])),
          isComplete:
            covered.length === first.length && endings.every(({ kind }) => kind !== 'failed'),
        };
      }),
    endHeldWork: Effect.gen(function* () {
      const waiting = yield* read((context) =>
        waitingActionsAfter(context, {
          access,
          after: position,
          states: EXPIRING_ACTION_STATES,
          limit: WAITING_ACTIONS_IN_A_ROUND,
        }),
      );
      if (waiting === null) return;
      const isLastPage = waiting.length < WAITING_ACTIONS_IN_A_ROUND;
      position = isLastPage ? '' : (waiting.at(-1)?.id ?? '');
      const held = waiting.filter(({ isHeld }) => isHeld);
      yield* Effect.forEach(held, ({ id }) => end(id), { discard: true });
    }),
  };
};
