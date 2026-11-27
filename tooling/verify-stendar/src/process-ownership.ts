import { readFileSync } from 'node:fs';

import {
  processRunning,
  processStat,
  recordProcess,
  type ProcessFileRead,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';

export type ProcessIdentity = RecordedProcess;

export type { ProcessFileRead };

const readProcessFile: ProcessFileRead = (path) => readFileSync(path, 'utf8');

const contextSwitches = (status: string): string =>
  (status.match(/^(?:non)?voluntary_ctxt_switches:\s*\d+$/gmu) ?? []).join(' ');

export function waitingOrGone(
  owned: ProcessIdentity,
  read: ProcessFileRead = readProcessFile,
): boolean {
  const statusPath = `/proc/${owned.pid}/status`;
  let switchesBefore: string;
  try {
    switchesBefore = contextSwitches(read(statusPath));
  } catch {
    return true;
  }
  const stat = processStat(owned.pid, read);
  if (stat === undefined || stat.startTime !== owned.startTime) return true;
  if (stat.state !== 'S') return false;
  try {
    const sleepingIn = read(`/proc/${owned.pid}/wchan`);
    if (sleepingIn === '0' || sleepingIn.includes('futex')) return false;
    return switchesBefore.length > 0 && contextSwitches(read(statusPath)) === switchesBefore;
  } catch {
    return true;
  }
}

export function processCommandLine(pid: number): readonly string[] | undefined {
  try {
    return readFileSync(`/proc/${pid}/cmdline`).toString('utf8').split('\0').filter(Boolean);
  } catch {
    return undefined;
  }
}

export async function waitForProcessGone(
  owned: ProcessIdentity,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processRunning(owned)) return true;
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  return !processRunning(owned);
}

export interface OwnedDaemonProof extends ProcessIdentity {
  readonly entry: string;
  readonly startupNonce: string;
  readonly baseUrl: string;
}

export function ownershipMatches(
  proof: OwnedDaemonProof,
  healthNonce: string | undefined,
  readStartTime: (pid: number) => string | undefined = (pid) => recordProcess(pid)?.startTime,
): boolean {
  if (!processRunning(proof.pid)) return false;
  if (readStartTime(proof.pid) !== proof.startTime) return false;
  const command = processCommandLine(proof.pid);
  if (command?.includes(proof.entry) !== true) return false;
  return healthNonce === proof.startupNonce;
}
