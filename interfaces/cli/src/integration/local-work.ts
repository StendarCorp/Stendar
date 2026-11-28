import { Effect } from 'effect';

export class LocalWorkFailed extends Error {
  readonly work: string;

  constructor(work: string, cause: unknown) {
    const detail = cause instanceof Error && cause.message.length > 0 ? `: ${cause.message}` : '';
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
