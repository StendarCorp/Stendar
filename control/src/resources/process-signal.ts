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
  readonly graceMilliseconds?: number;
}

export interface ProcessStopOptions extends StopOptions {
  readonly group?: boolean;
}

export interface ChildGroup {
  readonly child: ChildProcess;
  readonly running: () => boolean;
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

const sameProcess = (first: RecordedProcess, second: RecordedProcess): boolean =>
  first.pid === second.pid && first.startTime === second.startTime;

interface WatchedGroup {
  readonly running: () => boolean;
  readonly leaderReaped: () => void;
}

const watchGroup = (leader: RecordedProcess): WatchedGroup => {
  let recorded: readonly RecordedProcess[] = [];
  const running = (): boolean => {
    const stat = processStat(leader.pid);
    if (stat === undefined) requireProcfs(leader.pid);
    if (stat !== undefined && stat.startTime !== leader.startTime) return false;
    if (stat !== undefined && stat.processGroup !== leader.pid)
      throw new Error(`process ${String(leader.pid)} leads no process group`);
    const members = groupMembers(leader.pid);
    const continues =
      stat !== undefined ||
      members.some((member) => recorded.some((known) => sameProcess(known, member)));
    if (members.length > 0 && !continues)
      throw new Error(
        `process group ${String(leader.pid)} lost its leader and every process recorded in it, so Stendar cannot tell whose processes it holds now and left them running`,
      );
    recorded = members;
    return members.length > 0;
  };
  return {
    running,
    leaderReaped: () => {
      try {
        recorded = groupMembers(leader.pid);
      } catch {
        return;
      }
    },
  };
};

export const signalProcessGroup = (
  leader: RecordedProcess,
  signal: NodeJS.Signals,
): SignalOutcome => (watchGroup(leader).running() ? send(-leader.pid, signal) : 'gone');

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
  options: ProcessStopOptions = {},
): Promise<boolean> => {
  const group = options.group === true ? watchGroup(target) : undefined;
  const running = group?.running ?? ((): boolean => processRunning(target));
  return stopping(
    () => !running(),
    (signal) => {
      if (running()) send(group === undefined ? target.pid : -target.pid, signal);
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

export const childGroup = (child: ChildProcess): ChildGroup => {
  const { pid } = child;
  if (pid === undefined) return { child, running: () => false };
  if (!childRunning(child))
    throw new Error(`child ${String(pid)} already exited; record its group when it starts`);
  const stat = processStat(pid);
  if (stat !== undefined && stat.processGroup !== pid)
    throw new Error(`child ${String(pid)} leads no process group; spawn it with detached: true`);
  const group = watchGroup({ pid, startTime: stat?.startTime ?? '' });
  child.once('exit', group.leaderReaped);
  return { child, running: group.running };
};

const stopUntilExit = async (
  child: ChildProcess,
  running: () => boolean,
  signal: (signal: NodeJS.Signals) => void,
  options: StopOptions,
): Promise<ChildExit> => {
  const exited = childExit(child);
  if (!(await stopping(() => !running(), signal, options)))
    throw new Error(`child ${String(child.pid)} still runs after SIGKILL`);
  return exited;
};

export const stopChild = (child: ChildProcess, options: StopOptions = {}): Promise<ChildExit> =>
  stopUntilExit(
    child,
    () => childRunning(child),
    (signal) => {
      if (childRunning(child)) child.kill(signal);
    },
    options,
  );

export const stopChildGroup = (
  { child, running }: ChildGroup,
  options: StopOptions = {},
): Promise<ChildExit> =>
  stopUntilExit(
    child,
    () => childRunning(child) || running(),
    (signal) => {
      if (child.pid !== undefined && running()) send(-child.pid, signal);
    },
    options,
  );
