import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';
import {
  replaceOwnerOnlyFile,
  withLocalDiagnosticsLock,
} from '@stendar/control/lifecycle/assembly';

const fileErrorCode = (cause: unknown): string | undefined =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined;

export const daemonLogPath = (stateDirectory: string): string =>
  join(stateDirectory, 'daemon-stderr.log');

export const daemonLogOpenFlags =
  constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

export const openDaemonLog = (stateDirectory: string): void => {
  closeSync(openSync(daemonLogPath(stateDirectory), daemonLogOpenFlags, 0o600));
};

export const previousDaemonLogPath = (stateDirectory: string): string =>
  join(stateDirectory, 'daemon-stderr.previous.log');

export const daemonLogByteLimit = 1_048_576;

export const callRecordPath = (stateDirectory: string): string =>
  join(stateDirectory, 'calls.jsonl');

export const previousCallRecordPath = (stateDirectory: string): string =>
  join(stateDirectory, 'calls.previous.jsonl');

export const clearCallRecord = (stateDirectory: string): void => {
  rmSync(callRecordPath(stateDirectory), { force: true });
  rmSync(previousCallRecordPath(stateDirectory), { force: true });
};

export const daemonLogLockRetryMilliseconds = 5_000;

const isSameFile = (left: Stats, right: Stats): boolean =>
  left.dev === right.dev && left.ino === right.ino;

const descriptorIsDaemonLog = (stateDirectory: string, descriptor: number): boolean => {
  try {
    const log = lstatSync(daemonLogPath(stateDirectory));
    return log.isFile() && isSameFile(log, fstatSync(descriptor));
  } catch {
    return false;
  }
};

const openDaemonLogIfSameFile = (
  stateDirectory: string,
  descriptorFile: Stats,
): number | undefined => {
  let reader: number;
  try {
    reader = openSync(
      daemonLogPath(stateDirectory),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (cause) {
    const code = fileErrorCode(cause);
    if (code === 'ENOENT' || code === 'ELOOP') return undefined;
    throw cause;
  }
  if (isSameFile(fstatSync(reader), descriptorFile)) return reader;
  closeSync(reader);
  return undefined;
};

const newestWholeLines = (reader: number): Uint8Array => {
  const size = fstatSync(reader).size;
  const overLimit = size > daemonLogByteLimit;
  const start = overLimit ? size - daemonLogByteLimit - 1 : 0;
  const tail = Buffer.alloc(size - start);
  let filled = 0;
  while (filled < tail.length) {
    const read = readSync(reader, tail, filled, tail.length - filled, start + filled);
    if (read === 0) break;
    filled += read;
  }
  const kept = tail.subarray(0, filled);
  if (!overLimit) return kept;
  const firstLineEnd = kept.indexOf(0x0a);
  return firstLineEnd === -1 ? new Uint8Array() : kept.subarray(firstLineEnd + 1);
};

export type DaemonLogText =
  | { readonly kind: 'read'; readonly text: string }
  | { readonly kind: 'unreadable'; readonly code: string };

export const readDaemonLogText = (file: string): DaemonLogText => {
  let reader: number;
  try {
    reader = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (cause) {
    const code = fileErrorCode(cause) ?? 'unknown error';
    return code === 'ENOENT' ? { kind: 'read', text: '' } : { kind: 'unreadable', code };
  }
  try {
    return fstatSync(reader).isFile()
      ? { kind: 'read', text: new TextDecoder().decode(newestWholeLines(reader)) }
      : { kind: 'unreadable', code: 'not a regular file' };
  } catch (cause) {
    return { kind: 'unreadable', code: fileErrorCode(cause) ?? 'unknown error' };
  } finally {
    closeSync(reader);
  }
};

interface DaemonLogDescriptor {
  readonly stateDirectory: string;
  readonly descriptor: number;
}

const wouldPassLimit = (descriptorFile: Stats, incomingBytes: number): boolean =>
  descriptorFile.size + incomingBytes > daemonLogByteLimit;

const emptiedBecauseUnlinked = (log: DaemonLogDescriptor, descriptorFile: Stats): boolean => {
  if (descriptorFile.nlink !== 0) return false;
  ftruncateSync(log.descriptor, 0);
  return true;
};

const rotateDaemonLog = (log: DaemonLogDescriptor, incomingBytes: number): void => {
  withLocalDiagnosticsLock(log.stateDirectory, () => {
    const descriptorFile = fstatSync(log.descriptor);
    if (!wouldPassLimit(descriptorFile, incomingBytes)) return;
    const reader = openDaemonLogIfSameFile(log.stateDirectory, descriptorFile);
    if (reader === undefined) {
      emptiedBecauseUnlinked(log, descriptorFile);
      return;
    }
    try {
      const newest = newestWholeLines(reader);
      if (newest.length > 0)
        replaceOwnerOnlyFile(previousDaemonLogPath(log.stateDirectory), newest);
    } finally {
      closeSync(reader);
      ftruncateSync(log.descriptor, 0);
    }
  });
};

export const createDaemonLogBound = (input: {
  readonly stateDirectory: string;
  readonly descriptor: number;
  readonly now?: () => number;
}): ((incomingBytes: number) => void) => {
  if (!descriptorIsDaemonLog(input.stateDirectory, input.descriptor)) return () => undefined;
  const now = input.now ?? (() => performance.now());
  let lockRetryAt = Number.NEGATIVE_INFINITY;
  return (incomingBytes) => {
    try {
      const descriptorFile = fstatSync(input.descriptor);
      if (!wouldPassLimit(descriptorFile, incomingBytes)) return;
      if (emptiedBecauseUnlinked(input, descriptorFile)) return;
      if (now() < lockRetryAt) return;
      rotateDaemonLog(input, incomingBytes);
    } catch (cause) {
      if (fileErrorCode(cause) === 'DIAGNOSTICS_LOCK_HELD') {
        lockRetryAt = now() + daemonLogLockRetryMilliseconds;
      }
    }
  };
};

const emptyDaemonLog = (stateDirectory: string): void => {
  let current: number | undefined;
  try {
    current = openSync(daemonLogPath(stateDirectory), constants.O_WRONLY | constants.O_NOFOLLOW);
  } catch (cause) {
    if (fileErrorCode(cause) !== 'ENOENT') throw cause;
  }
  if (current !== undefined) {
    try {
      ftruncateSync(current, 0);
    } finally {
      closeSync(current);
    }
  }
  rmSync(previousDaemonLogPath(stateDirectory), { force: true });
};

export const clearDaemonLog = (stateDirectory: string): void => {
  try {
    withLocalDiagnosticsLock(stateDirectory, () => {
      emptyDaemonLog(stateDirectory);
    });
  } catch (cause) {
    if (fileErrorCode(cause) === 'ENOENT') return;
    throw cause;
  }
};
