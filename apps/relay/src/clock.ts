export interface RelayClock {
  readonly now: () => number;
  readonly schedule: (delayMilliseconds: number, run: () => void) => () => void;
}

export const systemClock: RelayClock = {
  now: () => performance.now(),
  schedule: (delayMilliseconds, run) => {
    const timer = setTimeout(run, delayMilliseconds);
    return () => {
      clearTimeout(timer);
    };
  },
};
