import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { processRunning, recordProcess } from '@stendar/control/resources/process-signal';
import { createStateFile } from '@stendar/control/resources/state-file';

const reclaimHolderFileName = 'holder.json';
const reclaimRetryDelayMs = 10;

export interface ProcessLockSubject {
  readonly label: string;
  readonly holder: string;
  readonly held: () => Error;
}

const isErrno = (cause: unknown, code: string): boolean =>
  typeof cause === 'object' &&
  cause !== null &&
  'code' in cause &&
  (cause as { code?: unknown }).code === code;

const delay = async (milliseconds: number): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
};

const readLockContents = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, 'utf8');
  } catch (cause) {
    if (isErrno(cause, 'ENOENT')) return undefined;
    throw cause;
  }
};

interface LockHolder {
  readonly pid: number;
  readonly startTime?: string;
}

const lockContentsOf = (pid: number): string => {
  const startTime = recordProcess(pid)?.startTime;
  return `${JSON.stringify(startTime === undefined ? { pid } : { pid, startTime })}\n`;
};

const holderRunning = (holder: LockHolder): boolean =>
  holder.startTime === undefined
    ? processRunning(holder.pid)
    : processRunning({ pid: holder.pid, startTime: holder.startTime });

export const processLockNamesThisProcess = async (path: string): Promise<boolean> =>
  (await readLockContents(path)) === lockContentsOf(process.pid);

export class ProcessLockUnreadable extends Error {}

const parseLockHolder = (
  subject: ProcessLockSubject,
  path: string,
  contents: string,
): LockHolder => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new ProcessLockUnreadable(
      `${subject.label} at ${path} is not valid JSON; remove it only after confirming no ${subject.holder} holds this lock`,
    );
  }
  if (typeof parsed === 'object' && parsed !== null && 'pid' in parsed) {
    const value = Reflect.get(parsed, 'pid');
    const startTime: unknown = Reflect.get(parsed, 'startTime');
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      if (typeof startTime === 'string') return { pid: value, startTime };
      if (startTime === undefined) return { pid: value };
    }
  }
  throw new ProcessLockUnreadable(
    `${subject.label} at ${path} does not contain a valid pid; remove it only after confirming no ${subject.holder} holds this lock`,
  );
};

const releaseMatchingLock = async (path: string, contents: string): Promise<void> => {
  const current = await readLockContents(path);
  if (current !== contents) return;
  await rm(path, { force: true });
};

const writeExclusiveLock = async (
  path: string,
  contents: string,
): Promise<(() => Promise<void>) | undefined> => {
  const created = await createStateFile({ path, contents, mode: 0o600 });
  if (created.kind === 'exists') return undefined;
  if (created.kind === 'not-created') throw created.cause;
  return async () => {
    await releaseMatchingLock(path, contents);
  };
};

const tryAcquireReclaim = async (
  reclaimDirectory: string,
  contents: string,
): Promise<{ readonly release: () => Promise<void> } | undefined> => {
  const tempDirectory = `${reclaimDirectory}.${process.pid}.${randomUUID()}.tmp`;
  const tempHolderPath = join(tempDirectory, reclaimHolderFileName);
  const holderPath = join(reclaimDirectory, reclaimHolderFileName);
  let placed = false;
  try {
    await mkdir(tempDirectory, { mode: 0o700 });
    const created = await createStateFile({ path: tempHolderPath, contents, mode: 0o600 });
    if (created.kind === 'not-created') throw created.cause;
    if (created.kind === 'exists') throw new Error(`${tempHolderPath} already exists`);
    await rename(tempDirectory, reclaimDirectory);
    placed = true;
  } catch (cause) {
    if (isErrno(cause, 'EEXIST') || isErrno(cause, 'ENOTEMPTY') || isErrno(cause, 'EPERM')) {
      return undefined;
    }
    throw cause;
  } finally {
    if (!placed) {
      await rm(tempHolderPath, { force: true });
      await rmdir(tempDirectory).catch((cause: unknown) => {
        if (!isErrno(cause, 'ENOENT')) throw cause;
      });
    }
  }
  return {
    release: async () => {
      const current = await readLockContents(holderPath);
      if (current !== contents) return;
      await rm(holderPath, { force: true });
      await rmdir(reclaimDirectory).catch((cause: unknown) => {
        if (!isErrno(cause, 'ENOENT') && !isErrno(cause, 'ENOTEMPTY')) throw cause;
      });
    },
  };
};

const tryClearStaleReclaim = async (
  subject: ProcessLockSubject,
  reclaimDirectory: string,
  isAlive: (holder: LockHolder) => boolean,
): Promise<boolean> => {
  const holderPath = join(reclaimDirectory, reclaimHolderFileName);
  const existing = await readLockContents(holderPath);
  if (existing === undefined) {
    try {
      await rmdir(reclaimDirectory);
      return true;
    } catch (cause) {
      if (isErrno(cause, 'ENOENT') || isErrno(cause, 'ENOTEMPTY')) return false;
      throw cause;
    }
  }
  if (isAlive(parseLockHolder(subject, holderPath, existing))) return false;
  const current = await readLockContents(holderPath);
  if (current !== existing) return false;
  await rm(holderPath, { force: true });
  try {
    await rmdir(reclaimDirectory);
    return true;
  } catch (cause) {
    if (isErrno(cause, 'ENOENT') || isErrno(cause, 'ENOTEMPTY')) return false;
    throw cause;
  }
};

export type ProcessLockDependencies = {
  readonly pid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly onBeforeStaleLockUnlink?: () => Promise<void>;
};

export const acquireProcessLock = async (
  path: string,
  subject: ProcessLockSubject,
  dependencies?: ProcessLockDependencies,
): Promise<() => Promise<void>> => {
  const pid = dependencies?.pid ?? process.pid;
  const injected = dependencies?.isProcessAlive;
  const isAlive = (holder: LockHolder): boolean =>
    injected === undefined ? holderRunning(holder) : injected(holder.pid);
  const contents = lockContentsOf(pid);
  const reclaimDirectory = `${path}.reclaim`;
  while (true) {
    const release = await writeExclusiveLock(path, contents);
    if (release !== undefined) return release;
    const existing = await readLockContents(path);
    if (existing === undefined) continue;
    const owner = parseLockHolder(subject, path, existing);
    if (isAlive(owner)) throw subject.held();
    const reclaim = await tryAcquireReclaim(reclaimDirectory, contents);
    if (reclaim === undefined) {
      if (!(await tryClearStaleReclaim(subject, reclaimDirectory, isAlive))) {
        await delay(reclaimRetryDelayMs);
      }
      continue;
    }
    try {
      const current = await readLockContents(path);
      if (current === undefined) continue;
      const currentOwner = parseLockHolder(subject, path, current);
      if (isAlive(currentOwner)) throw subject.held();
      if (current !== existing) continue;
      await dependencies?.onBeforeStaleLockUnlink?.();
      await rm(path, { force: true });
    } finally {
      await reclaim.release();
    }
  }
};

export class HeldProcessLock {
  readonly #release: () => Promise<void>;
  #released = false;
  readonly path: string;

  private constructor(path: string, release: () => Promise<void>) {
    this.path = path;
    this.#release = release;
  }

  static async acquire(
    path: string,
    subject: ProcessLockSubject,
    dependencies?: ProcessLockDependencies,
  ): Promise<HeldProcessLock> {
    return new HeldProcessLock(path, await acquireProcessLock(path, subject, dependencies));
  }

  release(): Promise<void> {
    this.#released = true;
    return this.#release();
  }

  requireFor(path: string): void {
    if (this.#released) throw new TypeError(`the lock at ${this.path} was released`);
    if (path !== this.path) throw new TypeError(`the lock at ${this.path} does not cover ${path}`);
  }
}

export const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined;

export const lockFailureDetail = (cause: unknown): string =>
  errnoCodeOf(cause) ??
  (cause instanceof Error
    ? `${cause.name}: ${cause.message}`
    : typeof cause === 'string'
      ? cause
      : 'a value that is not an error');

class LockHeldByAnother extends Error {}

export type ProcessLockAttempt<Held> =
  | { readonly kind: 'held'; readonly lock: Held }
  | { readonly kind: 'busy' }
  | { readonly kind: 'unreadable'; readonly detail: string }
  | { readonly kind: 'unavailable'; readonly detail: string };

export const attemptProcessLock = <Held>(
  take: (held: () => Error) => Promise<Held>,
): Promise<ProcessLockAttempt<Held>> =>
  take(() => new LockHeldByAnother()).then(
    (lock): ProcessLockAttempt<Held> => ({ kind: 'held', lock }),
    (cause: unknown): ProcessLockAttempt<Held> => {
      if (cause instanceof LockHeldByAnother) return { kind: 'busy' };
      if (cause instanceof ProcessLockUnreadable) {
        return { kind: 'unreadable', detail: cause.message };
      }
      return { kind: 'unavailable', detail: lockFailureDetail(cause) };
    },
  );
