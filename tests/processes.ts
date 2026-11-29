import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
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

export const runningProcess = async (): Promise<RunningProcess> => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000_000)'], {
    stdio: 'ignore',
  });
  await once(child, 'spawn');
  if (child.pid === undefined) throw new Error('the test process started without a pid');
  const recorded = recordProcess(child.pid);
  if (recorded === undefined) {
    child.kill('SIGKILL');
    throw new Error('the test process could not be recorded from /proc');
  }
  return { child, recorded };
};

export const exitedProcess = async (): Promise<RecordedProcess> => {
  const { child, recorded } = await runningProcess();
  await stopChild(child, { signal: 'SIGKILL' });
  return recorded;
};

export const neverAssignedPid = (): number =>
  Number(readFileSync('/proc/sys/kernel/pid_max', 'utf8')) + 1;
