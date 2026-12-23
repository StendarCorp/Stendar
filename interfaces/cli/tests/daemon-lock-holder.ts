import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { onTestFinished } from 'vitest';

export interface LockHolder {
  readonly pid: number;
  readonly runs: () => boolean;
  readonly end: () => Promise<void>;
}

const holderProgram = `
const { DatabaseSync } = require('node:sqlite');
const database = new DatabaseSync(process.argv[1]);
database.exec('BEGIN EXCLUSIVE');
process.stdout.write('held');
setInterval(() => undefined, 1000);
`;

export const holdDaemonLock = async (stateDirectory: string): Promise<LockHolder> => {
  const holder = spawn(
    process.execPath,
    ['-e', holderProgram, path.join(stateDirectory, 'occupancy.sqlite')],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const runs = (): boolean => holder.exitCode === null && holder.signalCode === null;
  const end = async (): Promise<void> => {
    if (!runs()) return;
    const exited = once(holder, 'exit');
    holder.kill('SIGKILL');
    await exited;
  };
  onTestFinished(end);
  await once(holder.stdout, 'data');
  const { pid } = holder;
  if (pid === undefined) throw new Error('the lock holder has no process ID');
  return { pid, runs, end };
};
