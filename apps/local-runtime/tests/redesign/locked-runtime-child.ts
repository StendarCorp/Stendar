import { Effect } from 'effect';
import { holdLockedRuntime } from '../../src/composition/daemon.js';

const terminated = new Promise<void>((resolve) => {
  process.once('SIGTERM', () => resolve());
});
const markerPath = process.argv[2];
if (markerPath === undefined) throw new Error('the lock marker path is required');
const stop = Effect.promise(() => terminated);
await Effect.runPromise(
  Effect.scoped(
    holdLockedRuntime({ markerPath, profile: 'system', occupancy: { isHeld: () => true } }).pipe(
      Effect.raceFirst(stop),
    ),
  ),
);
