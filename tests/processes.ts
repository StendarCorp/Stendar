import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  recordProcess,
  stopChild,
  type RecordedProcess,
} from '../control/src/resources/process-signal.js';

export interface RunningProcess {
  readonly child: ChildProcess;
  readonly recorded: RecordedProcess;
}

export const runningProcess = (): RunningProcess => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000_000)'], {
    stdio: 'ignore',
  });
  const recorded = child.pid === undefined ? undefined : recordProcess(child.pid);
  if (recorded === undefined) {
    child.kill('SIGKILL');
    throw new Error('the holder process could not be recorded from /proc');
  }
  return { child, recorded };
};

export const exitedProcess = async (): Promise<RecordedProcess> => {
  const { child, recorded } = runningProcess();
  await stopChild(child, { signal: 'SIGKILL' });
  return recorded;
};

export const neverAssignedPid = (): number =>
  Number(readFileSync('/proc/sys/kernel/pid_max', 'utf8')) + 1;
