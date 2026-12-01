import { observeTrustedTime, readTrustedTime } from '@stendar/control/lifecycle';
import type { TrustedClockResource } from '@stendar/control/resources';
import { Effect } from 'effect';

export {
  rejectUnsealedTrustedClockCheckpointForTest,
  writeTrustedClockCheckpoint,
} from '@stendar/control/lifecycle/assembly';

export const refreshClock = (clock: TrustedClockResource) =>
  Effect.gen(function* () {
    const wallClockMilliseconds = yield* clock.wallClockNow();
    const monotonicMilliseconds = yield* clock.monotonicNow();
    const monotonicEpoch = yield* clock.monotonicEpoch();
    const previous = yield* clock.readCheckpoint();
    const observation = observeTrustedTime({
      previous,
      wallClockMilliseconds,
      monotonicMilliseconds,
      monotonicEpoch,
    });
    yield* clock.writeCheckpoint(observation.checkpoint);
  });

export const readWithoutScope = (clock: Omit<TrustedClockResource, 'withCheckpoint'>) =>
  readTrustedTime(clock);
