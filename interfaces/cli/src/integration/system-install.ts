import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lchownSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import {
  resolveInstallationLayout,
  SYSTEM_INSTALLATION,
  type InstallationLayout,
  type InstallationProfile,
} from '@stendar/control/lifecycle';
import {
  custodyRecordPath,
  daemonLogPath,
  daemonRunRecordPath,
  openDaemonLog,
  systemInstallationPresent,
  readInstallationProfileRecord,
} from '@stendar/client-protocol/installation';
import { replaceStateFileSync, requireReplaced } from '@stendar/control/resources/state-file';
import { Effect } from 'effect';
import { reportResult } from './curated-support.js';
import { composedDaemonStartLockPath } from './child-env.js';
import { localWork, LocalWorkFailed, type LocalWorkError } from './local-work.js';
import {
  daemonExitWaitMs,
  errnoSuffix,
  resolveBuiltDaemonEntry,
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
import { hostFactsOf, isWsl } from './host-platform.js';
import { attemptProcessLock, HeldProcessLock } from './process-lock.js';
import {
  entryKind,
  installedVersion,
  isCompleteRelease,
  keptInstallationOf,
  launcherLink,
  launcherLinkState,
  launcherNames,
  launcherTarget,
  placeRelease,
  ReleaseChange,
  releaseSourceOf,
  removeInstalled,
  replaceWithLink,
  occupiedMessage,
  unreleasedLockAdvice,
  unusableLockMessage,
  warnOn,
  type DaemonOccupant,
  type DaemonScope,
  type KeptRefusal,
  type OccupantAdvice,
  type ReleaseLayout,
  type UnusableLock,
} from './release-install.js';
import { releaseBetaNumber } from './release-stamp.js';
import { readUnlockPassphrase } from './unlock-passphrase.js';

export const SYSTEMD_MINIMUM_VERSION = 251;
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

export interface CommandOutcome {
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

export const defaultSystemHost = (): SystemHost => ({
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
  resolveInstallationLayout({
    platform: runtime.platform,
    env: runtime.env,
    systemInstallation: systemHostOf(runtime).installed,
    profileRecord: readInstallationProfileRecord,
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
  | DaemonOccupant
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

export const systemReleaseLayout = (paths: SystemPaths): ReleaseLayout => ({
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

export const systemUnit = (input: {
  readonly paths: SystemPaths;
  readonly daemonEntry: string;
}): string => {
  const current = path.join(input.paths.programDirectory, 'current');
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
    `ExecStart=${path.join(current, 'node', 'bin', 'node')} ${path.join(current, input.daemonEntry)}`,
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

const holdSystemLock = async (
  runtime: IntegrationRuntime,
  command: SystemCommand,
  layout: ReleaseLayout,
): Promise<HeldProcessLock | undefined> => {
  const attempt = await attemptProcessLock((held) =>
    HeldProcessLock.acquire(layout.lock, {
      label: 'stendar system service lock',
      holder: systemLockHolder,
      held,
    }),
  );
  switch (attempt.kind) {
    case 'held':
      return attempt.lock;
    case 'busy':
      refuseSystem(runtime, command, {
        reason: 'in-progress',
        message: `Another sudo stendar command for the system service is running. Run sudo ${systemInvocation(command)} again when it finishes.`,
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
          holder: sudoStendarCommand,
          again: `sudo ${systemInvocation(command)}`,
        }),
      });
      return undefined;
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
      : launcherNames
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

const systemDaemonScope = (runtime: IntegrationRuntime, host: SystemHost): DaemonScope => ({
  stateDirectory: host.paths.stateDirectory,
  socketPath: host.paths.socketPath,
  host: hostFactsOf(runtime),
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
};

const occupiedRefusal = (
  host: SystemHost,
  command: 'install' | 'uninstall',
  occupant: DaemonOccupant,
): SystemRefusal => ({
  ...occupant,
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

export const installSystem = async (runtime: IntegrationRuntime): Promise<void> => {
  const host = systemHostOf(runtime);
  const refusal = await hostRefusal(runtime, host, 'install');
  if (refusal !== undefined) {
    refuseSystem(runtime, 'install', refusal);
    return;
  }
  const source = releaseSourceOf(runtime);
  const beta =
    source.stamp.kind === 'release' ? releaseBetaNumber(source.stamp.version) : undefined;
  if (source.stamp.kind !== 'release' || beta === undefined || !isCompleteRelease(source.root)) {
    refuseSystem(runtime, 'install', {
      reason: 'not-a-release',
      message:
        'Run stendar install --system from the bin directory of an unpacked Stendar release.',
    });
    return;
  }
  const { version } = source.stamp;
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
    if (serviceRuns(await systemServiceState(host))) {
      refuseSystem(runtime, 'install', {
        reason: 'service-running',
        message: `The Stendar service is running, so Stendar changed nothing. Stop it with sudo stendar daemon stop, then run sudo stendar install --system again.`,
      });
      return;
    }
    const target = path.join(layout.releases, version);
    const changed = await ReleaseChange.whileDaemonQuiet(
      { lock, layout, daemon: systemDaemonScope(runtime, host), warn: warnOn(runtime) },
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
        const daemonEntry = path.relative(source.root, resolveBuiltDaemonEntry());
        mkdirSync(layout.releases, { recursive: true, mode: 0o755 });
        placeRelease(change, source.root, target);
        replaceWithLink(change, layout.current, path.join('releases', version));
        mkdirSync(layout.bin, { recursive: true, mode: 0o755 });
        for (const name of launcherNames) {
          replaceWithLink(change, launcherLink(layout, name), launcherTarget(layout, name));
        }
        writeRootFile(host.paths.unitPath, systemUnit({ paths: host.paths, daemonEntry }));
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
      links: launcherNames.map((name) => launcherLink(layout, name)),
    });
    runtime.stderr.write(
      'Stendar is installed as a system service, and nothing is enabled yet. Run sudo stendar setup --system next.\n',
    );
  } finally {
    await lock.release();
  }
};

const reportedServiceStates = [
  'active',
  'inactive',
  'failed',
  'activating',
  'deactivating',
] as const;

export type SystemServiceState = (typeof reportedServiceStates)[number] | 'unknown';

type ServiceState = SystemServiceState;

const reportedServiceState = (state: string): ServiceState =>
  reportedServiceStates.find((reported) => reported === state) ?? 'unknown';

export const systemServiceState = async (host: SystemHost): Promise<ServiceState> => {
  const outcome = await host.run('systemctl', ['is-active', SYSTEM_INSTALLATION.unitName]);
  return reportedServiceState(outcome.stdout.trim());
};

const serviceRuns = (state: ServiceState): boolean =>
  state === 'active' || state === 'activating' || state === 'deactivating';

const serviceStopped = (state: ServiceState): boolean => state === 'inactive' || state === 'failed';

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
    if (!serviceStopped(await stopSystemService(host))) {
      refuseSystem(runtime, 'uninstall', {
        reason: 'service-running',
        message: `The Stendar service did not stop. Read the reason with systemctl status ${SYSTEM_INSTALLATION.unitName}, then run sudo stendar uninstall --system again.`,
      });
      return;
    }
    const changed = await ReleaseChange.whileDaemonQuiet(
      { lock, layout, daemon: systemDaemonScope(runtime, host), warn: warnOn(runtime) },
      async (change) => {
        const removed: string[] = [];
        if (existsSync(host.paths.unitPath)) {
          await host.run('systemctl', ['disable', SYSTEM_INSTALLATION.unitName]);
          rmSync(host.paths.unitPath, { force: true });
          await host.run('systemctl', ['daemon-reload']);
          removed.push(host.paths.unitPath);
        }
        for (const name of launcherNames) {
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
    const unlockKey = unlockKeyPath(host.paths);
    const retained = {
      state: host.paths.stateDirectory,
      config: host.paths.configDirectory,
      ...(existsSync(unlockKey) ? { unlockKey } : {}),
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
    await lock.release();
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

export type UnlockKeyPath = string & { readonly __brand: 'UnlockKeyPath' };

const namesTheUnlockKey = (paths: SystemPaths, candidate: string): candidate is UnlockKeyPath =>
  path.dirname(candidate) === paths.encryptedCredentialDirectory &&
  path.basename(candidate) === SYSTEM_INSTALLATION.unlockKeyCredential;

export const unlockKeyPath = (paths: SystemPaths): UnlockKeyPath => {
  const candidate = path.join(
    paths.encryptedCredentialDirectory,
    SYSTEM_INSTALLATION.unlockKeyCredential,
  );
  if (!namesTheUnlockKey(paths, candidate)) {
    throw new TypeError(
      `the unlock key must be a file named ${SYSTEM_INSTALLATION.unlockKeyCredential} directly in ${paths.encryptedCredentialDirectory}`,
    );
  }
  return candidate;
};

export const recordedUnlockSource = (paths: SystemPaths): UnlockSource | 'unknown' => {
  try {
    lstatSync(unlockKeyPath(paths));
    return 'unattended';
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause) {
      if (cause.code === 'ENOENT') return 'passphrase';
      if (cause.code === 'EACCES') return 'unknown';
    }
    throw cause;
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

const unlockKeyName = `--name=${SYSTEM_INSTALLATION.unlockKeyCredential}`;

const sealedDigest = (sealed: string): Buffer =>
  createHash('sha256').update(readFileSync(sealed)).digest();

export class SealedUnlockKey {
  readonly #path: UnlockKeyPath;
  readonly #digest: Buffer;

  private constructor(sealedPath: UnlockKeyPath, digest: Buffer) {
    this.#path = sealedPath;
    this.#digest = digest;
  }

  static publish(staged: string, target: UnlockKeyPath): SealedUnlockKey | 'occupied' {
    try {
      const digest = sealedDigest(staged);
      try {
        linkSync(staged, target);
      } catch (cause) {
        if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') {
          return 'occupied';
        }
        throw cause;
      }
      return new SealedUnlockKey(target, digest);
    } finally {
      rmSync(staged, { force: true });
    }
  }

  discard(): void {
    let current: Buffer;
    try {
      current = sealedDigest(this.#path);
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return;
      throw cause;
    }
    if (current.equals(this.#digest)) rmSync(this.#path, { force: true });
  }
}

export const storeUnlockKey = async (
  host: SystemHost,
  key: Buffer,
): Promise<SealedUnlockKey | 'occupied' | 'unsealed'> => {
  const directory = host.paths.encryptedCredentialDirectory;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const target = unlockKeyPath(host.paths);
  const staged = `${target}.staged`;
  rmSync(staged, { force: true });
  const outcome = await host.run(
    'systemd-creds',
    ['encrypt', unlockKeyName, '--with-key=auto', '-', staged],
    key,
  );
  if (outcome.code !== 0 || !existsSync(staged)) {
    rmSync(staged, { force: true });
    return 'unsealed';
  }
  chmodSync(staged, 0o600);
  return SealedUnlockKey.publish(staged, target);
};

const readUnlockKey = async (host: SystemHost): Promise<Buffer | undefined> => {
  const outcome = await host.run('systemd-creds', [
    'decrypt',
    unlockKeyName,
    unlockKeyPath(host.paths),
    '-',
  ]);
  return outcome.code === 0 && outcome.stdout.length > 0
    ? Buffer.from(outcome.stdout, 'utf8')
    : undefined;
};

export const unlockKeySealing = async (host: SystemHost): Promise<'tpm2' | 'host-key'> =>
  (await host.run('systemd-creds', ['has-tpm2'])).code === 0 ? 'tpm2' : 'host-key';

export const systemRuntimeLockedOn = (paths: SystemPaths): boolean =>
  existsSync(paths.lockMarkerPath);

export type SystemStartOutcome =
  | { readonly kind: 'started' }
  | { readonly kind: 'locked' }
  | { readonly kind: 'start-failed'; readonly state: ServiceState };

export const startSystemService = async (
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
        stopped: localWork('Reading the Stendar service state', async () =>
          serviceStopped(await systemServiceState(host)),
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

export const stopSystemService = async (host: SystemHost): Promise<ServiceState> => {
  await host.run('systemctl', ['stop', SYSTEM_INSTALLATION.unitName]);
  return systemServiceState(host);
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
  start: () => Promise<T>,
): Promise<T | undefined> => {
  const lock = await holdSystemLock(runtime, command, systemReleaseLayout(host.paths));
  if (lock === undefined) return undefined;
  try {
    giveServiceItsFiles(host, accounts);
    ensureServiceLog(host, accounts);
    return await start();
  } finally {
    await lock.release();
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
  if (serviceRuns(await systemServiceState(host))) {
    const locked = systemRuntimeLockedOn(host.paths);
    reportResult(runtime, integrationExitCodes.success, {
      kind: 'system-already-running',
      locked,
    });
    if (locked) runtime.stderr.write(`Stendar is running locked. ${unlockStep}\n`);
    return;
  }
  const outcome = await reportingLocalWork(runtime, () =>
    startUnderLock(runtime, 'daemon start', host, accounts, () =>
      startSystemService(host, undefined),
    ),
  );
  if (outcome !== undefined) reportStartOutcome(runtime, host, outcome);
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
  if (serviceRuns(await systemServiceState(host)) && !systemRuntimeLockedOn(host.paths)) {
    reportResult(runtime, integrationExitCodes.success, {
      kind: 'system-already-running',
      locked: false,
    });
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
  let outcome:
    | { readonly unlocked: SystemStartOutcome; readonly relocked: SystemStartOutcome | undefined }
    | undefined;
  try {
    outcome = await reportingLocalWork(runtime, () =>
      startUnderLock(runtime, 'daemon unlock', host, accounts, async () => {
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

export const runSystemDaemonStop = async (runtime: IntegrationRuntime): Promise<void> => {
  const state = await stopSystemService(systemHostOf(runtime));
  reportResult(
    runtime,
    serviceRuns(state) ? integrationExitCodes.protocolError : integrationExitCodes.success,
    { kind: 'system-stopped', state },
  );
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
  localWork('Opening the sealed unlock key', () => readUnlockKey(host));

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
    const sealed = yield* localWork('Sealing the unlock key', () => storeUnlockKey(host, key)).pipe(
      Effect.onError(() => Effect.sync(() => key.fill(0))),
    );
    if (sealed instanceof SealedUnlockKey) return { source: 'unattended', key, sealed };
    key.fill(0);
    return sealed === 'occupied' ? unclaimedUnlockKey(host.paths, 'unattended') : keyUnavailable;
  });

const unclaimedUnlockKey = (
  paths: SystemPaths,
  recorded: Exclude<ReturnType<typeof recordedUnlockSource>, 'passphrase'>,
): SystemRefusal => {
  const custody = custodyRecordPath(paths.configDirectory);
  return {
    reason: 'unlock-key-unclaimed',
    path: recorded === 'unattended' ? unlockKeyPath(paths) : paths.encryptedCredentialDirectory,
    message:
      recorded === 'unattended'
        ? `Setup found the sealed unlock key ${unlockKeyPath(paths)}, and no custody record ${custody} claims it. That key may be the only one that opens custody an earlier setup made, so setup neither replaces nor deletes it. Restore ${custody} if that custody still exists, or move the key out of ${paths.encryptedCredentialDirectory} to keep it, then run sudo stendar setup --system again.`
        : `Setup cannot read whether a sealed unlock key is in ${paths.encryptedCredentialDirectory}, and no custody record ${custody} claims one, so setup neither seals nor deletes a key there. Let root read that directory, then run sudo stendar setup --system again.`,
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

export const offHostRouteNotice =
  'No off-host approval route: no watched client, no Telegram channel and no paired phone that can approve are set up, so a proposal outside your standing authorizations waits until it expires. Set up a client a person watches, such as one that connects over SSH with sudo stendar mcp setup <client> --for-user <agent-user> --watched --ssh <agent-user>@<host>. Or connect Telegram with stendar messaging telegram connect, then allow approvals there with stendar messaging telegram decisions --mode approve-and-reject --cap <usd>. Or pair a phone with stendar relay pair, register a passkey on it, and allow approvals with stendar relay devices decisions <channelId> --mode approve-and-reject --cap <usd>.';

export const systemSetupFinishedMessage = (source: UnlockSource): string =>
  `${
    source === 'unattended'
      ? `Stendar now runs as the ${SYSTEM_INSTALLATION.unitName} system service. After a restart it starts unattended, opening custody with the unlock key that systemd-creds sealed in ${SYSTEM_INSTALLATION.encryptedCredentialDirectory}.`
      : `Stendar now runs as the ${SYSTEM_INSTALLATION.unitName} system service. After a restart it waits locked and runs nothing. ${unlockStep}`
  }\n${offHostRouteNotice}\n`;

const setupAgain = 'run sudo stendar setup --system again';

const serviceNotTurnedOn = 'so setup did not enable or start the service';

const unstoppedSetupDaemon = (
  stop: { readonly stateDirectory: string; readonly waitMilliseconds: number },
  found: HeldStopResult,
): string | undefined => {
  const { stateDirectory } = stop;
  switch (found.kind) {
    case 'stopped':
    case 'not-running':
      return undefined;
    case 'exit-timeout': {
      const pid = String(found.pid);
      return `Setup finished, but the daemon it started, process ${pid}, still ran ${String(stop.waitMilliseconds / 1000)} seconds after SIGTERM, ${serviceNotTurnedOn}. Wait for process ${pid} to exit, or stop it with sudo kill ${pid}, then ${setupAgain}.`;
    }
    case 'record-unreadable':
      return `Setup finished, but it could not read the daemon run record ${daemonRunRecordPath(stateDirectory)} and cannot tell whether the daemon it started still runs, ${serviceNotTurnedOn}. ${stopServiceAccountDaemon}, move the run record aside, then ${setupAgain}.`;
    case 'start-lock-unavailable':
      return `Setup finished, but it could not take the daemon start lock ${composedDaemonStartLockPath(stateDirectory)} to stop the daemon it started (${found.detail}), ${serviceNotTurnedOn}. ${stopServiceAccountDaemon}, repair or remove the lock file, then ${setupAgain}.`;
    case 'unavailable':
      return `Setup finished, but it could not stop the daemon it started (${found.detail}), ${serviceNotTurnedOn}. Resolve that, then ${setupAgain}.`;
    default:
      return found satisfies never;
  }
};

const setupDaemonStopRefusal = (
  stop: { readonly stateDirectory: string; readonly waitMilliseconds: number },
  result: StopDaemonResult,
): string | undefined =>
  unstoppedSetupDaemon(stop, stopOutcomeOf(result)) ??
  (result.kind === 'start-lock-release-failed'
    ? `The daemon that setup started no longer runs, but setup could not release the daemon start lock ${composedDaemonStartLockPath(stop.stateDirectory)} (${result.error}), ${serviceNotTurnedOn}. ${unreleasedLockAdvice(
        { refuses: 'A daemon start', holder: sudoStendarCommand },
      )} Then ${setupAgain}.`
    : undefined);

type RunSetup = (runtime: IntegrationRuntime) => Effect.Effect<number, unknown>;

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

const releasingSystemLock = (runtime: IntegrationRuntime, lock: HeldProcessLock) =>
  Effect.tryPromise({ try: () => lock.release(), catch: (cause) => cause }).pipe(
    Effect.catch((cause) =>
      Effect.sync(() => {
        runtime.stderr.write(
          `Stendar could not release the system service lock ${lock.path}${errnoSuffix(cause)}. ${unreleasedLockAdvice(
            {
              refuses: 'A sudo stendar command for the system service',
              holder: sudoStendarCommand,
            },
          )}\n`,
        );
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
      const code = yield* runSetup({
        ...runtime,
        spawnSetupDaemon: spawnAsService,
        ...(unattendedKey === undefined
          ? {}
          : { setupUnlockPassphrase: () => Buffer.from(unattendedKey) }),
      });
      const passphrase = captured;
      if (code !== integrationExitCodes.success || passphrase === undefined) return code;
      const stop = {
        stateDirectory: host.paths.stateDirectory,
        waitMilliseconds: runtime.setupDaemonExitWaitMs ?? daemonExitWaitMs,
      };
      const stopRefusal = setupDaemonStopRefusal(stop, yield* stopRecordedDaemon(stop));
      if (stopRefusal !== undefined) {
        runtime.stderr.write(`${stopRefusal}\n`);
        runtime.setExitCode(integrationExitCodes.protocolError);
        return integrationExitCodes.protocolError;
      }
      giveServiceItsFiles(host, accounts);
      yield* localWork('Enabling the Stendar service', () =>
        host.run('systemctl', ['enable', SYSTEM_INSTALLATION.unitName]),
      );
      const started = yield* localWork('Starting the Stendar service', () =>
        startSystemService(host, plan.source === 'passphrase' ? passphrase : undefined),
      );
      if (started.kind !== 'started') {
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
      return code;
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
  const state = await systemServiceState(host);
  reportResult(
    runtime,
    state === 'unknown' ? integrationExitCodes.protocolError : integrationExitCodes.success,
    {
      kind: 'daemon-status',
      profile: 'system',
      service: state,
      locked: serviceRuns(state) && systemRuntimeLockedOn(host.paths),
    },
  );
};
