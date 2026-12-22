import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { AUDIT_EXPORT_DIRECTORY_NAME } from '@stendar/control/audit';
import {
  agentCredentialDirectory,
  type InstallationLayout,
  type InstallationProfile,
} from '@stendar/control/lifecycle';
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
  readonly within: string | undefined;
  readonly readers: 'owner' | 'owner-and-clients';
}

export type PrivateDirectoryLayout =
  | Pick<
      Extract<InstallationLayout, { readonly kind: 'located' }>,
      'profile' | 'stateDirectory' | 'configDirectory' | 'socketPath'
    >
  | { readonly configDirectory: string };

export interface InstallationAccounts {
  readonly ownerUid: number | undefined;
  readonly clientGid: number | undefined;
}

export const isServiceUid = (uid: number, superuser = 0): boolean => uid !== superuser;

export const installationAccounts = (
  profile: InstallationProfile,
  { uid, gid }: { readonly uid: number | undefined; readonly gid: number | undefined },
): InstallationAccounts => ({
  ownerUid: uid === undefined || (profile === 'system' && !isServiceUid(uid)) ? undefined : uid,
  clientGid: gid,
});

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

const namedEntry = (path: string): string => {
  const steps = path.split(sep);
  return (
    steps.slice(0, steps.findLastIndex((step) => step !== '' && step !== '.') + 1).join(sep) || sep
  );
};

const privateDirectories = (layout: PrivateDirectoryLayout): readonly PrivateDirectory[] => {
  if (process.getuid === undefined) return [];
  const ownerOnly = (
    name: PrivateDirectoryName,
    path: string,
    within?: string,
  ): PrivateDirectory => ({ name, path, within, readers: 'owner' });
  const configDirectory = namedEntry(layout.configDirectory);
  const config = ownerOnly('config', configDirectory);
  const credentials = ownerOnly(
    'agent-credentials',
    agentCredentialDirectory(configDirectory),
    configDirectory,
  );
  if (!('stateDirectory' in layout)) return [config, credentials];
  const stateDirectory = namedEntry(layout.stateDirectory);
  const socketDirectory = dirname(layout.socketPath);
  return [
    ownerOnly('state', stateDirectory),
    config,
    credentials,
    ownerOnly('audit-exports', join(stateDirectory, AUDIT_EXPORT_DIRECTORY_NAME), stateDirectory),
    {
      name: 'socket',
      path: socketDirectory,
      within: dirname(socketDirectory) === join(stateDirectory) ? stateDirectory : undefined,
      readers: layout.profile === 'system' ? 'owner-and-clients' : 'owner',
    },
  ];
};

const identityOf = ({ dev, ino }: BigIntStats): string => `${String(dev)}:${String(ino)}`;

const absentEntryCodes: ReadonlySet<string | undefined> = new Set(['ENOENT', 'ENOTDIR']);

const entryAt = (path: string): BigIntStats | undefined => {
  try {
    return lstatSync(path, { bigint: true });
  } catch (cause) {
    if (absentEntryCodes.has(fileErrorCode(cause))) return undefined;
    throw cause;
  }
};

const withAncestors = (path: string): readonly string[] => {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...withAncestors(parent)];
};

const enclosingIdentities = (path: string): ReadonlySet<string> => {
  const parent = dirname(path);
  return new Set(
    [...withAncestors(parent), ...withAncestors(realpathSync(parent))]
      .map(entryAt)
      .flatMap((entry) => (entry === undefined ? [] : [identityOf(entry)])),
  );
};

type Look =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unverified'; readonly reason: string }
  | {
      readonly kind: 'found';
      readonly entry: BigIntStats;
      readonly enclosing: ReadonlySet<string>;
    };

const unverified = (cause: unknown) =>
  ({ kind: 'unverified', reason: fileErrorCode(cause) ?? 'unknown' }) as const;

const lookAt = ({ path, within }: PrivateDirectory): Look => {
  try {
    const entry = entryAt(path);
    if (entry === undefined) return { kind: 'missing' };
    const enclosing = enclosingIdentities(path);
    const expected = within === undefined ? undefined : entryAt(within);
    return within === undefined || (expected !== undefined && enclosing.has(identityOf(expected)))
      ? { kind: 'found', entry, enclosing }
      : { kind: 'unverified', reason: 'outside-its-directory' };
  } catch (cause) {
    return unverified(cause);
  }
};

const refusedAccess = (
  directory: PrivateDirectory,
  entry: BigIntStats,
  { clientGid }: InstallationAccounts,
): number =>
  directory.readers === 'owner-and-clients' && Number(entry.gid) === clientGid
    ? groupWriteAndOtherAccess
    : groupAndOtherAccess;

const judge = (
  directory: PrivateDirectory,
  entry: BigIntStats,
  accounts: InstallationAccounts,
): DirectoryInspection => {
  if (entry.isSymbolicLink()) return { kind: 'unsupported', reason: 'link' };
  if (!entry.isDirectory()) return { kind: 'unsupported', reason: 'not-a-directory' };
  if (accounts.ownerUid === undefined) return { kind: 'unverified', reason: 'owner-unknown' };
  if (Number(entry.uid) !== accounts.ownerUid)
    return { kind: 'unsupported', reason: 'other-owner' };
  if (directory.readers === 'owner-and-clients' && accounts.clientGid === undefined) {
    return { kind: 'unverified', reason: 'client-group-unknown' };
  }
  return (Number(entry.mode) & refusedAccess(directory, entry, accounts)) === 0
    ? { kind: 'closed' }
    : { kind: 'open' };
};

const closeToOthers = (
  directory: PrivateDirectory,
  inspected: BigIntStats,
  accounts: InstallationAccounts,
): DirectoryInspection => {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      directory.path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const entry = fstatSync(descriptor, { bigint: true });
    if (identityOf(entry) !== identityOf(inspected)) {
      return { kind: 'unverified', reason: 'replaced-during-inspection' };
    }
    const opened = judge(directory, entry, accounts);
    if (opened.kind !== 'open') return opened;
    fchmodSync(
      descriptor,
      Number(entry.mode) & 0o7777 & ~refusedAccess(directory, entry, accounts),
    );
    return { kind: 'closed' };
  } catch (cause) {
    return unverified(cause);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
};

interface Settled {
  readonly directory: PrivateDirectory;
  readonly found: DirectoryInspection;
  readonly settled: DirectoryInspection;
}

const eachFromOutermost = (
  layout: PrivateDirectoryLayout,
  accounts: InstallationAccounts,
  settleOpen: (directory: PrivateDirectory, entry: BigIntStats) => DirectoryInspection,
): readonly Settled[] => {
  const looks = new Map<string, { readonly directory: PrivateDirectory; readonly look: Look }>();
  for (const directory of privateDirectories(layout)) {
    const look = lookAt(directory);
    const key = look.kind === 'found' ? identityOf(look.entry) : directory.path;
    if (!looks.has(key)) looks.set(key, { directory, look });
  }
  const enclosingOf = (look: Look): readonly string[] =>
    look.kind === 'found' ? [...looks.keys()].filter((key) => look.enclosing.has(key)) : [];
  const results = new Map<string, Settled>();
  const outermostFirst = [...looks].toSorted(
    ([, left], [, right]) => enclosingOf(left.look).length - enclosingOf(right.look).length,
  );
  for (const [key, { directory, look }] of outermostFirst) {
    if (look.kind !== 'found') {
      results.set(key, { directory, found: look, settled: look });
      continue;
    }
    const established = enclosingOf(look).every((outer) => {
      const kind = results.get(outer)?.settled.kind;
      return kind === 'closed' || kind === 'open';
    });
    const found: DirectoryInspection = established
      ? judge(directory, look.entry, accounts)
      : { kind: 'unsupported', reason: 'unsupported-enclosing-directory' };
    results.set(key, {
      directory,
      found,
      settled: found.kind === 'open' ? settleOpen(directory, look.entry) : found,
    });
  }
  return [...looks.keys()].flatMap((key) => results.get(key) ?? []);
};

export const inspectPrivateDirectories = (
  layout: PrivateDirectoryLayout,
  accounts: InstallationAccounts,
): readonly InspectedDirectory[] =>
  eachFromOutermost(layout, accounts, () => ({ kind: 'open' })).map(({ directory, found }) => ({
    name: directory.name,
    path: directory.path,
    inspection: found,
  }));

export type DirectoryClosing =
  | { readonly kind: 'closed'; readonly name: PrivateDirectoryName }
  | { readonly kind: 'left'; readonly name: PrivateDirectoryName; readonly reason: string };

export const closePrivateDirectories = (
  layout: PrivateDirectoryLayout,
  accounts: InstallationAccounts,
): readonly DirectoryClosing[] =>
  eachFromOutermost(layout, accounts, (directory, entry) =>
    closeToOthers(directory, entry, accounts),
  ).flatMap(({ directory: { name }, found, settled }): readonly DirectoryClosing[] => {
    if ('reason' in settled) return [{ kind: 'left', name, reason: settled.reason }];
    return found.kind === 'open' ? [{ kind: 'closed', name }] : [];
  });
