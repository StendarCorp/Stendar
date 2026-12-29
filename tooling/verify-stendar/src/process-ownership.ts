import {
  processRunning,
  processStat,
  readProcessEntry,
  readProcessFile,
  recordProcess,
  type ProcessFileRead,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';

import { delay } from './bounded-io.js';

export type ProcessIdentity = RecordedProcess;

export type { ProcessFileRead };

const contextSwitches = (status: string): string =>
  (status.match(/^(?:non)?voluntary_ctxt_switches:\s*\d+$/gmu) ?? []).join(' ');

export function waitingOrGone(
  owned: ProcessIdentity,
  read: ProcessFileRead = readProcessFile,
): boolean {
  const statusPath = `/proc/${owned.pid}/status`;
  const statusBefore = read(statusPath);
  if (statusBefore === undefined) return true;
  const switchesBefore = contextSwitches(statusBefore);
  const stat = processStat(owned.pid, read);
  if (stat === undefined || stat.startTime !== owned.startTime) return true;
  if (stat.state !== 'S') return false;
  const sleepingIn = read(`/proc/${owned.pid}/wchan`);
  if (sleepingIn === undefined) return true;
  const waitChannel = sleepingIn.trim();
  if (waitChannel === '0' || waitChannel.includes('futex') || waitChannel === 'hrtimer_nanosleep')
    return false;
  const statusAfter = read(statusPath);
  if (statusAfter === undefined) return true;
  return switchesBefore.length > 0 && contextSwitches(statusAfter) === switchesBefore;
}

export function processCommandLine(pid: number): readonly string[] | undefined {
  return readProcessEntry(pid, 'cmdline')?.toString('utf8').split('\0').filter(Boolean);
}

export async function waitForProcessGone(
  owned: ProcessIdentity,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted === true) break;
    if (!processRunning(owned)) return true;
    await delay(25, signal);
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
