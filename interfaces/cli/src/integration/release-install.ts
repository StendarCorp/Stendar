import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  installationHoldsState,
  daemonRunRecordPath,
  readDaemonRunRecord,
  readSetupReleaseRecord,
  recordedDaemonIsRunning,
  systemInstallationPresent,
  readInstallationProfileRecord,
} from '@stendar/client-protocol/installation';
import { posixWord } from '@stendar/control/contracts/shell-words';
import {
  encryptedCustodyFilePath,
  encryptedCustodyFileVariable,
  resolveInstallationLayout,
  setupReleaseRecordPath,
  unreadableProfileRecordText,
  type InstallationLayout,
  type SetupReleaseRecord,
} from '@stendar/control/lifecycle';
import { Option, type Command } from 'commander';
import { Effect } from 'effect';
import {
  acquireComposedDaemonStartLock,
  composedDaemonStartLockPath,
  StartInProgress,
} from './child-env.js';
import { reportResult } from './curated-support.js';
import { probeSocket } from './daemon-launch.js';
import { integrationExitCodes, type IntegrationRuntime } from './execute.js';
import { hostFactsOf, isMissingFile, resolvedLocation } from './host-platform.js';
import { HeldProcessLock } from './process-lock.js';
import { readReleaseStamp, releaseBetaNumber, type ReleaseSource } from './release-stamp.js';

export const launcherNames = ['stendar', 'stendar-mcp-http', 'stendar-mcp-stdio'] as const;
const releaseParts = [
  'bin/stendar',
  'bin/stendar-mcp-http',
  'bin/stendar-mcp-stdio',
  'node/bin/node',
] as const;
const groupOrOtherWrite = 0o022;

const installedReleaseSource = (): ReleaseSource => {
  const packageRoot = new URL('../../', import.meta.url);
  return {
    root: fileURLToPath(new URL('../../', packageRoot)),
    stamp: readReleaseStamp(packageRoot),
  };
};

export const releaseSourceOf = (runtime: IntegrationRuntime): ReleaseSource =>
  runtime.release ?? installedReleaseSource();

export const shippedLicenseLine = (runtime: IntegrationRuntime): string | undefined => {
  const source = releaseSourceOf(runtime);
  if (source.stamp.kind !== 'release') return undefined;
  const license = path.join(source.root, 'LICENSE');
  const permission = path.join(source.root, 'LICENSE-ADDITIONAL-PERMISSION');
  return `This release is licensed under the GNU Affero General Public License, version 3 only, in ${license}, with the additional permission in ${permission}.`;
};

export interface ReleaseLayout {
  readonly data: string;
  readonly releases: string;
  readonly current: string;
  readonly bin: string;
  readonly lock: string;
}

const absolutePath = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 && path.isAbsolute(trimmed)
    ? trimmed
    : undefined;
};

const releaseLayout = (env: NodeJS.ProcessEnv): ReleaseLayout | undefined => {
  const home = absolutePath(env.HOME);
  if (home === undefined) return undefined;
  const data = path.join(
    absolutePath(env.XDG_DATA_HOME) ?? path.join(home, '.local', 'share'),
    'stendar',
  );
  return {
    data,
    releases: path.join(data, 'releases'),
    current: path.join(data, 'current'),
    bin: path.join(home, '.local', 'bin'),
    lock: path.join(home, '.stendar-install.lock'),
  };
};

export const launcherTarget = (layout: ReleaseLayout, name: string): string =>
  path.join(layout.current, 'bin', name);

const errorCode = (cause: unknown): unknown =>
  cause instanceof Error && 'code' in cause ? cause.code : undefined;

export const entryKind = (target: string): 'absent' | 'link' | 'other' => {
  try {
    return lstatSync(target).isSymbolicLink() ? 'link' : 'other';
  } catch (cause) {
    if (isMissingFile(cause)) return 'absent';
    throw cause;
  }
};

export const launcherLink = (layout: ReleaseLayout, name: string): string =>
  path.join(layout.bin, name);

export const mcpLauncherLink = (
  env: NodeJS.ProcessEnv,
  name: 'stendar-mcp-http' | 'stendar-mcp-stdio' = 'stendar-mcp-stdio',
): string | undefined => {
  const layout = releaseLayout(env);
  return layout === undefined ? undefined : launcherLink(layout, name);
};

export const launcherLinkState = (
  layout: ReleaseLayout,
  name: string,
): 'absent' | 'managed' | 'foreign' => {
  const link = launcherLink(layout, name);
  const kind = entryKind(link);
  if (kind === 'absent') return 'absent';
  return kind === 'link' && readlinkSync(link) === launcherTarget(layout, name)
    ? 'managed'
    : 'foreign';
};

export type InstalledVersion =
  | { readonly kind: 'none' }
  | { readonly kind: 'installed'; readonly version: string; readonly beta: number }
  | { readonly kind: 'unexpected'; readonly path: string };

export const installedVersion = (layout: ReleaseLayout): InstalledVersion => {
  const current = entryKind(layout.current);
  if (current === 'absent') return { kind: 'none' };
  if (current === 'other') return { kind: 'unexpected', path: layout.current };
  const target = readlinkSync(layout.current);
  const version = path.basename(target);
  const beta = releaseBetaNumber(version);
  if (
    beta === undefined ||
    path.resolve(layout.data, target) !== path.join(layout.releases, version)
  ) {
    return { kind: 'unexpected', path: layout.current };
  }
  return { kind: 'installed', version, beta };
};

export const isCompleteRelease = (root: string): boolean =>
  releaseParts.every((part) => {
    try {
      return statSync(path.join(root, part)).isFile();
    } catch (cause) {
      if (isMissingFile(cause) || errorCode(cause) === 'ENOTDIR') return false;
      throw cause;
    }
  });

const removeGroupAndOtherWrite = (entry: string): void => {
  const info = lstatSync(entry);
  if (info.isSymbolicLink()) return;
  const mode = info.mode & 0o7777 & ~groupOrOtherWrite;
  if (!info.isDirectory()) {
    chmodSync(entry, mode);
    return;
  }
  chmodSync(entry, mode | 0o700);
  for (const child of readdirSync(entry)) removeGroupAndOtherWrite(path.join(entry, child));
};

const uniqueSibling = (target: string, purpose: string): string =>
  path.join(
    path.dirname(target),
    `.${path.basename(target)}.${purpose}-${randomBytes(6).toString('hex')}`,
  );

export const replaceWithLink = (
  lock: HeldProcessLock,
  layout: ReleaseLayout,
  linkPath: string,
  target: string,
): void => {
  lock.requireFor(layout.lock);
  const staged = uniqueSibling(linkPath, 'link');
  symlinkSync(target, staged);
  try {
    renameSync(staged, linkPath);
  } catch (cause) {
    rmSync(staged, { force: true });
    throw cause;
  }
};

export const placeRelease = (
  lock: HeldProcessLock,
  layout: ReleaseLayout,
  source: string,
  target: string,
): void => {
  lock.requireFor(layout.lock);
  const staged = uniqueSibling(target, 'install');
  try {
    cpSync(source, staged, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    removeGroupAndOtherWrite(staged);
    chmodSync(staged, 0o755);
    if (existsSync(target)) {
      const replaced = uniqueSibling(target, 'replaced');
      renameSync(target, replaced);
      try {
        renameSync(staged, target);
      } catch (cause) {
        renameSync(replaced, target);
        throw cause;
      }
      rmSync(replaced, { recursive: true, force: true });
    } else {
      renameSync(staged, target);
    }
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
};

const isWithin = (inner: string, outer: string): boolean => {
  const relative = path.relative(outer, inner);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
};

export type ReleaseCommand = 'install' | 'uninstall';

type LocatedInstallation = Extract<InstallationLayout, { readonly kind: 'located' }>;

const retainedDirectoriesOf = (installation: LocatedInstallation): readonly string[] => [
  installation.stateDirectory,
  installation.configDirectory,
];

const missingOnDisk = (cause: unknown): boolean =>
  isMissingFile(cause) || errorCode(cause) === 'ENOTDIR';

const resolvedOnDisk = (directory: string): string => resolvedLocation(directory, missingOnDisk);

const linkHopLimit = 40;

const entryOnDisk = (entry: string): Stats | undefined => {
  try {
    return lstatSync(entry);
  } catch (cause) {
    if (missingOnDisk(cause)) return undefined;
    throw cause;
  }
};

const sameEntry = (left: Stats, right: Stats): boolean =>
  left.dev === right.dev && left.ino === right.ino;

interface WalkedEntry {
  readonly location: string;
  readonly info: Stats | undefined;
}

interface Walk {
  readonly entries: readonly WalkedEntry[];
  readonly realLocation: string;
}

const walkOf = (retainedPath: string): Walk => {
  const walked: WalkedEntry[] = [];
  const pending = retainedPath.split(path.sep);
  let realParent: string = path.sep;
  let hops = 0;
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    if (name === '' || name === '.') continue;
    if (name === '..') {
      realParent = path.dirname(realParent);
      continue;
    }
    const entry = path.join(realParent, name);
    const info = entryOnDisk(entry);
    if (info?.isSymbolicLink() !== true) {
      realParent = info === undefined ? entry : realpathSync.native(entry);
      walked.push({ location: realParent, info });
      continue;
    }
    walked.push({ location: entry, info });
    hops += 1;
    if (hops > linkHopLimit) throw new Error(`Too many links in ${retainedPath}`);
    const target = readlinkSync(entry);
    if (path.isAbsolute(target)) realParent = path.sep;
    pending.unshift(...target.split(path.sep));
  }
  return { entries: walked, realLocation: realParent };
};

const programEntryNames = ['current', 'releases'] as const;

const retainedPathInProgramFiles = (
  layout: ReleaseLayout,
  retained: readonly string[],
): string | undefined => {
  const data = resolvedOnDisk(layout.data);
  const releasesRoot = resolvedOnDisk(layout.releases);
  const programRoots = [path.join(data, 'current'), path.join(data, 'releases'), releasesRoot];
  const dataDirectory = entryOnDisk(data);
  const releasesDirectory = entryOnDisk(releasesRoot);
  const programEntries = programEntryNames.flatMap((name) => {
    const info = entryOnDisk(path.join(layout.data, name));
    return info === undefined ? [] : [{ name, info }];
  });
  const isProgramEntryOfDataDirectory = ({ location, info }: WalkedEntry): boolean => {
    if (info === undefined || dataDirectory === undefined) return false;
    const name = path.basename(location).toLowerCase();
    const parent = entryOnDisk(path.dirname(location));
    return (
      parent !== undefined &&
      sameEntry(parent, dataDirectory) &&
      programEntries.some((program) => program.name === name && sameEntry(program.info, info))
    );
  };
  const inProgramFiles = (walked: WalkedEntry): boolean =>
    programRoots.some((root) => isWithin(walked.location, root)) ||
    (walked.info !== undefined &&
      releasesDirectory !== undefined &&
      sameEntry(walked.info, releasesDirectory)) ||
    isProgramEntryOfDataDirectory(walked);
  return retained.find(
    (retainedPath) =>
      isWithin(path.resolve(retainedPath), layout.releases) ||
      isWithin(resolvedOnDisk(retainedPath), releasesRoot) ||
      walkOf(retainedPath).entries.some(inProgramFiles),
  );
};

const programFilesOf = (layout: ReleaseLayout): string =>
  `the program files in ${layout.current} and ${layout.releases}`;

const retainedDataRefusal = (
  layout: ReleaseLayout,
  installation: LocatedInstallation,
  env: NodeJS.ProcessEnv,
  command: ReleaseCommand,
): { readonly path: string; readonly message: string } | undefined => {
  const directory = retainedPathInProgramFiles(layout, retainedDirectoriesOf(installation));
  if (directory !== undefined) {
    return {
      path: directory,
      message: `Stendar keeps state or config in ${directory}, which lies inside or is reached through ${programFilesOf(layout)}. Move that directory out of the program files and set a path that does not pass through them, then run stendar ${posixWord(command)} again.`,
    };
  }
  const secretFile = retainedPathInProgramFiles(layout, [
    encryptedCustodyFilePath({
      env,
      configDirectory: installation.configDirectory,
      realStateDirectory: walkOf(installation.stateDirectory).realLocation,
    }),
  ]);
  if (secretFile === undefined) return undefined;
  return {
    path: secretFile,
    message: `Stendar keeps the encrypted secret file at ${secretFile}, which lies inside or is reached through ${programFilesOf(layout)}. Move that file out of the program files and set ${encryptedCustodyFileVariable} to a path that does not pass through them, then run stendar ${posixWord(command)} again.`,
  };
};

const unreadableProfileRecord = (recordPath: string): Error =>
  new Error(unreadableProfileRecordText(recordPath));

const invalidInstallationPaths = (runtime: IntegrationRuntime, command: ReleaseCommand): void => {
  reportResult(runtime, integrationExitCodes.protocolError, {
    kind: 'command-failed',
    code: 'INVALID_INSTALLATION_PATHS',
  });
  const overrides =
    runtime.platform === 'linux'
      ? 'STENDAR_LOCAL_RUNTIME_STATE_DIR, STENDAR_LOCAL_RUNTIME_CONFIG_DIR, XDG_STATE_HOME, and XDG_CONFIG_HOME'
      : 'STENDAR_LOCAL_RUNTIME_STATE_DIR and STENDAR_LOCAL_RUNTIME_CONFIG_DIR';
  runtime.stderr.write(
    `Stendar could not locate its state and config directories. Set HOME to an absolute path. When you set ${overrides}, give each one an absolute path with no leading space. Then run stendar ${posixWord(command)} again.\n`,
  );
};

const pathHasDirectory = (env: NodeJS.ProcessEnv, directory: string): boolean =>
  (env.PATH ?? '')
    .split(path.delimiter)
    .some((entry) => entry.length > 0 && path.resolve(entry) === directory);

type InstallRefusal =
  | {
      readonly reason: 'not-a-release' | 'invalid-home' | 'in-progress' | 'system-installation';
    }
  | { readonly reason: 'daemon-running'; readonly pid: number }
  | { readonly reason: 'daemon-starting' }
  | {
      readonly reason:
        | 'unexpected-entry'
        | 'data-inside-program'
        | 'kept-data-unknown'
        | 'daemon-record-unreadable'
        | 'socket-in-use'
        | 'set-aside-unsafe';
      readonly path: string;
    }
  | {
      readonly reason: 'older-version' | 'upgrade-unavailable';
      readonly installed: string;
      readonly release: string;
    };

type UninstallRefusal =
  | { readonly reason: 'in-progress' }
  | { readonly reason: 'daemon-running'; readonly pid: number }
  | { readonly reason: 'data-inside-program'; readonly path: string };

type CommandRefusal =
  | ({ readonly kind: 'install-refused' } & InstallRefusal)
  | ({ readonly kind: 'uninstall-refused' } & UninstallRefusal);

const refuse = (runtime: IntegrationRuntime, refusal: CommandRefusal, message: string): void => {
  reportResult(runtime, integrationExitCodes.rejection, refusal);
  runtime.stderr.write(`${message}\n`);
};

class InstallInProgress extends Error {
  override readonly name = 'InstallInProgress';
}

const holdInstallLock = async (
  runtime: IntegrationRuntime,
  command: ReleaseCommand,
  layout: ReleaseLayout,
): Promise<HeldProcessLock | undefined> => {
  const lockPath = layout.lock;
  try {
    return await HeldProcessLock.acquire(lockPath, {
      label: 'stendar install lock',
      holder: 'stendar install or uninstall',
      held: () => new InstallInProgress(),
    });
  } catch (cause) {
    if (!(cause instanceof InstallInProgress)) throw cause;
    refuse(
      runtime,
      { kind: `${command}-refused`, reason: 'in-progress' },
      `Another stendar install or uninstall is running. Run stendar ${posixWord(command)} again when it finishes.`,
    );
    return undefined;
  }
};

const underInstallLock = async (
  runtime: IntegrationRuntime,
  command: ReleaseCommand,
  layout: ReleaseLayout,
  run: (lock: HeldProcessLock) => Promise<void> | void,
): Promise<void> => {
  const lock = await holdInstallLock(runtime, command, layout);
  if (lock === undefined) return;
  try {
    await run(lock);
  } finally {
    await lock.release();
  }
};

const install = async (
  runtime: IntegrationRuntime,
  options: { readonly setAsideOldData: boolean },
): Promise<void> => {
  const source = releaseSourceOf(runtime);
  const { stamp } = source;
  const beta = stamp.kind === 'release' ? releaseBetaNumber(stamp.version) : undefined;
  if (stamp.kind !== 'release' || beta === undefined || !isCompleteRelease(source.root)) {
    refuse(
      runtime,
      { kind: 'install-refused', reason: 'not-a-release' },
      'Run stendar install from the bin directory of an unpacked Stendar release tarball.',
    );
    return;
  }
  const { version } = stamp;
  const layout = releaseLayout(runtime.env);
  if (layout === undefined) {
    refuse(
      runtime,
      { kind: 'install-refused', reason: 'invalid-home' },
      'stendar install needs HOME set to an absolute path.',
    );
    return;
  }
  const installation = resolveInstallationLayout({
    platform: runtime.platform,
    env: runtime.env,
    systemInstallation: runtime.systemHost?.installed ?? systemInstallationPresent,
    profileRecord: readInstallationProfileRecord,
  });
  if (installation.kind === 'unreadable-profile-record') {
    throw unreadableProfileRecord(installation.path);
  }
  if (installation.kind !== 'located') {
    invalidInstallationPaths(runtime, 'install');
    return;
  }
  if (installation.profile === 'system') {
    refuse(
      runtime,
      { kind: 'install-refused', reason: 'system-installation' },
      'This computer runs Stendar as a system service, and every stendar command here uses it. Run sudo stendar install --system from the unpacked release to replace its release.',
    );
    return;
  }
  await underInstallLock(runtime, 'install', layout, (lock) =>
    installUnderLock(runtime, lock, {
      source,
      version,
      beta,
      layout,
      installation,
      setAsideOldData: options.setAsideOldData,
    }),
  );
};

interface KeptData {
  readonly state: string;
  readonly config: string;
}

const keptDataOf = (installation: LocatedInstallation): KeptData | undefined =>
  installationHoldsState(installation.stateDirectory)
    ? { state: installation.stateDirectory, config: installation.configDirectory }
    : undefined;

const recordProblem = (record: SetupReleaseRecord, kept: KeptData): string => {
  switch (record.kind) {
    case 'absent':
      return 'is missing';
    case 'unreadable':
      return 'could not be read';
    case 'recorded':
      return recordDescribes(record, kept)
        ? `names ${record.release}, which is not a release`
        : `describes the state in ${record.stateDirectory} instead`;
  }
};

const recordDescribes = (
  record: Extract<SetupReleaseRecord, { readonly kind: 'recorded' }>,
  kept: KeptData,
): boolean => path.resolve(record.stateDirectory) === path.resolve(kept.state);

const keptDataRefusal = (input: {
  readonly kept: KeptData;
  readonly version: string;
  readonly beta: number;
}): { readonly refusal: InstallRefusal; readonly message: string } | undefined => {
  const { kept, version, beta } = input;
  const record = readSetupReleaseRecord(kept.config);
  const keptVersion =
    record.kind === 'recorded' && recordDescribes(record, kept) ? record.release : undefined;
  const keptBeta = keptVersion === undefined ? undefined : releaseBetaNumber(keptVersion);
  const setAsideAdvice =
    'Run stendar install --set-aside-old-data to move both directories aside and install fresh, as a new alpha build needs, or install the build that set them up.';
  if (keptVersion === undefined || keptBeta === undefined) {
    const recordPath = setupReleaseRecordPath(kept.config);
    return {
      refusal: { reason: 'kept-data-unknown', path: recordPath },
      message: `Stendar keeps state in ${kept.state} and config in ${kept.config}, and ${recordPath} ${recordProblem(record, kept)}, so Stendar cannot tell which release set them up. ${setAsideAdvice}`,
    };
  }
  if (keptBeta === beta) return undefined;
  return {
    refusal: {
      reason: keptBeta > beta ? 'older-version' : 'upgrade-unavailable',
      installed: keptVersion,
      release: version,
    },
    message: `${keptVersion} set up the state in ${kept.state}, and ${version} cannot use it. ${setAsideAdvice}`,
  };
};

const keptConfigRefusal = (input: {
  readonly config: string;
  readonly version: string;
  readonly beta: number;
}): { readonly refusal: InstallRefusal; readonly message: string } | undefined => {
  const { config, version, beta } = input;
  const record = readSetupReleaseRecord(config);
  const recordPath = setupReleaseRecordPath(config);
  const setAsideAdvice =
    'Run stendar install --set-aside-old-data to move the state and config directories aside and install fresh, as a new alpha build needs, or install the build that set them up.';
  switch (record.kind) {
    case 'absent':
      return undefined;
    case 'unreadable':
      return {
        refusal: { reason: 'kept-data-unknown', path: recordPath },
        message: `Stendar keeps config in ${config}, and ${recordPath} could not be read, so Stendar cannot tell which release set it up. ${setAsideAdvice}`,
      };
    case 'recorded': {
      if (record.release === version) return undefined;
      const recordBeta = releaseBetaNumber(record.release);
      return {
        refusal:
          recordBeta === undefined
            ? { reason: 'kept-data-unknown', path: recordPath }
            : {
                reason: recordBeta > beta ? 'older-version' : 'upgrade-unavailable',
                installed: record.release,
                release: version,
              },
        message: `${record.release} set up the config in ${config}, and ${version} cannot use it. ${setAsideAdvice}`,
      };
    }
  }
};

interface SetAsideMove {
  readonly directory: 'state' | 'config';
  readonly from: string;
  readonly to: string;
}

const freeSibling = (directory: string): string => {
  for (let attempt = 1; ; attempt += 1) {
    const candidate = attempt === 1 ? `${directory}-old` : `${directory}-old-${String(attempt)}`;
    if (entryKind(candidate) === 'absent') return candidate;
  }
};

const runningDaemonPid = (
  runtime: IntegrationRuntime,
  stateDirectory: string,
): number | undefined => {
  const stored = readDaemonRunRecord(stateDirectory);
  return stored.kind === 'present' && recordedDaemonIsRunning(stored.record, hostFactsOf(runtime))
    ? stored.record.pid
    : undefined;
};

const repairedNextStep = (runtime: IntegrationRuntime, kept: KeptData): string =>
  runningDaemonPid(runtime, kept.state) === undefined
    ? 'Start the daemon with stendar daemon start.'
    : 'The daemon is running. Restart it with stendar daemon stop and then stendar daemon start, so that it runs the files just installed.';

type SetAsideRefusal = {
  readonly kind: 'refused';
  readonly refusal: InstallRefusal;
  readonly message: string;
};

type SetAsideOutcome =
  | { readonly kind: 'moved'; readonly moves: readonly SetAsideMove[] }
  | SetAsideRefusal;

const setAsideHazard = (input: {
  readonly runtime: IntegrationRuntime;
  readonly layout: ReleaseLayout;
  readonly source: ReleaseSource;
  readonly present: readonly { readonly from: string }[];
}): SetAsideRefusal | undefined => {
  const { runtime, layout, source, present } = input;
  const home = absolutePath(runtime.env.HOME);
  const kept = [home, layout.data, layout.bin, layout.lock, source.root]
    .filter((entry) => entry !== undefined)
    .map(resolvedOnDisk);
  const moving = present.map(({ from }) => ({ from, real: resolvedOnDisk(from) }));
  const unsafe = moving.find(
    ({ real }, index) =>
      kept.some((entry) => isWithin(entry, real)) ||
      moving.some((other, otherIndex) => otherIndex !== index && isWithin(other.real, real)),
  );
  if (unsafe === undefined) return undefined;
  return {
    kind: 'refused',
    refusal: { reason: 'set-aside-unsafe', path: unsafe.from },
    message: `${unsafe.from} is or holds your home directory, the Stendar program files, the unpacked release you are installing from, or the other Stendar data directory, so Stendar moved nothing. Move the old state and config aside yourself, then run stendar install again.`,
  };
};

const daemonRefusal = (
  runtime: IntegrationRuntime,
  stateDirectory: string,
): SetAsideRefusal | undefined => {
  const stored = readDaemonRunRecord(stateDirectory);
  if (stored.kind === 'unreadable') {
    const recordPath = daemonRunRecordPath(stateDirectory);
    return {
      kind: 'refused',
      refusal: { reason: 'daemon-record-unreadable', path: recordPath },
      message: `${recordPath} could not be read, so Stendar cannot tell whether the old daemon still runs, and it moved nothing. Stop any running stendar daemon, remove that file, then run stendar install --set-aside-old-data again.`,
    };
  }
  const pid = runningDaemonPid(runtime, stateDirectory);
  if (pid === undefined) return undefined;
  return {
    kind: 'refused',
    refusal: { reason: 'daemon-running', pid },
    message: `The daemon of the old state in ${stateDirectory} is running, so Stendar moved nothing. Stop it with stendar daemon stop, then run stendar install --set-aside-old-data again.`,
  };
};

const socketRefusal = async (socketPath: string): Promise<SetAsideRefusal | undefined> =>
  (await Effect.runPromise(probeSocket(socketPath)))
    ? {
        kind: 'refused',
        refusal: { reason: 'socket-in-use', path: socketPath },
        message: `A process answers on the Stendar socket ${socketPath}, so a daemon may still use the old state, and Stendar moved nothing. Stop it with stendar daemon stop, then run stendar install --set-aside-old-data again.`,
      }
    : undefined;

const tryHoldDaemonStartLock = async (
  stateDirectory: string,
): Promise<(() => Promise<void>) | undefined> => {
  try {
    return await acquireComposedDaemonStartLock(stateDirectory);
  } catch (cause) {
    if (cause instanceof StartInProgress) return undefined;
    throw cause;
  }
};

const moveAside = (
  runtime: IntegrationRuntime,
  present: readonly { readonly directory: SetAsideMove['directory']; readonly from: string }[],
  startLockHeld: boolean,
): SetAsideOutcome => {
  const moves = present.map((entry) => ({ ...entry, to: freeSibling(entry.from) }));
  const stateLast = [
    ...moves.filter(({ directory }) => directory !== 'state'),
    ...moves.filter(({ directory }) => directory === 'state'),
  ];
  for (const { directory, from, to } of stateLast) {
    renameSync(from, to);
    if (directory === 'state' && startLockHeld) {
      rmSync(composedDaemonStartLockPath(to), { force: true });
    }
    runtime.stderr.write(`Moved the old ${directory} from ${from} to ${to}.\n`);
  }
  return { kind: 'moved', moves };
};

const setOldDataAside = async (input: {
  readonly runtime: IntegrationRuntime;
  readonly layout: ReleaseLayout;
  readonly source: ReleaseSource;
  readonly installation: LocatedInstallation;
}): Promise<SetAsideOutcome> => {
  const { runtime, installation } = input;
  const present = [
    { directory: 'state' as const, from: path.resolve(installation.stateDirectory) },
    { directory: 'config' as const, from: path.resolve(installation.configDirectory) },
  ].filter(({ from }) => entryKind(from) !== 'absent');
  if (present.length === 0) return { kind: 'moved', moves: [] };
  const hazard = setAsideHazard({ ...input, present });
  if (hazard !== undefined) return hazard;
  const state = present.find(({ directory }) => directory === 'state');
  if (state === undefined || !existsSync(state.from)) {
    return (await socketRefusal(installation.socketPath)) ?? moveAside(runtime, present, false);
  }
  const release = await tryHoldDaemonStartLock(state.from);
  if (release === undefined) {
    return {
      kind: 'refused',
      refusal: { reason: 'daemon-starting' },
      message: `A stendar daemon start is running on the old state in ${state.from}, so Stendar moved nothing. When it finishes, stop the daemon with stendar daemon stop, then run stendar install --set-aside-old-data again.`,
    };
  }
  try {
    return (
      daemonRefusal(runtime, state.from) ??
      (await socketRefusal(installation.socketPath)) ??
      moveAside(runtime, present, true)
    );
  } finally {
    await release();
  }
};

const secretFileNote = (
  runtime: IntegrationRuntime,
  installation: LocatedInstallation,
  moves: readonly SetAsideMove[],
): string => {
  const secretFile = encryptedCustodyFilePath({
    env: runtime.env,
    configDirectory: installation.configDirectory,
    realStateDirectory: walkOf(installation.stateDirectory).realLocation,
  });
  const keptOutside =
    !moves.some(({ from }) => isWithin(path.resolve(secretFile), path.resolve(from))) &&
    existsSync(secretFile);
  return keptOutside
    ? `The encrypted secret file at ${secretFile} lies outside the moved directories and did not move. Move it aside too before you run setup. The old directories hold the agent credential files. When you no longer need the old files, revoke the old Coinbase API key at Coinbase and delete them.`
    : 'The old directories hold the encrypted secret file and the agent credential files. When you no longer need them, revoke the old Coinbase API key at Coinbase and delete them.';
};

const setupAgainStep = (installation: LocatedInstallation): string =>
  installation.profile === 'agent-computer'
    ? 'Run stendar setup --profile agent-computer to set Stendar up again on the agent computer profile, because its profile record moved with the config, then stendar mcp setup for each AI client.'
    : 'Run stendar setup to set Stendar up again, then stendar mcp setup for each AI client.';

const installUnderLock = async (
  runtime: IntegrationRuntime,
  lock: HeldProcessLock,
  input: {
    readonly source: ReleaseSource;
    readonly version: string;
    readonly beta: number;
    readonly layout: ReleaseLayout;
    readonly installation: LocatedInstallation;
    readonly setAsideOldData: boolean;
  },
): Promise<void> => {
  const { source, version, beta, layout, installation } = input;
  const installed = installedVersion(layout);
  const unexpected =
    installed.kind === 'unexpected'
      ? installed.path
      : launcherNames
          .filter((name) => launcherLinkState(layout, name) === 'foreign')
          .map((name) => launcherLink(layout, name))
          .at(0);
  if (unexpected !== undefined) {
    refuse(
      runtime,
      { kind: 'install-refused', reason: 'unexpected-entry', path: unexpected },
      `${unexpected} is not a link that Stendar manages. Move it away and run stendar install again.`,
    );
    return;
  }
  if (installed.kind === 'installed' && installed.beta > beta) {
    refuse(
      runtime,
      {
        kind: 'install-refused',
        reason: 'older-version',
        installed: installed.version,
        release: version,
      },
      `${installed.version} is installed. Stendar does not downgrade to ${version}.`,
    );
    return;
  }
  if (installed.kind === 'installed' && installed.beta < beta) {
    refuse(
      runtime,
      {
        kind: 'install-refused',
        reason: 'upgrade-unavailable',
        installed: installed.version,
        release: version,
      },
      `${installed.version} is installed. This build cannot upgrade it to ${version}.`,
    );
    return;
  }
  const retainedData = retainedDataRefusal(layout, installation, runtime.env, 'install');
  if (retainedData !== undefined) {
    refuse(
      runtime,
      { kind: 'install-refused', reason: 'data-inside-program', path: retainedData.path },
      retainedData.message,
    );
    return;
  }
  const found = keptDataOf(installation);
  const keptRefusal =
    found === undefined
      ? keptConfigRefusal({ config: installation.configDirectory, version, beta })
      : keptDataRefusal({ kept: found, version, beta });
  const freshStart = input.setAsideOldData && (keptRefusal !== undefined || found === undefined);
  if (keptRefusal !== undefined && !freshStart) {
    refuse(runtime, { kind: 'install-refused', ...keptRefusal.refusal }, keptRefusal.message);
    return;
  }
  const setAside: SetAsideOutcome = freshStart
    ? await setOldDataAside({ runtime, layout, source, installation })
    : { kind: 'moved', moves: [] };
  if (setAside.kind === 'refused') {
    refuse(runtime, { kind: 'install-refused', ...setAside.refusal }, setAside.message);
    return;
  }
  const { moves } = setAside;
  const kept = freshStart ? undefined : found;
  mkdirSync(layout.releases, { recursive: true, mode: 0o755 });
  const target = path.join(layout.releases, version);
  placeRelease(lock, layout, source.root, target);
  replaceWithLink(lock, layout, layout.current, path.join('releases', version));
  mkdirSync(layout.bin, { recursive: true, mode: 0o755 });
  for (const name of launcherNames) {
    replaceWithLink(lock, layout, launcherLink(layout, name), launcherTarget(layout, name));
  }
  reportResult(runtime, integrationExitCodes.success, {
    kind:
      kept === undefined
        ? installed.kind === 'installed'
          ? 'reinstalled'
          : 'installed'
        : 'repaired',
    version,
    release: target,
    links: launcherNames.map((name) => launcherLink(layout, name)),
    ...(kept === undefined ? {} : { retained: kept }),
    ...(moves.length === 0 ? {} : { setAside: moves }),
  });
  if (!pathHasDirectory(runtime.env, layout.bin)) {
    runtime.stderr.write(
      `Add ${layout.bin} to PATH so that your shell finds stendar, stendar-mcp-http and stendar-mcp-stdio.\n`,
    );
  }
  if (kept !== undefined) {
    runtime.stderr.write(
      `Kept Stendar state in ${kept.state} and config in ${kept.config}. ${repairedNextStep(runtime, kept)}\n`,
    );
  }
  if (moves.length > 0) {
    runtime.stderr.write(
      `${setupAgainStep(installation)}\n${secretFileNote(runtime, installation, moves)}\n`,
    );
  }
};

const removeEmptyDirectory = (directory: string): void => {
  try {
    rmdirSync(directory);
  } catch (cause) {
    if (isMissingFile(cause) || ['ENOTEMPTY', 'EEXIST'].includes(String(errorCode(cause)))) return;
    throw cause;
  }
};

export const removeInstalled = (
  lock: HeldProcessLock,
  layout: ReleaseLayout,
  entry: string,
): void => {
  lock.requireFor(layout.lock);
  rmSync(entry, { recursive: true, force: true });
};

const uninstall = async (runtime: IntegrationRuntime): Promise<void> => {
  const installation = resolveInstallationLayout({
    platform: runtime.platform,
    env: runtime.env,
    systemInstallation: systemInstallationPresent,
    profileRecord: readInstallationProfileRecord,
  });
  if (installation.kind === 'unreadable-profile-record') {
    throw unreadableProfileRecord(installation.path);
  }
  const layout = releaseLayout(runtime.env);
  if (installation.kind !== 'located' || layout === undefined) {
    invalidInstallationPaths(runtime, 'uninstall');
    return;
  }
  await underInstallLock(runtime, 'uninstall', layout, (lock) => {
    uninstallUnderLock(runtime, lock, layout, installation);
  });
};

const uninstallUnderLock = (
  runtime: IntegrationRuntime,
  lock: HeldProcessLock,
  layout: ReleaseLayout,
  installation: LocatedInstallation,
): void => {
  const pid = runningDaemonPid(runtime, installation.stateDirectory);
  if (pid !== undefined) {
    refuse(
      runtime,
      { kind: 'uninstall-refused', reason: 'daemon-running', pid },
      'The daemon is running. Stop the daemon with stendar daemon stop, then run stendar uninstall again.',
    );
    return;
  }
  const retainedData = retainedDataRefusal(layout, installation, runtime.env, 'uninstall');
  if (retainedData !== undefined) {
    refuse(
      runtime,
      { kind: 'uninstall-refused', reason: 'data-inside-program', path: retainedData.path },
      retainedData.message,
    );
    return;
  }
  const dataIsRetained = retainedDirectoriesOf(installation).some(
    (directory) => resolvedOnDisk(directory) === resolvedOnDisk(layout.data),
  );
  const removed: string[] = [];
  for (const name of launcherNames) {
    if (launcherLinkState(layout, name) === 'managed') {
      const link = launcherLink(layout, name);
      removeInstalled(lock, layout, link);
      removed.push(link);
    }
  }
  if (entryKind(layout.current) === 'link') {
    removeInstalled(lock, layout, layout.current);
    removed.push(layout.current);
  }
  if (existsSync(layout.releases)) {
    removeInstalled(lock, layout, layout.releases);
    removed.push(layout.releases);
  }
  if (!dataIsRetained) removeEmptyDirectory(layout.data);
  const retained = {
    state: installation.stateDirectory,
    config: installation.configDirectory,
  };
  reportResult(runtime, integrationExitCodes.success, { kind: 'uninstalled', removed, retained });
  runtime.stderr.write(
    [
      `Kept Stendar state in ${retained.state} and config in ${retained.config}.`,
      'Remove the stendar entry from each AI client that you configured.',
      '',
    ].join('\n'),
  );
};

const runReleaseCommand = async (
  runtime: IntegrationRuntime,
  command: ReleaseCommand,
  action: (runtime: IntegrationRuntime) => Promise<void>,
): Promise<void> => {
  try {
    await action(runtime);
  } catch (cause) {
    reportResult(runtime, integrationExitCodes.protocolError, {
      kind: 'command-failed',
      code: command === 'install' ? 'INSTALL_FAILED' : 'UNINSTALL_FAILED',
    });
    runtime.stderr.write(
      `stendar ${command} failed: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
  }
};

export interface SystemReleaseCommands {
  readonly install: (runtime: IntegrationRuntime) => Promise<void>;
  readonly uninstall: (runtime: IntegrationRuntime) => Promise<void>;
}

const flagRequested = (options: unknown, name: 'system' | 'setAsideOldData'): boolean =>
  typeof options === 'object' && options !== null && Reflect.get(options, name) === true;

export const registerReleaseCommands = (
  program: Command,
  runtime: IntegrationRuntime,
  system: SystemReleaseCommands,
): void => {
  program
    .command('install')
    .description('Install this release into your home directory')
    .option('--system', 'Install a system service on a headless Linux server, as root')
    .addOption(
      new Option(
        '--set-aside-old-data',
        'Move the old state and config directories aside, then install fresh',
      ).conflicts('system'),
    )
    .action(async (options: unknown) => {
      await runReleaseCommand(
        runtime,
        'install',
        flagRequested(options, 'system')
          ? system.install
          : (current) =>
              install(current, { setAsideOldData: flagRequested(options, 'setAsideOldData') }),
      );
    });
  program
    .command('uninstall')
    .description('Remove the installed program and keep state and config')
    .option('--system', 'Remove the system service install, as root')
    .action(async (options: unknown) => {
      await runReleaseCommand(
        runtime,
        'uninstall',
        flagRequested(options, 'system') ? system.uninstall : uninstall,
      );
    });
};
