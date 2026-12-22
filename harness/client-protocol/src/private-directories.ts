import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  statSync,
  type Stats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AUDIT_EXPORT_DIRECTORY_NAME } from '@stendar/control/audit';
import { agentCredentialDirectory, type InstallationLayout } from '@stendar/control/lifecycle';

const groupAndOtherAccess = 0o077;

export type PrivateDirectoryName =
  | 'state'
  | 'config'
  | 'agent-credentials'
  | 'audit-exports'
  | 'socket';

interface PrivateDirectory {
  readonly name: PrivateDirectoryName;
  readonly configured: string;
  readonly holds: readonly PrivateDirectory[];
}

export type PrivateDirectoryLayout =
  | Pick<
      Extract<InstallationLayout, { readonly kind: 'located' }>,
      'profile' | 'stateDirectory' | 'configDirectory' | 'socketPath'
    >
  | { readonly configDirectory: string };

const privateDirectories = (layout: PrivateDirectoryLayout): readonly PrivateDirectory[] => {
  const directory = (
    name: PrivateDirectoryName,
    configured: string,
    holds: readonly PrivateDirectory[] = [],
  ): PrivateDirectory => ({ name, configured, holds });
  const { configDirectory } = layout;
  const inConfig = [directory('agent-credentials', agentCredentialDirectory(configDirectory))];
  if (!('stateDirectory' in layout)) return [directory('config', configDirectory, inConfig)];
  const { stateDirectory } = layout;
  const socketDirectory = dirname(layout.socketPath);
  const socket = layout.profile === 'system' ? [] : [directory('socket', socketDirectory)];
  const socketInState = dirname(socketDirectory) === resolve(stateDirectory);
  const inState = [
    directory('audit-exports', join(stateDirectory, AUDIT_EXPORT_DIRECTORY_NAME)),
    ...(socketInState ? socket : []),
  ];
  return [
    ...(resolve(configDirectory) === resolve(stateDirectory)
      ? [directory('state', stateDirectory, [...inConfig, ...inState])]
      : [
          directory('state', stateDirectory, inState),
          directory('config', configDirectory, inConfig),
        ]),
    ...(socketInState ? [] : socket),
  ];
};

type DirectoryAccess = 'private' | 'open' | 'unconfirmed';

const accessOf = (
  { configured }: PrivateDirectory,
  entry: Stats,
  ownerUid: number | undefined,
): DirectoryAccess => {
  const reached = statSync(configured);
  if (
    !entry.isDirectory() ||
    entry.uid !== ownerUid ||
    entry.dev !== reached.dev ||
    entry.ino !== reached.ino
  ) {
    return 'unconfirmed';
  }
  return (entry.mode & groupAndOtherAccess) === 0 ? 'private' : 'open';
};

const inspected = (
  directory: PrivateDirectory,
  ownerUid: number | undefined,
): DirectoryAccess | 'absent' => {
  try {
    const entry = lstatSync(resolve(directory.configured), { throwIfNoEntry: false });
    return entry === undefined ? 'absent' : accessOf(directory, entry, ownerUid);
  } catch {
    return 'unconfirmed';
  }
};

const closed = (directory: PrivateDirectory, ownerUid: number | undefined): DirectoryAccess => {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      resolve(directory.configured),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const entry = fstatSync(descriptor);
    const access = accessOf(directory, entry, ownerUid);
    if (access !== 'open') return access;
    fchmodSync(descriptor, entry.mode & 0o7777 & ~groupAndOtherAccess);
    return 'private';
  } catch {
    return 'unconfirmed';
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
};

interface Visited {
  readonly name: PrivateDirectoryName;
  readonly found: DirectoryAccess;
  readonly left: DirectoryAccess;
}

const visit = (
  directories: readonly PrivateDirectory[],
  ownerUid: number | undefined,
  whenOpen: (directory: PrivateDirectory) => DirectoryAccess,
): readonly Visited[] =>
  directories.flatMap((directory) => {
    const found = inspected(directory, ownerUid);
    if (found === 'absent') return [];
    const left = found === 'open' ? whenOpen(directory) : found;
    const held = left === 'unconfirmed' ? [] : visit(directory.holds, ownerUid, whenOpen);
    return [{ name: directory.name, found, left }, ...held];
  });

export const inspectPrivateDirectories = (
  layout: PrivateDirectoryLayout,
  ownerUid: number | undefined,
): readonly { readonly name: PrivateDirectoryName; readonly access: DirectoryAccess }[] =>
  process.getuid === undefined
    ? []
    : visit(privateDirectories(layout), ownerUid, () => 'open').map(({ name, found }) => ({
        name,
        access: found,
      }));

export const closePrivateDirectories = (
  layout: PrivateDirectoryLayout,
): readonly { readonly name: PrivateDirectoryName; readonly outcome: 'closed' | 'left' }[] => {
  const ownerUid = process.getuid?.();
  if (ownerUid === undefined) return [];
  return visit(privateDirectories(layout), ownerUid, (directory) => closed(directory, ownerUid))
    .filter(({ found }) => found !== 'private')
    .map(({ name, left }) => ({ name, outcome: left === 'private' ? 'closed' : 'left' }));
};
