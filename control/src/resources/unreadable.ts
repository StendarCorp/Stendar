import { Cause, Data, Effect } from 'effect';
import { z } from 'zod';
import type { TransactionContext } from './index.js';
import { annotateLog, type LogAnnotations } from './log-annotations.js';

const UNREADABLE_FACTS = {
  proposal: 'a proposal cannot be read, so an answer to it decides nothing',
  plan: 'the plan of an action cannot be read, so nothing offers to decide it and it does not start',
  stop: 'whether an emergency stop holds an action cannot be read, so nothing offers to approve it and it does not start',
  terms: 'what a proposal shows cannot be read, so no phone or message offers to decide it',
  decision: 'whether a proposal may still be decided cannot be read, so an answer decides nothing',
  expiry: 'whether an action has expired cannot be read, so it stays as it is',
  button: 'the button of a Telegram message cannot be read, so a tap on it decides nothing',
  reconciliation: 'reconciliation target unreadable; the action stays unreconciled',
  'stop permission': 'a permission to stop or resume cannot be read, so it allows nothing',
  'stop list': 'the list of emergency stops leaves out what cannot be read',
} as const;

const MAXIMUM_NAMED = 100;
const KEEPS_ITS_NAME_MILLISECONDS = 60_000;

type StoredFact = keyof typeof UNREADABLE_FACTS;

const madeByAttemptRead: unique symbol = Symbol('unreadable');

export interface Unreadable {
  readonly kind: 'unreadable';
  readonly [madeByAttemptRead]: true;
}

export type AttemptedRead<Fact> = { readonly kind: 'read'; readonly fact: Fact } | Unreadable;

export class StoredFactError extends Data.TaggedError('StoredFactError')<{
  readonly message: string;
}> {}

const tagOf = (cause: unknown): string =>
  cause instanceof Error && '_tag' in cause ? String(cause._tag) : '';

const isUnreadable = (fact: StoredFact, cause: unknown): boolean =>
  tagOf(cause).endsWith('StoredFactError') ||
  cause instanceof z.ZodError ||
  cause instanceof SyntaxError ||
  (fact === 'stop list' && tagOf(cause) === 'StorageTransactionError');

type Line = Effect.Effect<void> | 'read';

const linesIn = new WeakMap<TransactionContext, Map<string, Line>>();

const annotationsFor = (fact: StoredFact, id: string, cause: unknown): LogAnnotations => {
  if (fact !== 'button') return id.startsWith('act_') ? { actionId: id } : {};
  const referenceId = cause instanceof Error && 'id' in cause ? String(cause.id) : '';
  return { channelId: id, ...(referenceId.startsWith('mrf_') ? { referenceId } : {}) };
};

const lineFor = (fact: StoredFact, id: string, cause: unknown): Line =>
  Effect.logWarning(UNREADABLE_FACTS[fact], Cause.fail(cause)).pipe(
    annotateLog(annotationsFor(fact, id, cause)),
  );

const note = (context: TransactionContext, key: string, line: Line): void => {
  const lines = linesIn.get(context) ?? new Map<string, Line>();
  linesIn.set(context, lines);
  if (line !== 'read' || !lines.has(key)) lines.set(key, line);
};

export const attemptRead = <Fact>(
  context: TransactionContext,
  fact: StoredFact,
  id: string,
  read: () => Fact,
  record = id,
): AttemptedRead<Fact> => {
  try {
    const value = read();
    note(context, `${fact} ${record}`, 'read');
    return { kind: 'read', fact: value };
  } catch (cause) {
    if (!isUnreadable(fact, cause)) throw cause;
    note(context, `${fact} ${record}`, lineFor(fact, id, cause));
    return { kind: 'unreadable', [madeByAttemptRead]: true };
  }
};

export const makeUnreadableLog = (monotonicNow: () => number = () => performance.now()) => {
  const named = new Map<string, number>();
  let hasSaidMore = false;

  const written = (key: string, line: Line): Effect.Effect<void> => {
    const wasNamed = named.delete(key);
    if (line === 'read') {
      hasSaidMore &&= !wasNamed;
      return Effect.void;
    }
    const now = monotonicNow();
    const [oldest] = named;
    if (oldest !== undefined && named.size === MAXIMUM_NAMED) {
      if (now - oldest[1] <= KEEPS_ITS_NAME_MILLISECONDS) {
        if (hasSaidMore) return Effect.void;
        hasSaidMore = true;
        return Effect.logWarning('more stored records cannot be read than this log names');
      }
      named.delete(oldest[0]);
    }
    named.set(key, now);
    return wasNamed ? Effect.void : line;
  };

  return (context: TransactionContext): Effect.Effect<void> =>
    Effect.suspend(() =>
      Effect.forEach(linesIn.get(context) ?? [], ([key, line]) => written(key, line), {
        discard: true,
      }),
    ).pipe(Effect.catchCause(() => Effect.void));
};
