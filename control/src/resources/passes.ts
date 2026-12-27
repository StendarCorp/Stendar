import { Cause, Effect } from 'effect';
import { annotateLog, type HeldLogAnnotations } from './log-annotations.js';
import { makeLineWriter } from './log-lines.js';
import { isDamage, NAMED_AGAIN_AFTER_MILLISECONDS } from './stored-rows.js';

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
      return makeLineWriter()(
        Effect.logWarning(hold.message, cause).pipe(annotateLog({ ...hold.annotations })),
      ).pipe(Effect.as(hold.whenHeld));
    }),
  );

export type SurvivingPasses = <A, E, R>(
  pass: Effect.Effect<A, E, R>,
  survived: { readonly whenFailed: A; readonly message: string; readonly name?: string },
) => Effect.Effect<A, never, R>;

export const makeSurvivingPasses = (): SurvivingPasses => {
  const failureNamedAt = new Map<string, number>();
  const write = makeLineWriter();
  return (pass, { whenFailed, message, name = message }) =>
    pass.pipe(
      Effect.tap(() => Effect.sync(() => failureNamedAt.delete(name))),
      Effect.catchCause((cause) => {
        const now = performance.now();
        const namedAt = failureNamedAt.get(name) ?? -Infinity;
        if (now - namedAt < NAMED_AGAIN_AFTER_MILLISECONDS || isDamage(Cause.squash(cause))) {
          return Effect.succeed(whenFailed);
        }
        return Effect.map(write(Effect.logWarning(message, cause)), (outcome) => {
          if (outcome === 'written') failureNamedAt.set(name, now);
          return whenFailed;
        });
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
