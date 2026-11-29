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
  if (child.pid === undefined) throw new Error('the test process did not start');
  const recorded = recordProcess(child.pid);
  if (recorded === undefined) {
    child.kill('SIGKILL');
    throw new Error('the test process could not be recorded from /proc');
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
