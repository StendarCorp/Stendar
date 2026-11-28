import { Effect } from 'effect';

export const defectOnRejection = <A>(run: () => Promise<A>): Effect.Effect<A> =>
  Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(Effect.orDie);
