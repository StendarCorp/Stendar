import {
  chmodSync,
  lchownSync,
  mkdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  daemonLogPath,
  foundIn,
  lookAt,
  lookInto,
  openDaemonLog,
  openDaemonLogToWrite,
  requireFound,
} from '@stendar/client-protocol/installation';
import type {
  DaemonHold,
  DataMove,
  LaunchTurn,
  NoDaemon,
} from '@stendar/client-protocol/no-daemon';
import { daemonLockFile, SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import {
  readShippedSource,
  shippedDirectoryMode,
  shippedEntryFault,
  shippedReleaseEntries,
  type ShippedEntry,
} from '@stendar/control/resources/packaged';
import { replaceStateFileSync, requireReplaced } from '@stendar/control/resources/state-file';
import { Effect } from 'effect';
import { composedDaemonStartLockPath } from './child-env.js';
import { errnoCodeOf } from './errno.js';
import { isMissingFile } from './host-platform.js';

interface HeldChange {
  readonly held: NoDaemon;
}

interface CommandOutcome {
  readonly code: number;
  readonly stdout: string;
}

export type SystemQuestion =
  | readonly ['getent', 'group' | 'passwd', string]
  | readonly ['id', '-G' | '-Gn', string]
  | readonly ['systemctl', '--version']
  | readonly ['systemctl', 'is-active', typeof SYSTEM_INSTALLATION.unitName]
  | readonly ['systemd-creds', 'has-tpm2'];

export interface SystemTools {
  readonly run: (
    command: string,
    args: readonly string[],
    input?: Buffer,
  ) => Promise<CommandOutcome>;
  readonly chown: (entry: string, uid: number, gid: number) => void;
}

let toolsOf: (computer: SystemComputer) => SystemTools;

export class SystemComputer {
  readonly #tools: SystemTools;

  constructor(tools: SystemTools) {
    this.#tools = tools;
  }

  static {
    toolsOf = (computer) => computer.#tools;
  }

  ask([command, ...words]: SystemQuestion): Promise<CommandOutcome> {
    return this.#tools.run(command, words);
  }
}

const commandTimeoutMs = 60_000;
const commandOutputLimit = 65_536;

const runCommand: SystemTools['run'] = (command, args, input) =>
  new Promise((resolve) => {
    const child = execFile(
      command,
      [...args],
      { timeout: commandTimeoutMs, maxBuffer: commandOutputLimit, encoding: 'utf8' },
      (error, stdout) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : Number.NaN;
        resolve({ code: Number.isNaN(code) ? 127 : code, stdout });
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });

export const thisComputer = new SystemComputer({ run: runCommand, chown: lchownSync });

interface ServiceComputer {
  readonly computer: SystemComputer;
  readonly paths: Readonly<
    Record<
      | 'configDirectory'
      | 'credentialDirectory'
      | 'lockMarkerPath'
      | 'runtimeDirectory'
      | 'stateDirectory'
      | 'unitPath',
      string
    >
  >;
}

const runOn = (
  { computer }: Pick<ServiceComputer, 'computer'>,
  command: string,
  args: readonly string[],
): Promise<CommandOutcome> => toolsOf(computer).run(command, args);

const giveTo = ({ computer }: ServiceComputer, entry: string, uid: number, gid: number): void => {
  toolsOf(computer).chown(entry, uid, gid);
};

export interface ServiceAccounts {
  readonly serviceUid: number;
  readonly serviceGid: number;
  readonly clientGid: number;
}

const uniqueSibling = (target: string, purpose: string): string =>
  path.join(
    path.dirname(target),
    `.${path.basename(target)}.${purpose}-${randomBytes(6).toString('hex')}`,
  );

export const createStateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
};

export const createProgramDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o755 });
};

export const openLaunchLog = (held: NoDaemon): number =>
  held.change({ kind: 'daemon-log' }, () => openDaemonLogToWrite(held.stateDirectory));

export const makeDirectory = ({ held }: HeldChange, directory: string): void => {
  held.change({ kind: 'own-file', path: directory }, () => {
    mkdirSync(directory, { recursive: true, mode: 0o755 });
  });
};

export const moveDataAside = (held: NoDaemon, move: DataMove): void => {
  held.change({ kind: 'moved-aside', ...move }, () => renameSync(move.from, move.to));
};

export const moveDataBack = (held: NoDaemon, move: DataMove): void => {
  held.change({ kind: 'moved-back', ...move }, () => renameSync(move.to, move.from));
};

export const removeMovedStartLock = (held: NoDaemon, movedState: string): void => {
  const startLock = composedDaemonStartLockPath(movedState);
  held.change({ kind: 'own-file', path: startLock }, () => rmSync(startLock, { force: true }));
};

export const replaceWithLink = ({ held }: HeldChange, linkPath: string, target: string): void => {
  held.change({ kind: 'placed', path: linkPath }, () => {
    const staged = uniqueSibling(linkPath, 'link');
    symlinkSync(target, staged);
    try {
      renameSync(staged, linkPath);
    } catch (cause) {
      rmSync(staged, { force: true });
      throw cause;
    }
  });
};

const unplaceableSource = (fault: string): Error =>
  new Error(`Stendar did not install the release beside this program, because ${fault}`);

const placedShippedFile = (input: {
  readonly source: string;
  readonly placed: string;
  readonly mode: number;
  readonly ownerUid: number;
}): void => {
  const read = readShippedSource({ file: input.source, ownerUid: input.ownerUid });
  if (read.kind === 'refused') throw unplaceableSource(read.detail);
  writeFileSync(input.placed, read.contents, { mode: input.mode, flag: 'wx' });
  chmodSync(input.placed, input.mode);
};

const placedShippedEntry = (input: {
  readonly source: string;
  readonly staged: string;
  readonly entry: ShippedEntry;
  readonly ownerUid: number;
}): void => {
  const { entry } = input;
  const placed = path.join(input.staged, entry.path);
  switch (entry.kind) {
    case 'directory':
      mkdirSync(placed, { mode: entry.mode });
      chmodSync(placed, entry.mode);
      return;
    case 'link':
      return symlinkSync(entry.target, placed);
    case 'file':
      return placedShippedFile({
        source: path.join(input.source, entry.path),
        placed,
        mode: entry.mode,
        ownerUid: input.ownerUid,
      });
    default:
      return entry satisfies never;
  }
};

const stagedRelease = (source: string, staged: string): void => {
  mkdirSync(staged, { recursive: true, mode: shippedDirectoryMode });
  chmodSync(staged, shippedDirectoryMode);
  const ownerUid = requireFound(lookAt(source)).uid;
  for (const entry of shippedReleaseEntries) {
    const fault = shippedEntryFault(source, entry);
    if (fault !== undefined) throw unplaceableSource(fault);
    placedShippedEntry({ source, staged, entry, ownerUid });
    const placedFault = shippedEntryFault(staged, entry);
    if (placedFault !== undefined) {
      throw new Error(`Stendar did not install the release, because the copy at ${placedFault}`);
    }
  }
};

const swapIn = (staged: string, target: string): void => {
  if (foundIn(lookAt(target)) === undefined) {
    renameSync(staged, target);
    return;
  }
  const replaced = uniqueSibling(target, 'replaced');
  renameSync(target, replaced);
  try {
    renameSync(staged, target);
  } catch (cause) {
    renameSync(replaced, target);
    throw cause;
  }
  rmSync(replaced, { recursive: true, force: true });
};

export const placeRelease = ({ held }: HeldChange, source: string, target: string): void => {
  const staged = uniqueSibling(target, 'install');
  try {
    held.change({ kind: 'own-file', path: staged }, () => stagedRelease(source, staged));
    held.change({ kind: 'placed', path: target }, () => swapIn(staged, target));
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
};

export const removeInstalled = ({ held }: HeldChange, entry: string): void => {
  held.change({ kind: 'removed', path: entry }, () =>
    rmSync(entry, { recursive: true, force: true }),
  );
};

export const removeEmptyDirectory = (directory: string): void => {
  try {
    rmdirSync(directory);
  } catch (cause) {
    if (isMissingFile(cause) || ['ENOTEMPTY', 'EEXIST'].includes(errnoCodeOf(cause) ?? '')) return;
    throw cause;
  }
};

export const removeEmptyProgramDirectory = ({ held }: HeldChange, directory: string): void => {
  held.change({ kind: 'own-file', path: directory }, () => removeEmptyDirectory(directory));
};

const chownTree = (host: ServiceComputer, root: string, uid: number, gid: number): void => {
  const { entry } = requireFound(lookAt(root));
  giveTo(host, root, uid, gid);
  if (entry !== 'directory') return;
  for (const child of requireFound(lookInto(root)))
    chownTree(host, path.join(root, child), uid, gid);
};

export const serviceDirectories = ({ paths }: ServiceComputer): readonly string[] => [
  paths.configDirectory,
  paths.stateDirectory,
];

export const giveServiceItsFiles = (
  held: NoDaemon,
  host: ServiceComputer,
  accounts: ServiceAccounts,
): void => {
  for (const directory of serviceDirectories(host)) {
    held.change({ kind: 'own-file', path: directory }, () => {
      chownTree(host, directory, accounts.serviceUid, accounts.serviceGid);
    });
  }
};

const giveServiceTheLock = (
  held: NoDaemon,
  host: ServiceComputer,
  accounts: ServiceAccounts,
): void => {
  const lock = path.join(held.stateDirectory, daemonLockFile);
  if (foundIn(lookAt(lock)) === undefined) return;
  const directory = requireFound(lookAt(held.stateDirectory));
  if (directory.uid === accounts.serviceUid) return;
  held.change({ kind: 'own-file', path: lock }, () => {
    giveTo(host, lock, accounts.serviceUid, accounts.serviceGid);
  });
};

export const giveServiceItsDirectory = (
  held: NoDaemon,
  host: ServiceComputer,
  accounts: ServiceAccounts,
  directory: string,
): boolean => {
  if (directory === held.stateDirectory) giveServiceTheLock(held, host, accounts);
  return held.change({ kind: 'own-file', path: directory }, () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (requireFound(lookAt(directory)).entry !== 'directory') return false;
    giveTo(host, directory, accounts.serviceUid, accounts.serviceGid);
    chmodSync(directory, 0o700);
    return true;
  });
};

export const giveServiceItsLog = (
  held: NoDaemon,
  host: ServiceComputer,
  accounts: ServiceAccounts,
): void => {
  const log = daemonLogPath(held.stateDirectory);
  held.change({ kind: 'daemon-log' }, () => {
    openDaemonLog(held.stateDirectory);
    giveTo(host, log, accounts.serviceUid, accounts.serviceGid);
    chmodSync(log, 0o600);
  });
};

export const giveServiceItsRuntimeDirectory = (
  held: NoDaemon,
  host: ServiceComputer,
  accounts: ServiceAccounts,
): void => {
  const { runtimeDirectory } = host.paths;
  held.change({ kind: 'own-file', path: runtimeDirectory }, () => {
    mkdirSync(runtimeDirectory, { recursive: true, mode: 0o750 });
    giveTo(host, runtimeDirectory, accounts.serviceUid, accounts.clientGid);
    chmodSync(runtimeDirectory, 0o750);
  });
};

export const removeLeftoverLockMarker = (
  held: NoDaemon,
  { paths }: ServiceComputer,
): Error | undefined => {
  const { runtimeDirectory, lockMarkerPath } = paths;
  const directory = lookAt(runtimeDirectory);
  if (directory.kind === 'unreadable') return directory.cause;
  if (directory.kind === 'absent') return undefined;
  if (directory.found.entry !== 'directory')
    return new Error(`${runtimeDirectory} is no directory`);
  const marker = lookAt(lockMarkerPath);
  if (marker.kind === 'unreadable') return marker.cause;
  if (marker.kind === 'absent' || marker.found.entry !== 'file') return undefined;
  try {
    held.change({ kind: 'lock-marker' }, () => rmSync(lockMarkerPath, { force: true }));
    return undefined;
  } catch (cause) {
    if (cause instanceof Error && errnoCodeOf(cause) !== undefined) return cause;
    throw cause;
  }
};

const credentialPath = (host: ServiceComputer): string =>
  path.join(host.paths.credentialDirectory, SYSTEM_INSTALLATION.unlockCredential);

export const writeUnlockCredential = (
  held: NoDaemon,
  host: ServiceComputer,
  passphrase: Buffer,
): void => {
  const { credentialDirectory } = host.paths;
  held.change({ kind: 'unlock-credential' }, () => {
    mkdirSync(credentialDirectory, { recursive: true, mode: 0o700 });
    chmodSync(credentialDirectory, 0o700);
    requireReplaced(
      replaceStateFileSync({ path: credentialPath(host), contents: passphrase, mode: 0o600 }),
    );
  });
};

export const removeUnlockCredential = (host: ServiceComputer): void => {
  rmSync(credentialPath(host), { force: true });
};

const changeUnits = (
  held: NoDaemon,
  host: ServiceComputer,
  kind: 'service-enable' | 'service-disable' | 'service-reset' | 'unit-reload',
): Promise<CommandOutcome> => {
  const { unitName } = SYSTEM_INSTALLATION;
  const args = {
    'service-enable': ['enable', unitName],
    'service-disable': ['disable', unitName],
    'service-reset': ['reset-failed', unitName],
    'unit-reload': ['daemon-reload'],
  }[kind];
  return held.changeByCommand({ kind }, () => runOn(host, 'systemctl', args));
};

export const enableService = async (held: NoDaemon, host: ServiceComputer): Promise<void> => {
  await changeUnits(held, host, 'service-enable');
};

export const forgetServiceFailure = async (
  held: NoDaemon,
  host: ServiceComputer,
): Promise<void> => {
  await changeUnits(held, host, 'service-reset');
};

const succeeded = ({ code }: CommandOutcome): boolean => code === 0;

export const startService = async (held: NoDaemon, host: ServiceComputer): Promise<void> => {
  await Effect.runPromise(
    held.launch(
      { kind: 'service-start' },
      () =>
        Effect.tryPromise({
          try: () => runOn(host, 'systemctl', ['start', SYSTEM_INSTALLATION.unitName]),
          catch: (cause) => cause,
        }),
      succeeded,
    ),
  );
};

export const spawnDaemonProcess = (
  turn: LaunchTurn,
  program: { readonly command: string; readonly args: readonly string[] },
  options: SpawnOptions,
): ChildProcess => {
  turn.spend();
  return spawn(program.command, [...program.args], options);
};

export const askLaunchedDaemonToStop = async <InTheWay>(
  hold: DaemonHold<InTheWay>,
  child: ChildProcess,
  pid: number,
): Promise<void> => {
  await hold.requestStop(
    { kind: 'daemon-stop', pid },
    () => child.kill('SIGTERM'),
    (sent) => sent,
  );
};

export const endFailedLaunch = (child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void => {
  child.kill(signal);
};

export const askServiceToStop = async <InTheWay>(
  hold: DaemonHold<InTheWay>,
  host: ServiceComputer,
): Promise<void> => {
  await hold.requestStop(
    { kind: 'service-stop' },
    () => runOn(host, 'systemctl', ['stop', SYSTEM_INSTALLATION.unitName]),
    succeeded,
  );
};

export const placeServiceUnit = (held: NoDaemon, host: ServiceComputer, contents: string): void => {
  const { unitPath } = host.paths;
  held.change({ kind: 'placed', path: unitPath }, () => {
    requireReplaced(replaceStateFileSync({ path: unitPath, contents, mode: 0o644 }));
  });
};

export const reloadServiceUnits = async (held: NoDaemon, host: ServiceComputer): Promise<void> => {
  await changeUnits(held, host, 'unit-reload');
};

export const removeServiceUnit = async (held: NoDaemon, host: ServiceComputer): Promise<void> => {
  const { unitPath } = host.paths;
  await changeUnits(held, host, 'service-disable');
  held.change({ kind: 'removed', path: unitPath }, () => rmSync(unitPath, { force: true }));
  await changeUnits(held, host, 'unit-reload');
};

export const createClientGroup = async (held: NoDaemon, host: ServiceComputer): Promise<void> => {
  const name = SYSTEM_INSTALLATION.clientGroup;
  await held.changeByCommand({ kind: 'account', name }, () =>
    runOn(host, 'groupadd', ['--system', name]),
  );
};

export const createServiceAccount = async (
  held: NoDaemon,
  host: ServiceComputer,
): Promise<void> => {
  const name = SYSTEM_INSTALLATION.serviceAccount;
  await held.changeByCommand({ kind: 'account', name }, () =>
    runOn(host, 'useradd', [
      '--system',
      '--user-group',
      '--no-create-home',
      '--home-dir',
      host.paths.stateDirectory,
      '--shell',
      '/usr/sbin/nologin',
      name,
    ]),
  );
};

export const addToClientGroup = async (
  host: Pick<ServiceComputer, 'computer'>,
  name: string,
): Promise<boolean> =>
  succeeded(await runOn(host, 'usermod', ['-a', '-G', SYSTEM_INSTALLATION.clientGroup, name]));

interface NamedSecret {
  readonly name: string;
  readonly file: string;
}

export const decryptUnlockKey = (
  host: Pick<ServiceComputer, 'computer'>,
  { name, file }: NamedSecret,
): Promise<CommandOutcome> =>
  runOn(host, 'systemd-creds', ['decrypt', `--name=${name}`, file, '-']);

export const encryptUnlockKey = (
  { computer }: Pick<ServiceComputer, 'computer'>,
  { name, file }: NamedSecret,
  key: Buffer,
): Promise<CommandOutcome> =>
  toolsOf(computer).run(
    'systemd-creds',
    ['encrypt', `--name=${name}`, '--with-key=auto', '-', file],
    key,
  );
