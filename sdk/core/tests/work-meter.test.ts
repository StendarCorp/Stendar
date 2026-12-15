import { afterEach, describe, expect, it } from 'vitest';

import { openWorkMeter, type WorkMeter } from './support/work-meter.ts';

const inertMeter = (mode: string): WorkMeter =>
  openWorkMeter(new URL('support/inert-work-meter.ts', import.meta.url), [mode]);

const opened: WorkMeter[] = [];

const open = (mode: string): WorkMeter => {
  const meter = inertMeter(mode);
  opened.push(meter);
  return meter;
};

afterEach(async () => {
  await Promise.all(opened.splice(0).map(async (meter) => meter.close()));
});

describe('a work meter that owns its child processes', () => {
  it('stops a child that never becomes ready and settles the wait for readiness', async () => {
    const meter = open('never-ready');
    expect(meter.runningChildren()).toHaveLength(1);
    await meter.close();
    await expect(meter.ready).rejects.toThrow('the work meter stopped');
    expect(meter.runningChildren()).toEqual([]);
  });

  it('stops a child that never answers and settles the pending measurement', async () => {
    const meter = open('silent-after-ready');
    await meter.ready;
    const pending = meter.measure('token=a');
    expect(meter.runningChildren()).toHaveLength(1);
    await meter.close();
    await expect(pending).rejects.toThrow('the work meter stopped');
    expect(meter.runningChildren()).toEqual([]);
  });

  it('reports a child that exits before it is ready', async () => {
    const meter = open('exits-at-start');
    await expect(meter.ready).rejects.toThrow('exit code 3');
    await expect(meter.measure('token=a')).rejects.toThrow('exit code 3');
    await meter.close();
    expect(meter.runningChildren()).toEqual([]);
  });

  it('reports a child that exits instead of answering', async () => {
    const meter = open('exits-after-ready');
    await meter.ready;
    await expect(meter.measure('token=a')).rejects.toThrow('exit code 4');
  });

  it('closes once however often teardown asks and refuses work after closing', async () => {
    const meter = open('silent-after-ready');
    await meter.ready;
    await Promise.all([meter.close(), meter.close()]);
    await meter.close();
    await expect(meter.measure('token=a')).rejects.toThrow('the work meter is closed');
    expect(meter.runningChildren()).toEqual([]);
  });
});
