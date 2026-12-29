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
import { basename, join } from 'node:path';

import {
  nodeStateFileSystem,
  replaceStateFileSync,
  writeAllSync,
} from '@stendar/control/resources/state-file';

const denied = 'The verifier could not write evidence';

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
    const file = current(path);
    using output = openOutput(path, file, mode === 'append');
    if (file && mode === 'replace') ftruncateSync(output.fd, 0);
    writeAllSync(output.fd, contents);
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

function destination(path: string, original: Stats | undefined) {
  let expected = original;
  const replace = (contents: string) => {
    try {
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
          },
        },
      );
      using output = staged;
      if (result.kind !== 'replaced' || !output) return false;
      checkIdentity(expected, checkFile(fstatSync(output.fd)));
      checkIdentity(expected, current(path));
      return true;
    } catch {
      return false;
    }
  };
  const correct = (contents: string): 'confirmed' | 'unconfirmed' => {
    if (expected && expected !== original && overwrite(path, expected, contents) === 'confirmed')
      return 'confirmed';
    if (replace(contents)) return 'confirmed';
    if (expected && overwrite(path, expected, contents) === 'confirmed') return 'confirmed';
    try {
      if (expected && expected !== original) {
        checkIdentity(expected, current(path));
        if (readFileSync(path, 'utf8') === contents) return 'unconfirmed';
        unlinkSync(path);
        expected = undefined;
      }
    } catch {
      return 'unconfirmed';
    }
    return 'unconfirmed';
  };
  const redact = (contents: string) =>
    replace(contents) ||
    (expected !== undefined && overwrite(path, expected, contents) === 'confirmed');
  return { replace, correct, redact };
}

export function redactEvidenceFile(path: string, file: Stats, contents: string): boolean {
  const saved = destination(path, checkFile(file));
  return saved.redact(contents);
}

export function publishReport(root: string, name: string, contents: string) {
  const path = join(root, name);
  try {
    if (basename(name) !== name) throw new Error(denied);
    const saved = destination(path, current(path));
    return { published: saved.replace(contents), correct: saved.correct };
  } catch {
    return { published: false, correct: () => 'unconfirmed' as const };
  }
}
