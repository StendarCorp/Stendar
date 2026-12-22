import { describe, expect, it } from 'vitest';
import type { ProcessStat } from '../../control/src/resources/process-signal.ts';
import { testProcessVariable } from '../test-clock-option.ts';
import {
  endLeftovers,
  programsWithoutMarker,
  stillRunning,
  type ProcessTable,
} from '../test-limits/leftovers.ts';

const marker = '/tmp/ours';
const cleanupMilliseconds = 5_000;
const pauseMilliseconds = 50;

interface FakeProcess {
  readonly parentPid?: number;
  readonly startTime?: string;
  readonly markers?: string;
  readonly name?: string;
  readonly end?: 'ends' | 'survives' | 'restarts';
}

const computer = (given: Readonly<Record<number, FakeProcess>>) => {
  const running = new Map(
    Object.entries(given).map(([pid, fake]): [number, FakeProcess] => [Number(pid), fake]),
  );
  let now = 0;
  let nextPid = 1_000;
  let beforeSecondLook: (() => void) | undefined;
  const looks = new Map<number, number>();
  const stat = (pid: number): ProcessStat | undefined => {
    const fake = running.get(pid);
    return fake === undefined
      ? undefined
      : {
          pid,
          state: 'S',
          parentPid: fake.parentPid ?? 1,
          processGroup: pid,
          startTime: fake.startTime ?? '1',
        };
  };
  const table: ProcessTable = {
    pids: () => [...running.keys()],
    stat,
    entry: (pid, name) => {
      const fake = running.get(pid);
      if (name === 'cmdline') return [`/usr/bin/${fake?.name ?? 'program'}`, ''];
      const look = (looks.get(pid) ?? 0) + 1;
      looks.set(pid, look);
      if (look === 2) beforeSecondLook?.();
      const markers = running.get(pid)?.markers;
      return ['PATH=/bin', ...(markers === undefined ? [] : [`${testProcessVariable}=${markers}`])];
    },
    end: ({ pid, startTime }) => {
      const fake = running.get(pid);
      if (fake === undefined || stat(pid)?.startTime !== startTime) return;
      if (fake.end === 'survives') return;
      running.delete(pid);
      if (fake.end === 'restarts') running.set((nextPid += 1), fake);
    },
  };
  return {
    table,
    running: () => [...running.keys()],
    replaceBeforeSecondLook: (pid: number, fake: FakeProcess) => {
      beforeSecondLook = () => {
        running.set(pid, fake);
      };
    },
    elapsed: () => now,
    clock: {
      cleanupMilliseconds,
      now: () => now,
      pause: () => {
        now += pauseMilliseconds;
        return Promise.resolve();
      },
    },
  };
};

const pids = (programs: readonly { readonly pid: number }[]): readonly number[] =>
  programs.map(({ pid }) => pid);

describe('ending what a stopped test file left running', () => {
  it('ends every program that carries the marker, however it was started, and nothing else', async () => {
    const { table, clock, running } = computer({
      10: { markers: marker, name: 'daemon' },
      11: { markers: `/tmp/outer:${marker}`, parentPid: 10 },
      12: { markers: '/tmp/another', parentPid: 10 },
      13: { parentPid: 10 },
      14: { markers: `${marker}-longer` },
    });

    const report = await endLeftovers(table, marker, clock);

    expect(running()).toEqual([12, 13, 14]);
    expect(report).toEqual({
      ended: [
        { pid: 10, startTime: '1', name: 'daemon' },
        { pid: 11, startTime: '1', name: 'program' },
      ],
      remaining: [],
    });
  });

  it.each([
    { stranger: 'without the marker', fake: { startTime: '2' }, remaining: [] },
    { stranger: 'that dropped the marker', fake: {}, remaining: [10] },
    {
      stranger: 'with the marker of another file',
      fake: { startTime: '2', markers: '/tmp/other' },
      remaining: [],
    },
  ])(
    'leaves a program $stranger alone when it is what the id stands for at the second look',
    async ({ fake, remaining }) => {
      const { table, clock, running, replaceBeforeSecondLook } = computer({
        10: { markers: marker },
      });
      replaceBeforeSecondLook(10, fake);

      const report = await endLeftovers(table, marker, clock);

      expect(running()).toEqual([10]);
      expect(pids(report.remaining)).toEqual(remaining);
    },
  );

  it.each(['survives', 'restarts'] as const)(
    'gives up at its deadline and names what still runs when a program %s',
    async (end) => {
      const { table, clock, running, elapsed } = computer({
        10: { markers: marker, end },
        11: { markers: marker },
      });

      const report = await endLeftovers(table, marker, clock);

      expect(elapsed()).toBe(cleanupMilliseconds);
      expect(running()).toHaveLength(1);
      expect(pids(report.remaining)).toEqual(running());
      expect(pids(report.ended)).toContain(11);
    },
  );
});

describe('naming programs that may belong to a test file', () => {
  it('names those beneath the test process that lost the marker, and says which still run', () => {
    const { table } = computer({
      10: { parentPid: 5, markers: marker },
      11: { parentPid: 10, markers: marker },
      12: { parentPid: 11, name: 'cleaned' },
      13: { parentPid: 12, name: 'beneath-cleaned' },
      14: { parentPid: 5, name: 'another-test' },
      15: { parentPid: 6, markers: marker },
      16: { parentPid: 15, name: 'elsewhere' },
    });

    const programs = programsWithoutMarker(table, marker, 5);

    expect(programs.map(({ name }) => name)).toEqual(['cleaned', 'beneath-cleaned']);
    expect(
      pids(stillRunning(computer({ 12: {}, 13: { startTime: '2' } }).table, programs)),
    ).toEqual([12]);
  });
});
