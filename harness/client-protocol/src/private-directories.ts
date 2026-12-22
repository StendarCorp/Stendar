import { closeSync, constants, fchmodSync, fstatSync, openSync, statSync } from 'node:fs';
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

export interface PrivateDirectory {
  readonly name: PrivateDirectoryName;
  readonly path: string;
  readonly refusedAccess: number;
}

export const privateDirectories = (
  layout: Pick<
    Extract<InstallationLayout, { readonly kind: 'located' }>,
    'profile' | 'stateDirectory' | 'configDirectory' | 'socketPath'
  >,
): readonly PrivateDirectory[] => {
  const ownerOnly = (name: PrivateDirectoryName, path: string): PrivateDirectory => ({
    name,
    path,
    refusedAccess: groupAndOtherAccess,
  });
  return [
    ownerOnly('state', layout.stateDirectory),
    ...(layout.configDirectory === layout.stateDirectory
      ? []
      : [ownerOnly('config', layout.configDirectory)]),
    ownerOnly('agent-credentials', agentCredentialDirectory(layout.configDirectory)),
    ownerOnly('audit-exports', join(layout.stateDirectory, AUDIT_EXPORT_DIRECTORY_NAME)),
    {
      name: 'socket',
      path: dirname(layout.socketPath),
      refusedAccess: layout.profile === 'system' ? groupWriteAndOtherAccess : groupAndOtherAccess,
    },
  ];
};

const letsOthersIn = (directory: PrivateDirectory): boolean => {
  try {
    return (statSync(directory.path).mode & directory.refusedAccess) !== 0;
  } catch {
    return false;
  }
};

export const openPrivateDirectories = (
  directories: readonly PrivateDirectory[],
): readonly PrivateDirectory[] =>
  process.getuid === undefined ? [] : directories.filter(letsOthersIn);

export type DirectoryClosing =
  | { readonly kind: 'closed'; readonly name: PrivateDirectoryName }
  | { readonly kind: 'left-open'; readonly name: PrivateDirectoryName; readonly code: string };

const closeToOthers = ({ name, path, refusedAccess }: PrivateDirectory): DirectoryClosing => {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const { mode, uid } = fstatSync(descriptor);
    if (uid !== process.getuid?.()) return { kind: 'left-open', name, code: 'EPERM' };
    fchmodSync(descriptor, mode & 0o7777 & ~refusedAccess);
    return { kind: 'closed', name };
  } catch (cause) {
    return { kind: 'left-open', name, code: fileErrorCode(cause) ?? 'unknown' };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
};

export const closePrivateDirectories = (
  directories: readonly PrivateDirectory[],
): readonly DirectoryClosing[] => openPrivateDirectories(directories).map(closeToOthers);
