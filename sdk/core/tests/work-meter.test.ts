import { existsSync, mkdtempSync, rmSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openWorkMeter, type WorkMeter } from './support/work-meter.ts';

const opened: WorkMeter[] = [];
const folders: string[] = [];

const open = (mode: string, acceptedFile?: string): WorkMeter => {
  const meter = openWorkMeter(
    new URL('support/inert-work-meter.ts', import.meta.url),
    acceptedFile === undefined ? [mode] : [mode, acceptedFile],
  );
  opened.push(meter);
  return meter;
};

const acceptanceFile = (): string => {
  const folder = mkdtempSync(path.join(tmpdir(), 'work-meter-'));
  folders.push(folder);
  return path.join(folder, 'accepted');
};

const written = async (file: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const watcher = watch(path.dirname(file));
    const check = (): void => {
      if (!existsSync(file)) return;
      watcher.close();
      resolve();
    };
    watcher.on('change', check);
    watcher.on('error', (error) => {
      watcher.close();
      reject(error);
    });
    check();
  });

const settled = async (
  work: Promise<unknown>,
): Promise<{ readonly refused: string } | 'answered'> =>
  work.then(
    () => 'answered' as const,
    (error: unknown) => ({ refused: error instanceof Error ? error.message : String(error) }),
  );

afterEach(async () => {
  await Promise.all(opened.splice(0).map(async (meter) => meter.close()));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('a work meter that owns its child processes', () => {
  it('stops a child that never becomes ready and settles the wait for readiness', async () => {
    const meter = open('never-ready');
    expect(meter.runningChildren()).toHaveLength(1);
    await meter.close();
    await expect(meter.ready).rejects.toThrow('the work meter stopped');
    expect(meter.runningChildren()).toEqual([]);
  });

  it('stops a child that accepted a request and never answers, settling the measurement', async () => {
    const accepted = acceptanceFile();
    const meter = open('silent-after-ready', accepted);
    await meter.ready;
    const pending = meter.measure('token=a');
    await written(accepted);
    const outcome = settled(pending);
    expect(meter.runningChildren()).toHaveLength(1);
    await meter.close();
    expect(await outcome).toEqual({
      refused: 'the work meter stopped (exit code null, signal SIGTERM)',
    });
    expect(meter.runningChildren()).toEqual([]);
  });

  it('refuses a measurement that closing overtakes before the request is sent', async () => {
    const accepted = acceptanceFile();
    const meter = open('silent-after-ready', accepted);
    await meter.ready;
    const pending = meter.measure('token=a');
    const outcome = settled(pending);
    await meter.close();
    expect(await outcome).toEqual({ refused: 'the work meter is closed' });
    expect(meter.runningChildren()).toEqual([]);
    expect(existsSync(accepted)).toBe(false);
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
