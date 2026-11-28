import { Effect } from 'effect';

export class LocalWorkFailed extends Error {
  readonly work: string;

  constructor(work: string, cause: unknown) {
    const reason =
      cause instanceof Error
        ? cause.message
        : typeof cause === 'string'
          ? cause
          : 'a value that is not an error';
    const detail = reason.length > 0 ? `: ${reason}` : '';
    super(`${work} failed${detail}`, { cause });
    this.name = 'LocalWorkFailed';
    this.work = work;
  }
}

export const localWork = <A>(
  work: string,
  run: () => Promise<A>,
): Effect.Effect<A, LocalWorkFailed> =>
  Effect.tryPromise({ try: run, catch: (cause) => new LocalWorkFailed(work, cause) });
