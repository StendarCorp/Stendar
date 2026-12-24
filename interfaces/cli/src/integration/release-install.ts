import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import {
  DaemonHold,
  UserInstallation,
  type NoDaemon,
  type TakeAgain,
} from '@stendar/client-protocol/no-daemon';
import {
  type LostLock,
  installationHoldsState,
  readSetupReleaseRecord,
  resolveRunningInstallationLayout,
  systemInstallationPresent,
} from '@stendar/client-protocol/installation';
import { posixWord } from '@stendar/control/contracts/shell-words';
import {
  encryptedCustodyFile,
  encryptedCustodyFileVariable,
  setupReleaseRecordPath,
  unreadableProfileRecordText,
  type InstallationLayout,
  type SetupReleaseRecord,
} from '@stendar/control/lifecycle';
import { Option, type Command } from 'commander';
import {
  attemptComposedDaemonStartLock,
  composedDaemonStartLockPath,
  daemonStartLockHolder,
  daemonStartLockRefuses,
} from './child-env.js';
import { reportResult } from './curated-support.js';
import { capitalized, explainOccupied, type OccupiedDaemon } from './daemon-occupied.js';
import { integrationExitCodes, type IntegrationRuntime } from './execute.js';
import { errnoCodeOf } from './errno.js';
import { hostFactsOf, isMissingFile, resolvedLocation } from './host-platform.js';
import {
  damagedLockRepair,
  HeldProcessLock,
  unreleasedLockAdvice,
  unusableLockMessage,
  type LockEntryPresence,
  type ProcessLockAttempt,
} from './process-lock.js';
import {
  readShippedSource,
  releaseAdditionalPermissionFile,
  releaseBinDirectory,
  releaseLauncherNames,
  releaseLicenseFile,
  shippedDirectoryMode,
  shippedEntryFault,
  shippedReleaseEntries,
  type ShippedEntry,
} from '@stendar/control/resources/packaged';
import {
  releaseBetaNumber,
  runningReleaseSource,
  unpackedRelease,
  type ReleaseSource,
} from './release-stamp.js';
import { setupReleaseRecordNames } from './state-tie.js';

export const releaseSourceOf = (runtime: IntegrationRuntime): ReleaseSource =>
  runtime.release ?? runningReleaseSource();

export const shippedLicenseLine = (runtime: IntegrationRuntime): string | undefined => {
  const files = unpackedRelease(releaseSourceOf(runtime));
  if (files.kind !== 'release') return undefined;
  const license = path.join(files.root, releaseLicenseFile);
  const permission = path.join(files.root, releaseAdditionalPermissionFile);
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
  path.join(layout.current, releaseBinDirectory, name);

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

export const requireReleaseLauncherConfig = (input: {
  readonly command: string;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly systemInstallation: () => boolean;
  readonly layout: Pick<LocatedInstallation, 'configDirectory' | 'stateDirectory' | 'socketPath'>;
}): void => {
  const release = resolveRunningInstallationLayout({ ...input, build: 'release' });
  if (
    release.kind === 'located' &&
    release.configDirectory === input.layout.configDirectory &&
    release.stateDirectory === input.layout.stateDirectory &&
    release.socketPath === input.layout.socketPath
  )
    return;
  const used = (folders: Pick<LocatedInstallation, 'configDirectory' | 'stateDirectory'>) =>
    `${folders.configDirectory} and ${folders.stateDirectory}`;
  throw new Error(
    `${input.command} from a source checkout would use ${used(input.layout)}, but the installed release that it sets up to run uses ${release.kind === 'located' ? used(release) : 'other folders'}. Run ${input.command} from the installed release. Nothing was changed.`,
  );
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

const uniqueSibling = (target: string, purpose: string): string =>
  path.join(
    path.dirname(target),
    `.${path.basename(target)}.${purpose}-${randomBytes(6).toString('hex')}`,
  );

interface UnavailableStartLock {
  readonly reason: 'start-lock-unavailable';
  readonly path: string;
  readonly detail: string;
}

export type ReportedOccupant =
  | { readonly reason: 'daemon-running'; readonly pid: number }
  | { readonly reason: 'daemon-starting' }
  | {
      readonly reason:
        | 'daemon-lock-held'
        | 'daemon-lock-unreadable'
        | 'daemon-lock-lost'
        | 'socket-in-use'
        | 'socket-unsettled';
      readonly path: string;
    }
  | { readonly reason: 'service-running' | 'service-unsettled'; readonly state: string }
  | UnavailableStartLock;

export type DaemonOccupant =
  | OccupiedDaemon
  | { readonly kind: 'daemon-starting' }
  | (Omit<UnavailableStartLock, 'reason'> & {
      readonly kind: 'start-lock-unavailable';
      readonly entry: LockEntryPresence;
    });

export const reportedOccupant = (occupant: DaemonOccupant): ReportedOccupant => {
  switch (occupant.kind) {
    case 'runs':
      return { reason: 'daemon-running', pid: occupant.run.pid };
    case 'lock-held':
      return { reason: 'daemon-lock-held', path: occupant.path };
    case 'lock-unreadable':
      return { reason: 'daemon-lock-unreadable', path: occupant.path };
    case 'lock-lost':
      return { reason: 'daemon-lock-lost', path: occupant.path };
    case 'service-lock':
      return reportedOccupant(occupant.lock);
    case 'service-socket':
      return reportedOccupant(occupant.socket);
    case 'socket-answers':
      return { reason: 'socket-in-use', path: occupant.path };
    case 'socket-unsettled':
      return { reason: occupant.kind, path: occupant.path };
    case 'service-runs':
      return { reason: 'service-running', state: occupant.state };
    case 'service-unsettled':
      return { reason: occupant.kind, state: occupant.state };
    case 'daemon-starting':
      return { reason: occupant.kind };
    case 'start-lock-unavailable':
      return { reason: occupant.kind, path: occupant.path, detail: occupant.detail };
  }
};

export interface DaemonScope {
  readonly stateDirectory: string;
  readonly hold: DaemonHold<OccupiedDaemon>;
}

export type ReleaseChangeOutcome<T> =
  | { readonly kind: 'changed'; readonly value: T }
  | { readonly kind: 'occupied'; readonly occupant: DaemonOccupant }
  | { readonly kind: 'stopped-midway'; readonly lost: LostLock };

export type UnusableLock = {
  readonly reason: 'lock-unavailable';
  readonly path: string;
  readonly detail: string;
};

type StateSetAside =
  | { readonly kind: 'moved' }
  | { readonly kind: 'occupied'; readonly occupant: DaemonOccupant };

const untakenStartLock = (
  attempt: Exclude<ProcessLockAttempt, { readonly kind: 'held' }>,
  startLockPath: string,
): DaemonOccupant =>
  attempt.kind === 'busy'
    ? { kind: 'daemon-starting' }
    : {
        kind: 'start-lock-unavailable',
        path: startLockPath,
        detail: attempt.detail,
        entry: attempt.entry,
      };

export class ReleaseChange {
  readonly #lock: HeldProcessLock;
  readonly #layout: ReleaseLayout;
  readonly #made: ReadonlySet<string>;
  readonly #daemon: DaemonScope;
  readonly #held: NoDaemon;
  readonly #takeAgain: TakeAgain<OccupiedDaemon>;
  readonly #retaken: HeldProcessLock[] = [];
  #stateMoved = false;
  #open = true;

  private constructor(input: {
    readonly lock: HeldProcessLock;
    readonly layout: ReleaseLayout;
    readonly made: ReadonlySet<string>;
    readonly daemon: DaemonScope;
    readonly held: NoDaemon;
    readonly takeAgain: TakeAgain<OccupiedDaemon>;
  }) {
    this.#held = input.held;
    this.#takeAgain = input.takeAgain;
    this.#lock = input.lock;
    this.#layout = input.layout;
    this.#made = input.made;
    this.#daemon = input.daemon;
  }

  static async whileDaemonQuiet<T>(
    input: {
      readonly lock: HeldProcessLock;
      readonly layout: ReleaseLayout;
      readonly daemon: DaemonScope;
      readonly advice: OccupantAdvice;
      readonly warn: (line: string) => void;
    },
    work: (change: ReleaseChange) => Promise<T> | T,
  ): Promise<ReleaseChangeOutcome<T>> {
    input.lock.requireFor(input.layout.lock);
    const { daemon } = input;
    const madeDirectories = absentDirectoryChain(daemon.stateDirectory);
    const startLockPath = composedDaemonStartLockPath(daemon.stateDirectory);
    const warnUnreleased = (detail: string): void => {
      input.warn(
        `Stendar could not release the daemon start lock ${startLockPath} (${detail}). ${unreleasedLockAdvice(
          {
            refuses: input.advice.startLockRefuses,
            holder: `stendar command on the state in ${daemon.stateDirectory}`,
          },
        )}`,
      );
    };
    const removeMadeDirectories = (): void => {
      for (const directory of madeDirectories) removeEmptyDirectory(directory);
    };
    const startLock = await attemptComposedDaemonStartLock(daemon.stateDirectory);
    if (
      startLock.kind === 'busy' ||
      (startLock.kind !== 'held' && existsSync(daemon.stateDirectory))
    ) {
      removeMadeDirectories();
      return { kind: 'occupied', occupant: untakenStartLock(startLock, startLockPath) };
    }
    let change: ReleaseChange | undefined;
    try {
      const answer = await daemon.hold.settledWhileNoDaemonRuns((held, takeAgain) => {
        change = new ReleaseChange({
          lock: input.lock,
          layout: input.layout,
          made: new Set(madeDirectories),
          daemon,
          held,
          takeAgain,
        });
        return work(change);
      });
      if (answer.kind === 'done') return { kind: 'changed', value: answer.value };
      const { occupied } = answer;
      return occupied.kind === 'lock-lost' && change !== undefined
        ? { kind: 'stopped-midway', lost: occupied }
        : { kind: 'occupied', occupant: occupied };
    } finally {
      if (change !== undefined) {
        change.#open = false;
        for (const retaken of change.#retaken) {
          const released = await retaken.release();
          if (released.kind === 'failed') warnUnreleased(released.detail);
        }
        if (change.#stateMoved) removeEmptyDirectory(daemon.stateDirectory);
      }
      if (startLock.kind === 'held') {
        const released = await startLock.lock.release();
        if (released.kind === 'failed') warnUnreleased(released.detail);
      }
      removeMadeDirectories();
    }
  }

  moveAside(move: { readonly from: string; readonly to: string }): void {
    this.requireOpen();
    renameSync(move.from, move.to);
  }

  async moveStateAside(
    move: { readonly from: string; readonly to: string },
    onMoved: () => void,
  ): Promise<StateSetAside> {
    this.requireOpen();
    const { stateDirectory } = this.#daemon;
    if (path.resolve(move.from) !== path.resolve(stateDirectory)) {
      throw new TypeError(`${move.from} is not the state directory ${stateDirectory}`);
    }
    this.#held.moveState(move.to);
    this.#stateMoved = true;
    onMoved();
    rmSync(composedDaemonStartLockPath(move.to), { force: true });
    const attempt = await attemptComposedDaemonStartLock(stateDirectory);
    if (attempt.kind !== 'held') {
      return {
        kind: 'occupied',
        occupant: untakenStartLock(attempt, composedDaemonStartLockPath(stateDirectory)),
      };
    }
    this.#retaken.push(attempt.lock);
    const occupant = await this.#takeAgain();
    return occupant === undefined ? { kind: 'moved' } : { kind: 'occupied', occupant };
  }

  makeDirectory(directory: string): void {
    this.requireOpen();
    mkdirSync(directory, { recursive: true, mode: 0o755 });
  }

  get held(): NoDaemon {
    this.requireOpen();
    return this.#held;
  }

  madeHere(directory: string): boolean {
    this.requireOpen();
    return this.#made.has(path.resolve(directory));
  }

  requireOpen(): void {
    if (!this.#open) throw new TypeError(`the release change in ${this.#layout.data} ended`);
    this.#lock.requireFor(this.#layout.lock);
    this.#held.requireHeld();
  }

  get isHeld(): boolean {
    return this.#held.isHeld;
  }
}

export const replaceWithLink = (change: ReleaseChange, linkPath: string, target: string): void => {
  change.requireOpen();
  const staged = uniqueSibling(linkPath, 'link');
  symlinkSync(target, staged);
  try {
    renameSync(staged, linkPath);
  } catch (cause) {
    rmSync(staged, { force: true });
    throw cause;
  }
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
  const ownerUid = lstatSync(source).uid;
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

export const placeRelease = (change: ReleaseChange, source: string, target: string): void => {
  change.requireOpen();
  const staged = uniqueSibling(target, 'install');
  try {
    stagedRelease(source, staged);
    change.requireOpen();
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

type ReleaseCommand = 'install' | 'uninstall';

type LocatedInstallation = Extract<InstallationLayout, { readonly kind: 'located' }>;

const retainedDirectoriesOf = (installation: LocatedInstallation): readonly string[] => [
  installation.stateDirectory,
  installation.configDirectory,
];

const missingOnDisk = (cause: unknown): boolean =>
  isMissingFile(cause) || errnoCodeOf(cause) === 'ENOTDIR';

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

const secretFileOf = (installation: LocatedInstallation, env: NodeJS.ProcessEnv) =>
  encryptedCustodyFile({
    env,
    configDirectory: installation.configDirectory,
    realStateDirectory: walkOf(installation.stateDirectory).realLocation,
  });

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
  const secretFile = retainedPathInProgramFiles(layout, [secretFileOf(installation, env).path]);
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
      readonly reason: 'not-a-release' | 'invalid-home' | 'system-installation';
    }
  | { readonly reason: 'in-progress'; readonly path: string }
  | UnusableLock
  | ReportedOccupant
  | {
      readonly reason:
        | 'unexpected-entry'
        | 'data-inside-program'
        | 'kept-data-unknown'
        | 'set-aside-unsafe';
      readonly path: string;
    }
  | {
      readonly reason: 'older-version' | 'upgrade-unavailable';
      readonly installed: string;
      readonly release: string;
    };

type UninstallRefusal =
  | { readonly reason: 'in-progress'; readonly path: string }
  | UnusableLock
  | ReportedOccupant
  | { readonly reason: 'data-inside-program'; readonly path: string };

type CommandRefusal =
  | ({
      readonly kind: 'install-refused';
      readonly setAside?: readonly SetAsideMove[];
    } & InstallRefusal)
  | ({ readonly kind: 'uninstall-refused' } & UninstallRefusal);

const refuse = (runtime: IntegrationRuntime, refusal: CommandRefusal, message: string): void => {
  reportResult(runtime, integrationExitCodes.rejection, refusal);
  runtime.stderr.write(`${message}\n`);
};

const installLockHolder = 'stendar install or uninstall';

const holdInstallLock = async (
  runtime: IntegrationRuntime,
  command: ReleaseCommand,
  layout: ReleaseLayout,
): Promise<HeldProcessLock | undefined> => {
  const attempt: ProcessLockAttempt = await HeldProcessLock.attempt({ path: layout.lock });
  switch (attempt.kind) {
    case 'held':
      return attempt.lock;
    case 'busy':
      refuse(
        runtime,
        { kind: `${command}-refused`, reason: 'in-progress', path: layout.lock },
        `Another stendar install or uninstall holds the install lock ${layout.lock}. Run stendar ${posixWord(command)} again when it finishes.`,
      );
      return undefined;
    case 'unreadable':
    case 'unavailable':
      refuse(
        runtime,
        {
          kind: `${command}-refused`,
          reason: 'lock-unavailable',
          path: layout.lock,
          detail: attempt.detail,
        },
        unusableLockMessage({
          label: 'install lock',
          lock: layout.lock,
          detail: attempt.detail,
          entry: attempt.entry,
          holder: installLockHolder,
          again: `stendar ${posixWord(command)}`,
        }),
      );
      return undefined;
  }
};

const installLockRefuses = 'A stendar install and uninstall refuse';

const releasingHeldInstallLock = async (
  runtime: IntegrationRuntime,
  lock: HeldProcessLock,
): Promise<void> => {
  const released = await lock.release();
  if (released.kind === 'released') return;
  warnOn(runtime)(
    `Stendar could not release the install lock ${lock.path} (${released.detail}). ${unreleasedLockAdvice(
      { refuses: installLockRefuses, holder: installLockHolder },
    )}`,
  );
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
    await releasingHeldInstallLock(runtime, lock);
  }
};

const refuseOnSystemInstallation = (runtime: IntegrationRuntime): void => {
  refuse(
    runtime,
    { kind: 'install-refused', reason: 'system-installation' },
    'This computer runs Stendar as a system service, and every stendar command here uses it. Run sudo stendar install --system from the unpacked release to replace its release.',
  );
};

const install = async (
  runtime: IntegrationRuntime,
  options: { readonly setAsideOldData: boolean },
): Promise<void> => {
  const release = unpackedRelease(releaseSourceOf(runtime));
  if (release.kind !== 'release') {
    refuse(
      runtime,
      { kind: 'install-refused', reason: 'not-a-release' },
      `Stendar installs the release the running program belongs to, and ${release.detail}. Run stendar install from the bin directory of an unpacked Stendar release tarball.`,
    );
    return;
  }
  const { root: releaseRoot, version, beta } = release;
  const layout = releaseLayout(runtime.env);
  if (layout === undefined) {
    refuse(
      runtime,
      { kind: 'install-refused', reason: 'invalid-home' },
      'stendar install needs HOME set to an absolute path.',
    );
    return;
  }
  const installation = resolveRunningInstallationLayout({
    build: 'release',
    platform: runtime.platform,
    env: runtime.env,
    systemInstallation: runtime.systemHost?.installed,
  });
  if (installation.kind === 'unreadable-profile-record') {
    throw unreadableProfileRecord(installation.path);
  }
  if (installation.kind !== 'located') {
    invalidInstallationPaths(runtime, 'install');
    return;
  }
  const daemon = daemonScopeOf(runtime, installation);
  if (daemon === undefined) {
    refuseOnSystemInstallation(runtime);
    return;
  }
  await underInstallLock(runtime, 'install', layout, (lock) =>
    installUnderLock(runtime, lock, {
      daemon,
      releaseRoot,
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

export type KeptRefusal = {
  readonly refusal:
    | { readonly reason: 'kept-data-unknown'; readonly path: string }
    | {
        readonly reason: 'older-version' | 'upgrade-unavailable';
        readonly installed: string;
        readonly release: string;
      };
  readonly message: string;
};

interface KeptCheck {
  readonly version: string;
  readonly beta: number;
  readonly advice: string;
}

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
): boolean => setupReleaseRecordNames(record, kept.state);

const keptDataRefusal = (kept: KeptData, check: KeptCheck): KeptRefusal | undefined => {
  const { version, beta, advice } = check;
  const record = readSetupReleaseRecord(kept.config);
  const keptVersion =
    record.kind === 'recorded' && recordDescribes(record, kept) ? record.release : undefined;
  const keptBeta = keptVersion === undefined ? undefined : releaseBetaNumber(keptVersion);
  if (keptVersion === undefined || keptBeta === undefined) {
    const recordPath = setupReleaseRecordPath(kept.config);
    return {
      refusal: { reason: 'kept-data-unknown', path: recordPath },
      message: `Stendar keeps state in ${kept.state} and config in ${kept.config}, and ${recordPath} ${recordProblem(record, kept)}, so Stendar cannot tell which release set them up. ${advice}`,
    };
  }
  if (keptBeta === beta) return undefined;
  return {
    refusal: {
      reason: keptBeta > beta ? 'older-version' : 'upgrade-unavailable',
      installed: keptVersion,
      release: version,
    },
    message: `${keptVersion} set up the state in ${kept.state}, and ${version} cannot use it. ${advice}`,
  };
};

const keptConfigRefusal = (config: string, check: KeptCheck): KeptRefusal | undefined => {
  const { version, beta, advice } = check;
  const record = readSetupReleaseRecord(config);
  const recordPath = setupReleaseRecordPath(config);
  switch (record.kind) {
    case 'absent':
      return undefined;
    case 'unreadable':
      return {
        refusal: { reason: 'kept-data-unknown', path: recordPath },
        message: `Stendar keeps config in ${config}, and ${recordPath} could not be read, so Stendar cannot tell which release set it up. ${advice}`,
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
        message: `${record.release} set up the config in ${config}, and ${version} cannot use it. ${advice}`,
      };
    }
  }
};

export const keptInstallationOf = (
  directories: { readonly stateDirectory: string; readonly configDirectory: string },
  check: KeptCheck,
): { readonly kept: KeptData | undefined; readonly refusal: KeptRefusal | undefined } => {
  const kept = installationHoldsState(directories.stateDirectory)
    ? { state: directories.stateDirectory, config: directories.configDirectory }
    : undefined;
  return {
    kept,
    refusal:
      kept === undefined
        ? keptConfigRefusal(directories.configDirectory, check)
        : keptDataRefusal(kept, check),
  };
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

type SetAsideRefusal = {
  readonly kind: 'refused';
  readonly refusal: InstallRefusal;
  readonly message: string;
  readonly setAside?: readonly SetAsideMove[];
};

type SetAsideOutcome =
  | { readonly kind: 'moved'; readonly moves: readonly SetAsideMove[] }
  | SetAsideRefusal;

const setAsideHazard = (input: {
  readonly runtime: IntegrationRuntime;
  readonly layout: ReleaseLayout;
  readonly releaseRoot: string;
  readonly present: readonly { readonly from: string }[];
}): SetAsideRefusal | undefined => {
  const { runtime, layout, releaseRoot, present } = input;
  const home = absolutePath(runtime.env.HOME);
  const kept = [home, layout.data, layout.bin, layout.lock, releaseRoot]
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

const moveBack = (runtime: IntegrationRuntime, done: SetAsideMove[]): void => {
  for (const move of done.splice(0).reverse()) {
    const { directory, from, to } = move;
    try {
      renameSync(to, from);
      runtime.stderr.write(
        `Moved the old ${directory} back from ${posixWord(to)} to ${posixWord(from)}.\n`,
      );
    } catch (cause) {
      done.push(move);
      runtime.stderr.write(
        `Stendar could not move the old ${directory} back from ${posixWord(to)} to ${posixWord(from)} (${errnoCodeOf(cause) ?? 'an error with no code'}). Move it back yourself before you run stendar install again.\n`,
      );
    }
  }
};

const setAsideNote = (installation: LocatedInstallation, env: NodeJS.ProcessEnv): string => {
  const secretFile = secretFileOf(installation, env);
  const contents =
    secretFile.source === 'default'
      ? 'The old directories hold the agent credential files and any encrypted secret file.'
      : `The old directories hold the agent credential files. Before the move, ${encryptedCustodyFileVariable} named ${posixWord(secretFile.path)} as the encrypted secret file. Keep that file. Before you run setup, set the variable to an absolute path where nothing exists.`;
  return `${contents} When you no longer need the old files, revoke the old Coinbase API key at Coinbase and delete them.`;
};

const moveAside = async (
  runtime: IntegrationRuntime,
  change: ReleaseChange,
  present: readonly { readonly directory: SetAsideMove['directory']; readonly from: string }[],
  note: string,
  done: SetAsideMove[],
): Promise<SetAsideOutcome> => {
  change.requireOpen();
  const moves = present.map((entry) => ({ ...entry, to: freeSibling(entry.from) }));
  const stateLast = [
    ...moves.filter(({ directory }) => directory !== 'state'),
    ...moves.filter(({ directory }) => directory === 'state'),
  ];
  const reportMove = (move: SetAsideMove): void => {
    done.push(move);
    runtime.stderr.write(
      `Moved the old ${move.directory} from ${posixWord(move.from)} to ${posixWord(move.to)}.\n`,
    );
    if (done.length === moves.length) runtime.stderr.write(`${note}\n`);
  };
  try {
    for (const move of stateLast) {
      if (move.directory !== 'state') {
        change.moveAside(move);
        reportMove(move);
        continue;
      }
      const moved = await change.moveStateAside(move, () => {
        reportMove(move);
      });
      if (moved.kind === 'occupied') {
        return {
          kind: 'refused',
          refusal: reportedOccupant(moved.occupant),
          message: occupiedMessage(moved.occupant, {
            state: move.from,
            again: 'stendar install --set-aside-old-data',
            nothing: 'moved the old data aside but changed no program file',
            advice: ownAccountAdvice,
            platform: runtime.platform,
          }),
          setAside: [...done],
        };
      }
    }
  } catch (cause) {
    if (change.isHeld && !done.some(({ directory }) => directory === 'state')) {
      moveBack(runtime, done);
    }
    throw cause;
  }
  return { kind: 'moved', moves };
};

type PlannedSetAside =
  | {
      readonly kind: 'present';
      readonly present: readonly {
        readonly directory: SetAsideMove['directory'];
        readonly from: string;
      }[];
    }
  | SetAsideRefusal;

const plannedSetAside = (input: {
  readonly runtime: IntegrationRuntime;
  readonly change: ReleaseChange;
  readonly layout: ReleaseLayout;
  readonly releaseRoot: string;
  readonly installation: LocatedInstallation;
}): PlannedSetAside => {
  const { change, installation } = input;
  const present = [
    { directory: 'state' as const, from: path.resolve(installation.stateDirectory) },
    { directory: 'config' as const, from: path.resolve(installation.configDirectory) },
  ].filter(({ from }) => entryKind(from) !== 'absent' && !change.madeHere(from));
  if (present.length === 0) return { kind: 'present', present: [] };
  return setAsideHazard({ ...input, present }) ?? { kind: 'present', present };
};

const daemonScopeOf = (
  runtime: IntegrationRuntime,
  layout: LocatedInstallation,
): DaemonScope | undefined => {
  const installation = UserInstallation.of(layout);
  return installation === undefined
    ? undefined
    : {
        stateDirectory: layout.stateDirectory,
        hold: DaemonHold.onInstallation({ installation, host: hostFactsOf(runtime) }),
      };
};

export const warnOn =
  (runtime: IntegrationRuntime) =>
  (line: string): void => {
    runtime.stderr.write(`${line}\n`);
  };

export interface OccupantAdvice {
  readonly stopRecorded: (pid: number) => string;
  readonly starter: string;
  readonly afterStart: string;
  readonly stopAny: string;
  readonly startLockRefuses: string;
}

export const occupiedMessage = (
  occupant: DaemonOccupant,
  input: {
    readonly state: string;
    readonly again: string;
    readonly nothing:
      | 'changed nothing'
      | 'moved nothing'
      | 'removed nothing'
      | 'moved the old data aside but changed no program file';
    readonly advice: OccupantAdvice;
    readonly platform: NodeJS.Platform;
  },
): string => {
  const { state, nothing, advice } = input;
  const again = `run ${input.again} again`;
  switch (occupant.kind) {
    case 'runs':
      return `The daemon, process ${String(occupant.run.pid)}, runs on the state in ${state}, so Stendar ${nothing}. ${advice.stopRecorded(occupant.run.pid)}, then ${again}.`;
    case 'daemon-starting':
      return `${advice.starter} is starting a daemon on the state in ${state}, so Stendar ${nothing}. ${advice.afterStart}, then ${again}.`;
    case 'lock-held':
    case 'lock-unreadable':
    case 'lock-lost':
    case 'socket-answers':
    case 'socket-unsettled':
    case 'service-runs':
    case 'service-unsettled':
    case 'service-lock':
    case 'service-socket': {
      const { found, step } = explainOccupied(occupant, input.platform);
      return `A daemon may still use the state in ${state}, so Stendar ${nothing}: ${found}. ${step}, then ${again}.`;
    }
    case 'start-lock-unavailable':
      return `Stendar could not take the daemon start lock ${occupant.path} (${occupant.detail}), so it cannot tell whether a daemon starts on the state in ${state}, and it ${nothing}. ${advice.stopAny}, ${damagedLockRepair(
        { lock: occupant.path, entry: occupant.entry, holder: daemonStartLockHolder },
      )}, then ${again}.`;
  }
};

export const lockLostMessage = (
  lost: LostLock,
  input: { readonly again: string; readonly platform: NodeJS.Platform },
): string => {
  const { found, step } = explainOccupied(lost, input.platform);
  return `${capitalized(found)}. Stendar may not have finished, so some of its program files may have changed. ${step}, then run ${input.again} again.`;
};

const ownAccountAdvice: OccupantAdvice = {
  stopRecorded: () => 'Stop it with stendar daemon stop',
  starter: 'A stendar daemon start',
  afterStart: 'When it finishes, stop the daemon with stendar daemon stop',
  stopAny: 'Stop any running daemon with stendar daemon stop',
  startLockRefuses: daemonStartLockRefuses,
};

const besideSystemAdvice: OccupantAdvice = {
  ...ownAccountAdvice,
  stopRecorded: (pid) => `End it with \`kill ${String(pid)}\``,
  afterStart: 'When it finishes, end that daemon',
  stopAny: 'End any stendar daemon that runs as your account',
};

const setupAgainStep = (installation: LocatedInstallation): string =>
  installation.profile === 'agent-computer'
    ? 'Run stendar setup --profile agent-computer to set Stendar up again on the agent computer profile, because its profile record moved with the config, then stendar mcp setup for each AI client.'
    : 'Run stendar setup to set Stendar up again, then stendar mcp setup for each AI client.';

const lostWhileMovingMessage = (input: {
  readonly lost: LostLock;
  readonly moved: readonly SetAsideMove[];
  readonly installation: LocatedInstallation;
  readonly platform: NodeJS.Platform;
}): string => {
  const { lost, moved, installation, platform } = input;
  if (moved.length === 0) {
    return lockLostMessage(lost, { again: 'stendar install --set-aside-old-data', platform });
  }
  if (moved.some(({ directory }) => directory === 'state')) {
    return `${lockLostMessage(lost, { again: 'stendar install', platform })} The old data is set aside. ${setupAgainStep(installation)}`;
  }
  const back = moved.map(({ from, to }) => `Move ${posixWord(to)} back to ${posixWord(from)}`);
  const { found, step } = explainOccupied(lost, platform);
  return `${capitalized(found)}. Stendar stopped before it moved the old state in ${posixWord(installation.stateDirectory)}. ${step}. ${back.join('. ')}, then run stendar install --set-aside-old-data again.`;
};

const installUnderLock = async (
  runtime: IntegrationRuntime,
  lock: HeldProcessLock,
  input: {
    readonly releaseRoot: string;
    readonly version: string;
    readonly beta: number;
    readonly layout: ReleaseLayout;
    readonly installation: LocatedInstallation;
    readonly daemon: DaemonScope;
    readonly setAsideOldData: boolean;
  },
): Promise<void> => {
  const { releaseRoot, version, beta, layout, installation, daemon } = input;
  const installed = installedVersion(layout);
  const unexpected =
    installed.kind === 'unexpected'
      ? installed.path
      : releaseLauncherNames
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
  const { kept: found, refusal: keptRefusal } = keptInstallationOf(installation, {
    version,
    beta,
    advice:
      'Run stendar install --set-aside-old-data to move the state and config directories aside and install the new build with fresh data, or install the build that set them up.',
  });
  const freshStart = input.setAsideOldData && (keptRefusal !== undefined || found === undefined);
  if (keptRefusal !== undefined && !freshStart) {
    refuse(runtime, { kind: 'install-refused', ...keptRefusal.refusal }, keptRefusal.message);
    return;
  }
  const target = path.join(layout.releases, version);
  const movedAside: SetAsideMove[] = [];
  const changed = await ReleaseChange.whileDaemonQuiet(
    {
      lock,
      layout,
      daemon,
      advice: ownAccountAdvice,
      warn: warnOn(runtime),
    },
    async (change): Promise<SetAsideOutcome> => {
      const moving = freshStart
        ? plannedSetAside({ runtime, change, layout, releaseRoot, installation })
        : { kind: 'present' as const, present: [] };
      if (moving.kind === 'refused') return moving;
      const moved = await moveAside(
        runtime,
        change,
        moving.present,
        setAsideNote(installation, runtime.env),
        movedAside,
      );
      if (moved.kind === 'refused') return moved;
      change.makeDirectory(layout.releases);
      placeRelease(change, releaseRoot, target);
      replaceWithLink(change, layout.current, path.join('releases', version));
      change.makeDirectory(layout.bin);
      for (const name of releaseLauncherNames) {
        replaceWithLink(change, launcherLink(layout, name), launcherTarget(layout, name));
      }
      return moved;
    },
  );
  if (changed.kind === 'occupied') {
    refuse(
      runtime,
      { kind: 'install-refused', ...reportedOccupant(changed.occupant) },
      occupiedMessage(changed.occupant, {
        state: installation.stateDirectory,
        again: freshStart ? 'stendar install --set-aside-old-data' : 'stendar install',
        nothing: freshStart ? 'moved nothing' : 'changed nothing',
        advice: ownAccountAdvice,
        platform: runtime.platform,
      }),
    );
    return;
  }
  if (changed.kind === 'stopped-midway') {
    refuse(
      runtime,
      {
        kind: 'install-refused',
        ...reportedOccupant(changed.lost),
        ...(movedAside.length === 0 ? {} : { setAside: movedAside }),
      },
      freshStart
        ? lostWhileMovingMessage({
            lost: changed.lost,
            moved: movedAside,
            installation,
            platform: runtime.platform,
          })
        : lockLostMessage(changed.lost, { again: 'stendar install', platform: runtime.platform }),
    );
    return;
  }
  const setAside = changed.value;
  if (setAside.kind === 'refused') {
    refuse(
      runtime,
      {
        kind: 'install-refused',
        ...setAside.refusal,
        ...(setAside.setAside === undefined ? {} : { setAside: setAside.setAside }),
      },
      setAside.setAside === undefined
        ? setAside.message
        : `${setAside.message} ${setupAgainStep(installation)}`,
    );
    return;
  }
  const { moves } = setAside;
  const kept = freshStart ? undefined : found;
  reportResult(runtime, integrationExitCodes.success, {
    kind:
      kept === undefined
        ? installed.kind === 'installed'
          ? 'reinstalled'
          : 'installed'
        : 'repaired',
    version,
    release: target,
    links: releaseLauncherNames.map((name) => launcherLink(layout, name)),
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
      `Kept Stendar state in ${kept.state} and config in ${kept.config}. Start the daemon with stendar daemon start.\n`,
    );
  }
  if (moves.length > 0) {
    runtime.stderr.write(`${setupAgainStep(installation)}\n`);
  }
};

const absentDirectoryChain = (directory: string): readonly string[] => {
  const chain: string[] = [];
  for (let current = path.resolve(directory); entryKind(current) === 'absent'; ) {
    chain.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain;
};

const removeEmptyDirectory = (directory: string): void => {
  try {
    rmdirSync(directory);
  } catch (cause) {
    if (isMissingFile(cause) || ['ENOTEMPTY', 'EEXIST'].includes(errnoCodeOf(cause) ?? '')) return;
    throw cause;
  }
};

export const removeInstalled = (change: ReleaseChange, entry: string): void => {
  change.requireOpen();
  rmSync(entry, { recursive: true, force: true });
};

const uninstall = async (runtime: IntegrationRuntime): Promise<void> => {
  const besideSystem =
    runtime.platform === 'linux' && (runtime.systemHost?.installed ?? systemInstallationPresent)();
  const installation = resolveRunningInstallationLayout({
    build: 'release',
    platform: runtime.platform,
    env: runtime.env,
    systemInstallation: () => false,
  });
  if (installation.kind === 'unreadable-profile-record') {
    throw unreadableProfileRecord(installation.path);
  }
  const layout = releaseLayout(runtime.env);
  const daemon = installation.kind === 'located' ? daemonScopeOf(runtime, installation) : undefined;
  if (installation.kind !== 'located' || layout === undefined || daemon === undefined) {
    invalidInstallationPaths(runtime, 'uninstall');
    return;
  }
  await underInstallLock(runtime, 'uninstall', layout, (lock) =>
    uninstallUnderLock(runtime, lock, { layout, installation, daemon, besideSystem }),
  );
};

const uninstallUnderLock = async (
  runtime: IntegrationRuntime,
  lock: HeldProcessLock,
  input: {
    readonly layout: ReleaseLayout;
    readonly installation: LocatedInstallation;
    readonly daemon: DaemonScope;
    readonly besideSystem: boolean;
  },
): Promise<void> => {
  const { layout, installation, daemon, besideSystem } = input;
  const advice = besideSystem ? besideSystemAdvice : ownAccountAdvice;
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
  const changed = await ReleaseChange.whileDaemonQuiet(
    {
      lock,
      layout,
      daemon,
      advice,
      warn: warnOn(runtime),
    },
    (change) => {
      const removed: string[] = [];
      for (const name of releaseLauncherNames) {
        if (launcherLinkState(layout, name) === 'managed') {
          const link = launcherLink(layout, name);
          removeInstalled(change, link);
          removed.push(link);
        }
      }
      if (entryKind(layout.current) === 'link') {
        removeInstalled(change, layout.current);
        removed.push(layout.current);
      }
      if (existsSync(layout.releases)) {
        removeInstalled(change, layout.releases);
        removed.push(layout.releases);
      }
      return removed;
    },
  );
  if (changed.kind === 'occupied') {
    refuse(
      runtime,
      { kind: 'uninstall-refused', ...reportedOccupant(changed.occupant) },
      occupiedMessage(changed.occupant, {
        state: installation.stateDirectory,
        again: 'stendar uninstall',
        nothing: 'removed nothing',
        advice,
        platform: runtime.platform,
      }),
    );
    return;
  }
  if (changed.kind === 'stopped-midway') {
    refuse(
      runtime,
      { kind: 'uninstall-refused', ...reportedOccupant(changed.lost) },
      lockLostMessage(changed.lost, { again: 'stendar uninstall', platform: runtime.platform }),
    );
    return;
  }
  if (!dataIsRetained) removeEmptyDirectory(layout.data);
  const retained = {
    state: installation.stateDirectory,
    config: installation.configDirectory,
  };
  reportResult(runtime, integrationExitCodes.success, {
    kind: 'uninstalled',
    removed: changed.value,
    retained,
    ...(besideSystem ? { systemInstallation: 'kept' } : {}),
  });
  runtime.stderr.write(
    [
      `Kept Stendar state in ${retained.state} and config in ${retained.config}.`,
      'Remove the stendar entry from each AI client that you configured.',
      ...(besideSystem
        ? [
            'The system installation stays on this computer. To remove it, run sudo stendar uninstall --system.',
          ]
        : []),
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
