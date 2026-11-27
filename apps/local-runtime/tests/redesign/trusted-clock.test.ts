import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { systemClockReadings } from '../../src/adapters/trusted-clock.js';

const bootId = '9a4594f7-1932-408c-b720-933758e6e0e9';

const systemMonotonicInAnotherProcess = (): number =>
  Number(
    execFileSync(
      process.execPath,
      ['--eval', 'process.stdout.write(String(Number(process.hrtime.bigint()) / 1e6))'],
      { encoding: 'utf8' },
    ),
  );

describe('system clock readings', () => {
  it('names the boot clock as the monotonic epoch when the host reports a boot ID', () => {
    expect(systemClockReadings(() => `${bootId}\n`).monotonicEpoch).toBe(
      `boot-monotonic:${bootId}`,
    );
  });

  it.each([
    [
      'an unreadable boot ID',
      () => {
        throw new Error('no boot ID on this host');
      },
    ],
    ['an empty boot ID', () => ''],
    ['a malformed boot ID', () => 'not-a-boot-id'],
  ])('names no monotonic epoch for %s', (_case, readBootId) => {
    expect(systemClockReadings(readBootId).monotonicEpoch).toBeUndefined();
  });

  it('reads the system monotonic clock that every process on the same boot shares', () => {
    const readings = systemClockReadings();
    const before = readings.monotonicNow();
    const other = systemMonotonicInAnotherProcess();
    const after = readings.monotonicNow();

    expect(before).toBeGreaterThan(0);
    expect(other).toBeGreaterThanOrEqual(before);
    expect(other).toBeLessThanOrEqual(after);
  });

  it('reads the wall clock from the system time', () => {
    const before = Date.now();
    const wall = systemClockReadings().wallClockNow();

    expect(wall).toBeGreaterThanOrEqual(before);
    expect(wall).toBeLessThanOrEqual(Date.now());
  });
});
