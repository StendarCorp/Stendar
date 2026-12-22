import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

export interface ProcessStat {
  readonly pid: number;
  readonly state: string;
  readonly parentPid: number;
  readonly processGroup: number;
  readonly startTime: string;
}

export interface RecordedProcess {
  readonly pid: number;
  readonly startTime: string;
}

export interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface StopOptions {
  readonly signal?: NodeJS.Signals;
  readonly graceMilliseconds?: number;
}

export interface GroupMark {
  readonly STENDAR_PROCESS_GROUP: string;
}

export interface ProcessStopOptions extends StopOptions {
  readonly group?: GroupMark;
}

export interface ChildGroup<Child extends ChildProcess = ChildProcess> {
  readonly child: Child;
  readonly mark: GroupMark;
  readonly startTime: string | undefined;
}

export type SignalOutcome = 'sent' | 'gone';

const exitedStates: ReadonlySet<string> = new Set(['Z', 'X', 'x']);
const digits = /^\d+$/u;
const absentCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ESRCH']);
const defaultGraceMilliseconds = 2_000;
const pollMilliseconds = 10;
const censusPasses = 5;

const errorCode = (cause: unknown): unknown =>
  cause instanceof Error && 'code' in cause ? cause.code : undefined;

const validPid = (pid: number): boolean => Number.isSafeInteger(pid) && pid > 0;

export type ProcessFileRead = (path: string) => string | undefined;

const readPresent = (path: string): Buffer | undefined => {
  try {
    return readFileSync(path);
  } catch (cause) {
    if (absentCodes.has(errorCode(cause))) return undefined;
    throw cause;
  }
};

export const readProcessEntry = (pid: number, entry: string): Buffer | undefined =>
  readPresent(`/proc/${String(pid)}/${entry}`);

export const readProcessFile: ProcessFileRead = (path) => readPresent(path)?.toString('utf8');

export const processStat = (
  pid: number,
  read: ProcessFileRead = readProcessFile,
): ProcessStat | undefined => {
  if (!validPid(pid)) return undefined;
  const stat = read(`/proc/${String(pid)}/stat`);
  if (stat === undefined) return undefined;
  const end = stat.lastIndexOf(')');
  if (end < 0) return undefined;
  const fields = stat
    .slice(end + 2)
    .trim()
    .split(/\s+/u);
  const [state, parentPid, processGroup] = fields;
  const startTime = fields[19];
  if (state === undefined || state.length === 0) return undefined;
  if (startTime === undefined || !digits.test(startTime)) return undefined;
  return {
    pid,
    state,
    parentPid: Number(parentPid),
    processGroup: Number(processGroup),
    startTime,
  };
};

const procfsPresent = (): boolean => processStat(process.pid) !== undefined;

const requireProcfs = (pid: number): void => {
  if (!procfsPresent())
    throw new Error(
      `process ${String(pid)} cannot be checked: Stendar reads process state from /proc, which this platform lacks`,
    );
};

const live = (stat: ProcessStat | undefined): stat is ProcessStat =>
  stat !== undefined && !exitedStates.has(stat.state);

const send = (target: number, signal: NodeJS.Signals): SignalOutcome => {
  try {
    process.kill(target, signal);
    return 'sent';
  } catch (cause) {
    if (errorCode(cause) === 'ESRCH') return 'gone';
    throw cause;
  }
};

export const processMayRun = (pid: number): boolean => {
  if (!validPid(pid)) return false;
  try {
    process.kill(pid, 0);
  } catch (cause) {
    if (errorCode(cause) === 'ESRCH') return false;
    if (errorCode(cause) !== 'EPERM') throw cause;
  }
  const stat = processStat(pid);
  return stat === undefined || !exitedStates.has(stat.state);
};

export const recordProcess = (pid: number): RecordedProcess | undefined => {
  const stat = processStat(pid);
  return live(stat) ? { pid, startTime: stat.startTime } : undefined;
};

export const processRunning = (target: number | RecordedProcess): boolean => {
  if (typeof target === 'number') {
    if (!validPid(target)) return false;
    const stat = processStat(target);
    if (stat === undefined) requireProcfs(target);
    return live(stat);
  }
  const stat = processStat(target.pid);
  if (stat === undefined) requireProcfs(target.pid);
  return live(stat) && stat.startTime === target.startTime;
};

export const signalProcess = (target: RecordedProcess, signal: NodeJS.Signals): SignalOutcome =>
  processRunning(target) ? send(target.pid, signal) : 'gone';

const newestPids = (): readonly number[] => {
  try {
    return readdirSync('/proc')
      .filter((entry) => digits.test(entry))
      .map(Number)
      .toSorted((left, right) => right - left);
  } catch (cause) {
    if (absentCodes.has(errorCode(cause))) return [];
    throw cause;
  }
};

const inGroup =
  (groupId: number) =>
  (pid: number): boolean => {
    const stat = processStat(pid);
    return live(stat) && stat.processGroup === groupId;
  };

const readMark = (pid: number, mark: GroupMark): 'carried' | 'missing' | 'unreadable' => {
  try {
    const environment = readProcessEntry(pid, 'environ')?.toString('utf8').split('\0');
    return environment?.includes(`STENDAR_PROCESS_GROUP=${mark.STENDAR_PROCESS_GROUP}`) === true
      ? 'carried'
      : 'missing';
  } catch (cause) {
    if (errorCode(cause) === 'EACCES') return 'unreadable';
    throw cause;
  }
};

const groupExists = (groupId: number): boolean => {
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (cause) {
    if (errorCode(cause) === 'ESRCH') return false;
    if (errorCode(cause) === 'EPERM') return true;
    throw cause;
  }
};

const processesCreated = (): string | undefined =>
  /^processes ([1-9]\d*)$/mu.exec(readProcessFile('/proc/stat') ?? '')?.[1];

type Census = 'marked' | 'unmarked' | 'empty' | 'changing';

const groupCensus = (groupId: number, mark: GroupMark | undefined): Census => {
  const isMember = inGroup(groupId);
  for (let pass = 0; pass < censusPasses; pass += 1) {
    const createdBefore = processesCreated();
    let seen = false;
    for (const pid of newestPids()) {
      if (!isMember(pid)) continue;
      if (mark !== undefined && readMark(pid, mark) === 'carried') return 'marked';
      seen = true;
    }
    if (seen) return 'unmarked';
    if (!groupExists(groupId)) return 'empty';
    if (createdBefore !== undefined && createdBefore === processesCreated()) return 'empty';
  }
  return 'changing';
};

type Ownership = 'ours' | 'gone' | 'unproven';

const groupOwnership = (
  groupId: number,
  leaderStartTime: string | undefined,
  mark?: GroupMark,
): Ownership => {
  if (!validPid(groupId)) return 'gone';
  const census = groupCensus(groupId, mark);
  const leader = processStat(groupId);
  if (leader === undefined) requireProcfs(groupId);
  if (leader !== undefined && leader.startTime !== leaderStartTime) return 'gone';
  if (leader !== undefined && leader.processGroup !== groupId)
    throw new Error(`process ${String(groupId)} leads no process group`);
  if (census === 'empty') return 'gone';
  if (census === 'changing') return 'unproven';
  return leader !== undefined || census === 'marked' ? 'ours' : 'unproven';
};

const unprovenGroup = (groupId: number): Error => {
  const pids = newestPids().filter(inGroup(groupId)).toReversed().map(String);
  return new Error(
    pids.length === 0
      ? `process group ${String(groupId)} still exists, but its processes changed while Stendar listed them, so it left them running`
      : `process group ${String(groupId)} has lost its leader, and Stendar cannot show that it started the processes still in it (${pids.join(', ')}), so it left them running`,
  );
};

export const signalProcessGroup = (
  leader: RecordedProcess,
  signal: NodeJS.Signals,
): SignalOutcome => {
  const ownership = groupOwnership(leader.pid, leader.startTime);
  if (ownership === 'unproven') throw unprovenGroup(leader.pid);
  return ownership === 'ours' ? send(-leader.pid, signal) : 'gone';
};

const ownershipOnce = (
  ownership: () => Ownership,
  accepted: (current: Ownership) => boolean,
  milliseconds: number,
): Promise<Ownership> =>
  new Promise((resolve, reject) => {
    const deadline = performance.now() + milliseconds;
    const poll = (): void => {
      try {
        const current = ownership();
        if (accepted(current) || performance.now() >= deadline) resolve(current);
        else setTimeout(poll, pollMilliseconds);
      } catch (cause) {
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    };
    poll();
  });

interface StopTarget {
  readonly ownership: () => Ownership;
  readonly send: (signal: NodeJS.Signals) => unknown;
}

const stopping = async (
  { ownership, send: deliver }: StopTarget,
  options: StopOptions,
): Promise<Exclude<Ownership, 'ours'> | 'survived'> => {
  const grace = options.graceMilliseconds ?? defaultGraceMilliseconds;
  for (const signal of [options.signal ?? 'SIGTERM', 'SIGKILL'] as const) {
    const current = await ownershipOnce(ownership, (seen) => seen !== 'unproven', grace);
    if (current !== 'ours') return current;
    deliver(signal);
    if ((await ownershipOnce(ownership, (seen) => seen === 'gone', grace)) === 'gone')
      return 'gone';
  }
  return 'survived';
};

export const stopProcess = async (
  target: RecordedProcess,
  options: ProcessStopOptions = {},
): Promise<boolean> => {
  const { pid, startTime } = target;
  const { group } = options;
  const outcome = await stopping(
    group === undefined
      ? {
          ownership: () => (processRunning(target) ? 'ours' : 'gone'),
          send: (signal) => send(pid, signal),
        }
      : {
          ownership: () => groupOwnership(pid, startTime, group),
          send: (signal) => send(-pid, signal),
        },
    options,
  );
  if (outcome === 'unproven') throw unprovenGroup(pid);
  return outcome === 'gone';
};

export const childRunning = (child: ChildProcess): boolean =>
  child.exitCode === null && child.signalCode === null;

export const childExit = (child: ChildProcess): Promise<ChildExit> =>
  childRunning(child)
    ? new Promise((resolve) => {
        const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
          child.off('exit', settle);
          child.off('close', settle);
          resolve({ code, signal });
        };
        child.once('exit', settle);
        child.once('close', settle);
      })
    : Promise.resolve({ code: child.exitCode, signal: child.signalCode });

export const startChildGroup = <Child extends ChildProcess>(
  start: (mark: GroupMark) => Child,
): ChildGroup<Child> => {
  const mark = { STENDAR_PROCESS_GROUP: randomUUID() };
  const child = start(mark);
  const stat = child.pid === undefined ? undefined : processStat(child.pid);
  if (stat !== undefined && stat.processGroup !== child.pid)
    throw new Error(
      `child ${String(child.pid)} leads no process group; spawn it with detached: true`,
    );
  return { child, mark, startTime: stat?.startTime };
};

const stopUntilExit = async (
  child: ChildProcess,
  target: StopTarget,
  options: StopOptions,
): Promise<ChildExit> => {
  const exited = childExit(child);
  const outcome = await stopping(target, options);
  if (outcome === 'unproven') throw unprovenGroup(child.pid ?? 0);
  if (outcome === 'survived')
    throw new Error(`child ${String(child.pid)} still runs after SIGKILL`);
  return exited;
};

export const stopChild = (child: ChildProcess, options: StopOptions = {}): Promise<ChildExit> =>
  stopUntilExit(
    child,
    {
      ownership: () => (childRunning(child) ? 'ours' : 'gone'),
      send: (signal) => child.kill(signal),
    },
    options,
  );

export const stopChildGroup = (
  { child, mark, startTime }: ChildGroup,
  options: StopOptions = {},
): Promise<ChildExit> => {
  const { pid } = child;
  if (pid === undefined) return stopChild(child, options);
  return stopUntilExit(
    child,
    {
      ownership: () => groupOwnership(pid, startTime, mark),
      send: (signal) => send(-pid, signal),
    },
    options,
  );
};
