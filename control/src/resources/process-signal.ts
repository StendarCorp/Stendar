import type { ChildProcess } from 'node:child_process';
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
  readonly group?: boolean;
  readonly graceMilliseconds?: number;
}

export type SignalOutcome = 'sent' | 'gone';

const exitedStates: ReadonlySet<string> = new Set(['Z', 'X', 'x']);
const digits = /^\d+$/u;
const absentCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ESRCH']);
const defaultGraceMilliseconds = 2_000;
const pollMilliseconds = 10;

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

const kernelPresence = (target: number): 'present' | 'exited' | 'unknown' => {
  try {
    process.kill(target, 0);
    return 'present';
  } catch (cause) {
    return errorCode(cause) === 'ESRCH' ? 'exited' : 'unknown';
  }
};

const exitedGroupMembers = (
  groupId: number,
  deadline: number,
): Map<number, string> | 'running' | 'unknown' | 'interrupted' => {
  const members = new Map<number, string>();
  const entries = readdirSync('/proc');
  if (performance.now() >= deadline) return 'unknown';
  const pids = entries
    .map(Number)
    .filter(validPid)
    .sort((a, b) => b - a);
  for (const pid of pids) {
    if (performance.now() >= deadline) return 'unknown';
    const member = processStat(pid);
    if (!member) return kernelPresence(pid) === 'exited' ? 'interrupted' : 'unknown';
    if (!Number.isSafeInteger(member.processGroup)) return 'unknown';
    if (member.processGroup !== groupId) continue;
    if (!exitedStates.has(member.state)) return 'running';
    members.set(member.pid, member.startTime);
  }
  return members.size ? members : 'unknown';
};

export const processGroupState = (groupId: number): 'running' | 'exited' | 'unknown' => {
  if (!validPid(groupId) || groupId === 1 || process.platform !== 'linux') return 'unknown';
  const deadline = performance.now() + defaultGraceMilliseconds;
  const presence = kernelPresence(-groupId);
  if (presence !== 'present') return presence;
  let previous: Map<number, string> | undefined;
  try {
    while (performance.now() < deadline) {
      const current = exitedGroupMembers(groupId, deadline);
      if (performance.now() >= deadline) break;
      if (current === 'running') return 'running';
      if (current === 'unknown') break;
      if (current === 'interrupted') {
        const remaining = kernelPresence(-groupId);
        if (remaining !== 'present') return remaining;
        previous = undefined;
        continue;
      }
      if (previous) {
        if (
          previous.size === current.size &&
          [...previous].every(([pid, start]) => current.get(pid) === start) &&
          performance.now() < deadline
        )
          return 'exited';
        break;
      }
      previous = current;
    }
  } catch {
    return 'unknown';
  }
  return kernelPresence(-groupId) === 'exited' ? 'exited' : 'unknown';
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

const groupMembers = (groupId: number): readonly ProcessStat[] => {
  if (!validPid(groupId)) return [];
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch (cause) {
    if (absentCodes.has(errorCode(cause))) return [];
    throw cause;
  }
  return entries
    .filter((entry) => digits.test(entry))
    .map((entry) => processStat(Number(entry)))
    .filter((stat): stat is ProcessStat => live(stat) && stat.processGroup === groupId);
};

const groupIsOurs = (groupId: number, leaderStartTime: string | undefined): boolean => {
  const leader = processStat(groupId);
  if (leader === undefined) requireProcfs(groupId);
  if (leader !== undefined && leader.startTime !== leaderStartTime) return false;
  if (leader !== undefined && leader.processGroup !== groupId)
    throw new Error(`process ${String(groupId)} leads no process group`);
  return groupMembers(groupId).length > 0;
};

export const signalProcessGroup = (
  leader: RecordedProcess,
  signal: NodeJS.Signals,
): SignalOutcome =>
  groupIsOurs(leader.pid, leader.startTime) ? send(-leader.pid, signal) : 'gone';

const settled = (done: () => boolean, milliseconds: number): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const deadline = performance.now() + milliseconds;
    const poll = (): void => {
      try {
        if (done()) resolve(true);
        else if (performance.now() >= deadline) resolve(false);
        else setTimeout(poll, pollMilliseconds);
      } catch (cause) {
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    };
    poll();
  });

const stopping = async (
  done: () => boolean,
  signal: (signal: NodeJS.Signals) => void,
  options: StopOptions,
): Promise<boolean> => {
  if (done()) return true;
  const grace = options.graceMilliseconds ?? defaultGraceMilliseconds;
  signal(options.signal ?? 'SIGTERM');
  if (await settled(done, grace)) return true;
  signal('SIGKILL');
  return settled(done, grace);
};

export const stopProcess = (
  target: RecordedProcess,
  options: StopOptions = {},
): Promise<boolean> => {
  const group = options.group === true;
  const done = (): boolean =>
    group ? !groupIsOurs(target.pid, target.startTime) : !processRunning(target);
  return stopping(
    done,
    (signal) => {
      if (group) signalProcessGroup(target, signal);
      else signalProcess(target, signal);
    },
    options,
  );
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

const childGroup = (child: ChildProcess, pid: number): (() => boolean) => {
  requireProcfs(pid);
  const leader = childRunning(child) ? processStat(pid) : undefined;
  if (leader !== undefined && leader.processGroup !== pid)
    throw new Error(`child ${String(pid)} leads no process group; spawn it with detached: true`);
  return () => groupIsOurs(pid, leader?.startTime);
};

export const stopChild = async (
  child: ChildProcess,
  options: StopOptions = {},
): Promise<ChildExit> => {
  const exited = childExit(child);
  const { pid } = child;
  const groupIsLive =
    options.group === true && pid !== undefined ? childGroup(child, pid) : undefined;
  const stopped = await stopping(
    () => !childRunning(child) && groupIsLive?.() !== true,
    (signal) => {
      if (groupIsLive === undefined) {
        if (childRunning(child)) child.kill(signal);
      } else if (pid !== undefined && groupIsLive()) send(-pid, signal);
    },
    options,
  );
  if (!stopped) throw new Error(`child ${String(pid)} still runs after SIGKILL`);
  return exited;
};
