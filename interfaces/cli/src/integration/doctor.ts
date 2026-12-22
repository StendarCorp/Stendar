import { statSync } from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { Cause, Effect, type Scope } from 'effect';
import {
  createInstallationTrustRecordReader,
  daemonLogPath,
  inspectPrivateDirectories,
  installationAccounts,
  readDaemonRunRecord,
  readInstallationProfileRecord,
  ownRuntimeLockMarker,
  reportDaemonRun,
  runtimeLockMarkerPath,
  type InspectedDirectory,
  type InstallationAccounts,
  type PrivateDirectoryName,
  type UnsupportedDirectory,
  type ReadDaemonRunRecord,
} from '@stendar/client-protocol/installation';
import {
  DOCTOR_READ_OPERATION,
  type DoctorCauseRow,
  type DoctorPart,
  type DoctorPartObservation,
  type DoctorStep,
  doctorRowsByCause,
  renderDoctorPart,
} from '@stendar/control/doctor';
import {
  RELAY_STATUS_READ_OPERATION,
  RelayStatusViewSchema,
  type RelayEndpoint,
} from '@stendar/control/authority/messaging';
import { SYSTEM_INSTALLATION, type InstallationLayout } from '@stendar/control/lifecycle';
import { generatedRequestId, integrationExitCodes, type IntegrationRuntime } from './execute.js';
import {
  hostFactsOf,
  idleTimeoutMinimumVersion,
  isWsl,
  reportHost,
  windowsMountRefusal,
  type HostFacts,
  type WslConfigReport,
} from './host-platform.js';
import { changeState, commandResultLine, descriptor, record, text } from './curated-support.js';
import { answersLiveness, blockedMigrationStep } from './daemon-launch.js';
import { locateInstallationEndpoint } from './endpoints.js';
import { automationOption, automationRequested } from './login-passphrase.js';
import { agentComputerShortStatements } from './agent-computer.js';
import { withProcessSessionKey, type ProcessSessionKey } from './session-key.js';
import {
  installationLayoutOf,
  lookupAccounts,
  recordedUnlockSource,
  systemHostOf,
  systemRuntimeLockedOn,
  systemServiceState,
  unlockKeySealing,
  type SystemPaths,
  type SystemServiceState,
} from './system-install.js';
import type { UnlockSource } from './execute.js';
import { listedCredentials, type ListedCredential } from './listed-credentials.js';
import { checkPhonePage, phonePageSettings, type PhonePageCheck } from './phone-page-check.js';
import {
  remoteTokenObservations,
  surveyRemoteTokens,
  type RemoteTokenSurvey,
} from './remote-token-report.js';
import {
  clientAccountTokenHolders,
  readProtectedTree,
  reportClientAccounts,
  type ClientAccountReport,
  type ClientAccountsReport,
} from './agent-account.js';
import { IDENTITY_CREDENTIALS_LIST_OPERATION } from '@stendar/control/identity';

const hostRow = (row: Omit<DoctorCauseRow, 'agent'>): DoctorCauseRow => ({
  ...row,
  agent: { kind: 'none' },
});

const plainStep = (text: string): DoctorStep => ({ text, secret: false, reverses: false });
const secretStep = (text: string): DoctorStep => ({ text, secret: true, reverses: false });

const startDaemon = secretStep('Run `stendar daemon start`.');
const supportStep = plainStep('Send this report to support.');
const linuxDirectoryStep = plainStep(
  'Choose a directory in the Linux file system and set the state or config directory variable to it.',
);
const keepAliveStep = plainStep(
  `Add \`instanceIdleTimeout=-1\` under \`[general]\` in \`%USERPROFILE%\\.wslconfig\`, then run \`wsl --shutdown\`. The setting needs WSL ${idleTimeoutMinimumVersion} or later.`,
);

const rotateRemoteToken =
  'Run `stendar mcp remote rotate <name>` (with sudo and `--for-user <account>` on a system install)';

const loginRefusedRow = hostRow({
  partKind: 'login',
  cause: 'login_refused',
  needsAction: true,
  step: secretStep(
    'Run `stendar doctor` again. If the login is refused again, send this report to support.',
  ),
});

export const doctorHostRows: readonly DoctorCauseRow[] = [
  hostRow({ partKind: 'node', cause: 'node_supported', needsAction: false, step: null }),
  hostRow({
    partKind: 'node',
    cause: 'node_unsupported',
    needsAction: true,
    step: plainStep('Install a supported Node version, as the install guide says.'),
  }),
  hostRow({ partKind: 'platform', cause: 'platform_reported', needsAction: false, step: null }),
  hostRow({
    partKind: 'trust_record',
    cause: 'trust_record_valid',
    needsAction: false,
    step: null,
  }),
  hostRow({
    partKind: 'trust_record',
    cause: 'trust_record_absent',
    needsAction: false,
    step: null,
  }),
  hostRow({
    partKind: 'trust_record',
    cause: 'trust_record_invalid',
    needsAction: true,
    step: supportStep,
  }),
  hostRow({ partKind: 'layout', cause: 'layout_default', needsAction: false, step: null }),
  hostRow({ partKind: 'layout', cause: 'layout_override', needsAction: false, step: null }),
  hostRow({ partKind: 'layout', cause: 'layout_recorded', needsAction: false, step: null }),
  hostRow({
    partKind: 'layout',
    cause: 'layout_override_invalid',
    needsAction: true,
    step: plainStep(
      'Set the state and config directory variables to absolute paths, or unset them.',
    ),
  }),
  hostRow({
    partKind: 'layout',
    cause: 'profile_record_unreadable',
    needsAction: true,
    step: plainStep(
      "Repair `install-profile.json` in the config directory, or remove it. On the agent's own computer profile, run `stendar setup --profile agent-computer` after you remove it, so Stendar finds the state folder of that profile again. Then run `stendar doctor` again.",
    ),
  }),
  hostRow({
    partKind: 'layout',
    cause: 'windows_mounted_directory',
    needsAction: true,
    step: linuxDirectoryStep,
  }),
  hostRow({
    partKind: 'directory',
    cause: 'directory_open',
    needsAction: true,
    step: {
      ...plainStep(
        'Run `chmod 700` on this directory: `<directory>`. The daemon also closes it to other accounts each time it starts.',
      ),
      placeholders: { '<directory>': 'subjectLabel' },
    },
  }),
  hostRow({
    partKind: 'directory',
    cause: 'service_directory_open',
    needsAction: true,
    step: {
      ...plainStep(
        'Run `sudo stendar daemon stop`, replace any directory that doctor says to replace, then run `sudo stendar daemon start`. When the service starts, it closes this directory to other accounts: `<directory>`.',
      ),
      placeholders: { '<directory>': 'subjectLabel' },
    },
  }),
  hostRow({
    partKind: 'directory',
    cause: 'directory_unsupported',
    needsAction: true,
    step: {
      ...plainStep(
        'Stendar cannot close this to other accounts, because it is not a directory that your account owns: `<directory>`. Run `stendar daemon stop`, put a directory that your account owns in its place, move into it what Stendar keeps there, then run `stendar daemon start`. If another account runs Stendar, run `stendar doctor` as that account instead.',
      ),
      placeholders: { '<directory>': 'subjectLabel' },
    },
  }),
  hostRow({
    partKind: 'directory',
    cause: 'service_directory_unsupported',
    needsAction: true,
    step: {
      ...plainStep(
        'Stendar cannot close this to other accounts, because it is not a directory that the `stendar` account owns: `<directory>`. Run `sudo stendar daemon stop`, put a directory that the `stendar` account owns in its place, move into it what Stendar keeps there, then run `sudo stendar daemon start`.',
      ),
      placeholders: { '<directory>': 'subjectLabel' },
    },
  }),
  hostRow({
    partKind: 'directory',
    cause: 'directory_unverified',
    needsAction: false,
    step: {
      ...plainStep(
        'Doctor could not check this directory: `<directory>`. Run `stendar doctor` as the account that runs Stendar.',
      ),
      placeholders: { '<directory>': 'subjectLabel' },
    },
  }),
  hostRow({
    partKind: 'directory',
    cause: 'service_directory_unverified',
    needsAction: false,
    step: {
      ...plainStep(
        'Doctor could not check this directory: `<directory>`. Run `sudo stendar doctor`. If it still cannot, run `sudo stendar install --system` again, which checks the `stendar` account and the `stendar-clients` group.',
      ),
      placeholders: { '<directory>': 'subjectLabel' },
    },
  }),
  hostRow({
    partKind: 'wsl_distribution',
    cause: 'wsl_distribution_reported',
    needsAction: false,
    step: null,
  }),
  hostRow({ partKind: 'wsl_user', cause: 'wsl_user_reported', needsAction: false, step: null }),
  hostRow({ partKind: 'wsl_keep_alive', cause: 'keep_alive_set', needsAction: false, step: null }),
  hostRow({
    partKind: 'wsl_keep_alive',
    cause: 'keep_alive_not_set',
    needsAction: false,
    step: keepAliveStep,
  }),
  hostRow({
    partKind: 'wsl_keep_alive',
    cause: 'keep_alive_unreadable',
    needsAction: false,
    step: keepAliveStep,
  }),
  hostRow({
    partKind: 'wsl_keep_alive',
    cause: 'keep_alive_unsupported',
    needsAction: false,
    step: plainStep(
      `Run \`wsl --update\` in Windows to get WSL ${idleTimeoutMinimumVersion} or later, then run \`wsl --shutdown\`. Older WSL versions ignore \`instanceIdleTimeout\`.`,
    ),
  }),
  hostRow({
    partKind: 'wsl_keep_alive',
    cause: 'keep_alive_unverified',
    needsAction: false,
    step: plainStep(
      `Run \`wsl --version\` in Windows. If WSL is older than ${idleTimeoutMinimumVersion}, run \`wsl --update\`, then \`wsl --shutdown\`, because older versions ignore \`instanceIdleTimeout\`.`,
    ),
  }),
  hostRow({ partKind: 'profile', cause: 'profile_same_user', needsAction: false, step: null }),
  hostRow({ partKind: 'profile', cause: 'profile_system', needsAction: false, step: null }),
  hostRow({
    partKind: 'profile',
    cause: 'profile_agent_computer',
    needsAction: false,
    step: plainStep(
      'If no AI agent controls this computer, run `stendar setup --profile same-user` to switch profiles.',
    ),
  }),
  hostRow({ partKind: 'service', cause: 'service_active', needsAction: false, step: null }),
  hostRow({
    partKind: 'service',
    cause: 'service_starting',
    needsAction: false,
    step: plainStep('Wait a moment, then run `stendar doctor` again.'),
  }),
  hostRow({
    partKind: 'service',
    cause: 'service_locked',
    needsAction: true,
    step: secretStep('Run `sudo stendar daemon unlock` and type the unlock passphrase.'),
  }),
  hostRow({
    partKind: 'service',
    cause: 'service_inactive',
    needsAction: true,
    step: plainStep('Run `sudo stendar daemon start`.'),
  }),
  hostRow({
    partKind: 'service',
    cause: 'service_failed',
    needsAction: true,
    step: plainStep(
      `Run \`sudo stendar daemon start\`. If it fails again, read the reason with \`sudo tail ${daemonLogPath(SYSTEM_INSTALLATION.stateDirectory)}\`.`,
    ),
  }),
  hostRow({ partKind: 'unlock', cause: 'unattended_tpm2', needsAction: false, step: null }),
  hostRow({ partKind: 'unlock', cause: 'unattended_host_key', needsAction: false, step: null }),
  hostRow({ partKind: 'unlock', cause: 'unlock_passphrase', needsAction: false, step: null }),
  hostRow({
    partKind: 'unlock',
    cause: 'unlock_unknown',
    needsAction: false,
    step: plainStep('Run `sudo stendar doctor` to see the unlock source.'),
  }),
  hostRow({
    partKind: 'service',
    cause: 'service_unknown',
    needsAction: true,
    step: plainStep('Run `systemctl status stendar.service`, then send this report to support.'),
  }),
  hostRow({
    partKind: 'agent_account',
    cause: 'agent_account_root',
    needsAction: true,
    step: plainStep(
      'An agent running as root can read custody and every credential. Take root out of the stendar-clients group, and run the agent as its own account with `sudo stendar mcp setup <client> --for-user <account>`.',
    ),
  }),
  hostRow({
    partKind: 'agent_account',
    cause: 'agent_account_privileged',
    needsAction: true,
    step: plainStep(
      'An agent running as an account in sudo, wheel, adm, docker or lxd can become root and read custody. Run the agent as an account outside those groups, or keep it if you accept that risk.',
    ),
  }),
  hostRow({
    partKind: 'agent_account',
    cause: 'agent_account_reads_service_files',
    needsAction: true,
    step: plainStep(
      'An agent running as this account can read /etc/stendar or /var/lib/stendar. Take the account out of the group that owns them, or run `sudo stendar install --system` again to restore their permissions.',
    ),
  }),
  hostRow({
    partKind: 'agent_account',
    cause: 'agent_accounts_unknown',
    needsAction: false,
    step: plainStep('Run `sudo stendar doctor` to check the agent accounts.'),
  }),
  hostRow({
    partKind: 'remote_token',
    cause: 'remote_token_active',
    needsAction: false,
    step: null,
  }),
  hostRow({
    partKind: 'remote_token',
    cause: 'remote_token_expiring',
    needsAction: true,
    step: plainStep(
      `The token expires within 7 days. ${rotateRemoteToken} before then, and give the new token to the agent's host.`,
    ),
  }),
  hostRow({
    partKind: 'remote_token',
    cause: 'remote_token_expired',
    needsAction: true,
    step: plainStep(
      `The HTTP server refuses this token. ${rotateRemoteToken}, and give the new token to the agent's host.`,
    ),
  }),
  hostRow({
    partKind: 'remote_token',
    cause: 'remote_token_credential_expiring',
    needsAction: true,
    step: plainStep(
      "The credential behind this token expires within 7 days, and a rotated token cannot outlive it. Run `stendar mcp remote add <name>` again, with sudo and `--for-user <account>` on a system install and the flags you first gave it, for a new credential and token, and give the new token to the agent's host.",
    ),
  }),
  hostRow({
    partKind: 'remote_token',
    cause: 'remote_token_credential_inactive',
    needsAction: true,
    step: plainStep(
      'The token has no active credential behind it. Run `stendar mcp remote add <name>` to issue a new one, or `stendar mcp remote revoke <name>` if the agent no longer needs it. On a system install, run either with sudo and `--for-user <account>`.',
    ),
  }),
  hostRow({
    partKind: 'remote_token',
    cause: 'remote_token_unreadable',
    needsAction: true,
    step: plainStep(
      `The HTTP server refuses every request while it cannot read the token. ${rotateRemoteToken} to write it again.`,
    ),
  }),
  hostRow({
    partKind: 'remote_token',
    cause: 'remote_tokens_unknown',
    needsAction: false,
    step: plainStep('Run `sudo stendar doctor` to check the remote tokens of the agent accounts.'),
  }),
  hostRow({ partKind: 'run_state', cause: 'running', needsAction: false, step: null }),
  hostRow({
    partKind: 'run_state',
    cause: 'locked',
    needsAction: true,
    step: secretStep('Run `stendar daemon unlock` and type the unlock passphrase.'),
  }),
  hostRow({
    partKind: 'run_state',
    cause: 'never_started',
    needsAction: true,
    step: secretStep('Run `stendar setup` before enrollment, or `stendar daemon start` after it.'),
  }),
  hostRow({
    partKind: 'run_state',
    cause: 'not_started_since_restart',
    needsAction: true,
    step: startDaemon,
  }),
  hostRow({ partKind: 'run_state', cause: 'stopped', needsAction: false, step: startDaemon }),
  hostRow({
    partKind: 'run_state',
    cause: 'exited_unexpectedly',
    needsAction: true,
    step: startDaemon,
  }),
  hostRow({ partKind: 'run_state', cause: 'failed_to_start', needsAction: true, step: null }),
  hostRow({
    partKind: 'run_state',
    cause: 'not_responding',
    needsAction: true,
    step: secretStep('Run `stendar daemon stop`, then `stendar daemon start`.'),
  }),
  hostRow({
    partKind: 'run_state',
    cause: 'record_unreadable',
    needsAction: true,
    step: supportStep,
  }),
  loginRefusedRow,
  hostRow({
    partKind: 'start_failure',
    cause: 'unlock_passphrase_rejected',
    needsAction: true,
    step: secretStep('Run `stendar daemon start` with the right unlock passphrase.'),
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'custody_file_missing',
    needsAction: true,
    step: supportStep,
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'custody_unavailable',
    needsAction: true,
    step: supportStep,
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'installation_occupied',
    needsAction: true,
    step: plainStep('Another daemon uses this installation. Run `stendar daemon stop`.'),
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'legacy_state_layout',
    needsAction: true,
    step: supportStep,
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'migration_blocked',
    needsAction: true,
    step: secretStep(blockedMigrationStep),
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'lineage_mismatch',
    needsAction: true,
    step: supportStep,
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'release_files_missing',
    needsAction: true,
    step: plainStep('Install the release again.'),
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'directory_refused',
    needsAction: true,
    step: linuxDirectoryStep,
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'socket_in_use',
    needsAction: true,
    step: plainStep('Another process holds the daemon socket. Run `stendar daemon stop`.'),
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'socket_not_private',
    needsAction: true,
    step: plainStep(
      'Remove the daemon socket directory that another user owns or others can open, then run `stendar daemon start`.',
    ),
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'start_in_progress',
    needsAction: false,
    step: plainStep('Wait for the other start, then run `stendar doctor` again.'),
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'readiness_timeout',
    needsAction: true,
    step: secretStep(
      'Run `stendar daemon start` again. If it fails again, send this report to support.',
    ),
  }),
  hostRow({
    partKind: 'start_failure',
    cause: 'untyped',
    needsAction: true,
    step: plainStep(
      'Review the daemon log in the state directory, then send this report to support.',
    ),
  }),
  hostRow({ partKind: 'phone_page', cause: 'phone_page_matches', needsAction: false, step: null }),
  hostRow({
    partKind: 'phone_page',
    cause: 'phone_page_not_recorded',
    needsAction: false,
    step: secretStep(
      'Compare the SHA-256 that `stendar relay check-page` prints with the phone page SHA-256 on the release page.',
    ),
  }),
  hostRow({
    partKind: 'phone_page',
    cause: 'phone_page_changed',
    needsAction: true,
    step: secretStep(
      'Do not approve from the phone. Run `stendar relay check-page` to see both hashes, then run your own relay or wait until the relay serves the expected page.',
    ),
  }),
  hostRow({
    partKind: 'phone_page',
    cause: 'phone_page_unreachable',
    needsAction: true,
    step: secretStep(
      'Run `stendar relay check-page` to see which page file could not be read, then check the relay.',
    ),
  }),
];

const phonePageCause: Readonly<Record<PhonePageCheck['kind'], string>> = {
  match: 'phone_page_matches',
  'no-expected-hash': 'phone_page_not_recorded',
  changed: 'phone_page_changed',
  unreachable: 'phone_page_unreachable',
};

const phonePageObservation = (
  check: PhonePageCheck,
  endpointKind: RelayEndpoint['kind'],
): DoctorPartObservation => ({
  cause: phonePageCause[check.kind],
  state: check.kind,
  subjectLabel: endpointKind,
});

interface HostCheckContext {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostFacts;
  readonly layout: InstallationLayout;
  readonly servicePaths: SystemPaths;
  readonly serviceAccounts: () => Promise<InstallationAccounts>;
  readonly live: boolean;
  readonly nodeEngineRange: string | undefined;
  readonly serviceState: () => Promise<SystemServiceState>;
  readonly runtimeLocked: () => boolean;
  readonly unlockSource: () => UnlockSource | 'unknown';
  readonly unlockKeySealing: () => Promise<'tpm2' | 'host-key'>;
  readonly clientAccounts: () => Promise<ClientAccountsReport>;
}

type HostCheck = (
  context: HostCheckContext,
) => readonly DoctorPartObservation[] | Promise<readonly DoctorPartObservation[]>;

type NodeVersion = readonly [number, number, number];

const versionPattern = /^v?(\d+)\.(\d+)\.(\d+)$/u;

const parsedVersion = (text: string): NodeVersion | undefined => {
  const match = versionPattern.exec(text);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
};

const minimumNodeOf = (range: string | undefined): NodeVersion => {
  const minimum = range?.startsWith('>=') === true ? parsedVersion(range.slice(2)) : undefined;
  if (minimum === undefined) {
    throw new TypeError('the CLI package must declare engines.node as >=MAJOR.MINOR.PATCH');
  }
  return minimum;
};

const atLeast = (version: NodeVersion, minimum: NodeVersion): boolean => {
  for (const [index, part] of version.entries()) {
    const floor = minimum[index] ?? 0;
    if (part !== floor) return part > floor;
  }
  return true;
};

const nodeCheck: HostCheck = (context) => {
  const minimum = minimumNodeOf(context.nodeEngineRange);
  const inUse = context.host.nodeVersion();
  const version = parsedVersion(inUse);
  const supported = version !== undefined && atLeast(version, minimum);
  return [
    {
      cause: supported ? 'node_supported' : 'node_unsupported',
      state: supported ? 'supported' : 'unsupported',
      subjectLabel: inUse,
    },
  ];
};

const trustRecordMissing = (trustRecordPath: string): boolean => {
  try {
    return statSync(trustRecordPath, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
};

const trustRecordCheck: HostCheck = async (context) => {
  if (context.layout.kind !== 'located' || trustRecordMissing(context.layout.trustRecordPath)) {
    return [{ cause: 'trust_record_absent', state: 'absent' }];
  }
  const valid = await Effect.runPromise(
    createInstallationTrustRecordReader(context.layout.trustRecordPath)
      .read()
      .pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      ),
  );
  return valid
    ? [{ cause: 'trust_record_valid', state: 'valid' }]
    : [{ cause: 'trust_record_invalid', state: 'invalid' }];
};

const platformCheck: HostCheck = (context) => [
  {
    cause: 'platform_reported',
    state: isWsl(context.platform, context.host) ? 'wsl' : 'native',
    subjectLabel: context.platform,
  },
];

const reported = (fact: { readonly cause: string; readonly value: string | null }) =>
  fact.value === null
    ? { cause: fact.cause, state: 'unknown' }
    : { cause: fact.cause, state: 'reported', subjectLabel: fact.value };

const homeRelative = (input: {
  readonly directory: string;
  readonly home: string;
}): string | undefined => {
  const steps = [input.home, input.directory].flatMap((entry) => entry.split(path.sep));
  if (steps.includes('..') || path.dirname(input.home) === input.home) return undefined;
  const inside = path.relative(input.home, input.directory);
  return inside === '' || inside.startsWith('..') ? undefined : `~/${inside}`;
};

const profileObservation = (
  layout: Extract<InstallationLayout, { readonly kind: 'located' }>,
): DoctorPartObservation => {
  switch (layout.profile) {
    case 'system':
      return { cause: 'profile_system', state: 'system_service' };
    case 'agent-computer':
      return {
        cause: 'profile_agent_computer',
        state: 'agent_computer',
        subjectLabel: `state in ${homeRelative({ directory: layout.stateDirectory, home: layout.homeDirectory }) ?? 'a directory outside the home directory'}`,
      };
    case 'same-user':
      return { cause: 'profile_same_user', state: 'same_user' };
  }
};

const profileCheck: HostCheck = (context) =>
  context.layout.kind === 'located' ? [profileObservation(context.layout)] : [];

const serviceCauses: Readonly<Record<SystemServiceState, string>> = {
  active: 'service_active',
  activating: 'service_starting',
  deactivating: 'service_starting',
  inactive: 'service_inactive',
  failed: 'service_failed',
  unknown: 'service_unknown',
};

const layoutCheck: HostCheck = (context) => {
  if (context.layout.kind !== 'located') {
    return [
      context.layout.kind === 'invalid-override'
        ? { cause: 'layout_override_invalid', state: 'invalid' }
        : { cause: 'profile_record_unreadable', state: 'invalid' },
    ];
  }
  if (context.layout.profile === 'system') return [];
  const refusal = windowsMountRefusal({
    platform: context.platform,
    layout: context.layout,
    host: context.host,
  });
  if (refusal !== undefined) {
    return [{ cause: 'windows_mounted_directory', state: 'windows_mounted' }];
  }
  if (context.env.STENDAR_LOCAL_RUNTIME_STATE_DIR !== undefined) {
    return [{ cause: 'layout_override', state: 'override' }];
  }
  if (
    context.platform === 'linux' &&
    readInstallationProfileRecord(context.layout.configDirectory).kind === 'recorded'
  ) {
    return [{ cause: 'layout_recorded', state: 'recorded' }];
  }
  return context.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR === undefined
    ? [{ cause: 'layout_default', state: 'default' }]
    : [{ cause: 'layout_override', state: 'override' }];
};

const directoryNames: Readonly<Record<PrivateDirectoryName, string>> = {
  state: 'state directory',
  config: 'config directory',
  'agent-credentials': 'agent credentials directory',
  'audit-exports': 'audit export directory',
  socket: 'socket directory',
};

const unsupportedDirectoryStates: Readonly<
  Record<Exclude<UnsupportedDirectory, 'unsupported-enclosing-directory'>, string>
> = {
  link: 'link',
  'not-a-directory': 'not_a_directory',
  'other-owner': 'other_owner',
};

type DirectoryFinding = 'open' | 'unsupported' | 'unverified';

const directoryCauses: Readonly<Record<DirectoryFinding, string>> = {
  open: 'directory_open',
  unsupported: 'directory_unsupported',
  unverified: 'directory_unverified',
};

const serviceDirectoryCauses: Readonly<Record<DirectoryFinding, string>> = {
  open: 'service_directory_open',
  unsupported: 'service_directory_unsupported',
  unverified: 'service_directory_unverified',
};

const directoryObservations = (
  { inspection }: InspectedDirectory,
  causes: Readonly<Record<DirectoryFinding, string>>,
  subjectLabel: string,
): readonly DoctorPartObservation[] => {
  switch (inspection.kind) {
    case 'missing':
    case 'closed':
      return [];
    case 'open':
    case 'unverified':
      return [{ cause: causes[inspection.kind], state: inspection.kind, subjectLabel }];
    case 'unsupported':
      return inspection.reason === 'unsupported-enclosing-directory'
        ? []
        : [
            {
              cause: causes.unsupported,
              state: unsupportedDirectoryStates[inspection.reason],
              subjectLabel,
            },
          ];
  }
};

const directoryCheck: HostCheck = async ({ layout, servicePaths, serviceAccounts }) => {
  if (layout.kind === 'invalid-override') return [];
  if (layout.kind === 'located' && layout.profile === 'system') {
    const directories = inspectPrivateDirectories(
      { ...servicePaths, profile: layout.profile },
      await serviceAccounts(),
    );
    return directories.flatMap((directory) =>
      directoryObservations(directory, serviceDirectoryCauses, directoryNames[directory.name]),
    );
  }
  const accounts = installationAccounts('same-user', {
    uid: process.getuid?.(),
    gid: process.getegid?.(),
  });
  if (layout.kind === 'unreadable-profile-record') {
    return inspectPrivateDirectories(
      { configDirectory: path.dirname(layout.path) },
      accounts,
    ).flatMap((directory) =>
      directoryObservations(directory, directoryCauses, directoryNames[directory.name]),
    );
  }
  return inspectPrivateDirectories(layout, accounts).flatMap((directory) => {
    const shown = homeRelative({ directory: directory.path, home: layout.homeDirectory });
    const named = directoryNames[directory.name];
    return directoryObservations(
      directory,
      directoryCauses,
      shown === undefined ? named : `${named} (${shown})`,
    );
  });
};

const keepAliveObservation = (config: WslConfigReport): DoctorPartObservation => {
  if (config.kind === 'unreadable') return { cause: 'keep_alive_unreadable', state: 'unreadable' };
  if (config.idleTimeout === 'not-disabled') {
    return { cause: 'keep_alive_not_set', state: 'not_set' };
  }
  switch (config.support.kind) {
    case 'supported':
      return { cause: 'keep_alive_set', state: 'set' };
    case 'unsupported':
      return {
        cause: 'keep_alive_unsupported',
        state: 'unsupported',
        subjectLabel: config.support.version,
      };
    case 'unknown':
      return { cause: 'keep_alive_unverified', state: 'unverified' };
  }
};

const wslChecks: HostCheck = async (context) => {
  const report = await reportHost(context);
  if (report.kind !== 'wsl') return [];
  return [
    reported({ cause: 'wsl_distribution_reported', value: report.distribution }),
    reported({ cause: 'wsl_user_reported', value: report.linuxUser }),
    keepAliveObservation(report.wslConfig),
  ];
};

const runStateCheck: HostCheck = async (context) => {
  if (context.layout.kind === 'located' && context.layout.profile === 'system') {
    const state = await context.serviceState();
    return state === 'active' && context.runtimeLocked()
      ? [{ cause: 'service_locked', state: 'locked' }]
      : [{ cause: serviceCauses[state], state }];
  }
  if (context.layout.kind !== 'located') return [];
  const record: ReadDaemonRunRecord = readDaemonRunRecord(context.layout.stateDirectory);
  const { socketPath } = context.layout;
  const { runState } = reportDaemonRun({
    record,
    live: context.live,
    host: context.host,
    runtimeLocked: () => ownRuntimeLockMarker(runtimeLockMarkerPath(socketPath)),
  });
  const runStatePart = { cause: runState, state: runState };
  return runState === 'failed_to_start' &&
    record.kind === 'present' &&
    record.record.end.kind === 'failed_to_start'
    ? [runStatePart, { cause: record.record.end.reason, state: runState }]
    : [runStatePart];
};

const unlockCheck: HostCheck = async (context) => {
  if (context.layout.kind !== 'located' || context.layout.profile !== 'system') return [];
  const source = context.unlockSource();
  if (source === 'passphrase') return [{ cause: 'unlock_passphrase', state: 'passphrase' }];
  if (source === 'unknown') return [{ cause: 'unlock_unknown', state: 'unknown' }];
  return (await context.unlockKeySealing()) === 'tpm2'
    ? [{ cause: 'unattended_tpm2', state: 'unattended' }]
    : [{ cause: 'unattended_host_key', state: 'unattended' }];
};

const clientAccountObservations = (report: ClientAccountReport): DoctorPartObservation[] => [
  ...(report.root
    ? [{ cause: 'agent_account_root', state: 'root', subjectLabel: report.name }]
    : []),
  ...(report.privilegedGroups.length > 0
    ? [
        {
          cause: 'agent_account_privileged',
          state: 'privileged',
          subjectLabel: `${report.name} (${report.privilegedGroups.join(', ')})`,
        },
      ]
    : []),
  ...(report.readableDirectories.length > 0
    ? [
        {
          cause: 'agent_account_reads_service_files',
          state: 'reads_service_files',
          subjectLabel: `${report.name} (${report.readableDirectories.join(', ')})`,
        },
      ]
    : []),
];

const agentAccountsCheck: HostCheck = async (context) => {
  if (context.layout.kind !== 'located' || context.layout.profile !== 'system') return [];
  const report = await context.clientAccounts();
  if (report.kind === 'unknown') return [{ cause: 'agent_accounts_unknown', state: 'unknown' }];
  return report.accounts.flatMap(clientAccountObservations);
};

const hostChecks: readonly HostCheck[] = [
  profileCheck,
  nodeCheck,
  platformCheck,
  trustRecordCheck,
  layoutCheck,
  directoryCheck,
  wslChecks,
  runStateCheck,
  unlockCheck,
  agentAccountsCheck,
];

const rowsByCause = doctorRowsByCause(doctorHostRows);

const renderHostPart = (observation: DoctorPartObservation): DoctorPart => {
  const row = rowsByCause.get(observation.cause);
  if (row === undefined) throw new TypeError('a doctor host check reported an undeclared cause');
  return renderDoctorPart(row, observation, 'human');
};

export interface DoctorConnection {
  readonly invoke: (operationId: string, input?: unknown) => Promise<unknown>;
}

export type DoctorLogin = (
  key: ProcessSessionKey,
  secretFd: number | undefined,
  automation: boolean,
) => Effect.Effect<DoctorConnection, unknown, Scope.Scope>;

export const doctorLoginTerminalRequired = Symbol('doctor login requires a terminal');

export type DaemonParts =
  | { readonly kind: 'read'; readonly parts: readonly DoctorPart[] }
  | { readonly kind: 'refused' }
  | { readonly kind: 'terminal-required' }
  | { readonly kind: 'unread' };

type RelayAddress =
  | { readonly kind: 'on'; readonly url: string; readonly endpointKind: RelayEndpoint['kind'] }
  | { readonly kind: 'off' }
  | { readonly kind: 'unread' };

interface DaemonRead {
  readonly daemon: DaemonParts;
  readonly credentials: readonly ListedCredential[] | undefined;
  readonly relay: RelayAddress;
}

const unreadRelay: RelayAddress = { kind: 'unread' };

const relayAddressOf = (read: unknown): RelayAddress => {
  const status = RelayStatusViewSchema.safeParse(read);
  if (!status.success) return unreadRelay;
  return status.data.relay.state === 'enabled'
    ? {
        kind: 'on',
        url: status.data.relay.endpoint.url,
        endpointKind: status.data.relay.endpoint.kind,
      }
    : { kind: 'off' };
};

const readRelayAddress = (connection: DoctorConnection) =>
  changeState(
    connection,
    {
      succeeded: (read: unknown) => Effect.succeed(relayAddressOf(read)),
      refused: () => Effect.succeed(unreadRelay),
      outcomeUnknown: () => Effect.succeed(unreadRelay),
    },
    RELAY_STATUS_READ_OPERATION,
    {},
  ).pipe(Effect.orElseSucceed(() => unreadRelay));

const optionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';

const optionalCount = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);

const daemonPart = (value: unknown): DoctorPart | undefined => {
  const source = record(value);
  if (
    source === undefined ||
    typeof source.kind !== 'string' ||
    typeof source.state !== 'string' ||
    typeof source.cause !== 'string' ||
    typeof source.needsAction !== 'boolean' ||
    !optionalString(source.subjectId) ||
    !optionalString(source.subjectLabel) ||
    !optionalCount(source.count) ||
    !optionalCount(source.ageSeconds) ||
    !optionalString(source.step)
  ) {
    return undefined;
  }
  return {
    kind: source.kind,
    ...(source.subjectId === undefined ? {} : { subjectId: source.subjectId }),
    ...(source.subjectLabel === undefined ? {} : { subjectLabel: source.subjectLabel }),
    state: source.state,
    cause: source.cause,
    needsAction: source.needsAction,
    ...(source.count === undefined ? {} : { count: source.count }),
    ...(source.ageSeconds === undefined ? {} : { ageSeconds: source.ageSeconds }),
    ...(source.step === undefined ? {} : { step: source.step }),
  };
};

const humanView = (output: unknown): DaemonParts => {
  const view = record(output);
  if (view?.view !== 'human' || !Array.isArray(view.parts)) return { kind: 'unread' };
  const parts = view.parts.map(daemonPart);
  return parts.every((part) => part !== undefined) ? { kind: 'read', parts } : { kind: 'unread' };
};

const readCredentials = (connection: DoctorConnection) =>
  changeState(
    connection,
    {
      succeeded: (read: unknown) => Effect.succeed(listedCredentials(read)),
      refused: () => Effect.succeed(undefined),
      outcomeUnknown: () => Effect.succeed(undefined),
    },
    IDENTITY_CREDENTIALS_LIST_OPERATION,
    {},
  ).pipe(Effect.orElseSucceed(() => undefined));

export const readDoctorDaemonParts = (connection: DoctorConnection): Effect.Effect<DaemonParts> =>
  changeState(
    connection,
    {
      succeeded: (read: unknown) => Effect.succeed(humanView(read)),
      refused: () => Effect.succeed<DaemonParts>({ kind: 'unread' }),
      outcomeUnknown: () => Effect.succeed<DaemonParts>({ kind: 'unread' }),
    },
    DOCTOR_READ_OPERATION,
    {},
  ).pipe(Effect.orElseSucceed((): DaemonParts => ({ kind: 'unread' })));

const readDaemonParts = (
  login: DoctorLogin,
  secretFd: number | undefined,
  automation: boolean,
  wantsCredentials: boolean,
) =>
  Effect.runPromise(
    withProcessSessionKey((key) =>
      Effect.scoped(
        Effect.matchCauseEffect(login(key, secretFd, automation), {
          onFailure: (cause) => {
            const [failure] = cause.reasons;
            const terminalRequired =
              cause.reasons.length === 1 &&
              failure !== undefined &&
              Cause.isFailReason(failure) &&
              failure.error === doctorLoginTerminalRequired;
            return Effect.succeed<DaemonRead>({
              daemon: { kind: terminalRequired ? 'terminal-required' : 'refused' },
              credentials: undefined,
              relay: unreadRelay,
            });
          },
          onSuccess: (connection) =>
            Effect.gen(function* () {
              const daemon = yield* readDoctorDaemonParts(connection);
              const credentials = wantsCredentials ? yield* readCredentials(connection) : undefined;
              const relay =
                daemon.kind === 'read' ? yield* readRelayAddress(connection) : unreadRelay;
              return { daemon, credentials, relay };
            }),
        }),
      ),
    ),
  );

export const daemonAnswersLiveness = async (runtime: IntegrationRuntime): Promise<boolean> => {
  const endpoint = locateInstallationEndpoint({ platform: runtime.platform, env: runtime.env });
  return endpoint.kind === 'located' && (await answersLiveness(endpoint));
};

export const doctorHostParts = async (
  runtime: IntegrationRuntime,
  live: boolean,
): Promise<DoctorPart[]> => {
  const context: HostCheckContext = {
    platform: runtime.platform,
    env: runtime.env,
    host: hostFactsOf(runtime),
    layout: installationLayoutOf(runtime),
    servicePaths: systemHostOf(runtime).paths,
    serviceAccounts: async () => {
      const accounts = await lookupAccounts(systemHostOf(runtime));
      return installationAccounts('system', {
        uid: accounts?.serviceUid,
        gid: accounts?.clientGid,
      });
    },
    live,
    nodeEngineRange: runtime.nodeEngineRange,
    serviceState: () => systemServiceState(systemHostOf(runtime)),
    runtimeLocked: () => systemRuntimeLockedOn(systemHostOf(runtime).paths),
    unlockSource: () => recordedUnlockSource(systemHostOf(runtime).paths),
    unlockKeySealing: () => unlockKeySealing(systemHostOf(runtime)),
    clientAccounts: () =>
      reportClientAccounts({
        host: systemHostOf(runtime),
        protectedTrees: [
          readProtectedTree(systemHostOf(runtime).paths.configDirectory),
          readProtectedTree(systemHostOf(runtime).paths.stateDirectory),
        ],
      }),
  };
  const parts: DoctorPart[] = [];
  for (const check of hostChecks) {
    for (const observation of await check(context)) parts.push(renderHostPart(observation));
  }
  return parts;
};

const surveyOf = async (runtime: IntegrationRuntime): Promise<RemoteTokenSurvey> => {
  const layout = installationLayoutOf(runtime);
  if (layout.kind !== 'located') return { kind: 'read', entries: [] };
  if (layout.profile !== 'system') {
    return surveyRemoteTokens([{ configDirectory: layout.configDirectory }]);
  }
  const holders = await clientAccountTokenHolders(systemHostOf(runtime));
  return holders === undefined ? { kind: 'unknown' } : surveyRemoteTokens(holders);
};

export const doctorReportParts = (
  hostParts: readonly DoctorPart[],
  daemon: DaemonParts,
): DoctorPart[] => {
  switch (daemon.kind) {
    case 'read':
      return [...hostParts, ...daemon.parts];
    case 'refused':
    case 'terminal-required': {
      const row =
        daemon.kind === 'terminal-required'
          ? { ...loginRefusedRow, step: secretStep('Run `stendar doctor` again.') }
          : loginRefusedRow;
      return [...hostParts, renderDoctorPart(row, { cause: row.cause, state: 'refused' }, 'human')];
    }
    case 'unread':
      return [...hostParts];
  }
};

export const registerDoctorCommand = (
  program: Command,
  runtime: IntegrationRuntime,
  login: DoctorLogin,
): void => {
  program
    .command('doctor')
    .option('--secret-fd <fd>')
    .addOption(automationOption())
    .action(async (options: unknown) => {
      const live = await daemonAnswersLiveness(runtime);
      const hostParts = await doctorHostParts(runtime, live);
      const survey = await surveyOf(runtime);
      const { daemon, credentials, relay }: DaemonRead = live
        ? await readDaemonParts(
            login,
            descriptor(text(record(options)?.secretFd)),
            automationRequested(options),
            survey.kind === 'read' && survey.entries.length > 0,
          )
        : { daemon: { kind: 'unread' }, credentials: undefined, relay: unreadRelay };
      const remoteParts = remoteTokenObservations(survey, credentials, Date.now()).map(
        renderHostPart,
      );
      const page = phonePageSettings(runtime);
      const pageParts =
        relay.kind !== 'on'
          ? []
          : [
              renderHostPart(
                phonePageObservation(
                  await checkPhonePage({
                    relayUrl: relay.url,
                    expected: page.expectedPhonePage,
                    fetchFile: page.fetchPageFile,
                  }),
                  relay.endpointKind,
                ),
              ),
            ];
      writeDoctorReport({
        runtime,
        parts: doctorReportParts([...hostParts, ...remoteParts, ...pageParts], daemon),
        daemonPartsRead: daemon.kind === 'read',
      });
    });
};

const reviewNotice = 'Review this report before you send it to anyone.';

const actionLine = (part: DoctorPart): string =>
  part.step === undefined
    ? `${part.kind} ${part.cause}`
    : `${part.kind} ${part.cause}: ${part.step}`;

export const writeDoctorReport = (input: {
  readonly runtime: {
    readonly stdout: Pick<IntegrationRuntime['stdout'], 'write'>;
    readonly stderr: Pick<IntegrationRuntime['stderr'], 'write'>;
    readonly setExitCode: IntegrationRuntime['setExitCode'];
  };
  readonly parts: readonly DoctorPart[];
  readonly daemonPartsRead: boolean;
}): void => {
  const exitCode =
    input.daemonPartsRead && !input.parts.some((part) => part.needsAction)
      ? integrationExitCodes.success
      : integrationExitCodes.doctorNeedsAction;
  const line = commandResultLine({
    exitCode,
    requestId: generatedRequestId(),
    result: { kind: 'doctor', parts: input.parts },
  });
  input.runtime.stdout.write(line);
  const agentComputer = input.parts.find((part) => part.cause === 'profile_agent_computer');
  const lines = [
    ...(agentComputer === undefined
      ? []
      : [
          `Install profile: agent's own computer, ${agentComputer.subjectLabel ?? 'state directory unknown'}.`,
          ...agentComputerShortStatements,
        ]),
    ...input.parts.filter((part) => part.needsAction).map(actionLine),
    reviewNotice,
  ];
  input.runtime.stderr.write(`${lines.join('\n')}\n`);
  input.runtime.setExitCode(exitCode);
};
