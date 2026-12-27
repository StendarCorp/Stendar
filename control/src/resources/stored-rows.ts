import { createHash } from 'node:crypto';
import { Cause, Data, Effect, Logger } from 'effect';
import { z } from 'zod';
import { RefusedValueError } from '../contracts/index.js';
import type { TransactionContext } from './index.js';
import { annotateLog, type LogAnnotations } from './log-annotations.js';
import { makeLineWriter } from './log-lines.js';
import { noteRollback } from './transaction-memory.js';

const UNREADABLE_RECORDS = {
  acknowledgment: 'an acknowledgment cannot be read, so nothing counts as acknowledged by it',
  action: 'an action cannot be read, so nothing offers to decide it and it does not start',
  'action start': 'a claim to start an action cannot be read, so the action does not start',
  'approval setting': 'an approval setting cannot be read, so nothing is approved under it',
  attempt: 'an attempt of an action cannot be read, so nothing continues it',
  'audit chain':
    'the end of the audit record did not match its last record, so a record of the repair says what may be missing',
  'audit record': 'an audit record cannot be read, so no report or export holds it',
  authorization: 'a standing authorization cannot be read, so it allows nothing',
  balance: 'a stored balance or observation cannot be read, so nothing is worked out from it',
  button: 'the button of a Telegram message cannot be read, so a tap on it decides nothing',
  cancellation: 'a request to cancel cannot be read, so nothing continues it',
  'capability control': 'the capability controls cannot be read, so nothing is allowed by them',
  'change request': 'a request to change a control cannot be read, so it changes nothing',
  chat: 'a chat or phone cannot be read, so nothing is approved or stopped through it',
  'chat setup': 'the setup of a chat or phone cannot be read, so it does not go on',
  clock: 'the clock record cannot be read, so the time counts as uncertain',
  connection: 'a connection cannot be read, so nothing uses it',
  count: 'a stored number cannot be read, so nothing is numbered after it',
  credential: 'a credential cannot be read, so it allows nothing',
  decision: 'whether a proposal was decided cannot be read, so an answer decides nothing',
  delivery: 'the delivery of a Telegram message cannot be read, so the message is not sent again',
  evidence: 'the evidence of an outcome cannot be read, so the outcome stays open',
  expiry: 'whether an action has expired cannot be read, so it stays as it is',
  plan: 'the plan of an action cannot be read, so nothing offers to decide it and it does not start',
  policy: 'the policy cannot be read, so nothing is approved under it',
  position: 'the place in a chat cannot be read, so the buttons that were sent no longer count',
  proposal: 'a proposal cannot be read, so an answer to it decides nothing',
  'repeated request':
    'the record of an earlier request cannot be read, so the same request is not answered again',
  reservation:
    'an amount held or used under a limit cannot be read, so no order starts that counts toward a limit',
  runtime: 'a record of an earlier run cannot be read, so nothing continues from it',
  'self-stop setting':
    'the setting for a stop of its own cannot be read, so it allows no such stop',
  stop: 'whether an emergency stop holds an action cannot be read, so nothing offers to approve it and it does not start',
  'stop permission': 'a permission to stop or resume cannot be read, so it allows nothing',
  'stop record': 'the list of emergency stops leaves out what cannot be read',
  terms: 'what a proposal shows cannot be read, so no phone or message offers to decide it',
  user: 'a user cannot be read, so nobody signs in or decides as that user',
  valuation: 'the valuation setting cannot be read, so nothing is valued by it',
} as const;

const MAXIMUM_NAMED = 100;
export const NAMED_AGAIN_AFTER_MILLISECONDS = 3_600_000;

export type StoredRecordKind = keyof typeof UNREADABLE_RECORDS;

export type StoredColumns = Readonly<Record<string, unknown>>;

export type LogSubject = Pick<LogAnnotations, 'actionId' | 'channelId' | 'referenceId'>;

export class StoredFactError extends Data.TaggedError('StoredFactError')<{
  readonly message: string;
}> {}

const madeByAttemptRead: unique symbol = Symbol('unreadable');

export interface Unreadable {
  readonly kind: 'unreadable';
  readonly subject: LogSubject;
  readonly [madeByAttemptRead]: object;
}

export type AttemptedRead<Fact> = { readonly kind: 'read'; readonly fact: Fact } | Unreadable;

interface Damage {
  readonly record: StoredRecordKind;
  readonly key: string;
  readonly cause: object;
  subject: LogSubject;
}

const damageOf = new WeakMap<object, Damage>();
const damageBehind = (cause: unknown): Damage | undefined => {
  for (let at = cause; typeof at === 'object' && at !== null; ) {
    const damage = damageOf.get(at);
    if (damage !== undefined) return damage;
    at = 'cause' in at ? at.cause : undefined;
  }
  return undefined;
};

export const isDamage = (cause: unknown): boolean => damageBehind(cause) !== undefined;

const damageIn = new WeakMap<TransactionContext, Map<string, Damage>>();

const note = (context: TransactionContext, damage: Damage): void => {
  const noted = damageIn.get(context) ?? new Map<string, Damage>();
  damageIn.set(context, noted);
  noted.set(damage.key, damage);
};

const subjectForms = [
  [/^act_[0-9a-f]{32}$/u, 'actionId'],
  [/^mch_[0-9a-f]{32}$/u, 'channelId'],
  [/^mrf_[0-9a-f]{32}$/u, 'referenceId'],
] as const;

const subjectAmong = (values: readonly unknown[]): LogSubject =>
  Object.fromEntries(
    subjectForms.flatMap(([form, name]) => {
      const id = values.find((value) => typeof value === 'string' && form.test(value));
      return id === undefined ? [] : [[name, id]];
    }),
  );

const digest = (value: unknown): string =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_key, part: unknown) =>
        typeof part === 'bigint' ? String(part) : part,
      ),
    )
    .digest('hex');

const keyOf = (record: StoredRecordKind, subject: LogSubject, content: unknown): string =>
  `${record} ${subject.actionId ?? digest(content)}`;

export const damaged = <Failure extends object>(
  context: TransactionContext,
  record: StoredRecordKind,
  cause: Failure,
  subject: LogSubject = {},
): Failure => {
  if (!damageOf.has(cause)) {
    const { name, message, ...fields } =
      cause instanceof Error ? cause : { name: '', message: '', ...cause };
    const damage = { record, key: keyOf(record, subject, [name, message, fields]), cause, subject };
    damageOf.set(cause, damage);
    note(context, damage);
  }
  return cause;
};

export const damagedToo = <Failure extends object>(found: Unreadable, cause: Failure): Failure => {
  const damage = damageOf.get(found[madeByAttemptRead]);
  if (damage !== undefined) damageOf.set(cause, damage);
  return cause;
};

abstract class Sealed {
  readonly equalOnlyToItself = Symbol('sealed');

  toJSON(): never {
    throw new TypeError('a stored row is written out only through its decoder');
  }
}

const isStorageFailure = (cause: unknown): cause is Error =>
  cause instanceof Error && '_tag' in cause && cause._tag === 'StorageTransactionError';

const refusingTags: readonly string[] = ['AuditStateError', 'GovernanceAcknowledgmentStateError'];

const isRefusedValue = (cause: unknown): cause is Error =>
  cause instanceof RefusedValueError ||
  cause instanceof SyntaxError ||
  cause instanceof z.core.$ZodError ||
  (cause instanceof Error &&
    '_tag' in cause &&
    typeof cause._tag === 'string' &&
    (cause._tag.endsWith('StoredFactError') || refusingTags.includes(cause._tag)));

export class StoredRow extends Sealed {
  readonly #context: TransactionContext;
  readonly #columns: StoredColumns;

  constructor(context: TransactionContext, columns: StoredColumns) {
    super();
    this.#context = context;
    this.#columns = columns;
  }

  decode<Fact>(
    record: StoredRecordKind,
    decode: (columns: StoredColumns, row: StoredRow) => Fact,
  ): Fact {
    try {
      const fact = decode(this.#columns, this);
      if (Object.is(fact, this.#columns)) throw new TypeError(`undecoded ${record}`);
      return fact;
    } catch (cause) {
      if (isRefusedValue(cause) && !damageOf.has(cause)) {
        const subject = subjectAmong(Object.values(this.#columns));
        const damage = { record, key: keyOf(record, subject, this.#columns), cause, subject };
        damageOf.set(cause, damage);
        note(this.#context, damage);
      }
      throw cause;
    }
  }

  column<Value>(record: StoredRecordKind, column: string, schema: z.ZodType<Value>): Value {
    return this.decode(record, (columns) => {
      const parsed = schema.safeParse(columns[column]);
      if (!parsed.success) throw new StoredFactError({ message: `invalid ${column}` });
      return parsed.data;
    });
  }
}

export const attemptRead = <Fact>(
  read: () => Fact,
  subject: LogSubject = {},
): AttemptedRead<Fact> => {
  try {
    return { kind: 'read', fact: read() };
  } catch (cause) {
    const damage = damageBehind(cause);
    if (damage === undefined) throw cause;
    damage.subject = { ...subject, ...damage.subject };
    return { kind: 'unreadable', subject: damage.subject, [madeByAttemptRead]: damage.cause };
  }
};

export const attemptPart = <Fact>(
  context: TransactionContext,
  record: StoredRecordKind,
  read: () => Fact,
): AttemptedRead<Fact> => {
  try {
    return attemptRead(read);
  } catch (cause) {
    if (!isStorageFailure(cause)) throw cause;
    note(context, { record, key: `${record} storage`, cause, subject: {} });
    return { kind: 'unreadable', subject: {}, [madeByAttemptRead]: cause };
  }
};

export const attemptWrite = <Fact>(
  context: TransactionContext,
  execute: (sql: string) => void,
  write: () => Fact,
  subject: LogSubject = {},
): AttemptedRead<Fact> => {
  execute('SAVEPOINT one_item');
  const written = attemptRead(write, subject);
  if (written.kind === 'unreadable') {
    execute('ROLLBACK TO one_item');
    noteRollback(context);
  }
  execute('RELEASE one_item');
  return written;
};

export const readableAmong = <Fact>(reads: readonly AttemptedRead<Fact>[]): readonly Fact[] =>
  reads.flatMap((read) => (read.kind === 'read' ? [read.fact] : []));

export const countIs = (row: StoredRow, expected: number): boolean =>
  row.decode('count', ({ count }) => count === expected);

export class StoredRows extends Sealed {
  readonly #context: TransactionContext;
  readonly #rows: readonly StoredRow[];

  constructor(context: TransactionContext, rows: readonly StoredColumns[] | readonly StoredRow[]) {
    super();
    this.#context = context;
    this.#rows = rows.map((row) => (row instanceof StoredRow ? row : new StoredRow(context, row)));
  }

  get length(): number {
    return this.#rows.length;
  }

  get first(): StoredRow | undefined {
    return this.#rows[0];
  }

  get last(): StoredRow | undefined {
    return this.#rows.at(-1);
  }

  get atMostOne(): StoredRow | undefined {
    return this.#rows.length > 1 ? new StoredRow(this.#context, {}) : this.#rows[0];
  }

  [Symbol.iterator](): IterableIterator<StoredRow> {
    return this.#rows.values();
  }

  upTo(limit: number): StoredRows {
    return new StoredRows(this.#context, this.#rows.slice(0, limit));
  }

  get only(): StoredRow {
    return this.atMostOne ?? new StoredRow(this.#context, {});
  }

  each<Fact>(decode: (row: StoredRow) => Fact): readonly AttemptedRead<Fact>[] {
    return this.#rows.map((row) => attemptRead(() => decode(row)));
  }

  map<Fact>(decode: (row: StoredRow, position: number) => Fact): readonly Fact[] {
    return this.#rows.map((row, position) => decode(row, position));
  }
}

export type LogWriter = (lines: Effect.Effect<void>) => Effect.Effect<void>;

export const logOfThisFiber: Effect.Effect<LogWriter> = Effect.map(
  Logger.CurrentLoggers,
  (loggers) => (lines) => Effect.provideService(lines, Logger.CurrentLoggers, loggers),
);

const lineFor = ({ record, cause, subject }: Damage): Effect.Effect<void> =>
  Effect.logWarning(UNREADABLE_RECORDS[record], Cause.fail(cause)).pipe(annotateLog(subject));

export const makeUnreadableLog = (monotonicNow: () => number = () => performance.now()) => {
  const named = new Map<StoredRecordKind, Map<string, number>>();
  const saidMoreAt = new Map<StoredRecordKind, number>();
  const write = makeLineWriter(monotonicNow);

  const whenWritten = (line: Effect.Effect<void>, note: () => void): Effect.Effect<void> =>
    Effect.map(write(line), (outcome) => {
      if (outcome === 'written') note();
    });

  const name = (damage: Damage): Effect.Effect<void> => {
    const now = monotonicNow();
    const names = named.get(damage.record) ?? new Map<string, number>();
    named.set(damage.record, names);
    for (const [key, at] of names) {
      if (now - at < NAMED_AGAIN_AFTER_MILLISECONDS) break;
      names.delete(key);
    }
    if (names.has(damage.key)) return Effect.void;
    if (names.size === MAXIMUM_NAMED) {
      if (now - (saidMoreAt.get(damage.record) ?? -Infinity) < NAMED_AGAIN_AFTER_MILLISECONDS) {
        return Effect.void;
      }
      return whenWritten(
        Effect.logWarning('more stored records cannot be read than this log names'),
        () => {
          saidMoreAt.set(damage.record, now);
        },
      );
    }
    return whenWritten(lineFor(damage), () => {
      names.set(damage.key, now);
    });
  };

  return (context: TransactionContext): Effect.Effect<void> =>
    Effect.suspend(() =>
      Effect.forEach(damageIn.get(context)?.values() ?? [], name, { discard: true }),
    ).pipe(Effect.catchCause(() => Effect.void));
};
