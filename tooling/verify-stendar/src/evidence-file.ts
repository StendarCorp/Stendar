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
  unlinkSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  nodeStateFileSystem,
  replaceStateFileSync,
  writeAllSync,
} from '@stendar/control/resources/state-file';

const denied = 'The verifier could not write evidence';

const interrupted = new AsyncLocalStorage<Map<string, () => boolean>>();

export function withEvidenceRecovery<T>(run: () => T): T {
  return interrupted.run(new Map(), run);
}

export function recoverInterruptedEvidence(onFailure: (name: string) => void): void {
  const writes = interrupted.getStore();
  if (!writes) return;
  for (const [path, recover] of writes) {
    if (recover()) writes.delete(path);
    else onFailure(basename(path));
  }
}

export function recoveryPending(path: string): boolean {
  return interrupted.getStore()?.has(path) === true;
}

function checkFile(file: Stats): Stats {
  if (!file.isFile() || file.nlink !== 1 || (process.geteuid && file.uid !== process.geteuid()))
    throw new Error(denied);
  return file;
}

function current(path: string): Stats | undefined {
  const file = lstatSync(path, { throwIfNoEntry: false });
  return file && checkFile(file);
}

function checkIdentity(expected: Stats | undefined, file: Stats | undefined): void {
  if (expected?.dev !== file?.dev || expected?.ino !== file?.ino) throw new Error(denied);
}

function openOutput(path: string, expected: Stats | undefined, append: boolean) {
  const flags =
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK |
    (append ? constants.O_WRONLY | constants.O_APPEND : constants.O_WRONLY) |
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
        closeSync(fd);
      },
    };
  } catch (cause) {
    closeSync(fd);
    throw cause;
  }
}

export function openEvidenceLog(path: string) {
  try {
    if (recoveryPending(path)) throw new Error(denied);
    return openOutput(path, current(path), true);
  } catch (cause) {
    throw new Error(denied, { cause });
  }
}

export function writeEvidenceFile(
  path: string,
  contents: string | Uint8Array,
  mode: 'append' | 'replace' = 'replace',
): void {
  try {
    if (recoveryPending(path)) throw new Error(denied);
    const file = current(path);
    using output = openOutput(path, file, mode === 'append');
    if (file && mode === 'replace') ftruncateSync(output.fd, 0);
    try {
      writeAllSync(output.fd, contents);
    } catch (cause) {
      const length = mode === 'append' ? output.file.size : 0;
      try {
        checkIdentity(output.file, checkFile(fstatSync(output.fd)));
        checkIdentity(output.file, current(path));
        ftruncateSync(output.fd, length);
        fsyncSync(output.fd);
      } catch {
        const saved = destination(path, output.file);
        const recover = () =>
          saved.replace('[redacted]') || saved.correct('[redacted]') === 'confirmed';
        if (!recover()) interrupted.getStore()?.set(path, recover);
      }
      throw cause;
    }
  } catch (cause) {
    throw new Error(denied, { cause });
  }
}

function overwrite(path: string, file: Stats, contents: string): 'confirmed' | 'unconfirmed' {
  try {
    using output = openOutput(path, file, false);
    ftruncateSync(output.fd, 0);
    writeAllSync(output.fd, contents);
    fsyncSync(output.fd);
    checkIdentity(file, current(path));
    return readFileSync(path, 'utf8') === contents ? 'confirmed' : 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}

function compareContents(path: string, contents: string): 'matching' | 'different' | 'unreadable' {
  try {
    return readFileSync(path, 'utf8') === contents ? 'matching' : 'different';
  } catch {
    return 'unreadable';
  }
}

function destination(path: string, original?: Stats) {
  let expected = original;
  let inspected = original !== undefined;
  let directoryPending = false;
  const replace = (contents: string): boolean => {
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
            staged = openOutput(from, next, false);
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

  const rewrite = (contents: string): boolean => {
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

  const correct = (contents: string, owned = true): 'confirmed' | 'unconfirmed' => {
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
  contents: string,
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
