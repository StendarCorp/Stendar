import { Context, Effect } from 'effect';
import type { LineOutcome } from '@stendar/core/logger';

export const LineLost = Context.Reference<() => void>('@stendar/control/resources/LineLost', {
  defaultValue: () => () => undefined,
});

const LONG_LOSS_MILLISECONDS = 100;
const REST_AFTER_LONG_LOSS_MILLISECONDS = 60_000;

export type LineWriter = (line: Effect.Effect<void>) => Effect.Effect<LineOutcome>;

export const makeLineWriter = (
  monotonicNow: () => number = () => performance.now(),
): LineWriter => {
  let restsUntil = -Infinity;
  return (line) =>
    Effect.suspend(() => {
      const startedAt = monotonicNow();
      if (startedAt < restsUntil) return Effect.succeed('lost');
      let outcome: LineOutcome = 'written';
      const lose = () => {
        outcome = 'lost';
      };
      return line.pipe(
        Effect.provideService(LineLost, lose),
        Effect.catchDefect(() => Effect.sync(lose)),
        Effect.map(() => {
          const endedAt = monotonicNow();
          if (outcome === 'lost' && endedAt - startedAt >= LONG_LOSS_MILLISECONDS) {
            restsUntil = endedAt + REST_AFTER_LONG_LOSS_MILLISECONDS;
          }
          return outcome;
        }),
      );
    });
};
