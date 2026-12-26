import { Effect } from 'effect';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';

const epoch = monotonicEpoch('settled-clock');

export const settledClock = (readMilliseconds: () => number): TrustedClockResource => ({
  monotonicEpoch: () => Effect.succeed(epoch),
  wallClockNow: () => Effect.sync(readMilliseconds),
  monotonicNow: () => Effect.sync(readMilliseconds),
  readCheckpoint: () =>
    Effect.sync(() => {
      const milliseconds = readMilliseconds();
      return {
        wallClockMilliseconds: milliseconds,
        monotonicMilliseconds: milliseconds,
        monotonicEpoch: epoch,
        status: 'trusted' as const,
        lastTrustedWallClockMilliseconds: milliseconds,
      };
    }),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
});
