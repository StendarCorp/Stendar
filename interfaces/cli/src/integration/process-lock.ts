import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, rename, rm, rmdir, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { closedDirectoryOver, type ClosedDirectory } from '@stendar/client-protocol/installation';
import { processRunning, recordProcess } from '@stendar/control/resources/process-signal';
import { createStateFile } from '@stendar/control/resources/state-file';
import { errnoCodeOf, errnoDestinationOf, errnoPathOf } from './errno.js';

const reclaimHolderFileName = 'holder.json';
const reclaimRetryDelayMs = 10;
const reclaimDirectoryOf = (path: string): string => `${path}.reclaim`;
const lockAttemptLimit = 200;
const readOnlyNeverFollowing = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const isErrno = (cause: unknown, code: string): boolean => errnoCodeOf(cause) === code;

const delay = async (milliseconds: number): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
};

class ProcessLockUnreadable extends Error {
  override readonly name = 'ProcessLockUnreadable';
  readonly path: string;
  readonly fault: string;

  constructor(path: string, fault: string) {
    super(`${path} ${fault}`);
    this.path = path;
    this.fault = fault;
  }
}

const reclaimFaultPathOf = (path: string, cause: unknown): string | undefined => {
  const reclaimDirectory = reclaimDirectoryOf(path);
  const faultPaths = [
    cause instanceof ProcessLockUnreadable ? cause.path : errnoPathOf(cause),
    errnoDestinationOf(cause),
  ];
  return faultPaths.find(
    (faultPath) =>
      faultPath === reclaimDirectory || faultPath?.startsWith(`${reclaimDirectory}/`) === true,
  );
};

const attemptDetail = (path: string, cause: unknown): string => {
  const detail = lockFailureDetail(cause);
  const faultPath = reclaimFaultPathOf(path, cause);
  return faultPath === undefined ? detail : `${detail} at ${faultPath}`;
};

const irregularLockEntry = (path: string, entry: string): ProcessLockUnreadable =>
  new ProcessLockUnreadable(path, `is a ${entry}, not a regular file`);

const openedEntryWord = (cause: unknown): string | undefined =>
  isErrno(cause, 'ELOOP') ? 'symbolic link' : isErrno(cause, 'ENXIO') ? 'socket' : undefined;

const irregularEntryWord = (facts: Stats): string | undefined => {
  if (facts.isFile()) return undefined;
  if (facts.isDirectory()) return 'directory';
  if (facts.isFIFO()) return 'named pipe';
  if (facts.isSocket()) return 'socket';
  return 'device';
};

type LockEntry =
  | { readonly kind: 'absent' }
  | { readonly kind: 'read'; readonly contents: string }
  | { readonly kind: 'irregular'; readonly entry: string };

const openedLock = async (
  path: string,
): Promise<{ readonly kind: 'opened'; readonly handle: FileHandle } | LockEntry> => {
  try {
    return { kind: 'opened', handle: await open(path, readOnlyNeverFollowing) };
  } catch (cause) {
    if (isErrno(cause, 'ENOENT')) return { kind: 'absent' };
    const entry = openedEntryWord(cause);
    if (entry !== undefined) return { kind: 'irregular', entry };
    throw cause;
  }
};

const readLockEntry = async (path: string): Promise<LockEntry> => {
  const opened = await openedLock(path);
  if (opened.kind !== 'opened') return opened;
  const { handle } = opened;
  try {
    const entry = irregularEntryWord(await handle.stat());
    return entry === undefined
      ? { kind: 'read', contents: await handle.readFile('utf8') }
      : { kind: 'irregular', entry };
  } finally {
    await handle.close();
  }
};

const readLockContents = async (path: string): Promise<string | undefined> => {
  const entry = await readLockEntry(path);
  if (entry.kind === 'irregular') throw irregularLockEntry(path, entry.entry);
  return entry.kind === 'read' ? entry.contents : undefined;
};

const lockEntryHolds = async (path: string, contents: string): Promise<boolean> => {
  const entry = await readLockEntry(path);
  return entry.kind === 'read' && entry.contents === contents;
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

export const processLockNamesThisProcess = (path: string): Promise<boolean> =>
  lockEntryHolds(path, lockContentsOf(process.pid));

const parseLockHolder = (path: string, contents: string): LockHolder => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new ProcessLockUnreadable(path, 'is not valid JSON');
  }
  if (typeof parsed === 'object' && parsed !== null && 'pid' in parsed) {
    const value = Reflect.get(parsed, 'pid');
    const startTime: unknown = Reflect.get(parsed, 'startTime');
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      if (typeof startTime === 'string') return { pid: value, startTime };
      if (startTime === undefined) return { pid: value };
    }
  }
  throw new ProcessLockUnreadable(path, 'does not contain a valid pid');
};

const releaseMatchingLock = async (path: string, contents: string): Promise<void> => {
  const entry = await readLockEntry(path);
  if (entry.kind === 'irregular') throw irregularLockEntry(path, entry.entry);
  if (entry.kind === 'read' && entry.contents === contents) await rm(path, { force: true });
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
      if (!(await lockEntryHolds(holderPath, contents))) return;
      await rm(holderPath, { force: true });
      await rmdir(reclaimDirectory).catch((cause: unknown) => {
        if (!isErrno(cause, 'ENOENT') && !isErrno(cause, 'ENOTEMPTY')) throw cause;
      });
    },
  };
};

const tryClearStaleReclaim = async (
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
  if (isAlive(parseLockHolder(holderPath, existing))) return false;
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

const unsettledLock = (path: string): ProcessLockUnreadable =>
  new ProcessLockUnreadable(
    path,
    `changed under ${String(lockAttemptLimit)} attempts to take it, and ${reclaimDirectoryOf(path)} may be left behind too`,
  );

class LockHeldByAnother extends Error {
  override readonly name = 'LockHeldByAnother';
}

const acquireProcessLock = async (
  path: string,
  dependencies?: ProcessLockDependencies,
): Promise<() => Promise<void>> => {
  const pid = dependencies?.pid ?? process.pid;
  const injected = dependencies?.isProcessAlive;
  const isAlive = (holder: LockHolder): boolean =>
    injected === undefined ? holderRunning(holder) : injected(holder.pid);
  const contents = lockContentsOf(pid);
  const reclaimDirectory = reclaimDirectoryOf(path);
  for (let attempt = 0; attempt < lockAttemptLimit; attempt += 1) {
    const release = await writeExclusiveLock(path, contents);
    if (release !== undefined) return release;
    const existing = await readLockContents(path);
    if (existing === undefined) continue;
    const owner = parseLockHolder(path, existing);
    if (isAlive(owner)) throw new LockHeldByAnother();
    const reclaim = await tryAcquireReclaim(reclaimDirectory, contents);
    if (reclaim === undefined) {
      if (!(await tryClearStaleReclaim(reclaimDirectory, isAlive))) {
        await delay(reclaimRetryDelayMs);
      }
      continue;
    }
    try {
      const current = await readLockContents(path);
      if (current === undefined) continue;
      const currentOwner = parseLockHolder(path, current);
      if (isAlive(currentOwner)) throw new LockHeldByAnother();
      if (current !== existing) continue;
      await dependencies?.onBeforeStaleLockUnlink?.();
      await rm(path, { force: true });
    } finally {
      await reclaim.release();
    }
  }
  throw unsettledLock(path);
};

export type LockEntryPresence = 'absent' | 'present' | 'unknown';

const lockEntryPresence = async (path: string): Promise<LockEntryPresence> => {
  try {
    await lstat(path);
    return 'present';
  } catch (cause) {
    return isErrno(cause, 'ENOENT') ? 'absent' : 'unknown';
  }
};

export type LockRelease =
  | { readonly kind: 'released' }
  | { readonly kind: 'failed'; readonly detail: string };

interface UntakenProcessLock {
  readonly detail: string;
  readonly entry: LockEntryPresence;
  readonly closed: ClosedDirectory | undefined;
}

export type ProcessLockAttempt =
  | { readonly kind: 'held'; readonly lock: HeldProcessLock }
  | { readonly kind: 'busy' }
  | ({ readonly kind: 'unreadable' } & UntakenProcessLock)
  | ({ readonly kind: 'unavailable' } & UntakenProcessLock);

export interface ProcessLockRequest {
  readonly path: string;
  readonly prepare?: () => Promise<void>;
  readonly dependencies?: ProcessLockDependencies;
}

export class HeldProcessLock {
  readonly #release: () => Promise<void>;
  #released = false;
  readonly path: string;

  private constructor(path: string, release: () => Promise<void>) {
    this.path = path;
    this.#release = release;
  }

  static async attempt(request: ProcessLockRequest): Promise<ProcessLockAttempt> {
    const { path } = request;
    try {
      await request.prepare?.();
      const release = await acquireProcessLock(path, request.dependencies);
      return { kind: 'held', lock: new HeldProcessLock(path, release) };
    } catch (cause) {
      if (cause instanceof LockHeldByAnother) return { kind: 'busy' };
      const entry = await lockEntryPresence(path);
      const closed = closedDirectoryOver(path, cause);
      const detail = attemptDetail(path, cause);
      return cause instanceof ProcessLockUnreadable
        ? { kind: 'unreadable', detail, entry, closed }
        : { kind: 'unavailable', detail, entry, closed };
    }
  }

  async release(): Promise<LockRelease> {
    this.#released = true;
    try {
      await this.#release();
      return { kind: 'released' };
    } catch (cause) {
      return { kind: 'failed', detail: lockFailureDetail(cause) };
    }
  }

  requireFor(path: string): void {
    if (this.#released) throw new TypeError(`the lock at ${this.path} was released`);
    if (path !== this.path) throw new TypeError(`the lock at ${this.path} does not cover ${path}`);
  }
}

export const lockFailureDetail = (cause: unknown): string =>
  cause instanceof ProcessLockUnreadable
    ? cause.fault
    : (errnoCodeOf(cause) ??
      (cause instanceof Error
        ? `${cause.name}: ${cause.message}`
        : typeof cause === 'string'
          ? cause
          : 'a value that is not an error'));

export const damagedLockRepair = (input: {
  readonly lock: string;
  readonly entry: LockEntryPresence;
  readonly holder: string;
}): string => {
  switch (input.entry) {
    case 'present':
      return `remove that path, and ${reclaimDirectoryOf(input.lock)} if it is there, once no ${input.holder} runs`;
    case 'absent':
      return `nothing is at that path, so make ${dirname(input.lock)} writable for this account`;
    case 'unknown':
      return `make ${dirname(input.lock)} readable and writable for this account, because Stendar could not read that path either`;
  }
};

export const unusableLockMessage = (input: {
  readonly label: string;
  readonly lock: string;
  readonly detail: string;
  readonly entry: LockEntryPresence;
  readonly holder: string;
  readonly again: string;
}): string =>
  `Stendar could not take the ${input.label} ${input.lock} (${input.detail}), so Stendar did nothing. To fix it, ${damagedLockRepair(input)}, then run ${input.again} again.`;

export const unreleasedLockAdvice = (input: {
  readonly refuses: string;
  readonly holder: string;
}): string => `${input.refuses} while that path is there. Remove it once no ${input.holder} runs.`;
