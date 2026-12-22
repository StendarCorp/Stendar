import { randomUUID } from 'node:crypto';
import { constants, readFileSync, rmSync } from 'node:fs';
import { parseJsonAnySpelling } from '../contracts/index.js';
import {
  DisclosureDiagnosticSchema,
  type DiagnosticReference,
  type DisclosureDiagnostic,
} from '../contracts/domain-envelopes.js';
import {
  DISCLOSURE_DIAGNOSTICS_RETAINED_ENTRIES,
  disclosureDiagnosticsLockPath,
  disclosureDiagnosticsPath,
} from './disclosure-diagnostics.js';
import { processRunning, recordProcess } from '../resources/process-signal.js';
import { createStateFileSync, replaceStateFileSync } from '../resources/state-file.js';

const RUNNING_HOLDER_WAIT_MILLISECONDS = 100;
const UNHELD_ATTEMPT_LIMIT = 100;
const LOCK_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

const hasCode = (cause: unknown, code: string): boolean =>
  cause instanceof Error && 'code' in cause && cause.code === code;

const contentsUnlessMissing = (
  filePath: string,
  flag: number = constants.O_RDONLY,
): string | undefined => {
  try {
    return readFileSync(filePath, { encoding: 'utf8', flag });
  } catch (cause) {
    if (hasCode(cause, 'ENOENT')) return undefined;
    throw cause;
  }
};

const lockContents = (lockPath: string): string | undefined =>
  contentsUnlessMissing(lockPath, LOCK_READ_FLAGS);

const recordedLines = (filePath: string): readonly string[] =>
  (contentsUnlessMissing(filePath) ?? '').split('\n').filter((line) => line.length > 0);

const lockHeld = (): Error =>
  Object.assign(new Error('Another process holds the local diagnostics lock.'), {
    code: 'DIAGNOSTICS_LOCK_HELD',
  });

const lockUnsettled = (): Error =>
  Object.assign(new Error('The local diagnostics lock kept changing while no process held it.'), {
    code: 'DIAGNOSTICS_LOCK_UNSETTLED',
  });

export const replaceOwnerOnlyFile = (targetPath: string, contents: string | Uint8Array): void => {
  const replaced = replaceStateFileSync({ path: targetPath, contents, mode: 0o600 });
  if (replaced.kind === 'not-replaced') throw replaced.cause;
};

const createdLock = (lockPath: string, contents: string): boolean => {
  const created = createStateFileSync({ path: lockPath, contents, mode: 0o600 });
  if (created.kind === 'not-created') throw created.cause;
  return created.kind !== 'exists';
};

const heldLocks = new Set<string>();

type LockHolder =
  | { readonly kind: 'holder'; readonly pid: number; readonly startTime: string | undefined }
  | { readonly kind: 'unreadable' };

const unreadableHolder: LockHolder = { kind: 'unreadable' };

const lockHolder = (contents: string): LockHolder => {
  let parsed: unknown;
  try {
    parsed = parseJsonAnySpelling(contents);
  } catch {
    return unreadableHolder;
  }
  if (typeof parsed !== 'object' || parsed === null) return unreadableHolder;
  const pid: unknown = Reflect.get(parsed, 'pid');
  const startTime: unknown = Reflect.get(parsed, 'startTime');
  if (startTime !== undefined && typeof startTime !== 'string') return unreadableHolder;
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
    ? { kind: 'holder', pid, startTime }
    : unreadableHolder;
};

const lockHolderIsRunning = (contents: string): boolean => {
  if (heldLocks.has(contents)) return true;
  const holder = lockHolder(contents);
  if (holder.kind === 'unreadable' || holder.pid === process.pid) return false;
  return typeof holder.startTime === 'string'
    ? processRunning({ pid: holder.pid, startTime: holder.startTime })
    : processRunning(holder.pid);
};

const acquiredLock = (lockPath: string): (() => void) => {
  const startTime = recordProcess(process.pid)?.startTime;
  const contents = `${JSON.stringify({ pid: process.pid, ...(startTime === undefined ? {} : { startTime }), token: randomUUID() })}\n`;
  let runningHolderDeadline: number | undefined;
  let unheldAttempts = 0;
  while (!createdLock(lockPath, contents)) {
    const holder = lockContents(lockPath);
    if (holder !== undefined && lockHolderIsRunning(holder)) {
      runningHolderDeadline ??= performance.now() + RUNNING_HOLDER_WAIT_MILLISECONDS;
      if (performance.now() >= runningHolderDeadline) throw lockHeld();
      Atomics.wait(lockWaitBuffer, 0, 0, 1);
      continue;
    }
    unheldAttempts += 1;
    if (unheldAttempts >= UNHELD_ATTEMPT_LIMIT) throw lockUnsettled();
    if (holder !== undefined) removeAbandonedLock(lockPath, holder);
  }
  heldLocks.add(contents);
  return () => {
    heldLocks.delete(contents);
    if (lockContents(lockPath) === contents) rmSync(lockPath, { force: true });
  };
};

const removeAbandonedLock = (lockPath: string, abandoned: string): void => {
  const release = acquiredLock(`${lockPath}.reclaim`);
  try {
    if (lockContents(lockPath) === abandoned) rmSync(lockPath, { force: true });
  } finally {
    release();
  }
};

export const withLocalDiagnosticsLock = (stateDirectory: string, action: () => void): void => {
  const release = acquiredLock(disclosureDiagnosticsLockPath(stateDirectory));
  try {
    action();
  } finally {
    release();
  }
};

export const appendDisclosureDiagnostic = (
  input: {
    readonly stateDirectory: string;
    readonly diagnostic: DisclosureDiagnostic;
  },
  dependencies?: { readonly afterEntriesRead?: () => void },
): void => {
  const filePath = disclosureDiagnosticsPath(input.stateDirectory);
  const line = JSON.stringify(DisclosureDiagnosticSchema.parse(input.diagnostic));
  withLocalDiagnosticsLock(input.stateDirectory, () => {
    const existing = recordedLines(filePath);
    dependencies?.afterEntriesRead?.();
    const retained = [...existing, line].slice(-DISCLOSURE_DIAGNOSTICS_RETAINED_ENTRIES);
    replaceOwnerOnlyFile(filePath, `${retained.join('\n')}\n`);
  });
};

const parsedLine = (
  line: string,
):
  | { readonly kind: 'entry'; readonly diagnostic: DisclosureDiagnostic }
  | { readonly kind: 'unreadable' } => {
  let value: unknown;
  try {
    value = parseJsonAnySpelling(line);
  } catch {
    return { kind: 'unreadable' };
  }
  const parsed = DisclosureDiagnosticSchema.safeParse(value);
  return parsed.success ? { kind: 'entry', diagnostic: parsed.data } : { kind: 'unreadable' };
};

export type DisclosureDiagnosticLookup =
  | { readonly kind: 'found'; readonly diagnostic: DisclosureDiagnostic }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' };

export const findDisclosureDiagnostic = (input: {
  readonly stateDirectory: string;
  readonly diagnosticReference: DiagnosticReference;
}): DisclosureDiagnosticLookup => {
  let unreadable = false;
  for (const line of recordedLines(disclosureDiagnosticsPath(input.stateDirectory)).toReversed()) {
    const entry = parsedLine(line);
    if (entry.kind === 'unreadable') unreadable = true;
    else if (entry.diagnostic.diagnosticReference === input.diagnosticReference) {
      return { kind: 'found', diagnostic: entry.diagnostic };
    }
  }
  return unreadable ? { kind: 'unreadable' } : { kind: 'absent' };
};

export const clearDisclosureDiagnostics = (stateDirectory: string): void => {
  try {
    withLocalDiagnosticsLock(stateDirectory, () => {
      rmSync(disclosureDiagnosticsPath(stateDirectory), { force: true });
    });
  } catch (cause) {
    if (hasCode(cause, 'ENOENT')) return;
    throw cause;
  }
};
