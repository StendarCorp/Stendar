import { readFileSync } from 'node:fs';

export interface ClockReadings {
  readonly monotonicNow: () => number;
  readonly wallClockNow: () => number;
  readonly monotonicEpoch?: string;
}

const bootIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const readKernelBootId = (): string => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');

const bootClockEpoch = (readBootId: () => string): string | undefined => {
  try {
    const id = readBootId().trim();
    return bootIdPattern.test(id) ? `boot-monotonic:${id}` : undefined;
  } catch {
    return undefined;
  }
};

const nanosecondsPerMillisecond = 1_000_000;

export const systemClockReadings = (readBootId: () => string = readKernelBootId): ClockReadings => {
  const epoch = bootClockEpoch(readBootId);
  return {
    monotonicNow: () => Number(process.hrtime.bigint()) / nanosecondsPerMillisecond,
    wallClockNow: () => Date.now(),
    ...(epoch === undefined ? {} : { monotonicEpoch: epoch }),
  };
};
