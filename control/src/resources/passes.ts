import { Cause, Effect } from 'effect';
import { annotateLog, type HeldLogAnnotations } from './log-annotations.js';
import { isDamage } from './stored-rows.js';

export const holdingFailures = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  hold: {
    readonly whenHeld: A;
    readonly message: string;
    readonly annotations?: HeldLogAnnotations;
  },
): Effect.Effect<A, E, R> =>
  program.pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterrupts(cause)) {
        return Effect.failCause(cause);
      }
      if (isDamage(Cause.squash(cause))) {
        return Effect.succeed(hold.whenHeld);
      }
      return Effect.logWarning(hold.message, cause).pipe(
        annotateLog({ ...hold.annotations }),
        Effect.as(hold.whenHeld),
      );
    }),
  );

export type SurvivingPasses = <A, E, R>(
  pass: Effect.Effect<A, E, R>,
  survived: { readonly whenFailed: A; readonly message: string; readonly name?: string },
) => Effect.Effect<A, never, R>;

export const makeSurvivingPasses = (): SurvivingPasses => {
  const failing = new Set<string>();
  return (pass, { whenFailed, message, name = message }) =>
    pass.pipe(
      Effect.tap(() => Effect.sync(() => failing.delete(name))),
      Effect.catchCause((cause) => {
        if (failing.has(name) || isDamage(Cause.squash(cause))) {
          return Effect.succeed(whenFailed);
        }
        failing.add(name);
        return Effect.logWarning(message, cause).pipe(Effect.as(whenFailed));
      }),
    );
};

export const leavingOutDamage = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  whenLeftOut: A,
): Effect.Effect<A, E, R> =>
  program.pipe(
    Effect.catchCause((cause) =>
      isDamage(Cause.squash(cause)) ? Effect.succeed(whenLeftOut) : Effect.failCause(cause),
    ),
  );
