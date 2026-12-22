import { readdirSync } from 'node:fs';
import path from 'node:path';
import {
  processStat,
  readProcessEntry,
  signalProcess,
  type ProcessStat,
  type RecordedProcess,
} from '../../control/src/resources/process-signal.ts';
import { testProcessVariable } from '../test-clock-option.ts';

const digits = /^\d+$/u;
const goneStates: ReadonlySet<string> = new Set(['Z', 'X', 'x']);
const stoppedStates: ReadonlySet<string> = new Set(['T', 't']);
const stopChecks = 200;
const stopCheckMilliseconds = 5;
const idle = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

const liveProcesses = (): readonly ProcessStat[] =>
  readdirSync('/proc')
    .filter((entry) => digits.test(entry))
    .map((entry) => processStat(Number(entry)))
    .filter((stat): stat is ProcessStat => stat !== undefined && !goneStates.has(stat.state));

const liveStat = (target: RecordedProcess): ProcessStat | undefined => {
  const stat = processStat(target.pid);
  return stat !== undefined && stat.startTime === target.startTime && !goneStates.has(stat.state)
    ? stat
    : undefined;
};

const freeze = (target: RecordedProcess): boolean => {
  if (signalProcess(target, 'SIGSTOP') === 'gone') return false;
  for (let check = 0; check < stopChecks; check += 1) {
    const stat = liveStat(target);
    if (stat === undefined) return false;
    if (stoppedStates.has(stat.state)) return true;
    Atomics.wait(idle, 0, 0, stopCheckMilliseconds);
  }
  return false;
};

const childrenOf = (parent: RecordedProcess): readonly ProcessStat[] =>
  liveProcesses().filter(({ parentPid }) => parentPid === parent.pid);

const endFrozenTree = (root: RecordedProcess): number => {
  const children = childrenOf(root);
  for (const child of children) freeze(child);
  const ended = children.reduce((count, child) => count + endFrozenTree(child), 0);
  return signalProcess(root, 'SIGKILL') === 'sent' ? ended + 1 : ended;
};

const programName = ({ pid }: RecordedProcess): string => {
  const [program = '', ...given] =
    readProcessEntry(pid, 'cmdline')?.toString('utf8').split('\0') ?? [];
  const script = given.find((argument) => /^[^-].*\.[cm]?[jt]s$/u.test(argument));
  return [path.basename(program), ...(script === undefined ? [] : [script])].join(' ');
};

export const isWaiting = (target: RecordedProcess): boolean => liveStat(target)?.state === 'S';

export const isChildOfThisProcess = (target: RecordedProcess): boolean =>
  liveStat(target)?.parentPid === process.pid;

export const endNewestChild = (parent: RecordedProcess): string | undefined => {
  if (!freeze(parent)) return undefined;
  try {
    const [newest] = childrenOf(parent).toSorted(
      (left, right) => Number(right.startTime) - Number(left.startTime) || right.pid - left.pid,
    );
    if (newest === undefined) return undefined;
    const name = programName(newest);
    if (!freeze(newest)) return undefined;
    endFrozenTree(newest);
    return name;
  } finally {
    signalProcess(parent, 'SIGCONT');
  }
};

const belongsTo =
  (owner: RecordedProcess) =>
  ({ pid }: RecordedProcess): boolean => {
    try {
      return (
        readProcessEntry(pid, 'environ')
          ?.toString('utf8')
          .split('\0')
          .includes(`${testProcessVariable}=${String(owner.pid)}-${owner.startTime}`) === true
      );
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'EACCES') return false;
      throw cause;
    }
  };

export const endWithEverythingItStarted = (target: RecordedProcess): number => {
  let ended = freeze(target)
    ? endFrozenTree(target)
    : Number(signalProcess(target, 'SIGKILL') === 'sent');
  const belongs = belongsTo(target);
  for (
    let left = liveProcesses().filter(belongs);
    left.length > 0;
    left = liveProcesses().filter(belongs)
  ) {
    const frozen = left.filter((stray) => freeze(stray) && belongs(stray));
    if (frozen.length === 0) break;
    ended += frozen.reduce((count, stray) => count + endFrozenTree(stray), 0);
  }
  return ended - 1;
};
