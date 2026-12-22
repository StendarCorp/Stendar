import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  processStat,
  readProcessEntry,
  signalProcess,
  type ProcessStat,
  type RecordedProcess,
} from '../../control/src/resources/process-signal.ts';
import { testProcessesOf } from '../test-clock-option.ts';

export interface ProcessTable {
  readonly pids: () => readonly number[];
  readonly stat: (pid: number) => ProcessStat | undefined;
  readonly entry: (pid: number, name: 'cmdline' | 'environ') => readonly string[];
  readonly end: (target: RecordedProcess) => void;
}

export interface Program extends RecordedProcess {
  readonly name: string;
}

export interface LeftoverReport {
  readonly ended: readonly Program[];
  readonly remaining: readonly Program[];
}

const digits = /^\d+$/u;
const exitedStates: ReadonlySet<string> = new Set(['Z', 'X', 'x']);
const unreadable: ReadonlySet<unknown> = new Set(['EACCES', 'EPERM']);

const unlessRefused = <Result>(run: () => Result, refused: Result): Result => {
  try {
    return run();
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && unreadable.has(cause.code)) return refused;
    throw cause;
  }
};

export const linuxProcesses = (): ProcessTable | undefined =>
  existsSync('/proc/self/environ')
    ? {
        pids: () =>
          readdirSync('/proc')
            .filter((entry) => digits.test(entry))
            .map(Number),
        stat: (pid) => processStat(pid),
        entry: (pid, name) =>
          unlessRefused(() => readProcessEntry(pid, name)?.toString('utf8').split('\0') ?? [], []),
        end: (target) => {
          unlessRefused(() => signalProcess(target, 'SIGKILL'), 'gone');
        },
      }
    : undefined;

const carries = (table: ProcessTable, marker: string, pid: number): boolean =>
  testProcessesOf(table.entry(pid, 'environ')).includes(marker);

const liveProcesses = (table: ProcessTable): readonly ProcessStat[] =>
  table
    .pids()
    .map((pid) => table.stat(pid))
    .filter((stat): stat is ProcessStat => stat !== undefined && !exitedStates.has(stat.state));

const named = (table: ProcessTable, { pid, startTime }: RecordedProcess): Program => {
  const [program = '', ...given] = table.entry(pid, 'cmdline');
  const script = given.find((argument) => /^[^-].*\.[cm]?[jt]s$/u.test(argument));
  return {
    pid,
    startTime,
    name: [path.basename(program), ...(script === undefined ? [] : [path.basename(script)])].join(
      ' ',
    ),
  };
};

export const programsWithoutMarker = (
  table: ProcessTable,
  marker: string,
  mainPid: number,
): readonly Program[] => {
  const live = liveProcesses(table);
  const beneath = (parents: ReadonlySet<number>): readonly ProcessStat[] => {
    const children = live.filter(({ parentPid }) => parents.has(parentPid));
    return children.length === 0
      ? []
      : [...children, ...beneath(new Set(children.map(({ pid }) => pid)))];
  };
  const testProcesses = live.filter(
    ({ pid, parentPid }) => parentPid === mainPid && carries(table, marker, pid),
  );
  return beneath(new Set(testProcesses.map(({ pid }) => pid)))
    .filter(({ pid }) => !carries(table, marker, pid))
    .map((stat) => named(table, stat));
};

export const stillRunning = (
  table: ProcessTable,
  programs: readonly Program[],
): readonly Program[] => {
  const live = new Set(
    liveProcesses(table).map(({ pid, startTime }) => `${String(pid)} ${startTime}`),
  );
  return programs.filter(({ pid, startTime }) => live.has(`${String(pid)} ${startTime}`));
};

export const endLeftovers = async (
  table: ProcessTable,
  marker: string,
  clock: {
    readonly cleanupMilliseconds: number;
    readonly now: () => number;
    readonly pause: () => Promise<void>;
  },
): Promise<LeftoverReport> => {
  const deadline = clock.now() + clock.cleanupMilliseconds;
  const found = new Map<string, Program>();
  const marked = (): readonly RecordedProcess[] =>
    liveProcesses(table).filter(({ pid }) => carries(table, marker, pid));
  let left = marked();
  while (left.length > 0 && clock.now() < deadline) {
    for (const target of left) {
      const key = `${String(target.pid)} ${target.startTime}`;
      if (!found.has(key)) found.set(key, named(table, target));
      if (carries(table, marker, target.pid)) table.end(target);
    }
    await clock.pause();
    left = marked();
  }
  for (const target of left) {
    found.set(`${String(target.pid)} ${target.startTime}`, named(table, target));
  }
  const programs = [...found.values()];
  const remaining = stillRunning(table, programs);
  return { ended: programs.filter((program) => !remaining.includes(program)), remaining };
};
