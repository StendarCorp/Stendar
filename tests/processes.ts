import { spawn } from 'node:child_process';
import {
  recordProcess,
  stopChild,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';

export const exitedProcess = async (): Promise<RecordedProcess> => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000_000)'], {
    stdio: 'ignore',
  });
  const recorded = child.pid === undefined ? undefined : recordProcess(child.pid);
  await stopChild(child, { signal: 'SIGKILL' });
  if (recorded === undefined) throw new Error('the holder process did not start');
  return recorded;
};
