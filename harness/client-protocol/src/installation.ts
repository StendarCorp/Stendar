import { isUtf8 } from 'node:buffer';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { connect, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import {
  parseSetupReleaseRecord,
  setupReleaseRecordMaximumBytes,
  setupReleaseRecordPath,
  setupReleaseRecordText,
  type SetupReleaseRecord,
  installationProfileRecordPath,
  installationProfileRecordMaximumBytes,
  productDatabaseFile,
  installationProfileRecordText,
  parseInstallationProfileRecord,
  resolveInstallationLayout,
  runtimeLockMarkerPath,
  type InstallationBuild,
  type InstallationLayout,
  type InstallationLayoutRefusal,
  type InstallationProfileRecord,
  type RecordedInstallationProfile,
  SYSTEM_INSTALLATION,
  TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS,
} from '@stendar/control/lifecycle';
import { programLayout } from '@stendar/control/resources/packaged';
import {
  InvalidTrustRecord,
  ResourceUnavailable,
  type InstallationTrustRecord,
  type TrustRecordReaderResource,
} from '@stendar/control/resources';
import { recordProcess } from '@stendar/control/resources/process-signal';
import { replaceStateFileSync, requireReplaced } from '@stendar/control/resources/state-file';
import { Effect } from 'effect';
import {
  CLIENT_PROTOCOL_MAJOR,
  createClientProtocolClient,
  createPinnedLocalIpcClientProtocolTransport,
  type ClientProtocolClient,
  type ClientProtocolCredential,
  ClientProtocolTransportNotSent,
  nothingListensAt,
} from './index.js';
import {
  firstInTheWay,
  foundInTheWay,
  lockAnswer,
  socketAnswer,
  type InstallationAnswers,
  type InstallationInTheWay,
} from './daemon-answers.js';
import {
  daemonLockPath,
  DaemonLockLost,
  fileIdentityText,
  lockPlaceOf,
  lookAtDaemonLock,
  lostLock,
  replacedDetail,
  type DaemonLockLook,
  type LockPlace,
} from './daemon-lock.js';
import type { NoDaemon } from './no-daemon.js';
import {
  foundIn,
  lookAt,
  readBounded,
  readTextOf,
  readWhole,
  requireFound,
  type FileIdentity,
  type PathFacts,
} from './path-look.js';

export {
  CredentialFileReasonSchema,
  readAgentCredential,
  readAgentRemoteToken,
  type CredentialFileReason,
  type CredentialRead,
  type RemoteTokenRead,
} from './agent-credential-files.js';

export {
  firstInTheWay,
  foundInTheWay,
  type Answer,
  type InstallationAnswers,
  type InstallationInTheWay,
  type SocketInTheWay,
} from './daemon-answers.js';
export { daemonLockPath, type LockInTheWay, type LostLock } from './daemon-lock.js';
export {
  closedDirectoryOver,
  type ClosedDirectory,
  foundIn,
  lookAt,
  lookAtLink,
  lookForRealPath,
  lookInto,
  lookThrough,
  requireFound,
  type FileIdentity,
  type Looked,
  type PathFacts,
} from './path-look.js';

export { callRecordPath, clearCallRecord, previousCallRecordPath } from './call-record-file.js';

export {
  clearDaemonLog,
  createDaemonLogBound,
  daemonLogByteLimit,
  daemonLogLockRetryMilliseconds,
  daemonLogPath,
  fileErrorCode,
  openDaemonLog,
  openDaemonLogToWrite,
  previousDaemonLogPath,
  readDaemonLogText,
  type DaemonLogText,
} from './daemon-log.js';

export interface InstallationClientOptions {
  readonly credential?: ClientProtocolCredential;
  readonly signal?: AbortSignal;
}

export type InstallationConnection =
  | { readonly kind: 'connected'; readonly client: ClientProtocolClient }
  | InstallationLayoutRefusal;

const invalidRecord = (reason: InvalidTrustRecord['reason']): InvalidTrustRecord =>
  new InvalidTrustRecord({ reason });

const parseRecord = (contents: string): InstallationTrustRecord => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw invalidRecord('malformed-record');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('certificatePem' in parsed) ||
    typeof parsed.certificatePem !== 'string' ||
    !('publicKeyFingerprint' in parsed) ||
    typeof parsed.publicKeyFingerprint !== 'string'
  ) {
    throw invalidRecord('malformed-record');
  }
  if (
    !('generation' in parsed) ||
    typeof parsed.generation !== 'number' ||
    !Number.isSafeInteger(parsed.generation) ||
    parsed.generation < 1
  ) {
    throw invalidRecord('missing-generation');
  }
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(parsed.certificatePem);
  } catch {
    throw invalidRecord('malformed-certificate');
  }
  const fingerprint = createHash('sha256')
    .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  if (parsed.publicKeyFingerprint.toLowerCase() !== fingerprint) {
    throw invalidRecord('fingerprint-mismatch');
  }
  return {
    certificatePem: parsed.certificatePem,
    generation: parsed.generation,
    publicKeyFingerprint: fingerprint,
  };
};

export const createInstallationTrustRecordReader = (
  trustRecordPath: string,
): TrustRecordReaderResource => ({
  read: () =>
    Effect.flatMap(
      Effect.tryPromise({
        try: () => readTextOf(trustRecordPath),
        catch: (cause) =>
          new ResourceUnavailable({
            resource: 'trust-record',
            cause,
          }),
      }),
      (contents) =>
        Effect.try({
          try: () => parseRecord(contents),
          catch: (cause) =>
            cause instanceof InvalidTrustRecord ? cause : invalidRecord('malformed-record'),
        }),
    ),
});

export class SystemEndpointUntrusted extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path} is not owned by the ${SYSTEM_INSTALLATION.serviceAccount} account`);
    this.path = path;
    this.name = 'SystemEndpointUntrusted';
  }
}

export const requireSystemEndpointOwner = (input: {
  readonly socketPath: string;
  readonly trustRecordPath?: string | undefined;
  readonly serviceDirectory?: string;
  readonly superuser?: number | undefined;
}): void => {
  const factsAt = (path: string): PathFacts => requireFound(lookAt(path));
  const serviceUid = factsAt(input.serviceDirectory ?? SYSTEM_INSTALLATION.stateDirectory).uid;
  const owned = (path: string, entry: PathFacts['entry']): boolean => {
    const facts = factsAt(path);
    return facts.entry === entry && facts.uid === serviceUid && (facts.mode & 0o002) === 0;
  };
  if (serviceUid === (input.superuser ?? 0)) throw new SystemEndpointUntrusted(input.socketPath);
  for (const [entry, kind] of [
    [dirname(input.socketPath), 'directory'],
    [input.socketPath, 'socket'],
    [input.trustRecordPath, 'file'],
  ] as const) {
    if (entry !== undefined && !owned(entry, kind)) throw new SystemEndpointUntrusted(entry);
  }
};

const systemEndpointReader = (endpoint: {
  readonly socketPath: string;
  readonly trustRecordPath: string;
}): TrustRecordReaderResource => {
  const reader = createInstallationTrustRecordReader(endpoint.trustRecordPath);
  return {
    read: () =>
      Effect.flatMap(
        Effect.try({
          try: () => {
            requireSystemEndpointOwner(endpoint);
          },
          catch: (cause) => new ResourceUnavailable({ resource: 'trust-record', cause }),
        }),
        () => reader.read(),
      ),
  };
};

export const createInstallationClient = ({
  trustRecordPath,
  ...transport
}: InstallationClientOptions & {
  readonly socketPath: string;
  readonly trustRecordPath: string;
}): ClientProtocolClient =>
  createClientProtocolClient({
    protocolMajor: CLIENT_PROTOCOL_MAJOR,
    transport: createPinnedLocalIpcClientProtocolTransport({
      ...transport,
      trustRecordReader:
        transport.socketPath === SYSTEM_INSTALLATION.socketPath
          ? systemEndpointReader({ socketPath: transport.socketPath, trustRecordPath })
          : createInstallationTrustRecordReader(trustRecordPath),
    }),
  });

export type ListenerObservation =
  | { readonly kind: 'answers' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown'; readonly detail: string };

const observeListenerAt = (socketPath: string, signal: AbortSignal): Promise<ListenerObservation> =>
  new Promise((resolve) => {
    const socket = connect({ path: socketPath, signal });
    socket.once('connect', () => {
      socket.destroy();
      resolve({ kind: 'answers' });
    });
    socket.once('error', (cause) => {
      resolve(
        nothingListensAt(
          socketPath,
          new ClientProtocolTransportNotSent({ reason: 'connect', cause }),
        )
          ? { kind: 'absent' }
          : { kind: 'unknown', detail: cause.message },
      );
    });
  });

export interface SystemEndpointOwner {
  readonly serviceDirectory: string;
  readonly superuser?: number | undefined;
}

export const observeDaemonListener = async (
  endpoint: {
    readonly socketPath: string;
    readonly trustRecordPath?: string | undefined;
    readonly system?: SystemEndpointOwner | undefined;
  },
  signal: AbortSignal,
): Promise<ListenerObservation> => {
  const system =
    endpoint.system ??
    (endpoint.socketPath === SYSTEM_INSTALLATION.socketPath
      ? { serviceDirectory: SYSTEM_INSTALLATION.stateDirectory }
      : undefined);
  if (system !== undefined) {
    const socket = lookAt(endpoint.socketPath);
    if (socket.kind === 'absent') return { kind: 'absent' };
    if (socket.kind === 'unreadable') return { kind: 'unknown', detail: socket.cause.message };
    try {
      requireSystemEndpointOwner({ ...endpoint, ...system });
    } catch (cause) {
      return {
        kind: 'unknown',
        detail: cause instanceof Error ? cause.message : 'the endpoint owner is unknown',
      };
    }
  }
  return observeListenerAt(endpoint.socketPath, signal);
};

export const daemonRunRecordFileName = 'daemon-process.json';
export const daemonRunRecordByteLimit = 4096;

export type HostBootIdentity =
  | { readonly kind: 'known'; readonly id: string }
  | { readonly kind: 'unknown' };

export const daemonStartupFailureReasons = [
  'unlock_passphrase_rejected',
  'custody_file_missing',
  'custody_unavailable',
  'installation_occupied',
  'legacy_state_layout',
  'migration_blocked',
  'lineage_mismatch',
  'database_files_refused',
  'socket_in_use',
  'socket_not_private',
] as const;

export type DaemonStartupFailureReason = (typeof daemonStartupFailureReasons)[number];

export const launcherStartFailureReasons = [
  'release_files_missing',
  'directory_refused',
  'socket_in_use',
  'start_in_progress',
  'readiness_timeout',
  'untyped',
] as const;

export type LauncherStartFailureReason = (typeof launcherStartFailureReasons)[number];

export type StartFailureReason = DaemonStartupFailureReason | LauncherStartFailureReason;

export const startFailureReasons: readonly StartFailureReason[] = [
  ...new Set<StartFailureReason>([...daemonStartupFailureReasons, ...launcherStartFailureReasons]),
];

const unrecordedStartFailureReasons = ['directory_refused', 'start_in_progress'] as const;

export type RecordedStartFailureReason = Exclude<
  StartFailureReason,
  (typeof unrecordedStartFailureReasons)[number]
>;

export const isRecordedStartFailureReason = (value: unknown): value is RecordedStartFailureReason =>
  startFailureReasons.some((reason) => reason === value) &&
  !unrecordedStartFailureReasons.some((reason) => reason === value);

export interface FailedToStart {
  readonly kind: 'failed_to_start';
  readonly reason: RecordedStartFailureReason;
}

export type DaemonRunEnd =
  | { readonly kind: 'started' }
  | { readonly kind: 'stopped' }
  | FailedToStart;

interface DaemonProcessRun {
  readonly boot: HostBootIdentity;
  readonly pid: number;
  readonly startTimeTicks: string;
  readonly startedAt: string;
  readonly end: DaemonRunEnd;
}

export interface OwnDaemonRunRecord extends DaemonProcessRun {
  readonly version: 'daemon-process.v2';
  readonly place: LockPlace;
}

export type LaunchedDaemonRunRecord =
  | (DaemonProcessRun & { readonly version: 'daemon-process.v1' })
  | OwnDaemonRunRecord;

export interface UnlaunchedDaemonRunRecord {
  readonly version: 'daemon-process.v1';
  readonly boot: HostBootIdentity;
  readonly startedAt: string;
  readonly end: FailedToStart;
}

export type DaemonRunRecord = LaunchedDaemonRunRecord | UnlaunchedDaemonRunRecord;

export type ReadDaemonRunRecord =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly record: DaemonRunRecord }
  | { readonly kind: 'unreadable' };

export { runtimeLockMarkerPath };

export const daemonRunStates = [
  'running',
  'locked',
  'never_started',
  'not_started_since_restart',
  'stopped',
  'exited_unexpectedly',
  'failed_to_start',
  'not_responding',
  'record_unreadable',
  'unknown',
] as const;

export type DaemonRunState = (typeof daemonRunStates)[number];

export interface DaemonRunHost {
  readonly bootIdentity: () => HostBootIdentity;
  readonly processStartTime: (pid: number) => string | undefined;
}

export type NoProcessRunState = Extract<
  DaemonRunState,
  | 'never_started'
  | 'stopped'
  | 'failed_to_start'
  | 'exited_unexpectedly'
  | 'not_started_since_restart'
  | 'record_unreadable'
>;

type DaemonRunFinding =
  | { readonly kind: 'runs'; readonly runState: 'running' | 'locked' }
  | {
      readonly kind: 'runs';
      readonly runState: 'not_responding';
      readonly livenessDetail?: string;
    }
  | { readonly kind: 'does-not-run'; readonly runState: NoProcessRunState }
  | {
      readonly kind: 'unknown';
      readonly detail: string;
      readonly inTheWay?: InstallationInTheWay;
    };

export type DaemonRunReport = DaemonRunFinding & {
  readonly bootIdentity: HostBootIdentity['kind'];
};

export type DaemonEndpointObservation =
  | { readonly kind: 'responding' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown'; readonly detail: string; readonly listens?: true };

export const daemonRunRecordPath = (stateDirectory: string): string =>
  join(stateDirectory, daemonRunRecordFileName);

const bootIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const fileIdentityPattern = /^[0-9]{1,20}:[0-9]{1,20}$/u;
const startTimeTicksPattern = /^[0-9]{1,20}$/u;
const startedAtPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;

export const hasExactly = (
  value: unknown,
  keys: readonly string[],
): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const parseBoot = (value: unknown): HostBootIdentity | undefined => {
  if (hasExactly(value, ['kind']))
    return value.kind === 'unknown' ? { kind: 'unknown' } : undefined;
  if (!hasExactly(value, ['kind', 'id']) || value.kind !== 'known') return undefined;
  return typeof value.id === 'string' && bootIdPattern.test(value.id)
    ? { kind: 'known', id: value.id }
    : undefined;
};

const parseFailedToStart = (value: unknown): FailedToStart | undefined =>
  hasExactly(value, ['kind', 'reason']) &&
  value.kind === 'failed_to_start' &&
  isRecordedStartFailureReason(value.reason)
    ? { kind: 'failed_to_start', reason: value.reason }
    : undefined;

const parseEnd = (value: unknown): DaemonRunEnd | undefined => {
  if (hasExactly(value, ['kind'])) {
    if (value.kind === 'started') return { kind: 'started' };
    if (value.kind === 'stopped') return { kind: 'stopped' };
    return undefined;
  }
  return parseFailedToStart(value);
};

const isRecordedStartTime = (value: unknown): value is string =>
  typeof value === 'string' && startedAtPattern.test(value) && !Number.isNaN(Date.parse(value));

const launchedRunKeys = ['version', 'boot', 'pid', 'startTimeTicks', 'startedAt', 'end'];
const ownRunKeys = [...launchedRunKeys, 'place'];
const unlaunchedRunKeys = ['version', 'boot', 'startedAt', 'end'];

const parseUnlaunchedRun = (
  parsed: Readonly<Record<string, unknown>>,
): UnlaunchedDaemonRunRecord | undefined => {
  const boot = parseBoot(parsed.boot);
  const end = parseFailedToStart(parsed.end);
  if (boot === undefined || end === undefined || !isRecordedStartTime(parsed.startedAt)) {
    return undefined;
  }
  return {
    version: 'daemon-process.v1',
    boot,
    startedAt: parsed.startedAt,
    end,
  };
};

const parseProcessRun = (
  parsed: Readonly<Record<string, unknown>>,
): DaemonProcessRun | undefined => {
  if (
    typeof parsed.pid !== 'number' ||
    !Number.isSafeInteger(parsed.pid) ||
    parsed.pid < 1 ||
    typeof parsed.startTimeTicks !== 'string' ||
    !startTimeTicksPattern.test(parsed.startTimeTicks) ||
    !isRecordedStartTime(parsed.startedAt)
  ) {
    return undefined;
  }
  const boot = parseBoot(parsed.boot);
  const end = parseEnd(parsed.end);
  if (boot === undefined || end === undefined) return undefined;
  return {
    boot,
    pid: parsed.pid,
    startTimeTicks: parsed.startTimeTicks,
    startedAt: parsed.startedAt,
    end,
  };
};

const isFileIdentity = (value: unknown): value is string =>
  typeof value === 'string' && fileIdentityPattern.test(value);

const parsePlace = (value: unknown): LockPlace | undefined =>
  hasExactly(value, ['directory', 'lockFile']) &&
  isFileIdentity(value.directory) &&
  isFileIdentity(value.lockFile)
    ? { directory: value.directory, lockFile: value.lockFile }
    : undefined;

const daemonRunRecordOf = (parsed: unknown): DaemonRunRecord | undefined => {
  if (hasExactly(parsed, launchedRunKeys) && parsed.version === 'daemon-process.v1') {
    const run = parseProcessRun(parsed);
    return run === undefined ? undefined : { version: 'daemon-process.v1', ...run };
  }
  if (hasExactly(parsed, ownRunKeys) && parsed.version === 'daemon-process.v2') {
    const place = parsePlace(parsed.place);
    const run = parseProcessRun(parsed);
    return run === undefined || place === undefined
      ? undefined
      : { version: 'daemon-process.v2', ...run, place };
  }
  if (hasExactly(parsed, unlaunchedRunKeys) && parsed.version === 'daemon-process.v1') {
    return parseUnlaunchedRun(parsed);
  }
  return undefined;
};

const parseDaemonRunRecord = (text: string): ReadDaemonRunRecord => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unreadable' };
  }
  const record = daemonRunRecordOf(parsed);
  return record === undefined ? { kind: 'unreadable' } : { kind: 'present', record };
};

const writableByOthers = 0o022;

const ownedByThisAccount = (facts: PathFacts): boolean =>
  (typeof process.getuid !== 'function' || facts.uid === process.getuid()) &&
  (facts.mode & writableByOthers) === 0;

export const readDaemonRunRecord = (stateDirectory: string): ReadDaemonRunRecord => {
  const contents = readBounded(
    daemonRunRecordPath(stateDirectory),
    daemonRunRecordByteLimit,
    ownedByThisAccount,
  );
  if (contents.kind !== 'read') return contents;
  return parseDaemonRunRecord(contents.bytes.toString('utf8'));
};

const writeOwnerOnlyRecord = (directory: string, target: string, record: unknown): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  requireReplaced(
    replaceStateFileSync({ path: target, contents: `${JSON.stringify(record)}\n`, mode: 0o600 }),
  );
};

export const readInstallationProfileRecord = (
  configDirectory: string,
): InstallationProfileRecord => {
  const path = installationProfileRecordPath(configDirectory);
  const contents = readBounded(path, installationProfileRecordMaximumBytes);
  if (contents.kind === 'absent') return contents;
  if (contents.kind !== 'read') return { kind: 'unreadable', path };
  const record = parseInstallationProfileRecord(contents.bytes.toString('utf8'));
  return record.kind === 'recorded' ? record : { kind: 'unreadable', path };
};

export const writeInstallationProfileRecord = (
  configDirectory: string,
  record: {
    readonly profile: RecordedInstallationProfile;
    readonly stateDirectory: string;
  },
): void => {
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  requireReplaced(
    replaceStateFileSync({
      path: installationProfileRecordPath(configDirectory),
      contents: installationProfileRecordText(record),
      mode: 0o600,
    }),
  );
};

export const readSetupReleaseRecord = (configDirectory: string): SetupReleaseRecord => {
  const path = setupReleaseRecordPath(configDirectory);
  const contents = readBounded(path, setupReleaseRecordMaximumBytes);
  if (contents.kind === 'absent') return contents;
  if (contents.kind !== 'read') return { kind: 'unreadable', path };
  const record = parseSetupReleaseRecord(contents.bytes.toString('utf8'));
  return record.kind === 'recorded' ? record : { kind: 'unreadable', path };
};

export const writeSetupReleaseRecord = (held: NoDaemon, release: string): void => {
  const { configDirectory, stateDirectory } = held;
  const contents = setupReleaseRecordText({ release, stateDirectory });
  if (Buffer.byteLength(contents, 'utf8') > setupReleaseRecordMaximumBytes) {
    throw new Error(
      `the record would exceed ${String(setupReleaseRecordMaximumBytes)} bytes, so a later read could not use it`,
    );
  }
  held.change({ kind: 'setup-release' }, () => {
    mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
    requireReplaced(
      replaceStateFileSync({
        path: setupReleaseRecordPath(configDirectory),
        contents,
        mode: 0o600,
      }),
    );
  });
};

export const removeInstallationProfileRecord = (configDirectory: string): void => {
  rmSync(installationProfileRecordPath(configDirectory), { force: true });
};

const writeDaemonRunRecord = (stateDirectory: string, record: DaemonRunRecord): void => {
  writeOwnerOnlyRecord(stateDirectory, daemonRunRecordPath(stateDirectory), record);
};

export const daemonStartupFailureByteLimit = 256;

const daemonStartupFailureVersion = 'daemon-startup-failure.v1';

export const daemonStartupFailureFrame = (reason: DaemonStartupFailureReason): Buffer =>
  Buffer.from(`${JSON.stringify({ version: daemonStartupFailureVersion, reason })}\n`, 'utf8');

const isDaemonStartupFailureReason = (value: unknown): value is DaemonStartupFailureReason =>
  daemonStartupFailureReasons.some((reason) => reason === value);

const daemonStartedVersion = 'daemon-started.v1';

const startedDaemonStates = ['ready', 'locked'] as const;

export type StartedDaemonState = (typeof startedDaemonStates)[number];

export const daemonStartedFrame = (state: StartedDaemonState): Buffer =>
  Buffer.from(`${JSON.stringify({ version: daemonStartedVersion, state })}\n`, 'utf8');

export type DaemonStartupFailureRead =
  | { readonly kind: 'started'; readonly state: StartedDaemonState }
  | { readonly kind: 'reason'; readonly reason: DaemonStartupFailureReason }
  | { readonly kind: 'malformed' };

const malformedStartupFailure: DaemonStartupFailureRead = { kind: 'malformed' };

export const parseDaemonStartupFailure = (bytes: Uint8Array): DaemonStartupFailureRead => {
  const frame = Buffer.from(bytes);
  if (frame.byteLength === 0 || frame.byteLength > daemonStartupFailureByteLimit) {
    return malformedStartupFailure;
  }
  if (frame.indexOf(0x0a) !== frame.byteLength - 1 || !isUtf8(frame)) {
    return malformedStartupFailure;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.toString('utf8', 0, frame.byteLength - 1));
  } catch {
    return malformedStartupFailure;
  }
  if (hasExactly(parsed, ['version', 'state']) && parsed.version === daemonStartedVersion) {
    const state = startedDaemonStates.find((known) => known === parsed.state);
    return state === undefined ? malformedStartupFailure : { kind: 'started', state };
  }
  if (!hasExactly(parsed, ['version', 'reason'])) return malformedStartupFailure;
  if (parsed.version !== daemonStartupFailureVersion) return malformedStartupFailure;
  return isDaemonStartupFailureReason(parsed.reason)
    ? { kind: 'reason', reason: parsed.reason }
    : malformedStartupFailure;
};

export const custodyRecordFileName = 'custody.json';

export type ReadCustodyRecord =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly mode: string }
  | { readonly kind: 'unreadable' };

export const custodyRecordPath = (configDirectory: string): string =>
  join(configDirectory, custodyRecordFileName);

const custodyModePattern = /^[a-z][a-z0-9-]{0,63}$/u;

export const readCustodyRecord = (configDirectory: string): ReadCustodyRecord => {
  const contents = readBounded(custodyRecordPath(configDirectory), daemonRunRecordByteLimit);
  if (contents.kind !== 'read') return contents;
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.bytes.toString('utf8'));
  } catch {
    return { kind: 'unreadable' };
  }
  if (
    !hasExactly(parsed, ['version', 'mode']) ||
    parsed.version !== 'custody.v1' ||
    typeof parsed.mode !== 'string' ||
    !custodyModePattern.test(parsed.mode)
  ) {
    return { kind: 'unreadable' };
  }
  return { kind: 'present', mode: parsed.mode };
};

export const recordEncryptedFileCustody = (held: NoDaemon): void => {
  const { configDirectory } = held;
  held.change({ kind: 'custody' }, () => {
    writeOwnerOnlyRecord(configDirectory, custodyRecordPath(configDirectory), {
      version: 'custody.v1',
      mode: 'encrypted-file',
    });
  });
};

const bootChanged = (recorded: HostBootIdentity, current: HostBootIdentity): boolean =>
  recorded.kind === 'known' && current.kind === 'known' && recorded.id !== current.id;

const currentBootOf = (host: DaemonRunHost): HostBootIdentity => {
  try {
    return host.bootIdentity();
  } catch {
    return { kind: 'unknown' };
  }
};

const startTimeOf = (host: DaemonRunHost, pid: number): string | undefined => {
  try {
    return host.processStartTime(pid);
  } catch {
    return undefined;
  }
};

export const confirmedDaemonProcess = (input: {
  readonly place: LockPlace | undefined;
  readonly stored: ReadDaemonRunRecord;
  readonly host: DaemonRunHost;
}): OwnDaemonRunRecord | undefined => {
  const { place, stored, host } = input;
  if (stored.kind !== 'present' || stored.record.version !== 'daemon-process.v2') return undefined;
  const { record } = stored;
  return record.place.directory === place?.directory &&
    record.place.lockFile === place.lockFile &&
    !bootChanged(record.boot, currentBootOf(host)) &&
    startTimeOf(host, record.pid) === record.startTimeTicks
    ? record
    : undefined;
};

const endedRunStates: Readonly<Record<DaemonRunEnd['kind'], NoProcessRunState>> = {
  started: 'exited_unexpectedly',
  stopped: 'stopped',
  failed_to_start: 'failed_to_start',
};

export const endedRunState = (
  stored: ReadDaemonRunRecord,
  host: DaemonRunHost,
): NoProcessRunState => {
  switch (stored.kind) {
    case 'absent':
      return 'never_started';
    case 'unreadable':
      return 'record_unreadable';
    case 'present': {
      const { boot, end } = stored.record;
      return end.kind !== 'stopped' && bootChanged(boot, currentBootOf(host))
        ? 'not_started_since_restart'
        : endedRunStates[end.kind];
    }
  }
};

const daemonRunFinding = (input: {
  readonly place: LockPlace | undefined;
  readonly record: ReadDaemonRunRecord;
  readonly lock: DaemonLockLook;
  readonly socketPath: string;
  readonly endpoint: DaemonEndpointObservation;
  readonly host: DaemonRunHost;
  readonly runtimeLock: () => RuntimeLockLook;
}): DaemonRunFinding => {
  const { place, record, endpoint, host } = input;
  if (endpoint.kind === 'responding') return { kind: 'runs', runState: 'running' };
  if (
    input.lock.kind === 'lock-held' &&
    confirmedDaemonProcess({ place, stored: record, host }) !== undefined
  ) {
    const runtimeLock = input.runtimeLock();
    if (runtimeLock.kind === 'locked') return { kind: 'runs', runState: 'locked' };
    if (runtimeLock.kind === 'unreadable') {
      return {
        kind: 'runs',
        runState: 'not_responding',
        livenessDetail: unknownRuntimeLock(runtimeLock),
      };
    }
    return endpoint.kind === 'unknown'
      ? { kind: 'runs', runState: 'not_responding', livenessDetail: endpoint.detail }
      : { kind: 'runs', runState: 'not_responding' };
  }
  const answers = {
    lock: lockAnswer(input.lock),
    socket: socketAnswer(input.socketPath, endpoint),
  };
  const inTheWay = firstInTheWay<InstallationInTheWay>(answers satisfies InstallationAnswers);
  return inTheWay === undefined
    ? { kind: 'does-not-run', runState: endedRunState(record, host) }
    : { kind: 'unknown', detail: foundInTheWay(inTheWay), inTheWay };
};

export const reportDaemonRun = (
  input: Parameters<typeof daemonRunFinding>[0],
): DaemonRunReport => ({
  ...daemonRunFinding(input),
  bootIdentity:
    currentBootOf(input.host).kind === 'known' &&
    (input.record.kind !== 'present' || input.record.record.boot.kind === 'known')
      ? 'known'
      : 'unknown',
});

const lookAgainMilliseconds = 50;
const looksAtUnnamedHolder = 10;

export const lookAtDaemon = async (input: {
  readonly stateDirectory: string;
  readonly socketPath: string;
  readonly endpoint: DaemonEndpointObservation;
  readonly host: DaemonRunHost;
}): Promise<{ readonly record: ReadDaemonRunRecord; readonly report: DaemonRunReport }> => {
  const { stateDirectory, ...seen } = input;
  const runtimeLock = () => lookAtOwnRuntimeLock(runtimeLockMarkerPath(seen.socketPath));
  for (let look = 1; ; look += 1) {
    const lock = lookAtDaemonLock(stateDirectory);
    const record = readDaemonRunRecord(stateDirectory);
    const report = reportDaemonRun({
      ...seen,
      record,
      lock,
      place: lockPlaceOf(stateDirectory),
      runtimeLock,
    });
    const unnamed = report.kind === 'unknown' && lock.kind === 'lock-held';
    if (!unnamed || look === looksAtUnnamedHolder) return { record, report };
    await delay(lookAgainMilliseconds);
  }
};

export const publicRunState = (
  finding: DaemonRunFinding,
): { readonly runState: DaemonRunState; readonly runStateDetail?: string } => {
  switch (finding.kind) {
    case 'runs':
      return finding.runState === 'not_responding' && finding.livenessDetail !== undefined
        ? { runState: finding.runState, runStateDetail: finding.livenessDetail }
        : { runState: finding.runState };
    case 'does-not-run':
      return { runState: finding.runState };
    case 'unknown':
      return { runState: 'unknown', runStateDetail: finding.detail };
  }
};

export const readHostBootIdentity = (): HostBootIdentity => {
  const contents = readWhole('/proc/sys/kernel/random/boot_id');
  if (contents.kind !== 'read') return { kind: 'unknown' };
  const id = contents.bytes.toString('utf8').trim();
  return bootIdPattern.test(id) ? { kind: 'known', id } : { kind: 'unknown' };
};

export interface OwnDaemonLock {
  readonly stateDirectory: string;
  readonly isHeld: () => boolean;
  readonly directory: FileIdentity;
  readonly file: () => FileIdentity;
}

export const recordOwnDaemonRun = (
  { stateDirectory, isHeld, directory, file }: OwnDaemonLock,
  startedAt: Date,
): void => {
  if (!isHeld()) throw new DaemonLockLost(lostLock(daemonLockPath(stateDirectory), replacedDetail));
  const startTimeTicks = readProcessStartTime(process.pid);
  if (startTimeTicks === undefined) throw new Error('the start time of this process is unknown');
  writeDaemonRunRecord(stateDirectory, {
    version: 'daemon-process.v2',
    boot: readHostBootIdentity(),
    pid: process.pid,
    startTimeTicks,
    startedAt: startedAt.toISOString(),
    end: { kind: 'started' },
    place: { directory: fileIdentityText(directory), lockFile: fileIdentityText(file()) },
  });
};

export const recordStoppedDaemon = (held: NoDaemon, pid: number): void => {
  const { stateDirectory } = held;
  held.requireHeld();
  const kept = readDaemonRunRecord(stateDirectory);
  if (kept.kind === 'unreadable') throw new Error('the daemon run record cannot be read');
  if (kept.kind === 'absent' || !('pid' in kept.record)) return;
  const { record } = kept;
  if (record.pid !== pid || record.end.kind !== 'started') return;
  held.change({ kind: 'run-history' }, () => {
    writeDaemonRunRecord(stateDirectory, { ...record, end: { kind: 'stopped' } });
  });
};

export const recordFailedDaemonStart = (
  held: NoDaemon,
  failure: { readonly host: DaemonRunHost; readonly reason: RecordedStartFailureReason },
): void => {
  held.change({ kind: 'run-history' }, () => {
    writeDaemonRunRecord(held.stateDirectory, {
      version: 'daemon-process.v1',
      boot: failure.host.bootIdentity(),
      startedAt: new Date().toISOString(),
      end: { kind: 'failed_to_start', reason: failure.reason },
    });
  });
};

export const readProcessStartTime = (pid: number): string | undefined =>
  recordProcess(pid)?.startTime;

export const isWsl = (input: {
  readonly platform: NodeJS.Platform;
  readonly kernelRelease: string;
}): boolean => input.platform === 'linux' && /microsoft/iu.test(input.kernelRelease);

export const installationHoldsState = (stateDirectory: string): boolean =>
  foundIn(lookAt(join(stateDirectory, productDatabaseFile))) !== undefined;

export const runningBuild: InstallationBuild = programLayout.kind;

export const resolveRunningInstallationLayout = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly build?: InstallationBuild | undefined;
  readonly systemInstallation?: (() => boolean) | undefined;
  readonly profileRecord?: ((configDirectory: string) => InstallationProfileRecord) | undefined;
}): InstallationLayout =>
  resolveInstallationLayout({
    build: input.build ?? runningBuild,
    platform: input.platform,
    env: input.env,
    systemInstallation: input.systemInstallation ?? systemInstallationPresent,
    profileRecord: input.profileRecord ?? readInstallationProfileRecord,
  });

export const systemInstallationPresent = (): boolean =>
  lookAt(SYSTEM_INSTALLATION.unitPath).kind !== 'absent';

const groupOrOtherWritable = 0o022;
const otherWritable = 0o002;

export type RuntimeLockLook =
  | { readonly kind: 'locked' }
  | { readonly kind: 'not-locked' }
  | { readonly kind: 'unreadable'; readonly path: string; readonly cause: Error };

export const unknownRuntimeLock = ({
  cause,
}: Extract<RuntimeLockLook, { readonly kind: 'unreadable' }>): string =>
  `Stendar cannot tell whether it runs locked (${cause.message})`;

const lookAtMarker = (path: string, counts: (marker: PathFacts) => boolean): RuntimeLockLook => {
  const marker = lookAt(path);
  if (marker.kind === 'unreadable') return { ...marker, path };
  return marker.kind === 'present' && marker.found.entry === 'file' && counts(marker.found)
    ? { kind: 'locked' }
    : { kind: 'not-locked' };
};

export const lookAtOwnRuntimeLock = (markerPath: string): RuntimeLockLook =>
  lookAtMarker(
    markerPath,
    ({ uid, mode }) => uid === process.getuid?.() && (mode & groupOrOtherWritable) === 0,
  );

export const lookAtSystemRuntimeLock = (
  input: {
    readonly markerPath?: string;
    readonly serviceDirectory?: string;
    readonly superuser?: number;
  } = {},
): RuntimeLockLook => {
  const path = input.serviceDirectory ?? SYSTEM_INSTALLATION.stateDirectory;
  const directory = lookAt(path);
  if (directory.kind === 'unreadable') return { ...directory, path };
  if (directory.kind === 'absent') return { kind: 'not-locked' };
  if (directory.found.entry !== 'directory') {
    return { kind: 'unreadable', path, cause: new Error(`${path} is not a directory`) };
  }
  const serviceUid = directory.found.uid;
  return lookAtMarker(
    input.markerPath ?? SYSTEM_INSTALLATION.lockMarkerPath,
    ({ uid, mode }) =>
      serviceUid !== (input.superuser ?? 0) && uid === serviceUid && (mode & otherWritable) === 0,
  );
};

export const connectInstallation = ({
  platform,
  env,
  ...options
}: InstallationClientOptions & {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): InstallationConnection => {
  const layout = resolveRunningInstallationLayout({ platform, env });
  if (layout.kind !== 'located') return layout;
  return {
    kind: 'connected',
    client: createInstallationClient({
      ...options,
      socketPath: layout.socketPath,
      trustRecordPath: layout.trustRecordPath,
    }),
  };
};

const admissionVersion = 'enrollment-admission.v1';
const admissionFrameLimit = 65_536;
const admissionClockSlackMilliseconds = 1_000;
const admissionResponseMarginMilliseconds = 30_000;
export const enrollmentAdmissionClockWaitMilliseconds =
  TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS + admissionClockSlackMilliseconds;
export const enrollmentAdmissionResponseTimeoutMilliseconds =
  enrollmentAdmissionClockWaitMilliseconds + admissionResponseMarginMilliseconds;

export interface AdmissionDecision {
  readonly kind: 'admitted';
  readonly attemptId: string;
}

export type AdmissionFailure =
  | { readonly kind: 'initialized'; readonly humanId: string }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'unavailable'; readonly detail: string };

const parseAdmission = (line: string): AdmissionDecision | AdmissionFailure => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'unavailable', detail: 'malformed admission response' };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'unavailable', detail: 'malformed admission response' };
  }
  const version: unknown = Reflect.get(parsed, 'version');
  const kind: unknown = Reflect.get(parsed, 'kind');
  const attemptId: unknown = Reflect.get(parsed, 'attemptId');
  const reason: unknown = Reflect.get(parsed, 'reason');
  const humanId: unknown = Reflect.get(parsed, 'humanId');
  if (version !== admissionVersion) {
    return { kind: 'unavailable', detail: 'unexpected admission response' };
  }
  if (kind === 'admitted' && typeof attemptId === 'string') {
    return { kind: 'admitted', attemptId };
  }
  if (kind === 'initialized' && typeof humanId === 'string') {
    return { kind: 'initialized', humanId };
  }
  if (kind === 'rejected' && typeof reason === 'string') {
    return { kind: 'rejected', reason };
  }
  return { kind: 'unavailable', detail: 'unexpected admission response' };
};

const admissionFrame = (publicKey: Uint8Array): string =>
  `${JSON.stringify({
    version: admissionVersion,
    clientPublicKey: Buffer.from(publicKey).toString('base64'),
  })}\n`;

export const requestAdmission = (
  connected: Socket,
  publicKey: Uint8Array,
): Effect.Effect<AdmissionDecision | AdmissionFailure> =>
  Effect.callback((resume) => {
    let settled = false;
    let received = '';
    const stop = (): void => {
      clearTimeout(timer);
      connected.off('data', onData);
      connected.off('error', onError);
      connected.off('end', onEnd);
    };
    const settle = (result: AdmissionDecision | AdmissionFailure, end: boolean): void => {
      if (settled) return;
      settled = true;
      stop();
      connected.on('error', () => undefined);
      if (!connected.destroyed) {
        if (end) connected.end();
        else connected.destroy();
      }
      resume(Effect.succeed(result));
    };
    const fail = (detail: string): void => {
      settle({ kind: 'unavailable', detail }, false);
    };
    const timer = setTimeout(
      () => fail('enrollment admission timed out'),
      enrollmentAdmissionResponseTimeoutMilliseconds,
    );
    const onError = (cause: Error): void => fail(cause.message);
    const onEnd = (): void => fail('enrollment admission closed');
    const onData = (chunk: Buffer): void => {
      received += chunk.toString('utf8');
      if (received.length > admissionFrameLimit) {
        fail('malformed admission response');
        return;
      }
      const newline = received.indexOf('\n');
      if (newline >= 0) settle(parseAdmission(received.slice(0, newline)), true);
    };
    const send = (): void => {
      try {
        connected.write(admissionFrame(publicKey));
      } catch (cause) {
        fail(cause instanceof Error ? cause.message : 'enrollment admission failed');
      }
    };
    connected.on('data', onData);
    connected.on('error', onError);
    connected.on('end', onEnd);
    send();
    return Effect.sync(() => {
      if (settled) return;
      settled = true;
      stop();
      connected.on('error', () => undefined);
      if (!connected.destroyed) connected.destroy();
    });
  });

export const enrollmentClientFileName = 'enrollment-receipt.json';

export interface EnrollmentClientRecord {
  readonly version: 'enrollment-client.v1';
  readonly attemptId?: string;
  readonly humanId?: string;
  readonly receipt?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const enrollmentClientPath = (configDirectory: string): string =>
  join(configDirectory, enrollmentClientFileName);

export type EnrollmentClientFields = Omit<EnrollmentClientRecord, 'version'>;

export type ReadEnrollmentClient =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly record: EnrollmentClientRecord }
  | { readonly kind: 'unreadable'; readonly fields: EnrollmentClientFields };

const nonEmptyText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const parsedFields = (parsed: Readonly<Record<string, unknown>>): EnrollmentClientFields => ({
  ...(nonEmptyText(parsed.attemptId) ? { attemptId: parsed.attemptId } : {}),
  ...(nonEmptyText(parsed.humanId) ? { humanId: parsed.humanId } : {}),
  ...(parsed.receipt !== undefined ? { receipt: parsed.receipt } : {}),
});

export const readEnrollmentClient = (configDirectory: string): ReadEnrollmentClient => {
  const contents = readWhole(enrollmentClientPath(configDirectory));
  if (contents.kind === 'absent') return contents;
  if (contents.kind === 'unreadable') return { kind: 'unreadable', fields: {} };
  const text = contents.bytes.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unreadable', fields: {} };
  }
  if (!isRecord(parsed)) return { kind: 'unreadable', fields: {} };
  const fields = parsedFields(parsed);
  if (
    parsed.version !== 'enrollment-client.v1' ||
    (parsed.attemptId !== undefined && fields.attemptId === undefined)
  ) {
    return { kind: 'unreadable', fields };
  }
  return { kind: 'present', record: { version: 'enrollment-client.v1', ...fields } };
};

export const hasEnrolledReceipt = ({ receipt }: EnrollmentClientFields): boolean =>
  isRecord(receipt) && receipt.kind === 'enrolled';

export const writeEnrollmentClient = (
  configDirectory: string,
  record: EnrollmentClientRecord,
): void => {
  writeOwnerOnlyRecord(configDirectory, enrollmentClientPath(configDirectory), record);
};

export const readStoredHumanId = (endpoint: {
  readonly trustRecordPath: string;
}): ReadEnrollmentClient => readEnrollmentClient(dirname(endpoint.trustRecordPath));
