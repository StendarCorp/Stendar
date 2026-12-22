import { readFileSync, renameSync, rmSync, statSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { daemonLockFile } from '@stendar/control/lifecycle';
import { createStateFileSync } from '@stendar/control/resources/state-file';

const sqliteBusy = 5;
const sqliteReadOnly = 8;
const primaryCodeMask = 0xff;
const takeWaitMilliseconds = 100;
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

const presentFile = (path: string): BigIntStats | undefined => {
  try {
    return statSync(path, { bigint: true });
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && absentCodes.has(cause.code)) return undefined;
    throw cause;
  }
};

const sameFile = (left: BigIntStats | undefined, right: BigIntStats | undefined): boolean =>
  left !== undefined && left.dev === right?.dev && left.ino === right.ino;

export const observeDaemonLock = (stateDirectory: string): DaemonLockObservation => {
  const path = daemonLockPath(stateDirectory);
  let database: DatabaseSync | undefined;
  try {
    if (presentFile(path) === undefined) return { kind: 'free' };
    database = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    database.exec('SELECT count(*) FROM sqlite_schema');
    return { kind: 'free' };
  } catch (cause) {
    return sqliteCode(cause) === sqliteReadOnly ? { kind: 'free' } : refusedBy(path, cause);
  } finally {
    database?.close();
  }
};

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

  static take(stateDirectory: string): DaemonLockAttempt {
    const path = daemonLockPath(stateDirectory);
    let database: DatabaseSync | undefined;
    try {
      if (presentFile(stateDirectory) === undefined) {
        return { kind: 'taken', lock: new HeldDaemonLock(path, undefined, undefined) };
      }
      let created: BigIntStats | undefined;
      if (presentFile(path) === undefined) {
        const creation = createStateFileSync({ path, contents: '', mode: 0o600 });
        if (creation.kind === 'not-created') throw creation.cause;
        if (creation.kind !== 'exists') created = presentFile(path);
      }
      database = new DatabaseSync(path, { timeout: takeWaitMilliseconds });
      database.exec('PRAGMA journal_mode = MEMORY');
      database.exec('BEGIN EXCLUSIVE');
      return { kind: 'taken', lock: new HeldDaemonLock(path, database, created) };
    } catch (cause) {
      database?.close();
      return refusedBy(path, cause);
    }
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
      if (sameFile(this.#created, presentFile(this.#path))) rmSync(this.#path, { force: true });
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

const lockLine = /^\d+: \S+ +\S+ +WRITE +(\d+) ([0-9a-f]+:[0-9a-f]+):(\d+) /u;

export type DaemonLockHolders =
  | { readonly kind: 'listed'; readonly processes: readonly number[] }
  | { readonly kind: 'unlisted' };

export const daemonLockHolders = (path: string): DaemonLockHolders => {
  try {
    const file = presentFile(path);
    if (file === undefined) return { kind: 'unlisted' };
    const holders = readFileSync('/proc/locks', 'utf8')
      .split('\n')
      .flatMap((line) => {
        const [, pid, device, inode] = lockLine.exec(line) ?? [];
        return device === deviceOf(file.dev) && inode === String(file.ino) ? [Number(pid)] : [];
      });
    const processes = [...new Set(holders)].filter((pid) => pid > 0);
    return processes.length === 0 ? { kind: 'unlisted' } : { kind: 'listed', processes };
  } catch {
    return { kind: 'unlisted' };
  }
};
