import { execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  chmodSync,
  existsSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import {
  daemonLockFile,
  SYSTEM_INSTALLATION,
  type InstallationLayout,
  type InstallationProfile,
} from '@stendar/control/lifecycle';
import {
  custodyRecordPath,
  daemonLogPath,
  openDaemonLog,
  systemInstallationPresent,
  systemRuntimeLocked,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import {
  lookForDaemonBesideService,
  DaemonHold,
  type NoDaemon,
  type Occupied,
  type DaemonPlace,
  type HelperLaunch,
} from '@stendar/client-protocol/no-daemon';
import { NO_OFF_HOST_APPROVAL_ROUTE_NOTICE } from '@stendar/control/authority/proposals';
import { replaceStateFileSync, requireReplaced } from '@stendar/control/resources/state-file';
import { defectOnRejection } from '@stendar/control/resources';
import { Effect } from 'effect';
import { reportResult } from './curated-support.js';
import { composedDaemonStartLockPath } from './child-env.js';
import { localWork, LocalWorkFailed, type LocalWorkError } from './local-work.js';
import {
  daemonExitWaitMs,
  daemonAnswers,
  spawnEnrollmentDaemonAs,
  claimWhenNothingRuns,
  stopLaunchedDaemon,
  stopOutcomeOf,
  waitForServiceStart,
  type DaemonAccount,
  type SpawnDaemon,
  type StopDaemonResult,
} from './daemon-launch.js';
import {
  integrationExitCodes,
  reportCommandFailure,
  type IntegrationRuntime,
  type UnlockSource,
} from './execute.js';
import {
  capitalized,
  explainOccupied,
  isUnitInTheWay,
  type OccupiedDaemon,
  type OccupiedService,
  type UnitInTheWay,
} from './daemon-occupied.js';
import { hostFactsOf, isMissingFile, isWsl } from './host-platform.js';
import {
  HeldProcessLock,
  unreleasedLockAdvice,
  unusableLockMessage,
  type ProcessLockAttempt,
} from './process-lock.js';
import { internalProgramLaunch } from '../release/internal-program.js';
import { internalRoleArguments } from '../release/release-layout.js';
import {
  releaseBinDirectory,
  releaseLauncherNames,
  releaseLauncherProgram,
} from '@stendar/control/resources/packaged';
import { SealedUnlockKey, UnlockKeyPath, type SealingHost } from './unlock-key.js';
import {
  entryKind,
  installedVersion,
  keptInstallationOf,
  launcherLink,
  launcherLinkState,
  launcherTarget,
  placeRelease,
  ReleaseChange,
  type ReleaseChangeOutcome,
  releaseSourceOf,
  removeInstalled,
  replaceWithLink,
  lockLostMessage,
  occupiedMessage,
  reportedOccupant,
  warnOn,
  type DaemonOccupant,
  type ReportedOccupant,
  type DaemonScope,
  type KeptRefusal,
  type OccupantAdvice,
  type ReleaseLayout,
  type UnusableLock,
} from './release-install.js';
import { unpackedRelease } from './release-stamp.js';
import { readUnlockPassphrase } from './unlock-passphrase.js';

const SYSTEMD_MINIMUM_VERSION = 251;
const credentialsExitStatus = 243;

const commandTimeoutMs = 60_000;
const serviceSettleMilliseconds = 30_000;
const serviceSettlePollMilliseconds = 250;
const commandOutputLimit = 65_536;
const groupOrOtherWrite = 0o022;

type SystemPathKey =
  | 'programDirectory'
  | 'launcherDirectory'
  | 'configDirectory'
  | 'stateDirectory'
  | 'runtimeDirectory'
  | 'socketPath'
  | 'trustRecordPath'
  | 'unitPath'
  | 'lockMarkerPath'
  | 'credentialDirectory'
  | 'encryptedCredentialDirectory';

export type SystemPaths = Readonly<Record<SystemPathKey, string>>;

export const systemPaths: SystemPaths = SYSTEM_INSTALLATION;

interface CommandOutcome {
  readonly code: number;
  readonly stdout: string;
}

export interface SystemHost {
  readonly installed: () => boolean;
  readonly systemdRuns: () => boolean;
  readonly uid: () => number;
  readonly superuser: number;
  readonly arch: string;
  readonly glibc: boolean;
  readonly paths: SystemPaths;
  readonly run: (
    command: string,
    args: readonly string[],
    input?: Buffer,
  ) => Promise<CommandOutcome>;
  readonly chown: (entry: string, uid: number, gid: number) => void;
  readonly lockHelper: HelperLaunch;
  readonly settleMilliseconds: number;
}

const runCommand = (
  command: string,
  args: readonly string[],
  input?: Buffer,
): Promise<CommandOutcome> =>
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

const runtimeHasGlibc = (): boolean => {
  const report = process.report.getReport();
  const header =
    typeof report === 'object' && report !== null && 'header' in report ? report.header : undefined;
  return (
    typeof header === 'object' &&
    header !== null &&
    'glibcVersionRuntime' in header &&
    typeof header.glibcVersionRuntime === 'string'
  );
};

const systemdRuntimeDirectory = '/run/systemd/system';

export const systemdRunsAt = (directory = systemdRuntimeDirectory): boolean => {
  try {
    lstatSync(directory);
    return true;
  } catch (cause) {
    return !isMissingFile(cause);
  }
};

const defaultSystemHost = (): SystemHost => ({
  installed: systemInstallationPresent,
  systemdRuns: () => systemdRunsAt(),
  uid: () => process.getuid?.() ?? -1,
  superuser: 0,
  arch: process.arch,
  glibc: runtimeHasGlibc(),
  paths: systemPaths,
  run: runCommand,
  chown: lchownSync,
  lockHelper: () => internalProgramLaunch('lock-holder'),
  settleMilliseconds: serviceSettleMilliseconds,
});

export const systemHostOf = (runtime: IntegrationRuntime): SystemHost =>
  runtime.systemHost ?? defaultSystemHost();

export const installationLayoutOf = (runtime: IntegrationRuntime): InstallationLayout =>
  resolveRunningInstallationLayout({
    platform: runtime.platform,
    env: runtime.env,
    systemInstallation: systemHostOf(runtime).installed,
  });

const sudoStendarCommand = 'sudo stendar command';

type SystemRefusal = { readonly message: string } & (
  | UnusableLock
  | {
      readonly reason:
        | 'not-root'
        | 'unsupported-host'
        | 'systemd-too-old'
        | 'not-a-release'
        | 'unexpected-entry'
        | 'account-unusable'
        | 'service-running'
        | 'not-installed'
        | 'in-progress'
        | 'unattended'
        | 'unlock-source-fixed'
        | 'unlock-key-unavailable'
        | 'unlock-key-unclaimed'
        | 'unlock-descriptor';
      readonly path?: string;
    }
  | ReportedOccupant
  | KeptRefusal['refusal']
);

type SystemCommand =
  | 'install'
  | 'uninstall'
  | 'setup'
  | 'daemon start'
  | 'daemon stop'
  | 'daemon unlock';

const systemInvocation = (command: SystemCommand): string =>
  command.startsWith('daemon ') ? `stendar ${command}` : `stendar ${command} --system`;

const refuseSystem = (
  runtime: IntegrationRuntime,
  command: SystemCommand,
  refusal: SystemRefusal,
): void => {
  const { message, ...reported } = refusal;
  reportResult(runtime, integrationExitCodes.rejection, {
    kind: `system-${command.replace(' ', '-')}-refused`,
    ...reported,
  });
  runtime.stderr.write(`${message}\n`);
};

const systemdVersionOf = (output: string): number | undefined => {
  const match = /^systemd (\d+)/u.exec(output);
  return match === null ? undefined : Number(match[1]);
};

const hostRefusal = async (
  runtime: IntegrationRuntime,
  host: SystemHost,
  command: SystemCommand,
): Promise<SystemRefusal | undefined> => {
  if (runtime.platform !== 'linux' || isWsl(runtime.platform, hostFactsOf(runtime))) {
    return {
      reason: 'unsupported-host',
      message: command.startsWith('daemon ')
        ? `The system service runs only on a headless Linux server, not under WSL, macOS or Windows. Use stendar ${command} on a user install there.`
        : `stendar ${command} --system runs only on a headless Linux server, not under WSL, macOS or Windows. Use stendar ${command} without --system there.`,
    };
  }
  if (host.uid() !== host.superuser) {
    return {
      reason: 'not-root',
      message: `${systemInvocation(command)} needs root on the system service. Run sudo ${systemInvocation(command)}.`,
    };
  }
  if (host.arch !== 'x64' || !host.glibc) {
    return {
      reason: 'unsupported-host',
      message:
        'The system service profile supports linux-x64 hosts with glibc, such as Ubuntu 24.04 or Debian 13.',
    };
  }
  const version = systemdVersionOf((await host.run('systemctl', ['--version'])).stdout);
  if (version === undefined || version < SYSTEMD_MINIMUM_VERSION) {
    return {
      reason: 'systemd-too-old',
      message: `The system service profile needs systemd ${SYSTEMD_MINIMUM_VERSION} or later, for service credentials that may be absent at start. Ubuntu 24.04 and Debian 13 ship a version that qualifies.`,
    };
  }
  return undefined;
};

const systemReleaseLayout = (paths: SystemPaths): ReleaseLayout => ({
  data: paths.programDirectory,
  releases: path.join(paths.programDirectory, 'releases'),
  current: path.join(paths.programDirectory, 'current'),
  bin: paths.launcherDirectory,
  lock: path.join(paths.programDirectory, '.install.lock'),
});

interface ServiceAccounts {
  readonly serviceUid: number;
  readonly serviceGid: number;
  readonly clientGid: number;
}

const accountField = (line: string, index: number): number | undefined => {
  const field = line.trim().split(':')[index];
  return field !== undefined && /^\d+$/u.test(field) ? Number(field) : undefined;
};

const lookupAccounts = async (host: SystemHost): Promise<ServiceAccounts | undefined> => {
  const user = await host.run('getent', ['passwd', SYSTEM_INSTALLATION.serviceAccount]);
  const group = await host.run('getent', ['group', SYSTEM_INSTALLATION.clientGroup]);
  if (user.code !== 0 || group.code !== 0) return undefined;
  const serviceUid = accountField(user.stdout, 2);
  const serviceGid = accountField(user.stdout, 3);
  const clientGid = accountField(group.stdout, 2);
  if (serviceUid === undefined || serviceGid === undefined || clientGid === undefined) {
    return undefined;
  }
  return { serviceUid, serviceGid, clientGid };
};

const ensureAccounts = async (host: SystemHost): Promise<ServiceAccounts | SystemRefusal> => {
  if ((await host.run('getent', ['group', SYSTEM_INSTALLATION.clientGroup])).code !== 0) {
    await host.run('groupadd', ['--system', SYSTEM_INSTALLATION.clientGroup]);
  }
  if ((await host.run('getent', ['passwd', SYSTEM_INSTALLATION.serviceAccount])).code !== 0) {
    await host.run('useradd', [
      '--system',
      '--user-group',
      '--no-create-home',
      '--home-dir',
      host.paths.stateDirectory,
      '--shell',
      '/usr/sbin/nologin',
      SYSTEM_INSTALLATION.serviceAccount,
    ]);
  }
  const accounts = await lookupAccounts(host);
  if (accounts === undefined || accounts.serviceUid === 0) {
    return {
      reason: 'account-unusable',
      message: `Stendar could not create or read the ${SYSTEM_INSTALLATION.serviceAccount} system account and the ${SYSTEM_INSTALLATION.clientGroup} group. Check them with getent, then run stendar install --system again.`,
    };
  }
  return accounts;
};

const ownedDirectory = (
  host: SystemHost,
  directory: string,
  owner: { readonly uid: number; readonly gid: number },
  mode: number,
): SystemRefusal | undefined => {
  mkdirSync(directory, { recursive: true, mode });
  const facts = lstatSync(directory);
  if (!facts.isDirectory()) {
    return {
      reason: 'unexpected-entry',
      path: directory,
      message: `${directory} is not a directory. Move it away and run stendar install --system again.`,
    };
  }
  host.chown(directory, owner.uid, owner.gid);
  chmodSync(directory, mode);
  return undefined;
};

const rootProgramDirectory = (host: SystemHost): SystemRefusal | undefined => {
  const directory = host.paths.programDirectory;
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  const facts = lstatSync(directory);
  if (
    !facts.isDirectory() ||
    facts.uid !== host.superuser ||
    (facts.mode & groupOrOtherWrite) !== 0
  ) {
    return {
      reason: 'unexpected-entry',
      path: directory,
      message: `${directory} must be a directory that only root can write. Move it away and run stendar install --system again.`,
    };
  }
  return undefined;
};

const writeRootFile = (target: string, contents: string): void => {
  requireReplaced(replaceStateFileSync({ path: target, contents, mode: 0o644 }));
};

const systemUnit = (input: { readonly paths: SystemPaths; readonly version: string }): string => {
  const program = path.join(
    input.paths.programDirectory,
    'releases',
    input.version,
    releaseBinDirectory,
    releaseLauncherProgram,
  );
  return [
    '[Unit]',
    'Description=Stendar local runtime',
    'Wants=network-online.target',
    'After=network-online.target',
    'StartLimitIntervalSec=300',
    'StartLimitBurst=3',
    '',
    '[Service]',
    'Type=simple',
    `User=${SYSTEM_INSTALLATION.serviceAccount}`,
    `Group=${SYSTEM_INSTALLATION.clientGroup}`,
    'UMask=0077',
    `Environment=HOME=${input.paths.stateDirectory}`,
    `WorkingDirectory=${input.paths.stateDirectory}`,
    `ExecStart=${program} ${internalRoleArguments.daemon}`,
    `LoadCredentialEncrypted=${SYSTEM_INSTALLATION.unlockKeyCredential}`,
    `LoadCredential=${SYSTEM_INSTALLATION.unlockCredential}`,
    `RuntimeDirectory=${path.basename(input.paths.runtimeDirectory)}`,
    'RuntimeDirectoryMode=0750',
    'StandardOutput=null',
    `StandardError=append:${daemonLogPath(input.paths.stateDirectory)}`,
    'NoNewPrivileges=yes',
    'ProtectSystem=strict',
    `ReadWritePaths=${input.paths.configDirectory} ${input.paths.stateDirectory}`,
    'ProtectHome=yes',
    'PrivateTmp=yes',
    'LimitCORE=0',
    'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
    'Restart=on-failure',
    'RestartSec=5',
    `RestartPreventExitStatus=${String(credentialsExitStatus)} ${String(SYSTEM_INSTALLATION.unlockRefusedExitStatus)}`,
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
};

const systemLockHolder = 'sudo stendar command for the system service';

const systemLockCommands =
  'sudo stendar setup --system, sudo stendar install --system, sudo stendar uninstall --system, sudo stendar daemon start and sudo stendar daemon unlock refuse';

const systemStartLockCommands =
  'sudo stendar setup --system, sudo stendar install --system and sudo stendar uninstall --system refuse';

const holdSystemLock = async (
  runtime: IntegrationRuntime,
  command: SystemCommand,
  layout: ReleaseLayout,
): Promise<HeldProcessLock | undefined> => {
  const attempt: ProcessLockAttempt = await HeldProcessLock.attempt({ path: layout.lock });
  switch (attempt.kind) {
    case 'held':
      return attempt.lock;
    case 'busy':
      refuseSystem(runtime, command, {
        reason: 'in-progress',
        path: layout.lock,
        message: `Another ${systemLockHolder} holds the system service lock ${layout.lock}. Run sudo ${systemInvocation(command)} again when it finishes.`,
      });
      return undefined;
    case 'unreadable':
    case 'unavailable':
      refuseSystem(runtime, command, {
        reason: 'lock-unavailable',
        path: layout.lock,
        detail: attempt.detail,
        message: unusableLockMessage({
          label: 'system service lock',
          lock: layout.lock,
          detail: attempt.detail,
          entry: attempt.entry,
          holder: sudoStendarCommand,
          again: `sudo ${systemInvocation(command)}`,
        }),
      });
      return undefined;
  }
};

const releasingHeldSystemLock = async (
  runtime: IntegrationRuntime,
  lock: HeldProcessLock,
): Promise<void> => {
  const released = await lock.release();
  if (released.kind === 'failed') {
    warnOn(runtime)(unreleasedSystemLockWarning(lock, released.detail));
  }
};

const releaseRefusal = (
  layout: ReleaseLayout,
  beta: number,
  version: string,
): SystemRefusal | undefined => {
  const installed = installedVersion(layout);
  const unexpected =
    installed.kind === 'unexpected'
      ? installed.path
      : releaseLauncherNames
          .filter((name) => launcherLinkState(layout, name) === 'foreign')
          .map((name) => launcherLink(layout, name))
          .at(0);
  if (unexpected !== undefined) {
    return {
      reason: 'unexpected-entry',
      path: unexpected,
      message: `${unexpected} is not a link that Stendar manages. Move it away and run stendar install --system again.`,
    };
  }
  if (installed.kind === 'installed' && installed.beta > beta) {
    return {
      reason: 'older-version',
      installed: installed.version,
      release: version,
      message: `${installed.version} is installed. Stendar does not downgrade to ${version}.`,
    };
  }
  if (installed.kind === 'installed' && installed.beta < beta) {
    return {
      reason: 'upgrade-unavailable',
      installed: installed.version,
      release: version,
      message: `${installed.version} is installed. This build cannot upgrade it to ${version}.`,
    };
  }
  return undefined;
};

const placeOf = (paths: SystemPaths): DaemonPlace => ({
  configDirectory: paths.configDirectory,
  stateDirectory: paths.stateDirectory,
  socketPath: paths.socketPath,
});

const unitInTheWay = (unit: UnitRun): UnitInTheWay | undefined => {
  switch (unit.kind) {
    case 'runs':
      return { kind: 'service-runs', state: unit.service };
    case 'does-not-run':
      return undefined;
    case 'unknown':
      return unit.inTheWay;
  }
};

const holdService = (
  host: SystemHost,
  whenEnded?: (state: EndedState) => void,
): DaemonHold<OccupiedService> =>
  DaemonHold.onService<UnitInTheWay>({
    place: placeOf(host.paths),
    helper: host.lockHelper,
    unit: async () => {
      const unit = await systemUnitRun(host);
      if (unit.kind === 'does-not-run') whenEnded?.(unit.service);
      return unitInTheWay(unit) ?? { kind: 'no' };
    },
  });

const systemServiceAdvice: OccupantAdvice = {
  stopRecorded: () => 'Stop it with sudo stendar daemon stop',
  starter: `A ${sudoStendarCommand} that has not exited`,
  afterStart: 'Wait for that command to exit',
  stopAny: 'Stop the service with sudo stendar daemon stop',
  startLockRefuses: systemStartLockCommands,
};

const occupiedRefusal = (
  host: SystemHost,
  command: 'install' | 'uninstall',
  occupant: DaemonOccupant,
): SystemRefusal => ({
  ...reportedOccupant(occupant),
  message: occupiedMessage(occupant, {
    state: host.paths.stateDirectory,
    again: `sudo ${systemInvocation(command)}`,
    nothing: command === 'install' ? 'changed nothing' : 'removed nothing',
    advice: systemServiceAdvice,
    platform: 'linux',
  }),
});

const notChangedRefusal = (
  host: SystemHost,
  command: 'install' | 'uninstall',
  outcome: Exclude<ReleaseChangeOutcome<unknown>, { readonly kind: 'changed' }>,
): SystemRefusal =>
  outcome.kind === 'occupied'
    ? occupiedRefusal(host, command, outcome.occupant)
    : {
        ...reportedOccupant(outcome.lost),
        message: lockLostMessage(outcome.lost, {
          again: `sudo ${systemInvocation(command)}`,
          platform: 'linux',
        }),
      };

const systemDaemonScope = (host: SystemHost): DaemonScope => ({
  stateDirectory: host.paths.stateDirectory,
  hold: holdService(host),
});

const serviceDirectories = (paths: SystemPaths): readonly string[] => [
  paths.configDirectory,
  paths.stateDirectory,
];

const giveServiceTheLock = (host: SystemHost, accounts: ServiceAccounts): void => {
  const { stateDirectory } = host.paths;
  const directory = lstatSync(stateDirectory, { throwIfNoEntry: false });
  const lock = path.join(stateDirectory, daemonLockFile);
  if (directory === undefined || directory.uid === accounts.serviceUid || !existsSync(lock)) return;
  host.chown(lock, accounts.serviceUid, accounts.serviceGid);
};

const ensureServiceLog = (held: NoDaemon, host: SystemHost, accounts: ServiceAccounts): void => {
  held.requireHeld();
  const log = daemonLogPath(host.paths.stateDirectory);
  openDaemonLog(host.paths.stateDirectory);
  host.chown(log, accounts.serviceUid, accounts.serviceGid);
  chmodSync(log, 0o600);
};

export const installSystem = async (runtime: IntegrationRuntime): Promise<void> => {
  const host = systemHostOf(runtime);
  const refusal = await hostRefusal(runtime, host, 'install');
  if (refusal !== undefined) {
    refuseSystem(runtime, 'install', refusal);
    return;
  }
  const release = unpackedRelease(releaseSourceOf(runtime));
  if (release.kind !== 'release') {
    refuseSystem(runtime, 'install', {
      reason: 'not-a-release',
      message: `Stendar installs the release the running program belongs to, and ${release.detail}. Run stendar install --system from the bin directory of an unpacked Stendar release.`,
    });
    return;
  }
  const { root: releaseRoot, version, beta } = release;
  const programRefusal = rootProgramDirectory(host);
  if (programRefusal !== undefined) {
    refuseSystem(runtime, 'install', programRefusal);
    return;
  }
  const layout = systemReleaseLayout(host.paths);
  const lock = await holdSystemLock(runtime, 'install', layout);
  if (lock === undefined) return;
  try {
    const stale = releaseRefusal(layout, beta, version);
    if (stale !== undefined) {
      refuseSystem(runtime, 'install', stale);
      return;
    }
    const { refusal: kept } = keptInstallationOf(host.paths, {
      version,
      beta,
      advice:
        'To start fresh and keep the old files, follow Move to a new build in the headless server guide, or install the build that set them up.',
    });
    if (kept !== undefined) {
      refuseSystem(runtime, 'install', { ...kept.refusal, message: kept.message });
      return;
    }
    if ((await systemUnitRun(host)).kind === 'runs') {
      refuseSystem(runtime, 'install', {
        reason: 'service-running',
        message: `The Stendar service is running, so Stendar changed nothing. Stop it with sudo stendar daemon stop, then run sudo stendar install --system again.`,
      });
      return;
    }
    const target = path.join(layout.releases, version);
    const changed = await ReleaseChange.whileDaemonQuiet(
      {
        lock,
        layout,
        daemon: systemDaemonScope(host),
        advice: systemServiceAdvice,
        warn: warnOn(runtime),
      },
      async (change): Promise<SystemRefusal | undefined> => {
        const accounts = await ensureAccounts(host);
        if ('reason' in accounts) return accounts;
        for (const directory of serviceDirectories(host.paths)) {
          change.requireOpen();
          if (directory === host.paths.stateDirectory) giveServiceTheLock(host, accounts);
          const directoryRefusal = ownedDirectory(
            host,
            directory,
            { uid: accounts.serviceUid, gid: accounts.serviceGid },
            0o700,
          );
          if (directoryRefusal !== undefined) return directoryRefusal;
        }
        ensureServiceLog(change.held, host, accounts);
        change.makeDirectory(layout.releases);
        placeRelease(change, releaseRoot, target);
        change.requireOpen();
        writeRootFile(host.paths.unitPath, systemUnit({ paths: host.paths, version }));
        replaceWithLink(change, layout.current, path.join('releases', version));
        change.makeDirectory(layout.bin);
        for (const name of releaseLauncherNames) {
          replaceWithLink(change, launcherLink(layout, name), launcherTarget(layout, name));
        }
        await host.run('systemctl', ['daemon-reload']);
        return undefined;
      },
    );
    const refused =
      changed.kind === 'changed' ? changed.value : notChangedRefusal(host, 'install', changed);
    if (refused !== undefined) {
      refuseSystem(runtime, 'install', refused);
      return;
    }
    reportResult(runtime, integrationExitCodes.success, {
      kind: 'system-installed',
      version,
      release: target,
      unit: host.paths.unitPath,
      links: releaseLauncherNames.map((name) => launcherLink(layout, name)),
    });
    runtime.stderr.write(
      'Stendar is installed as a system service, and nothing is enabled yet. Run sudo stendar setup --system next.\n',
    );
  } finally {
    await releasingHeldSystemLock(runtime, lock);
  }
};

const reportedServiceStates = [
  'active',
  'inactive',
  'failed',
  'activating',
  'deactivating',
] as const;

type ServiceState = (typeof reportedServiceStates)[number] | 'unknown';

interface UnknownRun<InTheWay> {
  readonly kind: 'unknown';
  readonly reported: ServiceState;
  readonly inTheWay: InTheWay;
}

type EndedState = 'inactive' | 'failed';

type SettledRun =
  | { readonly kind: 'runs'; readonly service: 'active' }
  | { readonly kind: 'does-not-run'; readonly service: EndedState };

type UnitRun =
  | SettledRun
  | UnknownRun<Extract<OccupiedService, { readonly kind: 'service-unsettled' }>>;

export type SystemServiceRun =
  | SettledRun
  | { readonly kind: 'only-unit-seen'; readonly reported: EndedState }
  | UnknownRun<OccupiedService>;

const reportedServiceState = (state: string): ServiceState =>
  reportedServiceStates.find((reported) => reported === state) ?? 'unknown';

const systemServiceState = async (host: SystemHost): Promise<ServiceState> => {
  const outcome = await host.run('systemctl', ['is-active', SYSTEM_INSTALLATION.unitName]);
  const state = reportedServiceState(outcome.stdout.trim());
  return state === 'unknown' && !host.systemdRuns() ? 'inactive' : state;
};

const unitRunOf = (state: ServiceState): UnitRun => {
  switch (state) {
    case 'active':
      return { kind: 'runs', service: state };
    case 'inactive':
    case 'failed':
      return { kind: 'does-not-run', service: state };
    case 'activating':
    case 'deactivating':
    case 'unknown':
      return {
        kind: 'unknown',
        reported: state,
        inTheWay: { kind: 'service-unsettled', state },
      };
  }
};

const systemUnitRun = async (host: SystemHost): Promise<UnitRun> =>
  unitRunOf(await systemServiceState(host));

export const systemServiceRun = async (host: SystemHost): Promise<SystemServiceRun> => {
  const unit = await systemUnitRun(host);
  if (unit.kind !== 'does-not-run') return unit;
  if (host.uid() !== host.superuser) {
    return { kind: 'only-unit-seen', reported: unit.service };
  }
  const inTheWay = await lookForDaemonBesideService({
    place: placeOf(host.paths),
    helper: host.lockHelper,
  });
  return inTheWay === undefined ? unit : { kind: 'unknown', reported: unit.service, inTheWay };
};

export const uninstallSystem = async (runtime: IntegrationRuntime): Promise<void> => {
  const host = systemHostOf(runtime);
  const refusal = await hostRefusal(runtime, host, 'uninstall');
  if (refusal !== undefined) {
    refuseSystem(runtime, 'uninstall', refusal);
    return;
  }
  if (!existsSync(host.paths.programDirectory)) {
    refuseSystem(runtime, 'uninstall', {
      reason: 'not-installed',
      message: 'No system install of Stendar was found.',
    });
    return;
  }
  const layout = systemReleaseLayout(host.paths);
  const lock = await holdSystemLock(runtime, 'uninstall', layout);
  if (lock === undefined) return;
  try {
    const service = await stopSystemService(host);
    if (service.kind === 'runs') {
      refuseSystem(runtime, 'uninstall', {
        reason: 'service-running',
        message: `The Stendar service did not stop. Read the reason with systemctl status ${SYSTEM_INSTALLATION.unitName}, then run sudo stendar uninstall --system again.`,
      });
      return;
    }
    const changed = await ReleaseChange.whileDaemonQuiet(
      {
        lock,
        layout,
        daemon: systemDaemonScope(host),
        advice: systemServiceAdvice,
        warn: warnOn(runtime),
      },
      async (change) => {
        const removed: string[] = [];
        if (existsSync(host.paths.unitPath)) {
          await host.run('systemctl', ['disable', SYSTEM_INSTALLATION.unitName]);
          change.requireOpen();
          rmSync(host.paths.unitPath, { force: true });
          await host.run('systemctl', ['daemon-reload']);
          removed.push(host.paths.unitPath);
        }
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
    if (changed.kind !== 'changed') {
      refuseSystem(runtime, 'uninstall', notChangedRefusal(host, 'uninstall', changed));
      return;
    }
    const removed = changed.value;
    const retained = {
      state: host.paths.stateDirectory,
      config: host.paths.configDirectory,
      ...retainedUnlockKey(host.paths),
    };
    reportResult(runtime, integrationExitCodes.success, {
      kind: 'system-uninstalled',
      removed,
      retained,
    });
    runtime.stderr.write(
      [
        `Kept Stendar state in ${retained.state} and config in ${retained.config}, and kept the ${SYSTEM_INSTALLATION.serviceAccount} account and the ${SYSTEM_INSTALLATION.clientGroup} group that own them.`,
        ...(retained.unlockKey === undefined
          ? []
          : [
              `Kept the sealed unlock key in ${retained.unlockKey}, because the kept custody opens with it.`,
            ]),
        'Remove the stendar entry from each AI client that you configured.',
        '',
      ].join('\n'),
    );
  } finally {
    await releasingHeldSystemLock(runtime, lock);
  }
};

const chownTree = (host: SystemHost, root: string, uid: number, gid: number): void => {
  const facts = lstatSync(root);
  host.chown(root, uid, gid);
  if (!facts.isDirectory()) return;
  for (const child of readdirSync(root)) chownTree(host, path.join(root, child), uid, gid);
};

const giveServiceItsFiles = (held: NoDaemon, host: SystemHost, accounts: ServiceAccounts): void => {
  for (const directory of serviceDirectories(host.paths)) {
    held.requireHeld();
    chownTree(host, directory, accounts.serviceUid, accounts.serviceGid);
  }
};

const prepareRuntimeDirectory = (
  held: NoDaemon,
  host: SystemHost,
  accounts: ServiceAccounts,
): void => {
  held.requireHeld();
  mkdirSync(host.paths.runtimeDirectory, { recursive: true, mode: 0o750 });
  host.chown(host.paths.runtimeDirectory, accounts.serviceUid, accounts.clientGid);
  chmodSync(host.paths.runtimeDirectory, 0o750);
};

const credentialPath = (host: SystemHost): string =>
  path.join(host.paths.credentialDirectory, SYSTEM_INSTALLATION.unlockCredential);

const writeUnlockCredential = (held: NoDaemon, host: SystemHost, passphrase: Buffer): void => {
  held.requireHeld();
  mkdirSync(host.paths.credentialDirectory, { recursive: true, mode: 0o700 });
  chmodSync(host.paths.credentialDirectory, 0o700);
  requireReplaced(
    replaceStateFileSync({ path: credentialPath(host), contents: passphrase, mode: 0o600 }),
  );
};

const removeUnlockCredential = (host: SystemHost): void => {
  rmSync(credentialPath(host), { force: true });
};

const sealingHostOf = (host: SystemHost): SealingHost => ({
  encryptedCredentialDirectory: host.paths.encryptedCredentialDirectory,
  run: host.run,
});

const retainedUnlockKey = (paths: SystemPaths): { readonly unlockKey?: string } => {
  const unlockKey = unlockKeyOf(paths);
  return unlockKey.presence() === 'absent' ? {} : { unlockKey: unlockKey.reportedPath };
};

export const unlockKeyOf = (paths: SystemPaths): UnlockKeyPath =>
  UnlockKeyPath.of(paths.encryptedCredentialDirectory);

export const recordedUnlockSource = (paths: SystemPaths): UnlockSource | 'unknown' => {
  switch (unlockKeyOf(paths).presence()) {
    case 'present':
      return 'unattended';
    case 'absent':
      return 'passphrase';
    case 'unreadable':
      return 'unknown';
  }
};

const unlockKeyBytes = 32;

const hexDigits = Buffer.from('0123456789abcdef', 'utf8');

const newUnlockKey = (): Buffer => {
  const raw = randomBytes(unlockKeyBytes);
  const key = Buffer.alloc(unlockKeyBytes * 2);
  for (const [index, byte] of raw.entries()) {
    key[index * 2] = hexDigits[byte >> 4] ?? 0;
    key[index * 2 + 1] = hexDigits[byte & 0x0f] ?? 0;
  }
  raw.fill(0);
  return key;
};

export const unlockKeySealing = async (host: SystemHost): Promise<'tpm2' | 'host-key'> =>
  (await host.run('systemd-creds', ['has-tpm2'])).code === 0 ? 'tpm2' : 'host-key';

export const systemRuntimeLockedOn = ({
  paths,
  superuser,
}: Pick<SystemHost, 'paths' | 'superuser'>): boolean =>
  systemRuntimeLocked({
    markerPath: paths.lockMarkerPath,
    serviceDirectory: paths.stateDirectory,
    superuser,
  });

type SystemStartOutcome =
  | { readonly kind: 'started' }
  | { readonly kind: 'locked' }
  | { readonly kind: 'start-failed'; readonly state: ServiceState };

const serviceEndpoint = (host: SystemHost) => ({
  trustRecordPath: host.paths.trustRecordPath,
  socketPath: host.paths.socketPath,
  system: { serviceDirectory: host.paths.stateDirectory, superuser: host.superuser },
});

const startSystemService = async (input: {
  readonly host: SystemHost;
  readonly accounts: ServiceAccounts;
  readonly held: NoDaemon;
  readonly passphrase?: Buffer | undefined;
}): Promise<SystemStartOutcome> => {
  const { host, accounts, held, passphrase } = input;
  try {
    giveServiceItsFiles(held, host, accounts);
    ensureServiceLog(held, host, accounts);
    await host.run('systemctl', ['reset-failed', SYSTEM_INSTALLATION.unitName]);
    if (passphrase !== undefined) writeUnlockCredential(held, host, passphrase);
    await held.handOver();
    await host.run('systemctl', ['start', SYSTEM_INSTALLATION.unitName]);
    const waited = await Effect.runPromise(
      waitForServiceStart({
        ...serviceEndpoint(host),
        locked: () => systemRuntimeLockedOn(host),
        stopped: localWork(
          'Reading the Stendar service state',
          async () => (await systemUnitRun(host)).kind === 'does-not-run',
        ),
      }),
    );
    if (waited === 'ready') return { kind: 'started' };
    if (waited === 'locked') return { kind: 'locked' };
    return { kind: 'start-failed', state: await systemServiceState(host) };
  } finally {
    if (passphrase !== undefined) removeUnlockCredential(host);
  }
};

const stopSystemService = async (host: SystemHost): Promise<UnitRun> => {
  await host.run('systemctl', ['stop', SYSTEM_INSTALLATION.unitName]);
  return systemUnitRun(host);
};

export const refusedSystemCommand = async (
  runtime: IntegrationRuntime,
  command: SystemCommand,
): Promise<boolean> => {
  const host = systemHostOf(runtime);
  const refusal = await hostRefusal(runtime, host, command);
  if (refusal === undefined) return false;
  refuseSystem(runtime, command, refusal);
  return true;
};

const unlockStep = 'Run sudo stendar daemon unlock and type the unlock passphrase.';

const usableAccounts = async (
  runtime: IntegrationRuntime,
  host: SystemHost,
  command: SystemCommand,
): Promise<ServiceAccounts | undefined> => {
  const accounts = await lookupAccounts(host);
  if (accounts !== undefined && accounts.serviceUid !== 0) return accounts;
  refuseSystem(runtime, command, {
    reason: 'account-unusable',
    message: 'Run sudo stendar install --system and sudo stendar setup --system first.',
  });
  return undefined;
};

const underSystemLock = async <T>(
  runtime: IntegrationRuntime,
  command: SystemCommand,
  host: SystemHost,
  work: () => Promise<T>,
): Promise<T | undefined> => {
  const lock = await holdSystemLock(runtime, command, systemReleaseLayout(host.paths));
  if (lock === undefined) return undefined;
  try {
    return await work();
  } finally {
    await releasingHeldSystemLock(runtime, lock);
  }
};

interface ServiceLaunch {
  readonly host: SystemHost;
  readonly accounts: ServiceAccounts;
  readonly passphrase?: Buffer | undefined;
}

type ServiceLaunchOutcome = SystemStartOutcome | Occupied<OccupiedService>;

const launchService = async (
  launch: ServiceLaunch,
  beforeStart?: (held: NoDaemon) => Promise<void>,
): Promise<ServiceLaunchOutcome> => {
  const launched = await holdService(launch.host).settledWhileNoDaemonRuns(async (held) => {
    await beforeStart?.(held);
    return startSystemService({ ...launch, held });
  });
  return launched.kind === 'done' ? launched.value : launched;
};

type SettledService =
  | { readonly kind: 'runs'; readonly locked: boolean }
  | { readonly kind: 'ended' }
  | { readonly kind: 'unsettled'; readonly state: ServiceState };

const lookAtRunningService = async (
  host: SystemHost,
): Promise<Extract<SettledService, { readonly kind: 'runs' }> | undefined> => {
  if (systemRuntimeLockedOn(host)) return { kind: 'runs', locked: true };
  const endpoint = serviceEndpoint(host);
  const answers =
    existsSync(endpoint.trustRecordPath) && (await Effect.runPromise(daemonAnswers(endpoint)));
  return answers ? { kind: 'runs', locked: false } : undefined;
};

const lookAtService = async (host: SystemHost): Promise<SettledService> => {
  const unit = await systemUnitRun(host);
  switch (unit.kind) {
    case 'does-not-run':
      return { kind: 'ended' };
    case 'runs':
      return (await lookAtRunningService(host)) ?? { kind: 'unsettled', state: unit.service };
    case 'unknown':
      return { kind: 'unsettled', state: unit.reported };
  }
};

const settledService = async (
  runtime: IntegrationRuntime,
  host: SystemHost,
): Promise<SettledService> => {
  const deadline = Date.now() + host.settleMilliseconds;
  let found = await lookAtService(host);
  if (found.kind === 'unsettled') {
    runtime.stderr.write(
      `systemd reports the Stendar service as ${found.state}. Stendar waits up to ${String(host.settleMilliseconds / 1_000)} seconds for it to start or stop.\n`,
    );
  }
  while (found.kind === 'unsettled' && Date.now() < deadline) {
    await delay(serviceSettlePollMilliseconds);
    found = await lookAtService(host);
  }
  return found;
};

const reportingLocalWork = async <T>(
  runtime: IntegrationRuntime,
  work: () => Promise<T | undefined>,
): Promise<T | undefined> => {
  try {
    return await work();
  } catch (cause) {
    if (!(cause instanceof LocalWorkFailed)) throw cause;
    reportCommandFailure(runtime, integrationExitCodes.protocolError, cause.message);
    return undefined;
  }
};

const lockHolderAdvice = async (host: SystemHost): Promise<string> => {
  const run = await systemServiceRun(host);
  if (run.kind !== 'unknown' || isUnitInTheWay(run.inTheWay)) return '';
  const { found, step } = explainOccupied(run.inTheWay, 'linux');
  return `${capitalized(found)}. ${step}. `;
};

const refuseOccupiedService = (
  runtime: IntegrationRuntime,
  command: 'daemon start' | 'daemon unlock',
  occupied: OccupiedService,
  outcome: string,
): void => {
  const { found, step } = explainOccupied(occupied, 'linux');
  refuseSystem(runtime, command, {
    ...reportedOccupant(occupied),
    message: `${outcome}: ${found}. ${step}, then run sudo ${systemInvocation(command)} again.`,
  });
};

const reportStartOutcome = async (
  runtime: IntegrationRuntime,
  host: SystemHost,
  outcome: ServiceLaunchOutcome,
): Promise<void> => {
  if (outcome.kind === 'occupied') {
    refuseOccupiedService(runtime, 'daemon start', outcome.occupied, startedNothing);
    return;
  }
  if (outcome.kind === 'start-failed') {
    reportResult(runtime, integrationExitCodes.protocolError, {
      kind: 'system-start-failed',
      state: outcome.state,
    });
    runtime.stderr.write(
      `The Stendar service did not become ready. ${await lockHolderAdvice(host)}Read the reason with sudo tail ${daemonLogPath(host.paths.stateDirectory)}, then run sudo stendar daemon start again.\n`,
    );
    return;
  }
  reportResult(runtime, integrationExitCodes.success, { kind: `system-${outcome.kind}` });
  if (outcome.kind === 'locked') {
    runtime.stderr.write(`Stendar is running locked and runs nothing yet. ${unlockStep}\n`);
  }
};

const startedNothing = 'Stendar started nothing';

export const startSystemDaemon = async (
  runtime: IntegrationRuntime,
  unlockSecretFd: number | undefined,
): Promise<void> => {
  if (await refusedSystemCommand(runtime, 'daemon start')) return;
  if (unlockSecretFd !== undefined) {
    refuseSystem(runtime, 'daemon start', {
      reason: 'unlock-descriptor',
      message: `The system service does not read the unlock passphrase from a file descriptor. Run sudo stendar daemon start, then sudo stendar daemon unlock at the terminal.`,
    });
    return;
  }
  const host = systemHostOf(runtime);
  const accounts = await usableAccounts(runtime, host, 'daemon start');
  if (accounts === undefined) return;
  const settled = await reportingLocalWork(runtime, () => settledService(runtime, host));
  if (settled === undefined) return;
  if (settled.kind === 'runs') {
    const { locked } = settled;
    reportResult(runtime, integrationExitCodes.success, {
      kind: 'system-already-running',
      locked,
    });
    if (locked) runtime.stderr.write(`Stendar is running locked. ${unlockStep}\n`);
    return;
  }
  if (settled.kind === 'unsettled') {
    refuseOccupiedService(
      runtime,
      'daemon start',
      { kind: 'service-unsettled', state: settled.state },
      startedNothing,
    );
    return;
  }
  const outcome = await reportingLocalWork(runtime, () =>
    underSystemLock(runtime, 'daemon start', host, () => launchService({ host, accounts })),
  );
  if (outcome !== undefined) await reportStartOutcome(runtime, host, outcome);
};

type UnlockStep = ServiceLaunchOutcome | { readonly kind: 'not-launched'; readonly detail: string };

const relaunchService = async (launch: ServiceLaunch): Promise<UnlockStep> => {
  try {
    const stopped = await stopSystemService(launch.host);
    return stopped.kind === 'runs'
      ? { kind: 'occupied', occupied: { kind: 'service-runs', state: stopped.service } }
      : await launchService(launch);
  } catch (cause) {
    if (!(cause instanceof Error) || cause instanceof TypeError) throw cause;
    return { kind: 'not-launched', detail: cause.message };
  }
};

interface ExplainedUnlock {
  readonly detail: string;
  readonly step?: string;
}

const explainUnlockStep = (
  step: Exclude<UnlockStep, { readonly kind: 'started' }>,
): ExplainedUnlock => {
  switch (step.kind) {
    case 'locked':
      return { detail: 'the service started locked' };
    case 'start-failed':
      return {
        detail: `the service did not become ready, and systemd reports it as ${step.state}`,
      };
    case 'not-launched':
      return { detail: step.detail };
    case 'occupied': {
      const { found, step: next } = explainOccupied(step.occupied, 'linux');
      return { detail: found, step: next };
    }
  }
};

export const unlockSystemDaemon = async (runtime: IntegrationRuntime): Promise<void> => {
  if (await refusedSystemCommand(runtime, 'daemon unlock')) return;
  const host = systemHostOf(runtime);
  const accounts = await usableAccounts(runtime, host, 'daemon unlock');
  if (accounts === undefined) return;
  if (recordedUnlockSource(host.paths) === 'unattended') {
    refuseSystem(runtime, 'daemon unlock', {
      reason: 'unattended',
      message:
        'This install starts unattended with its systemd-creds unlock key, so there is nothing to unlock. Run sudo stendar daemon start if it is stopped.',
    });
    return;
  }
  const before = await reportingLocalWork(runtime, () =>
    underSystemLock(runtime, 'daemon unlock', host, async () => ({
      service: await lookAtService(host),
      run: await systemServiceRun(host),
    })),
  );
  if (before === undefined) return;
  if (before.service.kind === 'runs' && !before.service.locked) {
    reportResult(runtime, integrationExitCodes.success, {
      kind: 'system-already-running',
      locked: false,
    });
    return;
  }
  if (before.run.kind === 'unknown' && !isUnitInTheWay(before.run.inTheWay)) {
    refuseOccupiedService(runtime, 'daemon unlock', before.run.inTheWay, startedNothing);
    return;
  }
  const read = await Effect.runPromise(
    readUnlockPassphrase({
      source: runtime,
      unlockSecretFd: undefined,
      confirm: false,
      automation: false,
    }),
  );
  if (read.kind === 'rejected') {
    reportResult(runtime, integrationExitCodes.rejection, {
      kind: 'command-failed',
      code: 'UNLOCK_PASSPHRASE_REFUSED',
    });
    runtime.stderr.write(`${read.message}\n`);
    return;
  }
  let outcome: { readonly unlocked: UnlockStep; readonly relocked?: UnlockStep } | undefined;
  try {
    outcome = await reportingLocalWork(runtime, () =>
      underSystemLock(runtime, 'daemon unlock', host, async () => {
        const unlocked = await relaunchService({ host, accounts, passphrase: read.bytes });
        return unlocked.kind === 'started' || unlocked.kind === 'locked'
          ? { unlocked }
          : { unlocked, relocked: await relaunchService({ host, accounts }) };
      }),
    );
  } finally {
    read.bytes.fill(0);
  }
  if (outcome === undefined) return;
  const { unlocked, relocked = unlocked } = outcome;
  if (unlocked.kind === 'started') {
    reportResult(runtime, integrationExitCodes.success, { kind: 'system-unlocked' });
    return;
  }
  const { detail, step } = explainUnlockStep(unlocked);
  const failedRelock =
    relocked.kind === 'locked' || relocked.kind === 'started'
      ? undefined
      : explainUnlockStep(relocked);
  reportResult(runtime, integrationExitCodes.rejection, {
    kind: 'system-unlock-failed',
    ...(unlocked.kind === 'start-failed' ? { state: unlocked.state } : {}),
    detail,
    relocked: failedRelock === undefined,
    ...(failedRelock === undefined ? {} : { relockDetail: failedRelock.detail }),
  });
  const log = daemonLogPath(host.paths.stateDirectory);
  const suspicion = unlocked.kind === 'start-failed' ? 'The unlock passphrase may be wrong. ' : '';
  if (failedRelock === undefined) {
    const next = step ?? `Read the reason with sudo tail ${log}`;
    runtime.stderr.write(
      `Stendar did not unlock (${detail}), and it is locked again. ${suspicion}${next}, then run sudo stendar daemon unlock again.\n`,
    );
    return;
  }
  const next =
    failedRelock.step ??
    `${await lockHolderAdvice(host)}Read the reason with sudo tail ${log} and systemctl status ${SYSTEM_INSTALLATION.unitName}`;
  runtime.stderr.write(
    `Stendar did not unlock (${detail}), and the service did not come back locked either (${failedRelock.detail}). ${next}, then run sudo stendar daemon start.\n`,
  );
};

export const runSystemDaemonStop = async (runtime: IntegrationRuntime): Promise<void> => {
  const host = systemHostOf(runtime);
  const service = await stopSystemService(host);
  if (service.kind === 'runs') {
    reportCommandFailure(
      runtime,
      integrationExitCodes.protocolError,
      `The Stendar service did not stop. Read the reason with systemctl status ${SYSTEM_INSTALLATION.unitName}, then run sudo stendar daemon stop again.`,
      { failureCode: 'service_running' },
    );
    return;
  }
  let state: EndedState = 'inactive';
  const answered = await Effect.runPromise(
    claimWhenNothingRuns({
      hold: holdService(host, (ended) => {
        state = ended;
      }),
      claim: (held) => held.vouch({ kind: 'system-stopped' as const, state }),
      mayEnd: ({ kind }) => kind === 'lock-lost',
      waitMilliseconds: Math.min(daemonExitWaitMs, host.settleMilliseconds),
    }),
  );
  if (answered.kind === 'occupied') {
    const { occupied } = answered;
    const { found, step } = explainOccupied(occupied, 'linux');
    const again = 'run sudo stendar daemon stop again';
    const next = isUnitInTheWay(occupied)
      ? `Read the reason with systemctl status ${SYSTEM_INSTALLATION.unitName}, or restart this computer`
      : step;
    const message = `Stendar asked systemd to stop the service, but a daemon may still run: ${found}. ${next}, then ${again}.`;
    reportCommandFailure(runtime, integrationExitCodes.protocolError, message, {
      failureCode: 'run_state_unknown',
    });
    return;
  }
  reportResult(runtime, integrationExitCodes.success, answered.value);
};

type UnlockPlan =
  | {
      readonly source: 'unattended';
      readonly key: Buffer;
      readonly sealed: 'earlier' | SealedUnlockKey;
    }
  | { readonly source: 'passphrase' };

export interface UnlockSourceChoice {
  readonly requested: UnlockSource | undefined;
  readonly choose: Effect.Effect<UnlockSource | { readonly message: string }>;
}

const keyUnavailable: SystemRefusal = {
  reason: 'unlock-key-unavailable',
  message:
    'systemd-creds could not seal or open the unattended unlock key. Check systemd-creds on this host, or run sudo stendar setup --system --unlock-source passphrase.',
};

const custodyKeyUnopened: SystemRefusal = {
  reason: 'unlock-key-unavailable',
  message:
    'systemd-creds could not open the sealed unlock key that opens the custody this install holds. Setup keeps that key, because custody opens with no other. Check systemd-creds on this host, then run sudo stendar setup --system again. If systemd-creds can never open the key again, for example after the TPM was reset, that custody cannot be opened, and setup still does not replace the key or delete the custody. To start over and keep the old data, follow Move to a new build in the headless server guide, which moves the old data aside.',
};

const openedUnlockKey = (host: SystemHost): Effect.Effect<Buffer | undefined, LocalWorkError> =>
  localWork('Opening the sealed unlock key', () =>
    unlockKeyOf(host.paths).open(sealingHostOf(host)),
  );

const custodyUnlockKey = (
  host: SystemHost,
): Effect.Effect<UnlockPlan | SystemRefusal, LocalWorkError> =>
  Effect.map(openedUnlockKey(host), (key) =>
    key === undefined ? custodyKeyUnopened : { source: 'unattended', key, sealed: 'earlier' },
  );

const sealedUnlockKey = (
  host: SystemHost,
): Effect.Effect<UnlockPlan | SystemRefusal, LocalWorkError> =>
  Effect.gen(function* () {
    const key = newUnlockKey();
    const sealed = yield* localWork('Sealing the unlock key', () =>
      unlockKeyOf(host.paths).seal(sealingHostOf(host), key),
    ).pipe(Effect.onError(() => Effect.sync(() => key.fill(0))));
    if (sealed instanceof SealedUnlockKey) return { source: 'unattended', key, sealed };
    key.fill(0);
    return sealed === 'occupied' ? unclaimedUnlockKey(host.paths, 'unattended') : keyUnavailable;
  });

const unclaimedUnlockKey = (
  paths: SystemPaths,
  recorded: Exclude<ReturnType<typeof recordedUnlockSource>, 'passphrase'>,
): SystemRefusal => {
  const custody = custodyRecordPath(paths.configDirectory);
  if (recorded !== 'unattended') {
    return {
      reason: 'unlock-key-unclaimed',
      path: paths.encryptedCredentialDirectory,
      message: `Setup cannot read whether a sealed unlock key is in ${paths.encryptedCredentialDirectory}, and no custody record ${custody} claims one, so setup neither seals nor deletes a key there. Let root read that directory, then run sudo stendar setup --system again.`,
    };
  }
  const key = unlockKeyOf(paths);
  return {
    reason: 'unlock-key-unclaimed',
    path: key.reportedPath,
    message: `Setup found the sealed unlock key ${key.reportedPath}, and no custody record ${custody} claims it. That key may be the only one that opens custody an earlier setup made, so setup neither replaces nor deletes it. Restore ${custody} if that custody still exists, or move the key out of ${paths.encryptedCredentialDirectory} to keep it, then run sudo stendar setup --system again.`,
  };
};

export const prepareSetupUnlock = (
  host: SystemHost,
  choice: UnlockSourceChoice,
): Effect.Effect<UnlockPlan | SystemRefusal | { readonly message: string }, LocalWorkError> =>
  Effect.gen(function* () {
    if (existsSync(custodyRecordPath(host.paths.configDirectory))) {
      const recorded = recordedUnlockSource(host.paths);
      if (choice.requested !== undefined && choice.requested !== recorded) {
        return {
          reason: 'unlock-source-fixed',
          message: `This install already holds custody that opens with its ${recorded === 'unattended' ? 'sealed unlock key' : 'unlock passphrase'}. Setup cannot change the unlock source of existing custody. Run it again without --unlock-source.`,
        };
      }
      return recorded === 'unattended' ? yield* custodyUnlockKey(host) : { source: 'passphrase' };
    }
    const recorded = recordedUnlockSource(host.paths);
    if (recorded !== 'passphrase') return unclaimedUnlockKey(host.paths, recorded);
    const source = yield* choice.choose;
    if (typeof source !== 'string') return source;
    if (source === 'unattended') return yield* sealedUnlockKey(host);
    return { source };
  });

const hostKeyOnlyWarning =
  'This host has no TPM2, so systemd-creds sealed the unlock key with the host key alone. Anyone with root, or with a copy of the disk, can open custody. Choose --unlock-source passphrase on a fresh install to avoid that.\n';

export const systemSetupFinishedMessage = (source: UnlockSource): string =>
  `${
    source === 'unattended'
      ? `Stendar now runs as the ${SYSTEM_INSTALLATION.unitName} system service. After a restart it starts unattended, opening custody with the unlock key that systemd-creds sealed in ${SYSTEM_INSTALLATION.encryptedCredentialDirectory}.`
      : `Stendar now runs as the ${SYSTEM_INSTALLATION.unitName} system service. After a restart it waits locked and runs nothing. ${unlockStep}`
  }\n${NO_OFF_HOST_APPROVAL_ROUTE_NOTICE}\n`;

const setupAgain = 'run sudo stendar setup --system again';

const serviceNotTurnedOn = 'so setup did not enable or start the service';

interface SetupDaemonStop {
  readonly stateDirectory: string;
  readonly child: ChildProcess;
  readonly waitMilliseconds: number;
}

type AfterSetupDaemon =
  | { readonly kind: 'ended' }
  | { readonly kind: 'in-the-way'; readonly message: string };

const inTheWayOfService = (
  message: string,
): Extract<AfterSetupDaemon, { readonly kind: 'in-the-way' }> => ({
  kind: 'in-the-way',
  message: `${message}, then ${setupAgain}.`,
});

const occupiedAfterSetup = (
  occupied: OccupiedDaemon,
): Extract<AfterSetupDaemon, { readonly kind: 'in-the-way' }> => {
  const { found, step } = explainOccupied(occupied, 'linux');
  return inTheWayOfService(`Setup finished, but ${found}, ${serviceNotTurnedOn}. ${step}`);
};

const afterSetupDaemon = (stop: SetupDaemonStop, result: StopDaemonResult): AfterSetupDaemon => {
  const startLock = composedDaemonStartLockPath(stop.stateDirectory);
  const found = stopOutcomeOf(result);
  switch (found.kind) {
    case 'stopped':
    case 'not-running':
      return result.kind === 'start-lock-release-failed'
        ? {
            kind: 'in-the-way',
            message: `The daemon that setup started no longer runs, but setup could not release the daemon start lock ${startLock} (${result.error}), ${serviceNotTurnedOn}. ${unreleasedLockAdvice(
              { refuses: systemStartLockCommands, holder: sudoStendarCommand },
            )} Then ${setupAgain}.`,
          }
        : { kind: 'ended' };
    case 'exit-timeout': {
      const pid = String(found.pid);
      return inTheWayOfService(
        `Setup finished, but the daemon it started, process ${pid}, still ran ${String(stop.waitMilliseconds / 1000)} seconds after SIGTERM, ${serviceNotTurnedOn}. Wait for process ${pid} to exit, or stop it with sudo kill ${pid}`,
      );
    }
    case 'occupied':
      return occupiedAfterSetup(found.occupied);
    case 'start-lock-unavailable': {
      const { pid } = stop.child;
      return inTheWayOfService(
        `Setup finished, but it could not take the daemon start lock ${startLock} to stop the daemon it started (${found.detail}), ${serviceNotTurnedOn}. ${pid === undefined ? 'Repair' : `Stop that daemon with sudo kill ${String(pid)}, and repair`} or remove the lock file`,
      );
    }
    case 'unavailable':
      return inTheWayOfService(
        `Setup finished, but it could not stop the daemon it started (${found.detail}), ${serviceNotTurnedOn}. Resolve that`,
      );
  }
};

const enableSystemService = async (held: NoDaemon, host: SystemHost): Promise<void> => {
  held.requireHeld();
  await host.run('systemctl', ['enable', SYSTEM_INSTALLATION.unitName]);
};

export type SetupRun =
  | { readonly kind: 'stopped'; readonly exitCode: number }
  | {
      readonly kind: 'completed';
      readonly finish: () => number;
      readonly beforeFailure: () => void;
    };

type RunSetup = (runtime: IntegrationRuntime) => Effect.Effect<SetupRun, unknown>;

export const executeSystemSetup = (
  runtime: IntegrationRuntime,
  runSetup: RunSetup,
  choice: UnlockSourceChoice,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const host = systemHostOf(runtime);
    if (
      yield* localWork('Checking this host for a system install', () =>
        refusedSystemCommand(runtime, 'setup'),
      )
    ) {
      return integrationExitCodes.rejection;
    }
    const installFirst = 'Run sudo stendar install --system before sudo stendar setup --system.';
    if (!existsSync(host.paths.programDirectory)) {
      refuseSystem(runtime, 'setup', { reason: 'not-installed', message: installFirst });
      return integrationExitCodes.rejection;
    }
    const accounts = yield* localWork('Looking up the service accounts', () =>
      lookupAccounts(host),
    );
    if (accounts === undefined || accounts.serviceUid === 0) {
      refuseSystem(runtime, 'setup', { reason: 'account-unusable', message: installFirst });
      return integrationExitCodes.rejection;
    }
    return yield* Effect.acquireUseRelease(
      localWork('Taking the system service lock', () =>
        holdSystemLock(runtime, 'setup', systemReleaseLayout(host.paths)),
      ),
      (lock) =>
        lock === undefined
          ? Effect.succeed(integrationExitCodes.rejection)
          : setupUnderSystemLock({ runtime, host, accounts, runSetup, choice }),
      (lock) => (lock === undefined ? Effect.void : releasingSystemLock(runtime, lock)),
    );
  });

const unreleasedSystemLockWarning = (lock: HeldProcessLock, detail: string): string =>
  `Stendar could not release the system service lock ${lock.path} (${detail}). ${unreleasedLockAdvice(
    { refuses: systemLockCommands, holder: sudoStendarCommand },
  )}`;

const releasingSystemLock = (runtime: IntegrationRuntime, lock: HeldProcessLock) =>
  defectOnRejection(() => lock.release()).pipe(
    Effect.flatMap((released) =>
      Effect.sync(() => {
        if (released.kind === 'failed') {
          warnOn(runtime)(unreleasedSystemLockWarning(lock, released.detail));
        }
      }),
    ),
  );

const setupUnderSystemLock = (input: {
  readonly runtime: IntegrationRuntime;
  readonly host: SystemHost;
  readonly accounts: ServiceAccounts;
  readonly runSetup: RunSetup;
  readonly choice: UnlockSourceChoice;
}): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { runtime, host, accounts, runSetup, choice } = input;
    const plan = yield* prepareSetupUnlock(host, choice);
    if (!('source' in plan)) {
      if ('reason' in plan) refuseSystem(runtime, 'setup', plan);
      else reportCommandFailure(runtime, integrationExitCodes.rejection, plan.message);
      return integrationExitCodes.rejection;
    }
    const account: DaemonAccount = {
      uid: accounts.serviceUid,
      gid: accounts.clientGid,
      home: host.paths.stateDirectory,
    };
    let captured: Buffer | undefined;
    let setupChild: ChildProcess | undefined;
    const spawnAsService: SpawnDaemon = (input) => {
      captured?.fill(0);
      captured = Buffer.from(input.unlockPassphrase);
      return (runtime.spawnSetupDaemon ?? spawnEnrollmentDaemonAs(account))(input).pipe(
        Effect.tap(({ child }) =>
          Effect.sync(() => {
            setupChild = child;
          }),
        ),
      );
    };
    const unattendedKey = plan.source === 'unattended' ? plan.key : undefined;
    return yield* Effect.gen(function* () {
      const run = yield* runSetup({
        ...runtime,
        spawnSetupDaemon: spawnAsService,
        holdSetupDaemon: holdService(host),
        prepareSetupLaunch: (held) => {
          giveServiceItsFiles(held, host, accounts);
          ensureServiceLog(held, host, accounts);
          prepareRuntimeDirectory(held, host, accounts);
        },
        ...(unattendedKey === undefined
          ? {}
          : { setupUnlockPassphrase: () => Buffer.from(unattendedKey) }),
      });
      if (run.kind === 'stopped') return run.exitCode;
      const passphrase = captured;
      const child = setupChild;
      if (passphrase === undefined || child === undefined) return run.finish();
      return yield* Effect.gen(function* () {
        const stop = {
          stateDirectory: host.paths.stateDirectory,
          child,
          waitMilliseconds: runtime.setupDaemonExitWaitMs ?? daemonExitWaitMs,
        };
        const setupDaemon = yield* stopLaunchedDaemon({
          ...stop,
          hold: holdService(host),
          recordsStop: false,
        });
        const inTheWay = (message: string): number => {
          run.beforeFailure();
          runtime.stderr.write(`${message}\n`);
          runtime.setExitCode(integrationExitCodes.protocolError);
          return integrationExitCodes.protocolError;
        };
        const after = afterSetupDaemon(stop, setupDaemon);
        if (after.kind === 'in-the-way') return inTheWay(after.message);
        const started = yield* localWork('Starting the Stendar service', () =>
          launchService(
            {
              host,
              accounts,
              passphrase: plan.source === 'passphrase' ? passphrase : undefined,
            },
            (held) => enableSystemService(held, host),
          ),
        );
        if (started.kind === 'occupied') {
          return inTheWay(occupiedAfterSetup(started.occupied).message);
        }
        if (started.kind !== 'started') {
          const advice = yield* localWork('Looking for a daemon beside the service', () =>
            lockHolderAdvice(host),
          );
          return inTheWay(
            `Setup finished, but the Stendar service did not become ready. ${advice}Read the reason with sudo tail ${daemonLogPath(host.paths.stateDirectory)}, then run sudo stendar daemon start.`,
          );
        }
        const sealing =
          plan.source === 'unattended'
            ? yield* localWork('Reading how the unlock key is sealed', () => unlockKeySealing(host))
            : undefined;
        runtime.stderr.write(systemSetupFinishedMessage(plan.source));
        if (sealing === 'host-key') runtime.stderr.write(hostKeyOnlyWarning);
        return run.finish();
      }).pipe(Effect.onError(() => Effect.sync(run.beforeFailure)));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          captured?.fill(0);
          unattendedKey?.fill(0);
          if (
            plan.source === 'unattended' &&
            plan.sealed !== 'earlier' &&
            !existsSync(custodyRecordPath(host.paths.configDirectory))
          ) {
            plan.sealed.discard();
          }
        }),
      ),
    );
  });

export const installationProfileOf = (
  runtime: IntegrationRuntime,
): InstallationProfile | undefined => {
  const layout = installationLayoutOf(runtime);
  return layout.kind === 'located' ? layout.profile : undefined;
};

const onlyRootSeesTheLock =
  'Only root can see whether a daemon runs outside the service. Run `sudo stendar daemon status` to check.\n';

export const reportSystemDaemonStatus = async (runtime: IntegrationRuntime): Promise<void> => {
  const host = systemHostOf(runtime);
  const service = await systemServiceRun(host);
  const lockHeld = systemRuntimeLockedOn(host);
  const status = { kind: 'daemon-status', profile: 'system' } as const;
  switch (service.kind) {
    case 'runs':
      reportResult(runtime, integrationExitCodes.success, {
        ...status,
        service: service.service,
        locked: lockHeld,
      });
      return;
    case 'only-unit-seen':
      reportResult(runtime, integrationExitCodes.protocolError, {
        ...status,
        service: service.reported,
        runState: 'unknown',
      });
      runtime.stderr.write(onlyRootSeesTheLock);
      return;
    case 'does-not-run':
      reportResult(runtime, integrationExitCodes.success, {
        ...status,
        service: service.service,
        locked: false,
      });
      return;
    case 'unknown': {
      const { reported, inTheWay } = service;
      const settling = inTheWay.kind === 'service-unsettled' && reported !== 'unknown';
      reportResult(
        runtime,
        settling ? integrationExitCodes.success : integrationExitCodes.protocolError,
        {
          ...status,
          service: reported,
          ...(settling ? {} : { runState: 'unknown' }),
          ...(lockHeld ? { locked: true } : {}),
        },
      );
      if (settling) return;
      const { found, step } = explainOccupied(inTheWay, 'linux');
      runtime.stderr.write(`A daemon may still run: ${found}. ${step}.\n`);
    }
  }
};
