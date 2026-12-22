import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
  SYSTEM_INSTALLATION,
  type InstallationLayout,
  type InstallationProfile,
} from '@stendar/control/lifecycle';
import {
  custodyRecordPath,
  daemonLogPath,
  openDaemonLog,
  systemInstallationPresent,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import { NO_OFF_HOST_APPROVAL_ROUTE_NOTICE } from '@stendar/control/authority/proposals';
import { replaceStateFileSync, requireReplaced } from '@stendar/control/resources/state-file';
import { defectOnRejection } from '@stendar/control/resources';
import { Effect } from 'effect';
import { reportResult } from './curated-support.js';
import { composedDaemonStartLockPath } from './child-env.js';
import { localWork, LocalWorkFailed, type LocalWorkError } from './local-work.js';
import {
  daemonExitWaitMs,
  errnoSuffix,
  spawnEnrollmentDaemonAs,
  stopOutcomeOf,
  stopRecordedDaemon,
  waitForServiceStart,
  type DaemonAccount,
  type HeldStopResult,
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
  covers,
  despiteOptions,
  detailsOf,
  groundOf,
  observeListener,
  processesLeft,
  recordGoOn,
  settleDaemon,
  type DaemonPlace,
  type ObserveListener,
  type Quiet,
  type Unsettled,
} from './daemon-presence.js';
import { startUnsettledWarning } from './unsettled-message.js';
import { hostFactsOf, isWsl } from './host-platform.js';
import {
  HeldProcessLock,
  unreleasedLockAdvice,
  unusableLockMessage,
  type ProcessLockAttempt,
} from './process-lock.js';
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
  releaseSourceOf,
  removeInstalled,
  replaceWithLink,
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
import { unlockRunStateUnknown } from './unlock-failure.js';

const SYSTEMD_MINIMUM_VERSION = 251;
const credentialsExitStatus = 243;

const commandTimeoutMs = 60_000;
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

const defaultSystemHost = (): SystemHost => ({
  installed: systemInstallationPresent,
  uid: () => process.getuid?.() ?? -1,
  superuser: 0,
  arch: process.arch,
  glibc: runtimeHasGlibc(),
  paths: systemPaths,
  run: runCommand,
  chown: lchownSync,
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

const systemPlace = ({ paths }: SystemHost): DaemonPlace => ({
  stateDirectory: paths.stateDirectory,
  socketPath: paths.socketPath,
});

const observeSystemListener =
  ({ paths }: SystemHost): ObserveListener =>
  async (socketPath) => {
    try {
      const facts = lstatSync(socketPath);
      const { uid } = lstatSync(paths.stateDirectory);
      if (!facts.isSocket() || facts.uid !== uid) {
        return {
          kind: 'unknown',
          detail: `it is not a socket of the ${SYSTEM_INSTALLATION.serviceAccount} account`,
        };
      }
    } catch (cause) {
      return entryKind(socketPath) === 'absent'
        ? { kind: 'absent' }
        : { kind: 'unknown', detail: `its owner could not be read${errnoSuffix(cause)}` };
    }
    return observeListener(socketPath);
  };

const unsettledService = (service: SystemServiceRun): readonly Unsettled[] =>
  service.kind === 'unknown'
    ? [
        {
          what: 'service',
          state: service.reported,
          detail: `systemd reports the Stendar service as ${service.reported}`,
        },
      ]
    : [];

const systemDaemonScope = (
  runtime: IntegrationRuntime,
  host: SystemHost,
  going: Pick<DaemonScope, 'command' | 'despite'> & {
    readonly service: Exclude<SystemServiceRun, { readonly kind: 'runs' }>;
  },
): DaemonScope => ({
  ...systemPlace(host),
  host: hostFactsOf(runtime),
  command: going.command,
  despite: going.despite,
  observeListener: observeSystemListener(host),
  alsoUnsettled: unsettledService(going.service),
});

const findServiceAccountDaemon = `the processes of the ${SYSTEM_INSTALLATION.serviceAccount} account with pgrep -a -u ${SYSTEM_INSTALLATION.serviceAccount}, stop any stendar daemon among them with sudo kill and its process ID`;

const stopServiceAccountDaemon = `List ${findServiceAccountDaemon}`;

const serviceAccountAdvice: OccupantAdvice = {
  daemon: 'A leftover stendar daemon',
  stopDaemon: (pid) => `Stop the process with sudo kill ${String(pid)}`,
  starter: `A ${sudoStendarCommand} that has not exited`,
  afterStart: 'Wait for that command to exit',
  stopAny: stopServiceAccountDaemon,
  stopSocket: `Stop the service with sudo stendar daemon stop, list ${findServiceAccountDaemon}`,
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
    advice: serviceAccountAdvice,
  }),
});

const serviceDirectories = (paths: SystemPaths): readonly string[] => [
  paths.configDirectory,
  paths.stateDirectory,
];

const ensureServiceLog = (host: SystemHost, accounts: ServiceAccounts): void => {
  const log = daemonLogPath(host.paths.stateDirectory);
  openDaemonLog(host.paths.stateDirectory);
  host.chown(log, accounts.serviceUid, accounts.serviceGid);
  chmodSync(log, 0o600);
};

export const installSystem = async (
  runtime: IntegrationRuntime,
  despite: readonly string[],
): Promise<void> => {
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
    const service = await systemServiceRun(host);
    if (service.kind === 'runs') {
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
        daemon: systemDaemonScope(runtime, host, { command: 'install', despite, service }),
        advice: serviceAccountAdvice,
        warn: warnOn(runtime),
      },
      async (change): Promise<SystemRefusal | undefined> => {
        const accounts = await ensureAccounts(host);
        if ('reason' in accounts) return accounts;
        for (const directory of serviceDirectories(host.paths)) {
          const directoryRefusal = ownedDirectory(
            host,
            directory,
            { uid: accounts.serviceUid, gid: accounts.serviceGid },
            0o700,
          );
          if (directoryRefusal !== undefined) return directoryRefusal;
        }
        ensureServiceLog(host, accounts);
        mkdirSync(layout.releases, { recursive: true, mode: 0o755 });
        placeRelease(change, releaseRoot, target);
        writeRootFile(host.paths.unitPath, systemUnit({ paths: host.paths, version }));
        replaceWithLink(change, layout.current, path.join('releases', version));
        mkdirSync(layout.bin, { recursive: true, mode: 0o755 });
        for (const name of releaseLauncherNames) {
          replaceWithLink(change, launcherLink(layout, name), launcherTarget(layout, name));
        }
        await host.run('systemctl', ['daemon-reload']);
        return undefined;
      },
    );
    const refused =
      changed.kind === 'occupied'
        ? occupiedRefusal(host, 'install', changed.occupant)
        : changed.value;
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

export type SystemServiceRun =
  | { readonly kind: 'runs'; readonly service: 'active' }
  | { readonly kind: 'does-not-run'; readonly service: 'inactive' | 'failed' }
  | { readonly kind: 'unknown'; readonly reported: 'activating' | 'deactivating' | 'unknown' };

const reportedServiceState = (state: string): ServiceState =>
  reportedServiceStates.find((reported) => reported === state) ?? 'unknown';

const systemServiceState = async (host: SystemHost): Promise<ServiceState> => {
  const outcome = await host.run('systemctl', ['is-active', SYSTEM_INSTALLATION.unitName]);
  return reportedServiceState(outcome.stdout.trim());
};

const serviceRunOf = (state: ServiceState): SystemServiceRun => {
  switch (state) {
    case 'active':
      return { kind: 'runs', service: state };
    case 'inactive':
    case 'failed':
      return { kind: 'does-not-run', service: state };
    case 'activating':
    case 'deactivating':
    case 'unknown':
      return { kind: 'unknown', reported: state };
  }
};

export const systemServiceRun = async (host: SystemHost): Promise<SystemServiceRun> =>
  serviceRunOf(await systemServiceState(host));

export const uninstallSystem = async (
  runtime: IntegrationRuntime,
  despite: readonly string[],
): Promise<void> => {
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
        daemon: systemDaemonScope(runtime, host, { command: 'uninstall', despite, service }),
        advice: serviceAccountAdvice,
        warn: warnOn(runtime),
      },
      async (change) => {
        const removed: string[] = [];
        if (existsSync(host.paths.unitPath)) {
          await host.run('systemctl', ['disable', SYSTEM_INSTALLATION.unitName]);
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
    if (changed.kind === 'occupied') {
      refuseSystem(runtime, 'uninstall', occupiedRefusal(host, 'uninstall', changed.occupant));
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

const giveServiceItsFiles = (host: SystemHost, accounts: ServiceAccounts): void => {
  for (const directory of serviceDirectories(host.paths)) {
    chownTree(host, directory, accounts.serviceUid, accounts.serviceGid);
  }
};

const prepareRuntimeDirectory = (host: SystemHost, accounts: ServiceAccounts): void => {
  mkdirSync(host.paths.runtimeDirectory, { recursive: true, mode: 0o750 });
  host.chown(host.paths.runtimeDirectory, accounts.serviceUid, accounts.clientGid);
  chmodSync(host.paths.runtimeDirectory, 0o750);
};

const credentialPath = (host: SystemHost): string =>
  path.join(host.paths.credentialDirectory, SYSTEM_INSTALLATION.unlockCredential);

const writeUnlockCredential = (host: SystemHost, passphrase: Buffer): void => {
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

export const systemRuntimeLockedOn = (paths: SystemPaths): boolean =>
  existsSync(paths.lockMarkerPath);

type SystemStartOutcome =
  | { readonly kind: 'started' }
  | { readonly kind: 'locked' }
  | { readonly kind: 'start-failed'; readonly state: ServiceState };

const startSystemService = async (
  host: SystemHost,
  passphrase: Buffer | undefined,
  verb: 'start' | 'restart' = 'start',
): Promise<SystemStartOutcome> => {
  try {
    if (passphrase !== undefined) writeUnlockCredential(host, passphrase);
    await host.run('systemctl', ['reset-failed', SYSTEM_INSTALLATION.unitName]);
    await host.run('systemctl', [verb, SYSTEM_INSTALLATION.unitName]);
    const waited = await Effect.runPromise(
      waitForServiceStart({
        trustRecordPath: host.paths.trustRecordPath,
        socketPath: host.paths.socketPath,
        locked: () => systemRuntimeLockedOn(host.paths),
        stopped: localWork(
          'Reading the Stendar service state',
          async () => (await systemServiceRun(host)).kind === 'does-not-run',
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

const stopSystemService = async (host: SystemHost): Promise<SystemServiceRun> => {
  await host.run('systemctl', ['stop', SYSTEM_INSTALLATION.unitName]);
  return systemServiceRun(host);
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

const startUnderLock = async <T>(
  runtime: IntegrationRuntime,
  command: SystemCommand,
  host: SystemHost,
  accounts: ServiceAccounts,
  start: (lock: HeldProcessLock) => Promise<T>,
): Promise<T | undefined> => {
  const lock = await holdSystemLock(runtime, command, systemReleaseLayout(host.paths));
  if (lock === undefined) return undefined;
  try {
    giveServiceItsFiles(host, accounts);
    ensureServiceLog(host, accounts);
    return await start(lock);
  } finally {
    await releasingHeldSystemLock(runtime, lock);
  }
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

const reportStartOutcome = (
  runtime: IntegrationRuntime,
  host: SystemHost,
  outcome: SystemStartOutcome,
): void => {
  if (outcome.kind === 'start-failed') {
    reportResult(runtime, integrationExitCodes.protocolError, {
      kind: 'system-start-failed',
      state: outcome.state,
    });
    runtime.stderr.write(
      `The Stendar service did not become ready. Read the reason with sudo tail ${daemonLogPath(host.paths.stateDirectory)}, then run sudo stendar daemon start again.\n`,
    );
    return;
  }
  reportResult(runtime, integrationExitCodes.success, { kind: `system-${outcome.kind}` });
  if (outcome.kind === 'locked') {
    runtime.stderr.write(`Stendar is running locked and runs nothing yet. ${unlockStep}\n`);
  }
};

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
  const service = await systemServiceRun(host);
  if (service.kind === 'runs') {
    const locked = systemRuntimeLockedOn(host.paths);
    reportResult(runtime, integrationExitCodes.success, {
      kind: 'system-already-running',
      locked,
    });
    if (locked) runtime.stderr.write(`Stendar is running locked. ${unlockStep}\n`);
    return;
  }
  const outcome = await reportingLocalWork(runtime, () =>
    startUnderLock(runtime, 'daemon start', host, accounts, async (lock) => {
      const ground = groundOf(
        await settleDaemon({
          lock,
          place: systemPlace(host),
          host: hostFactsOf(runtime),
          observeListener: observeSystemListener(host),
          alsoUnsettled: unsettledService(service),
        }),
      );
      if (ground.kind === 'unsettled') warnOn(runtime)(startUnsettledWarning(ground.unsettled));
      return startSystemService(host, undefined);
    }),
  );
  if (outcome !== undefined) reportStartOutcome(runtime, host, outcome);
};

export const unlockSystemDaemon = async (
  runtime: IntegrationRuntime,
  despite: readonly string[],
): Promise<void> => {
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
  const service = await systemServiceRun(host);
  const unsettled = systemRuntimeLockedOn(host.paths) ? [] : unsettledService(service);
  if (!systemRuntimeLockedOn(host.paths)) {
    if (service.kind === 'runs') {
      reportResult(runtime, integrationExitCodes.success, {
        kind: 'system-already-running',
        locked: false,
      });
      return;
    }
    if (!covers(despite, unsettled)) {
      reportCommandFailure(
        runtime,
        integrationExitCodes.protocolError,
        unlockRunStateUnknown(
          detailsOf(unsettled),
          unsettled,
          `sudo ${systemInvocation('daemon unlock')}`,
        ),
        { failureCode: 'run_state_unknown' },
      );
      return;
    }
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
  let outcome:
    | { readonly unlocked: SystemStartOutcome; readonly relocked: SystemStartOutcome | undefined }
    | undefined;
  try {
    outcome = await reportingLocalWork(runtime, () =>
      startUnderLock(runtime, 'daemon unlock', host, accounts, async (lock) => {
        const { stateDirectory } = host.paths;
        recordGoOn({
          lock,
          stateDirectory,
          command: 'unlock',
          despite: unsettled,
          left: processesLeft(stateDirectory, hostFactsOf(runtime)),
        });
        const unlocked = await startSystemService(host, read.bytes, 'restart');
        if (unlocked.kind === 'started') return { unlocked, relocked: undefined };
        return { unlocked, relocked: await startSystemService(host, undefined, 'restart') };
      }),
    );
  } finally {
    read.bytes.fill(0);
  }
  if (outcome === undefined) return;
  if (outcome.unlocked.kind === 'started') {
    reportResult(runtime, integrationExitCodes.success, { kind: 'system-unlocked' });
    return;
  }
  const relocked = outcome.relocked?.kind === 'locked';
  reportResult(runtime, integrationExitCodes.rejection, {
    kind: 'system-unlock-failed',
    ...(outcome.unlocked.kind === 'start-failed' ? { state: outcome.unlocked.state } : {}),
    relocked,
  });
  const log = daemonLogPath(host.paths.stateDirectory);
  runtime.stderr.write(
    relocked
      ? `Stendar did not unlock, and it is locked again. The unlock passphrase may be wrong. Read the reason with sudo tail ${log}, then run sudo stendar daemon unlock again.\n`
      : `Stendar did not unlock, and the service did not come back locked either. Read the reason with sudo tail ${log} and systemctl status ${SYSTEM_INSTALLATION.unitName}, then run sudo stendar daemon start.\n`,
  );
};

type SystemStop =
  | ({ readonly kind: 'system-stopped'; readonly state: 'inactive' | 'failed' } & Quiet)
  | { readonly kind: 'unconfirmed'; readonly detail: string };

const systemStopOf = (
  host: SystemHost,
  service: SystemServiceRun,
  found: HeldStopResult,
): SystemStop => {
  const { stateDirectory } = host.paths;
  switch (found.kind) {
    case 'stopped':
    case 'not-running':
      return service.kind === 'does-not-run'
        ? { ...found, kind: 'system-stopped', state: service.service }
        : { kind: 'unconfirmed', detail: detailsOf(unsettledService(service)) };
    case 'unsettled':
      return { kind: 'unconfirmed', detail: detailsOf(found.unsettled) };
    case 'exit-timeout':
      return {
        kind: 'unconfirmed',
        detail: `process ${String(found.pid)} still ran after SIGTERM`,
      };
    case 'start-lock-unavailable':
      return {
        kind: 'unconfirmed',
        detail: `the daemon start lock ${composedDaemonStartLockPath(stateDirectory)} could not be taken (${found.detail})`,
      };
    case 'unavailable':
      return { kind: 'unconfirmed', detail: found.detail };
  }
};

const underSystemLock = async (
  host: SystemHost,
  runtime: IntegrationRuntime,
  work: () => Promise<StopDaemonResult>,
): Promise<StopDaemonResult> => {
  const { lock: lockPath } = systemReleaseLayout(host.paths);
  const attempt = await HeldProcessLock.attempt({ path: lockPath });
  if (attempt.kind !== 'held') {
    return {
      kind: 'unavailable',
      detail:
        attempt.kind === 'busy'
          ? `another ${systemLockHolder} holds the system service lock ${lockPath}`
          : `the system service lock ${lockPath} could not be taken (${attempt.detail})`,
    };
  }
  try {
    return await work();
  } finally {
    await releasingHeldSystemLock(runtime, attempt.lock);
  }
};

export const runSystemDaemonStop = async (
  runtime: IntegrationRuntime,
  despite: readonly string[],
): Promise<void> => {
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
  const { bootIdentity, processStartTime } = hostFactsOf(runtime);
  const result = await underSystemLock(host, runtime, () =>
    Effect.runPromise(
      stopRecordedDaemon({
        place: systemPlace(host),
        despite,
        alsoUnsettled: unsettledService(service),
        dependencies: {
          bootIdentity,
          readStartTimeTicks: processStartTime,
          observeListener: observeSystemListener(host),
        },
      }),
    ),
  );
  const outcome = stopOutcomeOf(result);
  if (result.kind === 'start-lock-release-failed') {
    warnOn(runtime)(
      `Stendar could not release the daemon start lock ${composedDaemonStartLockPath(host.paths.stateDirectory)} (${result.error}). ${unreleasedLockAdvice(
        { refuses: systemStartLockCommands, holder: sudoStendarCommand },
      )}`,
    );
  }
  const stopped = systemStopOf(host, service, outcome);
  if (stopped.kind === 'unconfirmed') {
    const processes =
      outcome.kind === 'unsettled'
        ? outcome.unsettled.filter((item) => item.what === 'process')
        : [];
    reportCommandFailure(
      runtime,
      integrationExitCodes.protocolError,
      `Stendar stopped the service, but it could not confirm that no daemon runs: ${stopped.detail}. ${stopServiceAccountDaemon}.${
        processes.length === 0
          ? ''
          : ` To stop what it could not check, run sudo ${systemInvocation('daemon stop')} ${despiteOptions(processes)}.`
      }`,
      { failureCode: 'run_state_unknown' },
    );
    return;
  }
  reportResult(runtime, integrationExitCodes.success, {
    kind: stopped.kind,
    state: stopped.state,
  });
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

const unstoppedSetupDaemon = (
  stop: { readonly place: DaemonPlace; readonly waitMilliseconds: number },
  found: HeldStopResult,
): string | undefined => {
  const { stateDirectory } = stop.place;
  switch (found.kind) {
    case 'stopped':
    case 'not-running':
      return undefined;
    case 'exit-timeout': {
      const pid = String(found.pid);
      return `Setup finished, but the daemon it started, process ${pid}, still ran ${String(stop.waitMilliseconds / 1000)} seconds after SIGTERM, ${serviceNotTurnedOn}. Wait for process ${pid} to exit, or stop it with sudo kill ${pid}, then ${setupAgain}.`;
    }
    case 'unsettled':
      return found.unsettled.some(({ what }) => what === 'record')
        ? `Setup finished, but it could not confirm that the daemon it started exited (${detailsOf(found.unsettled)}), ${serviceNotTurnedOn}. ${stopServiceAccountDaemon}, move the run record aside, then ${setupAgain}.`
        : undefined;
    case 'start-lock-unavailable':
      return `Setup finished, but it could not take the daemon start lock ${composedDaemonStartLockPath(stateDirectory)} to stop the daemon it started (${found.detail}), ${serviceNotTurnedOn}. ${stopServiceAccountDaemon}, repair or remove the lock file, then ${setupAgain}.`;
    case 'unavailable':
      return `Setup finished, but it could not stop the daemon it started (${found.detail}), ${serviceNotTurnedOn}. Resolve that, then ${setupAgain}.`;
    default:
      return found satisfies never;
  }
};

const setupDaemonStopRefusal = (
  stop: { readonly place: DaemonPlace; readonly waitMilliseconds: number },
  result: StopDaemonResult,
): string | undefined =>
  unstoppedSetupDaemon(stop, stopOutcomeOf(result)) ??
  (result.kind === 'start-lock-release-failed'
    ? `The daemon that setup started no longer runs, but setup could not release the daemon start lock ${composedDaemonStartLockPath(stop.place.stateDirectory)} (${result.error}), ${serviceNotTurnedOn}. ${unreleasedLockAdvice(
        { refuses: systemStartLockCommands, holder: sudoStendarCommand },
      )} Then ${setupAgain}.`
    : undefined);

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
    const spawnAsService: SpawnDaemon = (input) => {
      captured?.fill(0);
      captured = Buffer.from(input.unlockPassphrase);
      giveServiceItsFiles(host, accounts);
      ensureServiceLog(host, accounts);
      prepareRuntimeDirectory(host, accounts);
      return (runtime.spawnSetupDaemon ?? spawnEnrollmentDaemonAs(account))(input);
    };
    const unattendedKey = plan.source === 'unattended' ? plan.key : undefined;
    return yield* Effect.gen(function* () {
      const run = yield* runSetup({
        ...runtime,
        spawnSetupDaemon: spawnAsService,
        ...(unattendedKey === undefined
          ? {}
          : { setupUnlockPassphrase: () => Buffer.from(unattendedKey) }),
      });
      if (run.kind === 'stopped') return run.exitCode;
      const passphrase = captured;
      if (passphrase === undefined) return run.finish();
      return yield* Effect.gen(function* () {
        const { bootIdentity, processStartTime } = hostFactsOf(runtime);
        const stop = {
          place: systemPlace(host),
          waitMilliseconds: runtime.setupDaemonExitWaitMs ?? daemonExitWaitMs,
          dependencies: {
            bootIdentity,
            readStartTimeTicks: processStartTime,
            observeListener: observeSystemListener(host),
          },
        };
        const setupDaemon = yield* stopRecordedDaemon(stop);
        const stopRefusal = setupDaemonStopRefusal(stop, setupDaemon);
        if (stopRefusal !== undefined) {
          run.beforeFailure();
          runtime.stderr.write(`${stopRefusal}\n`);
          runtime.setExitCode(integrationExitCodes.protocolError);
          return integrationExitCodes.protocolError;
        }
        const leftBehind = stopOutcomeOf(setupDaemon);
        if (leftBehind.kind === 'unsettled') {
          warnOn(runtime)(
            `Setup could not confirm that the daemon it started exited: ${detailsOf(leftBehind.unsettled)}. It turns on the service anyway.`,
          );
        }
        giveServiceItsFiles(host, accounts);
        yield* localWork('Enabling the Stendar service', () =>
          host.run('systemctl', ['enable', SYSTEM_INSTALLATION.unitName]),
        );
        const started = yield* localWork('Starting the Stendar service', () =>
          startSystemService(host, plan.source === 'passphrase' ? passphrase : undefined),
        );
        if (started.kind !== 'started') {
          run.beforeFailure();
          runtime.stderr.write(
            `Setup finished, but the Stendar service did not become ready. Read the reason with sudo tail ${daemonLogPath(host.paths.stateDirectory)}, then run sudo stendar daemon start.\n`,
          );
          runtime.setExitCode(integrationExitCodes.protocolError);
          return integrationExitCodes.protocolError;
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

export const reportSystemDaemonStatus = async (runtime: IntegrationRuntime): Promise<void> => {
  const host = systemHostOf(runtime);
  const service = await systemServiceRun(host);
  const lockHeld = systemRuntimeLockedOn(host.paths);
  const status = { kind: 'daemon-status', profile: 'system' } as const;
  switch (service.kind) {
    case 'runs':
      reportResult(runtime, integrationExitCodes.success, {
        ...status,
        service: service.service,
        locked: lockHeld,
      });
      return;
    case 'does-not-run':
      reportResult(runtime, integrationExitCodes.success, {
        ...status,
        service: service.service,
        locked: false,
      });
      return;
    case 'unknown':
      reportResult(
        runtime,
        service.reported === 'unknown'
          ? integrationExitCodes.protocolError
          : integrationExitCodes.success,
        { ...status, service: service.reported, ...(lockHeld ? { locked: true } : {}) },
      );
  }
};
