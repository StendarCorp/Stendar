import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { AUDIT_EXPORT_DIRECTORY_NAME } from '@stendar/control/audit';
import { agentCredentialDirectory, type InstallationLayout } from '@stendar/control/lifecycle';
import { fileErrorCode } from './daemon-log.js';

const groupAndOtherAccess = 0o077;
const groupWriteAndOtherAccess = 0o027;

export type PrivateDirectoryName =
  | 'state'
  | 'config'
  | 'agent-credentials'
  | 'audit-exports'
  | 'socket';

interface PrivateDirectory {
  readonly name: PrivateDirectoryName;
  readonly path: string;
  readonly within: PrivateDirectory | undefined;
  readonly readers: 'owner' | 'owner-and-clients';
}

export type PrivateDirectoryLayout = Pick<
  Extract<InstallationLayout, { readonly kind: 'located' }>,
  'profile' | 'stateDirectory' | 'configDirectory' | 'socketPath'
>;

export interface InstallationAccounts {
  readonly ownerUid: number | undefined;
  readonly clientGid: number | undefined;
}

export type UnsupportedDirectory =
  | 'link'
  | 'not-a-directory'
  | 'other-owner'
  | 'unsupported-enclosing-directory';

type DirectoryInspection =
  | { readonly kind: 'missing' }
  | { readonly kind: 'closed' }
  | { readonly kind: 'open' }
  | { readonly kind: 'unsupported'; readonly reason: UnsupportedDirectory }
  | { readonly kind: 'unverified'; readonly reason: string };

export interface InspectedDirectory {
  readonly name: PrivateDirectoryName;
  readonly path: string;
  readonly inspection: DirectoryInspection;
}

const privateDirectories = (layout: PrivateDirectoryLayout): readonly PrivateDirectory[] => {
  if (process.getuid === undefined) return [];
  const ownerOnly = (
    name: PrivateDirectoryName,
    path: string,
    within?: PrivateDirectory,
  ): PrivateDirectory => ({ name, path, within, readers: 'owner' });
  const state = ownerOnly('state', layout.stateDirectory);
  const config =
    layout.configDirectory === layout.stateDirectory
      ? state
      : ownerOnly('config', layout.configDirectory);
  const socketDirectory = dirname(layout.socketPath);
  return [
    ...new Set([state, config]),
    ownerOnly('agent-credentials', agentCredentialDirectory(layout.configDirectory), config),
    ownerOnly('audit-exports', join(layout.stateDirectory, AUDIT_EXPORT_DIRECTORY_NAME), state),
    {
      name: 'socket',
      path: socketDirectory,
      within: dirname(socketDirectory) === layout.stateDirectory ? state : undefined,
      readers: layout.profile === 'system' ? 'owner-and-clients' : 'owner',
    },
  ];
};

const refusedAccess = (
  directory: PrivateDirectory,
  { gid }: Pick<Stats, 'gid'>,
  { clientGid }: InstallationAccounts,
): number =>
  directory.readers === 'owner-and-clients' && gid === clientGid
    ? groupWriteAndOtherAccess
    : groupAndOtherAccess;

const inspectStats = (
  directory: PrivateDirectory,
  stats: Stats,
  accounts: InstallationAccounts,
): DirectoryInspection => {
  if (stats.isSymbolicLink()) return { kind: 'unsupported', reason: 'link' };
  if (!stats.isDirectory()) return { kind: 'unsupported', reason: 'not-a-directory' };
  if (accounts.ownerUid === undefined) return { kind: 'unverified', reason: 'owner-unknown' };
  if (stats.uid !== accounts.ownerUid) return { kind: 'unsupported', reason: 'other-owner' };
  if (directory.readers === 'owner-and-clients' && accounts.clientGid === undefined) {
    return { kind: 'unverified', reason: 'client-group-unknown' };
  }
  return (stats.mode & refusedAccess(directory, stats, accounts)) === 0
    ? { kind: 'closed' }
    : { kind: 'open' };
};

const inspectionFailure = (cause: unknown): DirectoryInspection => ({
  kind: 'unverified',
  reason: fileErrorCode(cause) ?? 'unknown',
});

const inspectDirectory = (
  directory: PrivateDirectory,
  enclosing: DirectoryInspection | undefined,
  accounts: InstallationAccounts,
): DirectoryInspection => {
  try {
    const stats = lstatSync(directory.path, { throwIfNoEntry: false });
    if (stats === undefined) return { kind: 'missing' };
    return enclosing === undefined || enclosing.kind === 'closed' || enclosing.kind === 'open'
      ? inspectStats(directory, stats, accounts)
      : { kind: 'unsupported', reason: 'unsupported-enclosing-directory' };
  } catch (cause) {
    return inspectionFailure(cause);
  }
};

const closeToOthers = (
  directory: PrivateDirectory,
  accounts: InstallationAccounts,
): DirectoryInspection => {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      directory.path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const stats = fstatSync(descriptor);
    const opened = inspectStats(directory, stats, accounts);
    if (opened.kind !== 'open') return opened;
    fchmodSync(descriptor, stats.mode & 0o7777 & ~refusedAccess(directory, stats, accounts));
    return { kind: 'closed' };
  } catch (cause) {
    return inspectionFailure(cause);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
};

const eachFromOutermost = <Result>(
  layout: PrivateDirectoryLayout,
  visit: (
    directory: PrivateDirectory,
    enclosing: DirectoryInspection | undefined,
  ) => { readonly inspection: DirectoryInspection; readonly result: Result },
): readonly Result[] => {
  const inspections = new Map<PrivateDirectory, DirectoryInspection>();
  return privateDirectories(layout).map((directory) => {
    const enclosing =
      directory.within === undefined ? undefined : inspections.get(directory.within);
    const { inspection, result } = visit(directory, enclosing);
    inspections.set(directory, inspection);
    return result;
  });
};

export const inspectPrivateDirectories = (
  layout: PrivateDirectoryLayout,
  accounts: InstallationAccounts,
): readonly InspectedDirectory[] =>
  eachFromOutermost(layout, (directory, enclosing) => {
    const inspection = inspectDirectory(directory, enclosing, accounts);
    return { inspection, result: { name: directory.name, path: directory.path, inspection } };
  });

export type DirectoryClosing =
  | { readonly kind: 'closed'; readonly name: PrivateDirectoryName }
  | { readonly kind: 'left'; readonly name: PrivateDirectoryName; readonly reason: string };

export const closePrivateDirectories = (
  layout: PrivateDirectoryLayout,
  accounts: InstallationAccounts,
): readonly DirectoryClosing[] =>
  eachFromOutermost<readonly DirectoryClosing[]>(layout, (directory, enclosing) => {
    const { name } = directory;
    const found = inspectDirectory(directory, enclosing, accounts);
    const inspection = found.kind === 'open' ? closeToOthers(directory, accounts) : found;
    if ('reason' in inspection) {
      return { inspection, result: [{ kind: 'left', name, reason: inspection.reason }] };
    }
    return { inspection, result: found.kind === 'open' ? [{ kind: 'closed', name }] : [] };
  }).flat();
