import type { TransactionContext } from './index.js';

export interface SnapshotReader<Subject extends string, Value> {
  readonly subject: Subject;
  readonly read: (context: TransactionContext) => Value;
  readonly holds: (taken: Value, current: Value) => boolean;
}

export class ReadSnapshot<Subject extends string, Value> {
  readonly #reader: SnapshotReader<Subject, Value>;
  readonly value: Value;

  private constructor(reader: SnapshotReader<Subject, Value>, value: Value) {
    this.#reader = reader;
    this.value = value;
  }

  static take<const Subject extends string, Value>(
    context: TransactionContext,
    reader: SnapshotReader<Subject, Value>,
  ): ReadSnapshot<Subject, Value> {
    return new ReadSnapshot(reader, reader.read(context));
  }

  get subject(): Subject {
    return this.#reader.subject;
  }

  recheck(context: TransactionContext): { readonly holds: boolean; readonly current: Value } {
    const current = this.#reader.read(context);
    return { holds: this.#reader.holds(this.value, current), current };
  }
}

export type SnapshotConfirmation<Subject extends string, Value> =
  | { readonly kind: 'unchanged'; readonly proof: Unchanged<Subject>; readonly current: Value }
  | { readonly kind: 'changed'; readonly current: Value };

export class Unchanged<Subject extends string> {
  readonly #context: TransactionContext;
  readonly subject: Subject;

  private constructor(context: TransactionContext, subject: Subject) {
    this.#context = context;
    this.subject = subject;
  }

  static confirm<Subject extends string, Value>(
    context: TransactionContext,
    snapshot: ReadSnapshot<Subject, Value>,
  ): SnapshotConfirmation<Subject, Value> {
    const { holds, current } = snapshot.recheck(context);
    return holds
      ? { kind: 'unchanged', proof: new Unchanged(context, snapshot.subject), current }
      : { kind: 'changed', current };
  }

  requireIn(context: TransactionContext): void {
    if (context !== this.#context) {
      throw new TypeError(`the ${this.subject} check ran in another transaction than its write`);
    }
  }
}
