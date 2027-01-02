import { TerminationReceived } from '@stendar/control/resources/termination';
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

export type LocalWorkError = LocalWorkFailed | TerminationReceived;

const localWorkError = (work: string, cause: unknown): LocalWorkError =>
  cause instanceof TerminationReceived ? cause : new LocalWorkFailed(work, cause);

export const localWork = <A>(
  work: string,
  run: () => Promise<A>,
): Effect.Effect<A, LocalWorkError> =>
  Effect.tryPromise({ try: run, catch: (cause) => localWorkError(work, cause) });

export const answeredLocalWork = async <A>(
  work: string,
  run: () => Promise<A>,
  answer: (message: string) => A,
): Promise<A> => {
  try {
    return await run();
  } catch (cause) {
    const failure = localWorkError(work, cause);
    if (failure instanceof TerminationReceived) throw failure;
    return answer(failure.message);
  }
};
