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

export const daemonLockPath = (stateDirectory: string): string =>
  join(stateDirectory, daemonLockFile);

export type LockFault =
  | StateFileFault
  | 'not-a-directory'
  | 'wrong-account'
  | 'unusable'
  | 'lost'
  | 'not-asked'
  | 'unanswered';

export interface UnreadableLock {
  readonly kind: 'lock-unreadable';
  readonly path: string;
  readonly detail: string;
  readonly fault: LockFault;
}

export type LockInTheWay = { readonly kind: 'lock-held'; readonly path: string } | UnreadableLock;

export type DaemonLockLook = { readonly kind: 'free' } | LockInTheWay;

export interface DaemonLockHold {
  readonly requireHeld: () => void;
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

export const belongsWithItsDirectory = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.uid ===
  statSync(dirname(path), { throwIfNoEntry: false })?.uid;

const foreignFault = (path: string, { fault }: ForeignStateFile): LockFault =>
  fault === 'other-account' && belongsWithItsDirectory(path) ? 'wrong-account' : fault;

const unreadableBy = (path: string, cause: unknown): UnreadableLock => ({
  kind: 'lock-unreadable',
  path,
  detail: detailOf(cause),
  fault: cause instanceof ForeignStateFile ? foreignFault(path, cause) : 'unusable',
});

const refusedBy = (path: string, cause: unknown): LockInTheWay => {
  const code = sqliteCode(cause);
  return code !== undefined && (code & primaryCodeMask) === sqliteBusy
    ? { kind: 'lock-held', path }
    : unreadableBy(path, cause);
};

export const unlessAbsent = <Found>(look: () => Found): Found | undefined => {
  try {
    return look();
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && absentCodes.has(cause.code)) return undefined;
    throw cause;
  }
};

const directoryPresent = (directory: string): boolean =>
  unlessAbsent(() => statSync(directory)) !== undefined;

const fileAt = (path: string): BigIntStats | undefined => unlessAbsent(() => ownStateFileAt(path));

export interface LockPlace {
  readonly directory: string;
  readonly lockFile: string;
}

export const lockPlaceOf = (stateDirectory: string): LockPlace | undefined => {
  try {
    const file = fileAt(daemonLockPath(stateDirectory));
    return file === undefined
      ? undefined
      : {
          directory: fileIdentityText(statSync(stateDirectory, { bigint: true })),
          lockFile: fileIdentityText(file),
        };
  } catch {
    return undefined;
  }
};

interface OpenedAtPath<Found> {
  readonly file: FileIdentity | undefined;
  readonly found: Found;
}

const onUnreplacedFile = <Found>(input: {
  readonly path: string;
  readonly open: () => OpenedAtPath<Found>;
  readonly discard?: (found: Found) => void;
}): Found | UnreadableLock => {
  const { path, open, discard } = input;
  for (let attempt = 0; attempt < openAttempts; attempt += 1) {
    const { file, found } = open();
    try {
      if (isSameStateFile(file, fileAt(path))) return found;
    } catch (cause) {
      discard?.(found);
      return unreadableBy(path, cause);
    }
    discard?.(found);
  }
  return {
    kind: 'lock-unreadable',
    path,
    detail: 'it was replaced each time Stendar opened it',
    fault: 'lost',
  };
};

const readLock = (path: string): OpenedAtPath<DaemonLockLook> => {
  let file: FileIdentity | undefined;
  let database: DatabaseSync | undefined;
  try {
    file = fileAt(path);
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
      file = fileAt(path);
      let created = false;
      if (file === undefined) {
        const creation = createStateFileSync({ path, contents: '', mode: 0o600 });
        if (creation.kind === 'not-created') throw creation.cause;
        created = creation.kind !== 'exists';
        file = fileAt(path);
      }
      if (file === undefined) throw new Error('it was removed while Stendar opened it');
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

  requireHeld(): void {
    if (this.#released) throw new TypeError(`the daemon lock ${this.#path} was released`);
    if (!this.#isAtPath()) throw new DaemonLockLost(this.#path, replacedDetail);
  }

  #isAtPath(): boolean {
    try {
      return isSameStateFile(this.file, fileAt(this.#path));
    } catch {
      return false;
    }
  }

  moveDirectory(move: { readonly from: string; readonly to: string }): void {
    this.requireHeld();
    if (this.#path !== daemonLockPath(move.from)) {
      throw new TypeError(`the daemon lock ${this.#path} does not cover ${move.from}`);
    }
    renameSync(move.from, move.to);
    this.#path = daemonLockPath(move.to);
  }

  letGo(): void {
    if (this.#released) return;
    this.#released = true;
    try {
      if (this.#created && this.#isAtPath()) rmSync(this.#path, { force: true });
    } finally {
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
  readonly found: UnreadableLock;

  constructor(path: string, detail: string) {
    super(`Stendar no longer holds the daemon lock ${path}, because ${detail}.`);
    this.found = { kind: 'lock-unreadable', path, detail, fault: 'lost' };
  }
}

export const lostLock = (lock: DaemonLockHold): UnreadableLock | undefined => {
  try {
    lock.requireHeld();
    return undefined;
  } catch (cause) {
    if (cause instanceof DaemonLockLost) return cause.found;
    throw cause;
  }
};

export const replacedDetail = 'its file was removed or replaced';

export class AbsentStateDirectory implements DaemonLockHold {
  #directory: string;
  #released = false;

  constructor(directory: string) {
    this.#directory = directory;
  }

  requireHeld(): void {
    if (this.#released) throw new TypeError(`the hold on ${this.#directory} was released`);
    if (directoryPresent(this.#directory)) {
      throw new DaemonLockLost(
        daemonLockPath(this.#directory),
        `${this.#directory} appeared meanwhile`,
      );
    }
  }

  moveDirectory(move: { readonly from: string; readonly to: string }): void {
    this.requireHeld();
    renameSync(move.from, move.to);
    this.#directory = move.to;
  }

  release(): Promise<void> {
    this.#released = true;
    return Promise.resolve();
  }
}

export const takeDaemonLock = (stateDirectory: string): DaemonLockAttempt => {
  try {
    return directoryPresent(stateDirectory)
      ? HeldDaemonLock.take(stateDirectory)
      : { kind: 'taken', lock: new AbsentStateDirectory(stateDirectory) };
  } catch (cause) {
    return refusedBy(daemonLockPath(stateDirectory), cause);
  }
};
