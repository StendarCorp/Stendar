import { readdirSync } from 'node:fs';
import path from 'node:path';
import { readProcessFile } from '@stendar/control/resources/process-signal';
import { errnoCodeOf } from './errno.js';

export type AccountProcesses =
  | { readonly kind: 'listed'; readonly pids: readonly number[] }
  | { readonly kind: 'hidden'; readonly detail: string };

const firstProcess = '1';
const processDirectory = /^[1-9][0-9]*$/u;
const exitedState = /^State:\s+[ZXx]/mu;
const userIds = /^Uid:\s+([0-9\s]+)$/mu;

const belongsTo = (status: string, uid: number): boolean =>
  !exitedState.test(status) &&
  (userIds.exec(status)?.[1] ?? '').trim().split(/\s+/u).includes(String(uid));

const hidingMount = /[\s,]hidepid=(?!0\b|off\b)/u;
const effectiveCapabilities = /^CapEff:\s+([0-9a-f]+)$/mu;
const inspectAnyProcess = 1n << 19n;

const listsEveryProcess = (processTable: string, entries: readonly string[]): boolean => {
  if (!entries.includes(firstProcess)) return false;
  const own = path.join(processTable, 'self');
  const mounts = readProcessFile(path.join(own, 'mountinfo'))?.split('\n');
  if (mounts === undefined) return false;
  const hides = mounts.some(
    (mount) => mount.includes(` ${processTable} `) && hidingMount.test(mount),
  );
  if (!hides) return true;
  const held = effectiveCapabilities.exec(readProcessFile(path.join(own, 'status')) ?? '')?.[1];
  return held !== undefined && (BigInt(`0x${held}`) & inspectAnyProcess) !== 0n;
};

export const accountProcesses = (uid: number, processTable = '/proc'): AccountProcesses => {
  try {
    const entries = readdirSync(processTable).filter((entry) => processDirectory.test(entry));
    if (!listsEveryProcess(processTable, entries)) {
      return { kind: 'hidden', detail: `${processTable} does not list every process` };
    }
    const pids = entries.filter((entry) => {
      const status = readProcessFile(path.join(processTable, entry, 'status'));
      return status !== undefined && belongsTo(status, uid);
    });
    return { kind: 'listed', pids: pids.map(Number) };
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === undefined) throw cause;
    return { kind: 'hidden', detail: `${processTable} could not be read (${code})` };
  }
};
