import { Effect } from 'effect';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';

export const fixedDoctorClock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('doctor-test')),
  wallClockNow: () => Effect.succeed(0),
  monotonicNow: () => Effect.succeed(0),
  readCheckpoint: () => Effect.succeed(null),
  withCheckpoint(observe) {
    return observe(this.readCheckpoint);
  },
};
