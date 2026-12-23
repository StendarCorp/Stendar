import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { daemonLockFile } from '@stendar/control/lifecycle';
import { createStateFileSync } from '@stendar/control/resources/state-file';

const sqliteBusy = 5;
const sqliteReadOnly = 8;
const primaryCodeMask = 0xff;
const takeWaitMilliseconds = 100;
const openAttempts = 5;
const absentCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR']);

export const daemonLockPath = (stateDirectory: string): string =>
  join(stateDirectory, daemonLockFile);

export type DaemonLockObservation =
  | { readonly kind: 'held'; readonly path: string }
  | { readonly kind: 'free' }
  | { readonly kind: 'unreadable'; readonly path: string; readonly detail: string };

export type DaemonLockAttempt =
  | { readonly kind: 'taken'; readonly lock: HeldDaemonLock }
  | Exclude<DaemonLockObservation, { readonly kind: 'free' }>;

const sqliteCode = (cause: unknown): number | undefined =>
  cause instanceof Error && 'errcode' in cause && typeof cause.errcode === 'number'
    ? cause.errcode & primaryCodeMask
    : undefined;

const detailOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : 'unknown error';

const refusedBy = (
  path: string,
  cause: unknown,
): Exclude<DaemonLockObservation, { readonly kind: 'free' }> =>
  sqliteCode(cause) === sqliteBusy
    ? { kind: 'held', path }
    : { kind: 'unreadable', path, detail: detailOf(cause) };

type ReadFileFacts = (path: string, options: { readonly bigint: true }) => BigIntStats;

const presentFile = (
  path: string,
  readFacts: ReadFileFacts = statSync,
): BigIntStats | undefined => {
  try {
    return readFacts(path, { bigint: true });
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && absentCodes.has(cause.code)) return undefined;
    throw cause;
  }
};

const sameFile = (left: BigIntStats | undefined, right: BigIntStats | undefined): boolean =>
  left?.dev === right?.dev && left?.ino === right?.ino;

type LastCheck =
  | { readonly kind: 'same' | 'replaced' }
  | { readonly kind: 'unknown'; readonly detail: string };

const lastCheckOf = (
  path: string,
  opened: BigIntStats | undefined,
  readFacts: ReadFileFacts | undefined,
): LastCheck => {
  try {
    return { kind: sameFile(opened, presentFile(path, readFacts)) ? 'same' : 'replaced' };
  } catch (cause) {
    return { kind: 'unknown', detail: detailOf(cause) };
  }
};

interface OpenedAtPath<Found> {
  readonly file: BigIntStats | undefined;
  readonly found: Found;
}

const onUnreplacedFile = <Found>(input: {
  readonly path: string;
  readonly open: () => OpenedAtPath<Found>;
  readonly discard?: (found: Found) => void;
  readonly readFacts?: ReadFileFacts;
}): Found | Extract<DaemonLockObservation, { readonly kind: 'unreadable' }> => {
  const { path, open, discard, readFacts } = input;
  for (let attempt = 0; attempt < openAttempts; attempt += 1) {
    const { file, found } = open();
    const last = lastCheckOf(path, file, readFacts);
    if (last.kind === 'same') return found;
    discard?.(found);
    if (last.kind === 'unknown') return { kind: 'unreadable', path, detail: last.detail };
  }
  return { kind: 'unreadable', path, detail: 'it was replaced each time Stendar opened it' };
};

const readLock = (path: string): OpenedAtPath<DaemonLockObservation> => {
  let file: BigIntStats | undefined;
  let database: DatabaseSync | undefined;
  try {
    file = presentFile(path);
    if (file === undefined) return { file, found: { kind: 'free' } };
    database = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    database.exec('SELECT count(*) FROM sqlite_schema');
    return { file, found: { kind: 'free' } };
  } catch (cause) {
    return {
      file,
      found: sqliteCode(cause) === sqliteReadOnly ? { kind: 'free' } : refusedBy(path, cause),
    };
  } finally {
    database?.close();
  }
};

export const observeDaemonLock = (stateDirectory: string): DaemonLockObservation => {
  const path = daemonLockPath(stateDirectory);
  return onUnreplacedFile({ path, open: () => readLock(path) });
};

const existingFile = (path: string): URL => {
  const location = pathToFileURL(path);
  location.searchParams.set('mode', 'rw');
  return location;
};

const lockUncommitted = `PRAGMA journal_mode = MEMORY;
BEGIN EXCLUSIVE;
PRAGMA user_version = 1;`;

export class HeldDaemonLock {
  #path: string;
  readonly #database: DatabaseSync | undefined;
  readonly #created: BigIntStats | undefined;
  #released = false;

  private constructor(
    path: string,
    database: DatabaseSync | undefined,
    created: BigIntStats | undefined,
  ) {
    this.#path = path;
    this.#database = database;
    this.#created = created;
  }

  static #open(stateDirectory: string): OpenedAtPath<DaemonLockAttempt> {
    const path = daemonLockPath(stateDirectory);
    let file: BigIntStats | undefined;
    let database: DatabaseSync | undefined;
    try {
      file = presentFile(path);
      let created = false;
      if (presentFile(stateDirectory) !== undefined) {
        if (file === undefined) {
          const creation = createStateFileSync({ path, contents: '', mode: 0o600 });
          if (creation.kind === 'not-created') throw creation.cause;
          created = creation.kind !== 'exists';
          file = presentFile(path);
        }
        database = new DatabaseSync(existingFile(path), { timeout: takeWaitMilliseconds });
        database.exec(lockUncommitted);
      }
      const lock = new HeldDaemonLock(path, database, created ? file : undefined);
      return { file, found: { kind: 'taken', lock } };
    } catch (cause) {
      database?.close();
      return { file, found: refusedBy(path, cause) };
    }
  }

  static take(stateDirectory: string): DaemonLockAttempt {
    return onUnreplacedFile<DaemonLockAttempt>({
      path: daemonLockPath(stateDirectory),
      open: () => HeldDaemonLock.#open(stateDirectory),
      discard: (attempt) => {
        if (attempt.kind === 'taken') attempt.lock.release();
      },
    });
  }

  requireHeld(): void {
    if (this.#released) throw new TypeError(`the daemon lock ${this.#path} was released`);
  }

  moveDirectory(move: { readonly from: string; readonly to: string }): void {
    this.requireHeld();
    if (this.#path !== daemonLockPath(move.from)) {
      throw new TypeError(`the daemon lock ${this.#path} does not cover ${move.from}`);
    }
    renameSync(move.from, move.to);
    this.#path = daemonLockPath(move.to);
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    try {
      const created = this.#created;
      if (created !== undefined && sameFile(created, presentFile(this.#path))) {
        rmSync(this.#path, { force: true });
      }
    } finally {
      this.#database?.close();
    }
  }
}

const deviceOf = (device: bigint): string => {
  const major = (device >> 8n) & 0xfffn;
  const minor = (device & 0xffn) | ((device >> 12n) & 0xfff00n);
  return [major, minor].map((part) => part.toString(16).padStart(2, '0')).join(':');
};

const lockLine = /^\d+: \S+ +\S+ +WRITE +(-?\d+) ([0-9a-f]+:[0-9a-f]+):(\d+) /u;

const kernelFiles = '/proc';

interface LockHolders {
  readonly processes: readonly number[];
  readonly held: boolean;
}

const lockListPieceBytes = [4096, 3584, 3072, 2560, 2048, 1536, 1024, 512] as const;

const readInPieces = (path: string, pieceBytes: number): string => {
  const file = openSync(path, 'r');
  try {
    const piece = Buffer.alloc(pieceBytes);
    let text = '';
    for (;;) {
      const read = readSync(file, piece, 0, pieceBytes, null);
      if (read === 0) return text;
      text += piece.toString('latin1', 0, read);
    }
  } finally {
    closeSync(file);
  }
};

const readLockList = (kernel: string): string =>
  lockListPieceBytes.map((bytes) => readInPieces(join(kernel, 'locks'), bytes)).join('\n');

const holdersOn = (list: string, device: string, inode: bigint): LockHolders => {
  const holders = list.split('\n').flatMap((line) => {
    const [, pid, lockedDevice, lockedInode] = lockLine.exec(line) ?? [];
    return lockedDevice === device && lockedInode === String(inode) ? [Number(pid)] : [];
  });
  return {
    processes: [...new Set(holders)].filter((pid) => pid > 0),
    held: holders.length > 0,
  };
};

const mountPointEscape = /\\([0-7]{3})/gu;

const mountedDevice = (path: string, kernel: string): string => {
  const file = join(realpathSync(dirname(path)), basename(path));
  const mounts = readFileSync(join(kernel, 'self', 'mountinfo'), 'utf8')
    .split('\n')
    .flatMap((line) => {
      const [, , device, , escaped] = line.split(' ');
      if (device === undefined || escaped === undefined) return [];
      const at = escaped.replace(mountPointEscape, (_escape, digits: string) =>
        String.fromCharCode(Number.parseInt(digits, 8)),
      );
      return file === at || file.startsWith(at === '/' ? at : `${at}/`) ? [{ device, at }] : [];
    });
  const mount = mounts.reduce<(typeof mounts)[number] | undefined>(
    (deepest, next) => (next.at.length >= (deepest?.at.length ?? 0) ? next : deepest),
    undefined,
  );
  if (mount === undefined) throw new Error(`no mount in ${kernel}/self/mountinfo holds it`);
  return mount.device
    .split(':')
    .map((part) => Number(part).toString(16).padStart(2, '0'))
    .join(':');
};

export type DaemonLockHolders =
  | { readonly kind: 'listed'; readonly processes: readonly number[] }
  | { readonly kind: 'unlisted' };

const holdersOf = (
  path: string,
  kernel: string,
  numberedAs: 'file' | 'mount',
): DaemonLockHolders => {
  try {
    const file = presentFile(path);
    if (file === undefined) return { kind: 'unlisted' };
    const list = readLockList(kernel);
    const own = holdersOn(list, deviceOf(file.dev), file.ino);
    const { processes } =
      own.held || numberedAs === 'file'
        ? own
        : holdersOn(list, mountedDevice(path, kernel), file.ino);
    return processes.length === 0 ? { kind: 'unlisted' } : { kind: 'listed', processes };
  } catch {
    return { kind: 'unlisted' };
  }
};

export const daemonLockHolders = (path: string): DaemonLockHolders =>
  holdersOf(path, kernelFiles, 'file');

export const possibleDaemonLockHolders = (
  stateDirectory: string,
  kernel = kernelFiles,
): DaemonLockHolders => holdersOf(daemonLockPath(stateDirectory), kernel, 'mount');

export type ListedDaemonLock =
  | { readonly kind: 'free' }
  | { readonly kind: 'held'; readonly path: string; readonly processes: readonly number[] }
  | { readonly kind: 'unreadable'; readonly path: string; readonly detail: string };

const readListedLock = (path: string, kernel: string): OpenedAtPath<ListedDaemonLock> => {
  let file: BigIntStats | undefined;
  try {
    file = presentFile(path, lstatSync);
    if (file === undefined) return { file, found: { kind: 'free' } };
    if (!file.isFile()) throw new Error('it is not a regular file');
    const device = deviceOf(file.dev);
    const list = readLockList(kernel);
    const { held, processes } = holdersOn(list, device, file.ino);
    if (held) return { file, found: { kind: 'held', path, processes } };
    const mounted = mountedDevice(path, kernel);
    if (mounted !== device && holdersOn(list, mounted, file.ino).held) {
      throw new Error(
        `${join(kernel, 'locks')} lists a lock that may be on it, on a disk that numbers its files in several sets`,
      );
    }
    return { file, found: { kind: 'free' } };
  } catch (cause) {
    return { file, found: { kind: 'unreadable', path, detail: detailOf(cause) } };
  }
};

export const listedDaemonLock = (
  stateDirectory: string,
  kernel = kernelFiles,
): ListedDaemonLock => {
  const path = daemonLockPath(stateDirectory);
  return onUnreplacedFile({
    path,
    open: () => readListedLock(path, kernel),
    readFacts: lstatSync,
  });
};
