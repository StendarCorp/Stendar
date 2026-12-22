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

type GroupSignalOutcome = SignalOutcome | 'unknown';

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

const processIds = (): readonly number[] => {
  try {
    return readdirSync('/proc')
      .filter((entry) => digits.test(entry))
      .map(Number);
  } catch (cause) {
    if (absentCodes.has(errorCode(cause))) return [];
    throw cause;
  }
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

interface GroupLeader {
  readonly pid: number;
  readonly startTime: string | undefined;
  readonly mark?: GroupMark | undefined;
}

type Survey = 'marked' | 'exited' | 'unclear';

const surveyGroup = ({ pid: groupId, mark }: GroupLeader): Survey => {
  const createdBefore = processesCreated();
  let exited = false;
  let running = false;
  for (const pid of processIds()) {
    const stat = processStat(pid);
    if (stat?.processGroup !== groupId) continue;
    if (!live(stat)) exited = true;
    else if (mark !== undefined && readMark(pid, mark) === 'carried') return 'marked';
    else running = true;
  }
  const missedNone = createdBefore !== undefined && createdBefore === processesCreated();
  return exited && !running && missedNone ? 'exited' : 'unclear';
};

type Ownership = 'ours' | 'gone' | 'unknown';

const groupOwnership = (group: GroupLeader): Ownership => {
  const { pid, startTime } = group;
  if (!validPid(pid)) return 'gone';
  const leader = processStat(pid);
  if (leader === undefined) requireProcfs(pid);
  else if (startTime === undefined) return 'unknown';
  else if (leader.startTime !== startTime) return 'gone';
  else if (leader.processGroup !== pid)
    throw new Error(`process ${String(pid)} leads no process group`);
  if (live(leader)) return 'ours';
  if (!groupExists(pid)) return 'gone';
  const survey = surveyGroup(group);
  if (survey === 'exited') return 'gone';
  return leader !== undefined || survey === 'marked' ? 'ours' : 'unknown';
};

const signalOwnedGroup = (leader: GroupLeader, signal: NodeJS.Signals): GroupSignalOutcome => {
  const ownership = groupOwnership(leader);
  return ownership === 'ours' ? send(-leader.pid, signal) : ownership;
};

const unknownGroup = (groupId: number): Error => {
  const running = processIds()
    .map((pid) => processStat(pid))
    .filter((stat) => live(stat) && stat.processGroup === groupId)
    .map((stat) => String(stat?.pid));
  return new Error(
    `Stendar couldn't tell whether it started the processes left in process group ${String(groupId)}, so it left them running (process IDs: ${running.length === 0 ? 'none visible' : running.join(', ')})`,
  );
};

export const signalProcessGroup = (
  leader: RecordedProcess,
  signal: NodeJS.Signals,
): SignalOutcome => {
  const outcome = signalOwnedGroup(leader, signal);
  if (outcome === 'unknown') throw unknownGroup(leader.pid);
  return outcome;
};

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

interface StopTarget {
  readonly signal: (signal: NodeJS.Signals) => GroupSignalOutcome;
  readonly stopped: () => boolean;
}

const stopping = async (
  target: StopTarget,
  options: StopOptions,
): Promise<'stopped' | 'survived' | 'unknown'> => {
  const grace = options.graceMilliseconds ?? defaultGraceMilliseconds;
  for (const signal of [options.signal ?? 'SIGTERM', 'SIGKILL'] as const) {
    if (target.stopped()) return 'stopped';
    if (!(await settled(() => target.signal(signal) !== 'unknown', grace))) return 'unknown';
    if (await settled(target.stopped, grace)) return 'stopped';
  }
  return 'survived';
};

export const stopProcess = async (
  target: RecordedProcess,
  options: ProcessStopOptions = {},
): Promise<boolean> => {
  const leader = { ...target, mark: options.group };
  const outcome = await stopping(
    options.group === undefined
      ? {
          signal: (signal) => signalProcess(target, signal),
          stopped: () => !processRunning(target),
        }
      : {
          signal: (signal) => signalOwnedGroup(leader, signal),
          stopped: () => groupOwnership(leader) === 'gone',
        },
    options,
  );
  if (outcome === 'unknown') throw unknownGroup(target.pid);
  return outcome === 'stopped';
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
  const outcome = await stopping(
    { ...target, stopped: () => !childRunning(child) && target.stopped() },
    options,
  );
  if (outcome === 'unknown') throw unknownGroup(child.pid ?? 0);
  if (outcome === 'survived')
    throw new Error(`child ${String(child.pid)} still runs after SIGKILL`);
  return childExit(child);
};

export const stopChild = (child: ChildProcess, options: StopOptions = {}): Promise<ChildExit> =>
  stopUntilExit(
    child,
    {
      signal: (signal) => (childRunning(child) && child.kill(signal) ? 'sent' : 'gone'),
      stopped: () => true,
    },
    options,
  );

export const stopChildGroup = (
  { child, mark, startTime }: ChildGroup,
  options: StopOptions = {},
): Promise<ChildExit> => {
  const { pid } = child;
  if (pid === undefined) return stopChild(child, options);
  const leader = { pid, startTime, mark };
  return stopUntilExit(
    child,
    {
      signal: (signal) => signalOwnedGroup(leader, signal),
      stopped: () => groupOwnership(leader) === 'gone',
    },
    options,
  );
};
