import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { FORMATTED_CREDENTIAL_SECRET_PATTERN } from '@stendar/control/contracts';
import {
  AGENT_CREDENTIAL_FILE_MAXIMUM_BYTES,
  agentCredentialFileSecret,
  type AgentCredentialFile,
  type AgentRemoteTokenFile,
} from '@stendar/control/lifecycle';
import {
  replaceStateFileSync,
  StateFileShortWrite,
  type StateFileSystem,
} from '@stendar/control/resources/state-file';
import { HeldProcessLock, ProcessLockUnreadable } from './process-lock.js';

export const errorCode = (cause: unknown): string =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : 'unknown';

export const unreadableReasons = [
  'symbolic-link',
  'not-a-regular-file',
  'too-large',
  'unrecognized',
  'read-failed',
] as const;

export type UnreadableReason = (typeof unreadableReasons)[number];

export type PreviousFile =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly reason: UnreadableReason }
  | { readonly kind: 'held'; readonly credentialId: string };

const previousFileOpenReason = (cause: unknown): PreviousFile => {
  const code = errorCode(cause);
  if (code === 'ENOENT') return { kind: 'absent' };
  return { kind: 'unreadable', reason: code === 'ELOOP' ? 'symbolic-link' : 'read-failed' };
};

const heldCredential = (fd: number): PreviousFile => {
  if (!fstatSync(fd).isFile()) return { kind: 'unreadable', reason: 'not-a-regular-file' };
  const buffer = Buffer.alloc(AGENT_CREDENTIAL_FILE_MAXIMUM_BYTES + 1);
  try {
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > AGENT_CREDENTIAL_FILE_MAXIMUM_BYTES)
      return { kind: 'unreadable', reason: 'too-large' };
    const secret = agentCredentialFileSecret(buffer.subarray(0, bytes).toString('utf8'));
    const credentialId =
      secret === undefined ? undefined : FORMATTED_CREDENTIAL_SECRET_PATTERN.exec(secret)?.[1];
    return credentialId === undefined
      ? { kind: 'unreadable', reason: 'unrecognized' }
      : { kind: 'held', credentialId };
  } finally {
    buffer.fill(0);
  }
};

const previousFile = (lock: HeldProcessLock, file: AgentCredentialFile): PreviousFile => {
  lock.requireFor(setupLockPath(file));
  return credentialFileState(file);
};

export const credentialFileState = (file: AgentCredentialFile): PreviousFile => {
  let fd: number;
  try {
    fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (cause) {
    return previousFileOpenReason(cause);
  }
  try {
    return heldCredential(fd);
  } catch {
    return { kind: 'unreadable', reason: 'read-failed' };
  } finally {
    closeSync(fd);
  }
};

class CredentialFileUnwritable extends Error {
  override readonly name = 'CredentialFileUnwritable';
}

const ownerOnlyDirectory = (directory: string): number => {
  mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (cause) {
    if (errorCode(cause) !== 'EEXIST') throw cause;
  }
  let fd: number;
  try {
    fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (cause) {
    throw new CredentialFileUnwritable(`${directory} is not a directory`, { cause });
  }
  try {
    const stats = fstatSync(fd);
    if (stats.uid !== process.getuid?.()) {
      throw new CredentialFileUnwritable(`${directory} belongs to another user`);
    }
    if ((stats.mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
    if ((fstatSync(fd).mode & 0o077) !== 0) {
      throw new CredentialFileUnwritable(`${directory} cannot hold owner-only permissions`);
    }
    return fd;
  } catch (cause) {
    closeSync(fd);
    throw cause;
  }
};

export type DirectorySync =
  | { readonly kind: 'synced' }
  | { readonly kind: 'failed'; readonly code: string };

const replaceOwnerOnlyFile = (
  lock: HeldProcessLock,
  fileSystem: StateFileSystem,
  file: AgentCredentialFile,
  target: string,
  contents: string,
): DirectorySync => {
  lock.requireFor(setupLockPath(file));
  const bytes = Buffer.from(contents, 'utf8');
  try {
    const replaced = replaceStateFileSync(
      { path: target, contents: bytes, mode: 0o600 },
      fileSystem,
    );
    if (replaced.kind === 'not-replaced') throw replaced.cause;
    return replaced.kind === 'replaced'
      ? { kind: 'synced' }
      : { kind: 'failed', code: errorCode(replaced.cause) };
  } finally {
    bytes.fill(0);
  }
};

export type FileRemoval =
  | { readonly kind: 'removed'; readonly directorySync: DirectorySync }
  | { readonly kind: 'absent' }
  | { readonly kind: 'failed'; readonly code: string };

const removeOwnerOnlyFile = (
  lock: HeldProcessLock,
  fileSystem: StateFileSystem,
  file: AgentCredentialFile,
  directoryFd: number,
  target: string,
): FileRemoval => {
  lock.requireFor(setupLockPath(file));
  try {
    rmSync(target);
  } catch (cause) {
    const code = errorCode(cause);
    return code === 'ENOENT' ? { kind: 'absent' } : { kind: 'failed', code };
  }
  try {
    fileSystem.fsyncSync(directoryFd);
    return { kind: 'removed', directorySync: { kind: 'synced' } };
  } catch (cause) {
    return { kind: 'removed', directorySync: { kind: 'failed', code: errorCode(cause) } };
  }
};

class SetupInProgress extends Error {
  override readonly name = 'SetupInProgress';
}

export const setupLockPath = (file: AgentCredentialFile): string =>
  path.join(file.directory, `.${path.basename(file.path)}.lock`);

const attemptSetupLock = (file: AgentCredentialFile) =>
  HeldProcessLock.acquire(setupLockPath(file), {
    label: 'stendar mcp lock',
    holder: 'stendar mcp command',
    held: () => new SetupInProgress(),
  }).then(
    (lock) => ({ kind: 'held' as const, lock }),
    (cause: unknown) => {
      if (cause instanceof SetupInProgress) return { kind: 'busy' as const };
      if (cause instanceof ProcessLockUnreadable) {
        return { kind: 'unreadable' as const, message: cause.message };
      }
      return { kind: 'failed' as const, cause };
    },
  );

export type CredentialStoreOpen =
  | { readonly kind: 'ready'; readonly previous: PreviousFile }
  | { readonly kind: 'unsafe'; readonly message: string }
  | { readonly kind: 'busy' }
  | { readonly kind: 'lock-unreadable'; readonly message: string }
  | { readonly kind: 'lock-failed'; readonly code: string };

export type CredentialStoreWrite =
  | { readonly kind: 'written'; readonly directorySync: DirectorySync }
  | { readonly kind: 'unwritable'; readonly message: string };

export interface CredentialStore {
  readonly open: () => Promise<CredentialStoreOpen>;
  readonly write: (secret: string) => Promise<CredentialStoreWrite>;
  readonly close: () => Promise<void>;
}

export type TokenReplacement =
  | { readonly kind: 'replaced'; readonly directorySync: DirectorySync }
  | { readonly kind: 'unwritable'; readonly message: string };

export const remoteFiles = ['token', 'credential'] as const;

export type RemoteFile = (typeof remoteFiles)[number];

export interface RemoteCredentialStore extends CredentialStore {
  readonly currentCredential: () => Promise<PreviousFile>;
  readonly replaceToken: (contents: string) => Promise<TokenReplacement>;
  readonly removeFile: (file: RemoteFile) => Promise<FileRemoval>;
}

export const unwritableMessage = (cause: unknown): string =>
  cause instanceof CredentialFileUnwritable || cause instanceof StateFileShortWrite
    ? cause.message
    : errorCode(cause);

interface OpenedStore {
  readonly lock: HeldProcessLock;
  readonly directoryFd: number;
}

const ownerOnlyStore = (
  file: AgentCredentialFile,
  fileSystem: StateFileSystem,
): { readonly store: CredentialStore; readonly opened: () => OpenedStore } => {
  let directoryFd: number | undefined;
  let lock: HeldProcessLock | undefined;
  const opened = (): OpenedStore => {
    if (lock === undefined || directoryFd === undefined) {
      throw new CredentialFileUnwritable('the credential directory is not open');
    }
    return { lock, directoryFd };
  };
  const store: CredentialStore = {
    open: async () => {
      try {
        directoryFd = ownerOnlyDirectory(file.directory);
      } catch (cause) {
        return { kind: 'unsafe', message: unwritableMessage(cause) };
      }
      const attempt = await attemptSetupLock(file);
      if (attempt.kind === 'busy') return { kind: 'busy' };
      if (attempt.kind === 'unreadable') {
        return { kind: 'lock-unreadable', message: attempt.message };
      }
      if (attempt.kind === 'failed') return { kind: 'lock-failed', code: errorCode(attempt.cause) };
      lock = attempt.lock;
      return { kind: 'ready', previous: previousFile(lock, file) };
    },
    write: (secret) => {
      try {
        return Promise.resolve({
          kind: 'written',
          directorySync: replaceOwnerOnlyFile(
            opened().lock,
            fileSystem,
            file,
            file.path,
            `${secret}\n`,
          ),
        });
      } catch (cause) {
        return Promise.resolve({ kind: 'unwritable', message: unwritableMessage(cause) });
      }
    },
    close: async () => {
      const releasing = lock;
      lock = undefined;
      if (releasing !== undefined) await releasing.release();
      if (directoryFd !== undefined) closeSync(directoryFd);
      directoryFd = undefined;
    },
  };
  return { store, opened };
};

export const localCredentialStore = (
  file: AgentCredentialFile,
  fileSystem: StateFileSystem,
): CredentialStore => ownerOnlyStore(file, fileSystem).store;

export const localRemoteStore = (
  file: AgentCredentialFile,
  tokenFile: AgentRemoteTokenFile,
  fileSystem: StateFileSystem,
): RemoteCredentialStore => {
  if (tokenFile.directory !== file.directory || path.dirname(tokenFile.path) !== file.directory) {
    throw new TypeError('the remote token file must sit beside its credential file');
  }
  const { store, opened } = ownerOnlyStore(file, fileSystem);
  const paths: Readonly<Record<RemoteFile, string>> = {
    token: tokenFile.path,
    credential: file.path,
  };
  return {
    ...store,
    currentCredential: () => Promise.resolve(previousFile(opened().lock, file)),
    replaceToken: (contents) => {
      try {
        return Promise.resolve({
          kind: 'replaced',
          directorySync: replaceOwnerOnlyFile(
            opened().lock,
            fileSystem,
            file,
            tokenFile.path,
            contents,
          ),
        });
      } catch (cause) {
        return Promise.resolve({ kind: 'unwritable', message: unwritableMessage(cause) });
      }
    },
    removeFile: (which) => {
      try {
        const held = opened();
        return Promise.resolve(
          removeOwnerOnlyFile(held.lock, fileSystem, file, held.directoryFd, paths[which]),
        );
      } catch (cause) {
        return Promise.resolve({ kind: 'failed', code: unwritableMessage(cause) });
      }
    },
  };
};
