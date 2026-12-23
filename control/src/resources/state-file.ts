import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
  type BigIntStats,
} from 'node:fs';
import { link, open, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

export interface StateFileSystem {
  readonly writeSync: (fd: number, bytes: Uint8Array, offset: number, length: number) => number;
  readonly fsyncSync: (fd: number) => void;
  readonly renameSync: (from: string, to: string) => void;
  readonly linkSync: (from: string, to: string) => void;
}

export interface AsyncStateFileSystem {
  readonly write: (
    file: FileHandle,
    bytes: Uint8Array,
    offset: number,
    length: number,
  ) => Promise<number>;
  readonly sync: (file: FileHandle) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly link: (from: string, to: string) => Promise<void>;
}

export const nodeStateFileSystem: StateFileSystem = {
  writeSync: (fd, bytes, offset, length) => writeSync(fd, bytes, offset, length),
  fsyncSync: (fd) => {
    fsyncSync(fd);
  },
  renameSync: (from, to) => {
    renameSync(from, to);
  },
  linkSync: (from, to) => {
    linkSync(from, to);
  },
};

export const nodeAsyncStateFileSystem: AsyncStateFileSystem = {
  write: async (file, bytes, offset, length) =>
    (await file.write(bytes, offset, length)).bytesWritten,
  sync: (file) => file.sync(),
  rename: (from, to) => rename(from, to),
  link: (from, to) => link(from, to),
};

export type StateFileFault = 'not-a-file' | 'other-account';

export class ForeignStateFile extends Error {
  override readonly name = 'ForeignStateFile';
  readonly fault: StateFileFault;

  constructor(fault: StateFileFault, detail: string) {
    super(detail);
    this.fault = fault;
  }
}

export const ownStateFileAt = (filePath: string): BigIntStats | undefined => {
  const facts = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (facts === undefined) return undefined;
  if (!facts.isFile()) throw new ForeignStateFile('not-a-file', `${filePath} must be a real file`);
  if (typeof process.getuid === 'function' && Number(facts.uid) !== process.getuid()) {
    throw new ForeignStateFile('other-account', `${filePath} must be owned by the current user`);
  }
  return facts;
};

export const isSameStateFile = (
  left: Pick<BigIntStats, 'dev' | 'ino'> | undefined,
  right: Pick<BigIntStats, 'dev' | 'ino'> | undefined,
): boolean => left?.dev === right?.dev && left?.ino === right?.ino;

export interface StateFileWrite {
  readonly path: string;
  readonly contents: string | Uint8Array;
  readonly mode: number;
  readonly temporaryPath?: string;
}

export type StateFileReplacement =
  | { readonly kind: 'replaced' }
  | { readonly kind: 'replaced-unsynced'; readonly cause: unknown }
  | { readonly kind: 'not-replaced'; readonly cause: unknown };

export type StateFileCreation =
  | { readonly kind: 'created' }
  | { readonly kind: 'created-unsynced'; readonly cause: unknown }
  | { readonly kind: 'exists' }
  | { readonly kind: 'not-created'; readonly cause: unknown };

export class StateFileShortWrite extends Error {
  override readonly name = 'StateFileShortWrite';

  readonly code = 'ESHORTWRITE';
  readonly written: number;
  readonly expected: number;

  constructor(written: number, expected: number) {
    super(`the write stopped after ${String(written)} of ${String(expected)} bytes`);
    this.written = written;
    this.expected = expected;
  }
}

const temporaryOpenFlags =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

const errorCode = (cause: unknown): unknown =>
  cause instanceof Error && 'code' in cause ? cause.code : undefined;

const temporaryPathFor = (write: StateFileWrite): string => {
  const directory = path.dirname(write.path);
  const temporaryPath =
    write.temporaryPath ??
    path.join(directory, `.${path.basename(write.path)}.${randomBytes(8).toString('hex')}.tmp`);
  if (path.dirname(temporaryPath) !== directory) {
    throw new TypeError('a state file and its temporary file must share a directory');
  }
  return temporaryPath;
};

const contentBytes = (contents: string | Uint8Array): { bytes: Uint8Array; owned: boolean } =>
  typeof contents === 'string'
    ? { bytes: Buffer.from(contents, 'utf8'), owned: true }
    : { bytes: contents, owned: false };

export const writeAllSync = (
  fd: number,
  contents: string | Uint8Array,
  fileSystem: StateFileSystem = nodeStateFileSystem,
): void => {
  const { bytes, owned } = contentBytes(contents);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = fileSystem.writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new StateFileShortWrite(offset, bytes.length);
      offset += written;
    }
  } finally {
    if (owned) bytes.fill(0);
  }
};

const writeAll = async (
  file: FileHandle,
  contents: string | Uint8Array,
  fileSystem: AsyncStateFileSystem,
): Promise<void> => {
  const { bytes, owned } = contentBytes(contents);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = await fileSystem.write(file, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new StateFileShortWrite(offset, bytes.length);
      offset += written;
    }
  } finally {
    if (owned) bytes.fill(0);
  }
};

type Step = { readonly kind: 'done' } | { readonly kind: 'failed'; readonly cause: unknown };

const done: Step = { kind: 'done' };

const removeTemporarySync = (temporaryPath: string): void => {
  try {
    rmSync(temporaryPath, { force: true });
  } catch {
    return;
  }
};

const removeTemporary = async (temporaryPath: string): Promise<void> => {
  await rm(temporaryPath, { force: true }).catch(() => undefined);
};

const syncDirectorySync = (directory: string, fileSystem: StateFileSystem): Step => {
  if (process.platform === 'win32') return done;
  try {
    const fd = openSync(directory, constants.O_RDONLY);
    try {
      fileSystem.fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return done;
  } catch (cause) {
    return { kind: 'failed', cause };
  }
};

const syncDirectory = async (
  directory: string,
  fileSystem: AsyncStateFileSystem,
): Promise<Step> => {
  if (process.platform === 'win32') return done;
  try {
    const handle = await open(directory, constants.O_RDONLY);
    try {
      await fileSystem.sync(handle);
    } finally {
      await handle.close();
    }
    return done;
  } catch (cause) {
    return { kind: 'failed', cause };
  }
};

const stageSync = (
  write: StateFileWrite,
  temporaryPath: string,
  fileSystem: StateFileSystem,
): Step => {
  let fd: number;
  try {
    fd = openSync(temporaryPath, temporaryOpenFlags, write.mode);
  } catch (cause) {
    return { kind: 'failed', cause };
  }
  try {
    try {
      writeAllSync(fd, write.contents, fileSystem);
      fchmodSync(fd, write.mode);
      fileSystem.fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return done;
  } catch (cause) {
    removeTemporarySync(temporaryPath);
    return { kind: 'failed', cause };
  }
};

const stage = async (
  write: StateFileWrite,
  temporaryPath: string,
  fileSystem: AsyncStateFileSystem,
): Promise<Step> => {
  let file: FileHandle;
  try {
    file = await open(temporaryPath, temporaryOpenFlags, write.mode);
  } catch (cause) {
    return { kind: 'failed', cause };
  }
  try {
    try {
      await writeAll(file, write.contents, fileSystem);
      await file.chmod(write.mode);
      await fileSystem.sync(file);
    } finally {
      await file.close();
    }
    return done;
  } catch (cause) {
    await removeTemporary(temporaryPath);
    return { kind: 'failed', cause };
  }
};

export const replaceStateFileSync = (
  write: StateFileWrite,
  fileSystem: StateFileSystem = nodeStateFileSystem,
): StateFileReplacement => {
  const temporaryPath = temporaryPathFor(write);
  const staged = stageSync(write, temporaryPath, fileSystem);
  if (staged.kind === 'failed') return { kind: 'not-replaced', cause: staged.cause };
  try {
    fileSystem.renameSync(temporaryPath, write.path);
  } catch (cause) {
    removeTemporarySync(temporaryPath);
    return { kind: 'not-replaced', cause };
  }
  const synced = syncDirectorySync(path.dirname(write.path), fileSystem);
  return synced.kind === 'done'
    ? { kind: 'replaced' }
    : { kind: 'replaced-unsynced', cause: synced.cause };
};

export const replaceStateFile = async (
  write: StateFileWrite,
  fileSystem: AsyncStateFileSystem = nodeAsyncStateFileSystem,
): Promise<StateFileReplacement> => {
  const temporaryPath = temporaryPathFor(write);
  const staged = await stage(write, temporaryPath, fileSystem);
  if (staged.kind === 'failed') return { kind: 'not-replaced', cause: staged.cause };
  try {
    await fileSystem.rename(temporaryPath, write.path);
  } catch (cause) {
    await removeTemporary(temporaryPath);
    return { kind: 'not-replaced', cause };
  }
  const synced = await syncDirectory(path.dirname(write.path), fileSystem);
  return synced.kind === 'done'
    ? { kind: 'replaced' }
    : { kind: 'replaced-unsynced', cause: synced.cause };
};

const linkedCreation = (cause: unknown): StateFileCreation =>
  errorCode(cause) === 'EEXIST' ? { kind: 'exists' } : { kind: 'not-created', cause };

export const createStateFileSync = (
  write: StateFileWrite,
  fileSystem: StateFileSystem = nodeStateFileSystem,
): StateFileCreation => {
  const temporaryPath = temporaryPathFor(write);
  const staged = stageSync(write, temporaryPath, fileSystem);
  if (staged.kind === 'failed') return { kind: 'not-created', cause: staged.cause };
  try {
    fileSystem.linkSync(temporaryPath, write.path);
  } catch (cause) {
    return linkedCreation(cause);
  } finally {
    removeTemporarySync(temporaryPath);
  }
  const synced = syncDirectorySync(path.dirname(write.path), fileSystem);
  return synced.kind === 'done'
    ? { kind: 'created' }
    : { kind: 'created-unsynced', cause: synced.cause };
};

export const createStateFile = async (
  write: StateFileWrite,
  fileSystem: AsyncStateFileSystem = nodeAsyncStateFileSystem,
): Promise<StateFileCreation> => {
  const temporaryPath = temporaryPathFor(write);
  const staged = await stage(write, temporaryPath, fileSystem);
  if (staged.kind === 'failed') return { kind: 'not-created', cause: staged.cause };
  try {
    await fileSystem.link(temporaryPath, write.path);
  } catch (cause) {
    return linkedCreation(cause);
  } finally {
    await removeTemporary(temporaryPath);
  }
  const synced = await syncDirectory(path.dirname(write.path), fileSystem);
  return synced.kind === 'done'
    ? { kind: 'created' }
    : { kind: 'created-unsynced', cause: synced.cause };
};

export const requireReplaced = (replaced: StateFileReplacement): void => {
  if (replaced.kind !== 'replaced') throw replaced.cause;
};

export const requireCreated = (created: StateFileCreation): 'created' | 'exists' => {
  if (created.kind === 'created' || created.kind === 'exists') return created.kind;
  throw created.cause;
};
