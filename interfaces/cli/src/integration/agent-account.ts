import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { Writable, type Readable } from 'node:stream';
import { SYSTEM_INSTALLATION, systemAgentConfigDirectory } from '@stendar/control/lifecycle';
import {
  unreadableReasons,
  type CredentialStore,
  type CredentialStoreOpen,
  type CredentialStoreWrite,
  type DirectorySync,
  type FileRemoval,
  type PreviousFile,
  type RemoteCredentialStore,
  type TokenReplacement,
} from './credential-store.js';
import { remoteTokenArgument } from './credential-writer.js';
import { internalProgramLaunch } from '../release/internal-program.js';
import { errnoCodeOf } from './errno.js';
import type { NotPromise } from './execute.js';
import type { LockRelease } from './process-lock.js';
import type { RemoteTokenHolder } from './remote-token-report.js';
import { addToClientGroup } from './installation-changes.js';
import type { SystemHost } from './system-install.js';

export interface CredentialAccount {
  readonly uid: number;
  readonly gid: number;
  readonly home: string;
}

export interface AgentAccount extends CredentialAccount {
  readonly groups: readonly string[];
  readonly serviceUid: number | undefined;
}

export interface AgentAccounts {
  readonly lookup: (name: string) => Promise<AgentAccount | undefined>;
  readonly addToClientGroup: (name: string) => Promise<boolean>;
}

const privilegedAccountGroups: readonly string[] = Object.freeze([
  'sudo',
  'wheel',
  'adm',
  'docker',
  'lxd',
]);

const privilegedGroupsOf = (groups: readonly string[]): readonly string[] =>
  groups.filter((group) => privilegedAccountGroups.includes(group));

export interface AgentAccountRequest {
  readonly name: string;
  readonly acceptPrivileged: boolean;
}

export type AgentAccountAdmission =
  | { readonly kind: 'admitted'; readonly account: AgentAccount }
  | { readonly kind: 'refused'; readonly code: string; readonly message: string };

export const lookUpAgentAccount = async (
  accounts: AgentAccounts | undefined,
  name: string,
): Promise<AgentAccountAdmission> => {
  const account = await accounts?.lookup(name);
  if (account === undefined) {
    return {
      kind: 'refused',
      code: 'ACCOUNT_UNKNOWN',
      message: `There is no Linux account named ${name}.`,
    };
  }
  if (account.uid === 0) {
    return {
      kind: 'refused',
      code: 'ACCOUNT_ROOT',
      message:
        'An agent must not run as root, which can read every Stendar file. Create an account for the agent and name it with --for-user.',
    };
  }
  if (account.uid === account.serviceUid || name === SYSTEM_INSTALLATION.serviceAccount) {
    return {
      kind: 'refused',
      code: 'ACCOUNT_SERVICE',
      message: `An agent must not run as the ${SYSTEM_INSTALLATION.serviceAccount} account, which can read custody and every credential. Create an account for the agent and name it with --for-user.`,
    };
  }
  return { kind: 'admitted', account };
};

export const admitAgentAccount = async (
  accounts: AgentAccounts | undefined,
  request: AgentAccountRequest,
  warn: (line: string) => void,
): Promise<AgentAccountAdmission> => {
  const looked = await lookUpAgentAccount(accounts, request.name);
  if (looked.kind === 'refused') return looked;
  const privileged = privilegedGroupsOf(looked.account.groups);
  if (privileged.length > 0) {
    const risk = `${request.name} is in ${privileged.join(', ')}, so an agent running as it can become root and read custody and every credential.`;
    if (!request.acceptPrivileged) {
      return {
        kind: 'refused',
        code: 'ACCOUNT_PRIVILEGED',
        message: `${risk} Use an account outside those groups, or accept the risk with --accept-privileged-account.`,
      };
    }
    warn(`${risk} Continuing because of --accept-privileged-account.\n`);
  }
  if ((await accounts?.addToClientGroup(request.name)) !== true) {
    return {
      kind: 'refused',
      code: 'CLIENT_GROUP_UNCHANGED',
      message: `Stendar could not add ${request.name} to the ${SYSTEM_INSTALLATION.clientGroup} group.`,
    };
  }
  return looked;
};

const passwdEntry = (
  stdout: string,
): { readonly uid: number; readonly gid: number; readonly home: string } | undefined => {
  const fields = stdout.trim().split(':');
  const uid = Number(fields[2]);
  const gid = Number(fields[3]);
  const home = fields[5] ?? '';
  if (!Number.isSafeInteger(uid) || uid < 0 || !Number.isSafeInteger(gid) || gid < 0) {
    return undefined;
  }
  if (!path.posix.isAbsolute(home) || home === '/') return undefined;
  return { uid, gid, home };
};

const clientGroupMembers = async (host: SystemHost): Promise<readonly string[] | undefined> => {
  const group = await host.computer.ask(['getent', 'group', SYSTEM_INSTALLATION.clientGroup]);
  if (group.code !== 0) return undefined;
  return (group.stdout.trim().split(':')[3] ?? '').split(',').filter((member) => member.length > 0);
};

export const clientAccountTokenHolders = async (
  host: SystemHost,
): Promise<readonly RemoteTokenHolder[] | undefined> => {
  if (host.uid() !== host.superuser) return undefined;
  const members = await clientGroupMembers(host);
  if (members === undefined) return undefined;
  const holders: RemoteTokenHolder[] = [];
  for (const name of members) {
    const user = await host.computer.ask(['getent', 'passwd', name]);
    const entry = user.code === 0 ? passwdEntry(user.stdout) : undefined;
    if (entry === undefined) return undefined;
    holders.push({
      configDirectory: systemAgentConfigDirectory(entry.home),
      ownerUid: entry.uid,
      account: name,
    });
  }
  return holders;
};

export const systemAgentAccounts = (host: SystemHost): AgentAccounts => ({
  lookup: async (name): Promise<AgentAccount | undefined> => {
    const user = await host.computer.ask(['getent', 'passwd', name]);
    const entry = user.code === 0 ? passwdEntry(user.stdout) : undefined;
    if (entry === undefined) return undefined;
    const groups = await host.computer.ask(['id', '-Gn', name]);
    if (groups.code !== 0) return undefined;
    const service = await host.computer.ask([
      'getent',
      'passwd',
      SYSTEM_INSTALLATION.serviceAccount,
    ]);
    return {
      ...entry,
      groups: groups.stdout
        .trim()
        .split(/\s+/u)
        .filter((group) => group.length > 0),
      serviceUid: service.code === 0 ? passwdEntry(service.stdout)?.uid : undefined,
    };
  },
  addToClientGroup: (name) => addToClientGroup(host, name),
});

interface EntryOwnership {
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
}

interface ProtectedEntry {
  readonly ownership: EntryOwnership;
  readonly ancestors: readonly EntryOwnership[];
}

export type ProtectedTree =
  | { readonly kind: 'read'; readonly root: string; readonly entries: readonly ProtectedEntry[] }
  | { readonly kind: 'unreadable'; readonly root: string; readonly cause: Error };

const protectedTreeEntryLimit = 10_000;

const asError = (cause: unknown): Error =>
  cause instanceof Error
    ? cause
    : new Error('the protected directory could not be read', { cause });

export interface ProtectedTreeFileSystem {
  readonly lstatSync: typeof lstatSync;
  readonly readdirSync: (directory: string) => readonly string[];
}

const nodeProtectedTreeFileSystem: ProtectedTreeFileSystem = {
  lstatSync,
  readdirSync: (directory) => readdirSync(directory),
};

export const readProtectedTree = (
  root: string,
  fileSystem: ProtectedTreeFileSystem = nodeProtectedTreeFileSystem,
): ProtectedTree => {
  const entries: ProtectedEntry[] = [];
  const visit = (entry: string, ancestors: readonly EntryOwnership[]): void => {
    const stats = fileSystem.lstatSync(entry);
    if (stats.isSymbolicLink()) return;
    const ownership = { uid: stats.uid, gid: stats.gid, mode: stats.mode };
    entries.push({ ownership, ancestors });
    if (entries.length > protectedTreeEntryLimit) {
      throw new Error(`${root} holds more than ${String(protectedTreeEntryLimit)} entries`);
    }
    if (!stats.isDirectory()) return;
    for (const child of fileSystem.readdirSync(entry)) {
      visit(path.join(entry, child), [...ancestors, ownership]);
    }
  };
  try {
    visit(root, []);
    return { kind: 'read', root, entries };
  } catch (cause) {
    if (entries.length === 0 && errnoCodeOf(cause) === 'ENOENT') {
      return { kind: 'read', root, entries: [] };
    }
    return { kind: 'unreadable', root, cause: asError(cause) };
  }
};

export interface ClientAccountReport {
  readonly name: string;
  readonly root: boolean;
  readonly privilegedGroups: readonly string[];
  readonly readableDirectories: readonly string[];
}

export type ClientAccountsReport =
  | { readonly kind: 'reported'; readonly accounts: readonly ClientAccountReport[] }
  | { readonly kind: 'unknown' };

interface AccountIds {
  readonly uid: number;
  readonly gids: readonly number[];
}

const permits = (entry: EntryOwnership, account: AccountIds, bits: number): boolean =>
  account.uid === 0 ||
  (entry.mode & bits) !== 0 ||
  (entry.uid === account.uid && (entry.mode & (bits << 6)) !== 0) ||
  (account.gids.includes(entry.gid) && (entry.mode & (bits << 3)) !== 0);

const otherRead = 0o004;
const otherSearch = 0o001;

const reachableAndReadable = (entry: ProtectedEntry, account: AccountIds): boolean =>
  permits(entry.ownership, account, otherRead) &&
  entry.ancestors.every((ancestor) => permits(ancestor, account, otherSearch));

const words = (stdout: string): readonly string[] =>
  stdout
    .trim()
    .split(/\s+/u)
    .filter((word) => word.length > 0);

export const reportClientAccounts = async (input: {
  readonly host: SystemHost;
  readonly protectedTrees: readonly ProtectedTree[];
}): Promise<ClientAccountsReport> => {
  const trees: { readonly root: string; readonly entries: readonly ProtectedEntry[] }[] = [];
  for (const tree of input.protectedTrees) {
    if (tree.kind === 'unreadable') return { kind: 'unknown' };
    trees.push(tree);
  }
  const members = await clientGroupMembers(input.host);
  if (members === undefined) return { kind: 'unknown' };
  const accounts: ClientAccountReport[] = [];
  for (const name of members) {
    const user = await input.host.computer.ask(['getent', 'passwd', name]);
    const uid = user.code === 0 ? Number(user.stdout.trim().split(':')[2]) : Number.NaN;
    const ids = await input.host.computer.ask(['id', '-G', name]);
    const names = await input.host.computer.ask(['id', '-Gn', name]);
    if (!Number.isSafeInteger(uid) || ids.code !== 0 || names.code !== 0) {
      return { kind: 'unknown' };
    }
    const account = { uid, gids: words(ids.stdout).map(Number) };
    accounts.push({
      name,
      root: uid === 0,
      privilegedGroups: privilegedGroupsOf(words(names.stdout)),
      readableDirectories: trees
        .filter((tree) => tree.entries.some((entry) => reachableAndReadable(entry, account)))
        .map((tree) => tree.root),
    });
  }
  return { kind: 'reported', accounts };
};

export interface CredentialWriterTarget extends CredentialAccount {
  readonly name: string;
  readonly path: string;
}

export interface RemoteWriterTarget extends CredentialWriterTarget {
  readonly tokenPath: string;
}

export type SpawnCredentialWriter = (target: CredentialWriterTarget) => ChildProcess;

export type SpawnRemoteWriter = (target: RemoteWriterTarget) => ChildProcess;

const spawnWriterAs = (
  target: CredentialWriterTarget,
  args: readonly string[],
  stdin: 'ignore' | 'pipe',
): ChildProcess => {
  const launch = internalProgramLaunch('credential-writer', [target.name, target.path, ...args]);
  return spawn(launch.command, [...launch.args], {
    uid: target.uid,
    gid: target.gid,
    cwd: '/',
    env: { HOME: target.home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    stdio: [stdin, 'pipe', 'ignore', 'pipe'],
  });
};

const spawnCredentialWriter: SpawnCredentialWriter = (target) =>
  spawnWriterAs(target, [], 'ignore');

const spawnRemoteWriter: SpawnRemoteWriter = (target) =>
  spawnWriterAs(target, [remoteTokenArgument, target.tokenPath], 'pipe');

const ownField = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;

type WriterLine =
  | { readonly kind: 'message'; readonly message: unknown }
  | { readonly kind: 'no-readable-answer' };

const noMessage: WriterLine = { kind: 'no-readable-answer' };

const writerLine = (line: string | undefined): WriterLine => {
  if (line === undefined) return noMessage;
  try {
    return { kind: 'message', message: JSON.parse(line) };
  } catch {
    return noMessage;
  }
};

const controlCharacter = /[\u0000-\u001f\u007f-\u009f]/u;

const shortText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length <= 512 && !controlCharacter.test(value)
    ? value
    : undefined;

const previousOf = (value: unknown): PreviousFile | undefined => {
  const kind = ownField(value, 'kind');
  if (kind === 'absent') return { kind: 'absent' };
  if (kind === 'unreadable') {
    const reason = unreadableReasons.find((known) => known === ownField(value, 'reason'));
    return reason === undefined ? undefined : { kind: 'unreadable', reason };
  }
  const credentialId = ownField(value, 'credentialId');
  return kind === 'held' &&
    typeof credentialId === 'string' &&
    /^ncr_[0-9a-f]{32}$/u.test(credentialId)
    ? { kind: 'held', credentialId }
    : undefined;
};

const currentOf = (line: string | undefined): PreviousFile | undefined => {
  const read = writerLine(line);
  return read.kind === 'message' ? previousOf(read.message) : undefined;
};

const openedOf = (line: string | undefined): CredentialStoreOpen | undefined => {
  const read = writerLine(line);
  if (read.kind === 'no-readable-answer') return undefined;
  const { message } = read;
  const kind = ownField(message, 'kind');
  const text = shortText(ownField(message, 'message'));
  const code = shortText(ownField(message, 'code'));
  if (kind === 'ready') {
    const previous = previousOf(ownField(message, 'previous'));
    return previous === undefined ? undefined : { kind: 'ready', previous };
  }
  if (kind === 'busy') return { kind: 'busy' };
  if ((kind === 'unsafe' || kind === 'lock-unreadable') && text !== undefined) {
    return { kind, message: text };
  }
  return kind === 'lock-failed' && code !== undefined ? { kind, code } : undefined;
};

const directorySyncOf = (value: unknown): DirectorySync | undefined => {
  const kind = ownField(value, 'kind');
  if (kind === 'synced') return { kind: 'synced' };
  const code = shortText(ownField(value, 'code'));
  return kind === 'failed' && code !== undefined ? { kind: 'failed', code } : undefined;
};

const writtenOf = (line: string | undefined): CredentialStoreWrite | undefined => {
  const read = writerLine(line);
  if (read.kind === 'no-readable-answer') return undefined;
  const { message } = read;
  const kind = ownField(message, 'kind');
  if (kind === 'written') {
    const directorySync = directorySyncOf(ownField(message, 'directorySync'));
    return directorySync === undefined ? undefined : { kind: 'written', directorySync };
  }
  const text = shortText(ownField(message, 'message'));
  return kind === 'unwritable' && text !== undefined ? { kind, message: text } : undefined;
};

const writerStopped = 'the credential writer for that account stopped without a readable answer';

const lockReleaseOf = (line: string | undefined): LockRelease | undefined => {
  const read = writerLine(line);
  if (read.kind === 'no-readable-answer') return undefined;
  const release = ownField(read.message, 'lockRelease');
  const kind = ownField(release, 'kind');
  if (kind === 'released') return { kind };
  const detail = shortText(ownField(release, 'detail'));
  return kind === 'failed' && detail !== undefined ? { kind, detail } : undefined;
};

interface WriterChannel {
  readonly answer: () => Promise<string | undefined>;
  readonly opened: () => Promise<CredentialStoreOpen>;
  readonly lockRelease: () => Promise<LockRelease>;
}

const writerChannel = (stdout: Readable | null): WriterChannel => {
  const nextLine = stdout === null ? () => Promise.resolve(undefined) : lineReader(stdout);
  let holdsLock = false;
  let reported: LockRelease | undefined;
  const answer = async (): Promise<string | undefined> => {
    if (reported !== undefined) return undefined;
    const line = await nextLine();
    reported = lockReleaseOf(line);
    return reported === undefined ? line : undefined;
  };
  return {
    answer,
    opened: async () => {
      const opened = openedOf(await answer()) ?? { kind: 'unsafe', message: writerStopped };
      holdsLock = opened.kind === 'ready';
      return opened;
    },
    lockRelease: async () => {
      if (!holdsLock) return reported ?? { kind: 'released' };
      let unread = await answer();
      while (unread !== undefined) unread = await answer();
      return reported ?? { kind: 'failed', detail: writerStopped };
    },
  };
};

const unopenedChannel: WriterChannel = {
  answer: () => Promise.resolve(undefined),
  opened: () => Promise.resolve({ kind: 'unsafe', message: writerStopped }),
  lockRelease: () => Promise.resolve({ kind: 'released' }),
};

const writerLineLimit = 4096;

const lineReader = (stream: Readable): (() => Promise<string | undefined>) => {
  let buffered = '';
  let ended = false;
  let waiting: (() => void) | undefined;
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffered += chunk;
    if (buffered.length > writerLineLimit && !buffered.includes('\n')) stream.destroy();
    waiting?.();
  });
  const finish = (): void => {
    ended = true;
    waiting?.();
  };
  stream.once('end', finish);
  stream.once('close', finish);
  stream.once('error', finish);
  return async () => {
    for (;;) {
      const newline = buffered.indexOf('\n');
      if (newline !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        return line;
      }
      if (ended) return undefined;
      await new Promise<void>((resolve) => {
        waiting = resolve;
      });
      waiting = undefined;
    }
  };
};

const endsOnError = (stream: Writable): Writable =>
  stream.on('error', () => {
    stream.destroy();
  });

export const accountCredentialStore = (
  target: CredentialWriterTarget,
  spawnWriter: SpawnCredentialWriter = spawnCredentialWriter,
): CredentialStore => {
  let secretInput: Writable | undefined;
  let exited: Promise<void> | undefined;
  let channel = unopenedChannel;
  return {
    open: async (): Promise<CredentialStoreOpen> => {
      const started = spawnWriter(target);
      const input = started.stdio[3];
      secretInput = input instanceof Writable ? endsOnError(input) : undefined;
      exited = new Promise((resolve) => {
        started.once('close', () => resolve());
        started.once('error', () => resolve());
      });
      channel = writerChannel(started.stdout);
      return channel.opened();
    },
    write: async (secret): Promise<CredentialStoreWrite> => {
      if (secretInput === undefined || !secretInput.writable) {
        return { kind: 'unwritable', message: writerStopped };
      }
      secretInput.end(secret);
      return writtenOf(await channel.answer()) ?? { kind: 'unwritable', message: writerStopped };
    },
    close: async () => {
      if (secretInput !== undefined && secretInput.writable) secretInput.end();
      const released = await channel.lockRelease();
      await exited;
      return released;
    },
  };
};

const fileRemovalOf = (line: string | undefined): FileRemoval | undefined => {
  const read = writerLine(line);
  if (read.kind === 'no-readable-answer') return undefined;
  const { message } = read;
  const kind = ownField(message, 'kind');
  if (kind === 'absent') return { kind: 'absent' };
  if (kind === 'removed') {
    const directorySync = directorySyncOf(ownField(message, 'directorySync'));
    return directorySync === undefined ? undefined : { kind: 'removed', directorySync };
  }
  const code = shortText(ownField(message, 'code'));
  return kind === 'failed' && code !== undefined ? { kind, code } : undefined;
};

const replacementOf = (line: string | undefined): TokenReplacement | undefined => {
  const read = writerLine(line);
  if (read.kind === 'no-readable-answer') return undefined;
  const { message } = read;
  const kind = ownField(message, 'kind');
  if (kind === 'replaced') {
    const directorySync = directorySyncOf(ownField(message, 'directorySync'));
    return directorySync === undefined ? undefined : { kind: 'replaced', directorySync };
  }
  const text = shortText(ownField(message, 'message'));
  return kind === 'unwritable' && text !== undefined ? { kind, message: text } : undefined;
};

export const accountRemoteStore = (
  target: RemoteWriterTarget,
  spawnWriter: SpawnRemoteWriter = spawnRemoteWriter,
): RemoteCredentialStore => {
  let requests: Writable | undefined;
  let secretInput: Writable | undefined;
  let exited: Promise<void> | undefined;
  let channel = unopenedChannel;
  const ask = async <T>(request: NotPromise<T>): Promise<string | undefined> => {
    if (requests === undefined || !requests.writable) return undefined;
    requests.write(`${JSON.stringify(request)}\n`);
    return channel.answer();
  };
  return {
    open: async (): Promise<CredentialStoreOpen> => {
      const started = spawnWriter(target);
      const input = started.stdio[3];
      secretInput = input instanceof Writable ? endsOnError(input) : undefined;
      requests = started.stdin === null ? undefined : endsOnError(started.stdin);
      exited = new Promise((resolve) => {
        started.once('close', () => resolve());
        started.once('error', () => resolve());
      });
      channel = writerChannel(started.stdout);
      return channel.opened();
    },
    write: async (secret): Promise<CredentialStoreWrite> => {
      if (secretInput === undefined || !secretInput.writable) {
        return { kind: 'unwritable', message: writerStopped };
      }
      if (requests === undefined || !requests.writable) {
        return { kind: 'unwritable', message: writerStopped };
      }
      requests.write(`${JSON.stringify({ op: 'write' })}\n`);
      secretInput.end(secret);
      return writtenOf(await channel.answer()) ?? { kind: 'unwritable', message: writerStopped };
    },
    currentCredential: async () =>
      currentOf(await ask({ op: 'current' })) ?? {
        kind: 'unreadable',
        reason: 'read-failed',
      },
    replaceToken: async (contents) =>
      replacementOf(await ask({ op: 'replace-token', contents })) ?? {
        kind: 'unwritable',
        message: writerStopped,
      },
    removeFile: async (file) =>
      fileRemovalOf(await ask({ op: 'remove', file })) ?? { kind: 'failed', code: writerStopped },
    close: async () => {
      if (secretInput !== undefined && secretInput.writable) secretInput.end();
      if (requests !== undefined && requests.writable) requests.end();
      const released = await channel.lockRelease();
      await exited;
      return released;
    },
  };
};
