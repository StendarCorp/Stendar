import { lstatSync, renameSync, rmSync, statSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { daemonLockFile } from '@stendar/control/lifecycle';
import {
  createStateFileSync,
  ForeignStateFile,
  isSameStateFile,
  ownStateFileAt,
  type StateFileFault,
} from '@stendar/control/resources/state-file';

const sqliteBusy = 5;
const sqliteReadOnlyRollback = 776;
const primaryCodeMask = 0xff;
const takeWaitMilliseconds = 100;
const openAttempts = 5;
const absentCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR']);

export const replacedDetail = 'its file was removed or replaced';
export const unreachableDetail = 'Stendar could not read its file any more';
const removedDetail = 'its file was removed while Stendar opened it';

export const daemonLockPath = (stateDirectory: string): string =>
  join(stateDirectory, daemonLockFile);

export type LockFault =
  | StateFileFault
  | 'not-a-directory'
  | 'wrong-account'
  | 'unreachable'
  | 'unusable'
  | 'not-asked'
  | 'unanswered';

interface UnreadableLock {
  readonly kind: 'lock-unreadable';
  readonly path: string;
  readonly detail: string;
  readonly fault: LockFault;
}

export interface LostLock {
  readonly kind: 'lock-lost';
  readonly path: string;
  readonly detail: string;
}

export type LockInTheWay =
  | { readonly kind: 'lock-held'; readonly path: string }
  | UnreadableLock
  | LostLock;

export type DaemonLockLook = { readonly kind: 'free' } | LockInTheWay;

export interface DaemonLockHold {
  readonly lost: () => LostLock | undefined;
  readonly moveDirectory: (move: { readonly from: string; readonly to: string }) => void;
  readonly release: () => Promise<void>;
}

export type DaemonLockAttempt =
  | { readonly kind: 'taken'; readonly lock: DaemonLockHold }
  | LockInTheWay;

export type FileIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

export const fileIdentityText = ({ dev, ino }: FileIdentity): string =>
  `${String(dev)}:${String(ino)}`;

const sqliteCode = (cause: unknown): number | undefined =>
  cause instanceof Error && 'errcode' in cause && typeof cause.errcode === 'number'
    ? cause.errcode
    : undefined;

const detailOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : 'unknown error';

const isSystemError = (cause: unknown): cause is Error & { readonly code: string } =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string';

const isAbsence = (cause: unknown): boolean => isSystemError(cause) && absentCodes.has(cause.code);

export type Looked<Found> =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly found: Found }
  | { readonly kind: 'unreadable'; readonly cause: Error };

export const lookFor = <Found>(look: () => Found | undefined): Looked<Found> => {
  try {
    const found = look();
    return found === undefined ? { kind: 'absent' } : { kind: 'present', found };
  } catch (cause) {
    if (isAbsence(cause)) return { kind: 'absent' };
    if (isSystemError(cause) || cause instanceof ForeignStateFile) {
      return { kind: 'unreadable', cause };
    }
    throw cause;
  }
};

export const belongsWithItsDirectory = (path: string): boolean => {
  const file = lookFor(() => lstatSync(path));
  const directory = lookFor(() => statSync(dirname(path)));
  return (
    file.kind === 'present' &&
    directory.kind === 'present' &&
    file.found.uid === directory.found.uid
  );
};

const foreignFault = (path: string, { fault }: ForeignStateFile): LockFault =>
  fault === 'other-account' && belongsWithItsDirectory(path) ? 'wrong-account' : fault;

const faultOf = (path: string, cause: unknown): LockFault => {
  if (cause instanceof ForeignStateFile) return foreignFault(path, cause);
  return isSystemError(cause) && 'syscall' in cause && cause.syscall === 'lstat'
    ? 'unreachable'
    : 'unusable';
};

const unreadableBy = (path: string, cause: unknown): UnreadableLock => ({
  kind: 'lock-unreadable',
  path,
  detail: detailOf(cause),
  fault: faultOf(path, cause),
});

export const unreachableLock = (path: string, cause: Error): UnreadableLock => ({
  kind: 'lock-unreadable',
  path,
  detail: cause.message,
  fault: 'unreachable',
});

export const lostLock = (path: string, detail: string): LostLock => ({
  kind: 'lock-lost',
  path,
  detail,
});

const refusedBy = (path: string, cause: unknown): LockInTheWay => {
  if (isAbsence(cause)) return lostLock(path, removedDetail);
  const code = sqliteCode(cause);
  return code !== undefined && (code & primaryCodeMask) === sqliteBusy
    ? { kind: 'lock-held', path }
    : unreadableBy(path, cause);
};

const fileAt = (path: string): Looked<BigIntStats> => lookFor(() => ownStateFileAt(path));

const fileOrRefusal = (path: string): BigIntStats | undefined => {
  const looked = fileAt(path);
  switch (looked.kind) {
    case 'absent':
      return undefined;
    case 'present':
      return looked.found;
    case 'unreadable':
      throw looked.cause;
  }
};

export interface LockPlace {
  readonly directory: string;
  readonly lockFile: string;
}

export const lockPlaceOf = (stateDirectory: string): LockPlace | undefined => {
  const file = fileAt(daemonLockPath(stateDirectory));
  const directory = lookFor(() => statSync(stateDirectory, { bigint: true }));
  return file.kind === 'present' && directory.kind === 'present'
    ? {
        directory: fileIdentityText(directory.found),
        lockFile: fileIdentityText(file.found),
      }
    : undefined;
};

interface OpenedAtPath<Found> {
  readonly file: FileIdentity | undefined;
  readonly found: Found;
}

const onUnreplacedFile = <Found>(input: {
  readonly path: string;
  readonly open: () => OpenedAtPath<Found>;
  readonly discard?: (found: Found) => void;
}): Found | UnreadableLock | LostLock => {
  const { path, open, discard } = input;
  for (let attempt = 0; attempt < openAttempts; attempt += 1) {
    const { file, found } = open();
    try {
      if (isSameStateFile(file, fileOrRefusal(path))) return found;
    } catch (cause) {
      discard?.(found);
      return unreadableBy(path, cause);
    }
    discard?.(found);
  }
  return lostLock(path, 'its file was replaced each time Stendar opened it');
};

const readLock = (path: string): OpenedAtPath<DaemonLockLook> => {
  let file: FileIdentity | undefined;
  let database: DatabaseSync | undefined;
  try {
    file = fileOrRefusal(path);
    if (file === undefined) return { file, found: { kind: 'free' } };
    database = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    database.exec('SELECT count(*) FROM sqlite_schema');
    return { file, found: { kind: 'free' } };
  } catch (cause) {
    return {
      file,
      found:
        sqliteCode(cause) === sqliteReadOnlyRollback ? { kind: 'free' } : refusedBy(path, cause),
    };
  } finally {
    database?.close();
  }
};

export const lookAtDaemonLock = (stateDirectory: string): DaemonLockLook => {
  const path = daemonLockPath(stateDirectory);
  return onUnreplacedFile({ path, open: () => readLock(path) });
};

const existingFile = (path: string): URL => {
  const location = pathToFileURL(path);
  location.searchParams.set('mode', 'rw');
  return location;
};

const removeOwnLockFile = (path: string): void => {
  try {
    rmSync(path);
  } catch (cause) {
    if (!isSystemError(cause)) throw cause;
  }
};

const lockUncommitted = `PRAGMA journal_mode = MEMORY;
BEGIN EXCLUSIVE;
PRAGMA user_version = 1;`;

export class HeldDaemonLock implements DaemonLockHold {
  #path: string;
  readonly #database: DatabaseSync;
  readonly #created: boolean;
  readonly file: FileIdentity;
  #released = false;

  private constructor(input: {
    readonly path: string;
    readonly database: DatabaseSync;
    readonly file: FileIdentity;
    readonly created: boolean;
  }) {
    this.#path = input.path;
    this.#database = input.database;
    this.#created = input.created;
    this.file = input.file;
  }

  static #open(path: string): OpenedAtPath<{ kind: 'taken'; lock: HeldDaemonLock } | LockInTheWay> {
    let file: FileIdentity | undefined;
    let database: DatabaseSync | undefined;
    try {
      file = fileOrRefusal(path);
      let created = false;
      if (file === undefined) {
        const creation = createStateFileSync({ path, contents: '', mode: 0o600 });
        if (creation.kind === 'not-created') throw creation.cause;
        created = creation.kind !== 'exists';
        file = fileOrRefusal(path);
      }
      if (file === undefined) return { file, found: lostLock(path, removedDetail) };
      database = new DatabaseSync(existingFile(path), { timeout: takeWaitMilliseconds });
      database.exec(lockUncommitted);
      const lock = new HeldDaemonLock({ path, database, file, created });
      return { file, found: { kind: 'taken', lock } };
    } catch (cause) {
      database?.close();
      return { file, found: refusedBy(path, cause) };
    }
  }

  static take(
    stateDirectory: string,
  ): { readonly kind: 'taken'; readonly lock: HeldDaemonLock } | LockInTheWay {
    const path = daemonLockPath(stateDirectory);
    return onUnreplacedFile({
      path,
      open: () => HeldDaemonLock.#open(path),
      discard: (attempt) => {
        if (attempt.kind === 'taken') attempt.lock.letGo();
      },
    });
  }

  lost(): LostLock | undefined {
    if (this.#released) throw new TypeError(`the daemon lock ${this.#path} was released`);
    const present = fileAt(this.#path);
    switch (present.kind) {
      case 'present':
        return isSameStateFile(this.file, present.found)
          ? undefined
          : lostLock(this.#path, replacedDetail);
      case 'absent':
        return lostLock(this.#path, replacedDetail);
      case 'unreadable':
        return lostLock(
          this.#path,
          present.cause instanceof ForeignStateFile ? replacedDetail : unreachableDetail,
        );
    }
  }

  moveDirectory(move: { readonly from: string; readonly to: string }): void {
    if (this.#path !== daemonLockPath(move.from)) {
      throw new TypeError(`the daemon lock ${this.#path} does not cover ${move.from}`);
    }
    renameSync(move.from, move.to);
    this.#path = daemonLockPath(move.to);
  }

  letGo(): void {
    if (this.#released) return;
    try {
      if (this.#created && this.lost() === undefined) removeOwnLockFile(this.#path);
    } finally {
      this.#released = true;
      this.#database.close();
    }
  }

  release(): Promise<void> {
    this.letGo();
    return Promise.resolve();
  }
}

export class DaemonLockLost extends Error {
  override readonly name = 'DaemonLockLost';

  constructor({ path, detail }: LostLock) {
    super(`Stendar no longer holds the daemon lock ${path}, because ${detail}.`);
  }
}

export class AbsentStateDirectory implements DaemonLockHold {
  #directory: string;
  #released = false;

  constructor(directory: string) {
    this.#directory = directory;
  }

  lost(): LostLock | undefined {
    if (this.#released) throw new TypeError(`the hold on ${this.#directory} was released`);
    const path = daemonLockPath(this.#directory);
    const directory = lookFor(() => statSync(this.#directory));
    switch (directory.kind) {
      case 'absent':
        return undefined;
      case 'present':
        return lostLock(path, `${this.#directory} appeared meanwhile`);
      case 'unreadable':
        return lostLock(path, `Stendar could not read ${this.#directory} any more`);
    }
  }

  moveDirectory(move: { readonly from: string; readonly to: string }): void {
    renameSync(move.from, move.to);
    this.#directory = move.to;
  }

  release(): Promise<void> {
    this.#released = true;
    return Promise.resolve();
  }
}

export const takeDaemonLock = (stateDirectory: string): DaemonLockAttempt => {
  const directory = lookFor(() => statSync(stateDirectory));
  switch (directory.kind) {
    case 'absent':
      return { kind: 'taken', lock: new AbsentStateDirectory(stateDirectory) };
    case 'present':
      return HeldDaemonLock.take(stateDirectory);
    case 'unreadable':
      return unreachableLock(daemonLockPath(stateDirectory), directory.cause);
  }
};
