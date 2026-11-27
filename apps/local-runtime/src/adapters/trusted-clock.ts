import { readFileSync } from 'node:fs';

export interface ClockReadings {
  readonly monotonicNow: () => number;
  readonly wallClockNow: () => number;
  readonly monotonicEpoch?: string;
}

const bootIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const readKernelBootId = (): string => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');

type BootClockEpoch =
  | { readonly kind: 'epoch'; readonly epoch: string }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'unreadable' };

const bootClockEpoch = (readBootId: () => string): BootClockEpoch => {
  let id: string;
  try {
    id = readBootId().trim();
  } catch {
    return { kind: 'unreadable' };
  }
  return bootIdPattern.test(id)
    ? { kind: 'epoch', epoch: `boot-monotonic:${id}` }
    : { kind: 'malformed' };
};

const nanosecondsPerMillisecond = 1_000_000;

export const systemClockReadings = (readBootId: () => string = readKernelBootId): ClockReadings => {
  const epoch = bootClockEpoch(readBootId);
  return {
    monotonicNow: () => Number(process.hrtime.bigint()) / nanosecondsPerMillisecond,
    wallClockNow: () => Date.now(),
    ...(epoch.kind === 'epoch' ? { monotonicEpoch: epoch.epoch } : {}),
  };
};
