import { Duration, Effect, type Clock } from 'effect';
import { TestClock } from 'effect/testing';
import { vi } from 'vitest';
import {
  startInProcessDaemon,
  temporaryLayout,
  type CompositionLayout,
} from './composition-harness.js';

const tickIntervalMilliseconds = 10_000;

const waitUntil = async (condition: () => boolean, failure: string) => {
  await vi.waitFor(
    async () => {
      if (!condition()) throw new Error(failure);
    },
    { timeout: 10_000, interval: 20 },
  );
};

export const startControlledDaemon = async (layout: CompositionLayout = temporaryLayout()) => {
  const startWall = Date.now();
  const startMonotonic = Math.round(performance.now());
  let elapsed = 0;
  let wallShift = 0;
  const testClock = Effect.runSync(Effect.scoped(TestClock.make()));
  let tickWaits = 0;
  const tickObservingClock: Clock.Clock = {
    ...testClock,
    sleep: (duration) => {
      if (Duration.toMillis(duration) === tickIntervalMilliseconds) tickWaits += 1;
      return testClock.sleep(duration);
    },
  };
  const daemon = await startInProcessDaemon({
    layout,
    controlledTime: {
      readings: {
        wallClockNow: () => startWall + elapsed + wallShift,
        monotonicNow: () => startMonotonic + elapsed,
      },
      clock: tickObservingClock,
    },
  });
  await waitUntil(() => tickWaits > 0, 'the trusted-time tick never started waiting');
  return {
    daemon,
    readings: () => ({
      wallClockMilliseconds: startWall + elapsed + wallShift,
      monotonicMilliseconds: startMonotonic + elapsed,
    }),
    advanceWithoutTicks: (milliseconds: number) => {
      elapsed += milliseconds;
    },
    shiftWallClock: (milliseconds: number) => {
      wallShift += milliseconds;
    },
    runTick: async () => {
      const waitsBefore = tickWaits;
      elapsed += tickIntervalMilliseconds;
      await Effect.runPromise(testClock.adjust(tickIntervalMilliseconds));
      await waitUntil(
        () => tickWaits > waitsBefore,
        `no trusted-time tick completed after ${elapsed} ms`,
      );
    },
  };
};
