import { Deferred, Effect, Fiber } from 'effect';

export const operationPause = () => {
  const reached = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  return {
    pause: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)),
    wait: <A, E>(pending: Fiber.Fiber<A, E>) =>
      Effect.raceFirst(
        Deferred.await(reached),
        Fiber.join(pending).pipe(
          Effect.andThen(Effect.die(new Error('operation finished before reaching its pause'))),
        ),
      ),
    resume: Deferred.succeed(release, undefined),
  };
};
