import { AsyncLocalStorage } from 'node:async_hooks';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  nodeStateFileSystem,
  replaceStateFileSync,
  writeAllSync,
} from '@stendar/control/resources/state-file';

import { reportedFailure } from './failure-detail.js';

const denied = 'The verifier could not write evidence';

interface PendingWrite {
  readonly recover: () => 'confirmed' | 'unconfirmed';
  readonly release: () => boolean;
}

const interrupted = new AsyncLocalStorage<{
  pending: Map<string, PendingWrite>;
  finished: boolean;
}>();

export async function withEvidenceRecovery<T>(run: () => Promise<T>): Promise<T> {
  const scope = { pending: new Map<string, PendingWrite>(), finished: false };
  try {
    return await interrupted.run(scope, run);
  } finally {
    scope.finished = true;
    for (const write of scope.pending.values()) write.release();
    scope.pending.clear();
  }
}

export function recoverInterruptedEvidence(onFailure: (name: string) => void): void {
  const scope = interrupted.getStore();
  if (!scope) return;
  scope.finished = true;
  for (const [path, write] of scope.pending) {
    const recovered = write.recover() === 'confirmed';
    if (recovered) scope.pending.delete(path);
    if (!write.release() || !recovered) onFailure(basename(path));
  }
}

export function recoveryPending(path: string): boolean {
  return interrupted.getStore()?.pending.has(path) === true;
}

function checkWritable(path: string) {
  if (interrupted.getStore()?.finished === true || recoveryPending(path))
    throw reportedFailure(denied);
}

function checkFile(file: Stats): Stats {
  if (!file.isFile() || file.nlink !== 1 || (process.geteuid && file.uid !== process.geteuid()))
    throw reportedFailure(denied);
  return file;
}

function current(path: string): Stats | undefined {
  const file = lstatSync(path, { throwIfNoEntry: false });
  return file && checkFile(file);
}

function checkIdentity(expected: Stats | undefined, file: Stats | undefined): void {
  if (expected?.dev !== file?.dev || expected?.ino !== file?.ino) throw reportedFailure(denied);
}

type EvidenceMode = 'replace' | 'append' | 'shared-append';

function openOutput(
  path: string,
  expected: Stats | undefined,
  mode: EvidenceMode,
  onCloseFailure?: (cause: unknown) => void,
) {
  const flags =
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK |
    (mode === 'append' ? constants.O_RDWR : constants.O_WRONLY) |
    (mode === 'replace' ? 0 : constants.O_APPEND) |
    (expected ? 0 : constants.O_CREAT | constants.O_EXCL);
  const fd = openSync(path, flags, 0o600);
  try {
    const file = checkFile(fstatSync(fd));
    if (expected) checkIdentity(expected, file);
    checkIdentity(file, current(path));
    return {
      fd,
      file,
      [Symbol.dispose]() {
        try {
          closeSync(fd);
        } catch (cause) {
          if (!onCloseFailure) throw cause;
          onCloseFailure(cause);
        }
      },
    };
  } catch (cause) {
    closeSync(fd);
    throw cause;
  }
}

export function openEvidenceLog(path: string, onCloseFailure?: (cause: unknown) => void) {
  try {
    checkWritable(path);
    return openOutput(path, current(path), 'shared-append', onCloseFailure);
  } catch (cause) {
    throw reportedFailure(denied, { cause });
  }
}

function pendingWrite(
  path: string,
  output: ReturnType<typeof openOutput>,
  mode: EvidenceMode,
  contents: string | Uint8Array,
  written: number,
): PendingWrite {
  const { fd, file } = output;
  const length = mode === 'replace' ? 0 : file.size;
  const attempted = mode === 'append' ? Buffer.from(contents) : undefined;
  let released = false;
  const release = (): boolean => {
    if (released) return false;
    released = true;
    attempted?.fill(0);
    try {
      output[Symbol.dispose]();
      return true;
    } catch {
      return false;
    }
  };
  try {
    const snapshot = fstatSync(fd, { bigint: true });
    const unchanged = () => {
      const now = fstatSync(fd, { bigint: true });
      return (
        now.size === snapshot.size &&
        now.ctimeNs === snapshot.ctimeNs &&
        now.mtimeNs === snapshot.mtimeNs
      );
    };
    const recover = (): 'confirmed' | 'unconfirmed' => {
      try {
        if (mode === 'shared-append') return 'unconfirmed';
        checkIdentity(file, checkFile(fstatSync(fd)));
        checkIdentity(file, current(path));
        if (attempted) {
          if (snapshot.size !== BigInt(length) + BigInt(written)) return 'unconfirmed';
          const tail = Buffer.alloc(written);
          try {
            if (
              readSync(fd, tail, 0, written, length) !== written ||
              !tail.equals(attempted.subarray(0, written))
            )
              return 'unconfirmed';
          } finally {
            tail.fill(0);
          }
        }
        if (!unchanged()) return 'unconfirmed';
        try {
          ftruncateSync(fd, length);
        } catch {
          if (mode !== 'replace') return 'unconfirmed';
          return redactEvidenceFile(path, file, '[redacted]', true) ? 'confirmed' : 'unconfirmed';
        }
        fsyncSync(fd);
        return 'confirmed';
      } catch {
        return 'unconfirmed';
      }
    };
    return { release, recover };
  } catch {
    return { release, recover: () => 'unconfirmed' };
  }
}

export function writeEvidenceFile(
  path: string,
  contents: string | Uint8Array,
  mode: EvidenceMode = 'replace',
): void {
  try {
    checkWritable(path);
    const file = current(path);
    const output = openOutput(path, file, mode);
    let retained = false;
    let written = 0;
    try {
      if (file && mode === 'replace') ftruncateSync(output.fd, 0);
      try {
        writeAllSync(output.fd, contents, {
          ...nodeStateFileSystem,
          writeSync(fd, bytes, offset, length) {
            const count = nodeStateFileSystem.writeSync(fd, bytes, offset, length);
            written += count;
            return count;
          },
        });
      } catch (cause) {
        const pending = pendingWrite(path, output, mode, contents, written);
        const scope = interrupted.getStore();
        retained = true;
        if (pending.recover() === 'unconfirmed' && scope) scope.pending.set(path, pending);
        else pending.release();
        throw cause;
      }
    } finally {
      if (!retained) output[Symbol.dispose]();
    }
  } catch (cause) {
    throw reportedFailure(denied, { cause });
  }
}

function overwrite(
  path: string,
  file: Stats,
  contents: string | Uint8Array,
): 'confirmed' | 'unconfirmed' {
  try {
    using output = openOutput(path, file, 'replace');
    ftruncateSync(output.fd, 0);
    writeAllSync(output.fd, contents);
    fsyncSync(output.fd);
    checkIdentity(file, current(path));
    return compareContents(path, contents) === 'matching' ? 'confirmed' : 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}

function compareContents(
  path: string,
  contents: string | Uint8Array,
): 'matching' | 'different' | 'unreadable' {
  try {
    const expected = typeof contents === 'string' ? Buffer.from(contents) : contents;
    return readFileSync(path).equals(expected) ? 'matching' : 'different';
  } catch {
    return 'unreadable';
  }
}

function destination(path: string, original?: Stats) {
  let expected = original;
  let inspected = original !== undefined;
  let directoryPending = false;
  const replace = (contents: string | Uint8Array): boolean => {
    try {
      if (!inspected) {
        expected = current(path);
        inspected = true;
      }
      checkIdentity(expected, current(path));
      let staged: ReturnType<typeof openOutput> | undefined;
      const result = replaceStateFileSync(
        { path, contents, mode: 0o600 },
        {
          ...nodeStateFileSystem,
          renameSync(from, to) {
            const next = checkFile(lstatSync(from));
            staged = openOutput(from, next, 'replace');
            checkIdentity(expected, current(to));
            nodeStateFileSystem.renameSync(from, to);
            expected = next;
            directoryPending = true;
          },
        },
      );
      using output = staged;
      if (result.kind !== 'replaced' || !output) return false;
      directoryPending = false;
      checkIdentity(expected, checkFile(fstatSync(output.fd)));
      checkIdentity(expected, current(path));
      return true;
    } catch {
      return false;
    }
  };

  const rewrite = (contents: string | Uint8Array): boolean => {
    if (!expected || overwrite(path, expected, contents) !== 'confirmed') return false;
    if (!directoryPending) return true;
    try {
      const dir = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
      directoryPending = false;
      return true;
    } catch {
      return false;
    }
  };

  const correct = (contents: string | Uint8Array, owned = true): 'confirmed' | 'unconfirmed' => {
    if (rewrite(contents) || replace(contents) || rewrite(contents)) return 'confirmed';
    try {
      if (owned && expected) {
        checkIdentity(expected, current(path));
        if (compareContents(path, contents) === 'matching') return 'unconfirmed';
        checkIdentity(expected, current(path));
        unlinkSync(path);
        expected = undefined;
      }
    } catch {
      return 'unconfirmed';
    }
    return 'unconfirmed';
  };
  return { replace, correct };
}

export function redactEvidenceFile(
  path: string,
  file: Stats,
  contents: string | Uint8Array,
  owned: boolean,
): boolean {
  const saved = destination(path, checkFile(file));
  return saved.replace(contents) || saved.correct(contents, owned) === 'confirmed';
}

export function publishReport(root: string, name: string, contents: string) {
  if (basename(name) !== name || name === '.' || name === '..' || recoveryPending(join(root, name)))
    return { published: false, correct: () => 'unconfirmed' as const };
  const saved = destination(join(root, name));
  return { published: saved.replace(contents), correct: saved.correct };
}
