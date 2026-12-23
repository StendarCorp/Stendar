import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { ClientProtocolError, nothingListensAt } from '@stendar/client-protocol';
import {
  createInstallationClient,
  DaemonLockLost,
  daemonLogOpenFlags,
  daemonLogPath,
  daemonStartupFailureByteLimit,
  enrollmentClientPath,
  hasEnrolledReceipt,
  lookAtDaemon,
  observeDaemonListener,
  ownRuntimeLockMarker,
  parseDaemonStartupFailure,
  readDaemonRunRecord,
  readEnrollmentClient,
  recordEncryptedFileCustody,
  recordFailedDaemonStart,
  recordStoppedDaemon,
  requestAdmission,
  runtimeLockMarkerPath,
  type AdmissionDecision,
  type AdmissionFailure,
  type DaemonRunHost,
  type DaemonRunReport,
  type DaemonEndpointObservation,
  type DaemonRunState,
  type NoProcessRunState,
  type DaemonStartupFailureReason,
  type ReadDaemonRunRecord,
  type ReadEnrollmentClient,
  type RecordedStartFailureReason,
  type StartFailureReason,
  type SystemEndpointOwner,
  endedRunState,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import {
  NoDaemon,
  UserInstallation,
  type HoldDaemon,
  type NothingRuns,
  type ObserveListener,
  type OccupiedInstallation,
  type SignalDaemon,
} from '@stendar/client-protocol/no-daemon';
import { exitingOnTermination } from '@stendar/control/resources/termination';
import {
  defectOnRejection,
  InvalidTrustRecord,
  ResourceUnavailable,
} from '@stendar/control/resources';
import { Cause, Effect, Option, type Scope } from 'effect';
import {
  attemptComposedDaemonStartLock,
  buildComposedDaemonChildEnv,
  composedDaemonStartLockNamesThisProcess,
  composedDaemonStartLockPath,
  daemonStartLockRefuses,
} from './child-env.js';
import {
  hostFactsOf,
  windowsMountRefusal,
  type HostFacts,
  type MountRefusal,
} from './host-platform.js';
import { installationPathsDetail } from './endpoints.js';
import { capitalized, explainOccupied, type OccupiedDaemon } from './daemon-occupied.js';
import { errnoCodeOf } from './errno.js';
import { isValidHumanId } from './enrolled-human.js';
import type { StateRefusal } from './state-tie.js';
import { lockFailureDetail, unreleasedLockAdvice, type HeldProcessLock } from './process-lock.js';
import type { UnlockPassphraseRead } from './unlock-passphrase.js';
import {
  internalProgramLaunch,
  ReleaseFilesMissing,
  type InternalProgramLaunch,
} from '../release/internal-program.js';

const readyTimeoutMs = 90_000;
const livenessTimeoutMs = 5_000;
export const daemonExitWaitMs = 10_000;
const admissionDescriptorSlot = 3;
const unlockPassphraseDescriptorSlot = 4;
const startupFailureDescriptorSlot = 5;
const startupFailureDrainMs = 2_000;
const startupExitGraceMs = 3_000;
const unlockPassphraseRejectedMessage = 'unlock passphrase rejected';

const daemonExited = (reason: DaemonExitReason): string =>
  `The daemon exited before it became reachable: ${reason}.`;
export const blockedMigrationStep =
  'This build cannot open the stored state. If a newer build last ran this state, install that build again. If a build from before the beta wrote it, start over with the steps under "Start over on the same version" on the Installation page. Otherwise keep the state directory as it is and send this report to support.';
export const refusedDatabaseFilesStep =
  'The daemon did not open its database, because one of the product.sqlite files in the state directory is a link or a directory, has a second name, or belongs to another user. The daemon log names the file and the fault. Keep the files as they are and follow the Troubleshooting page.';

const startFailureMessages = {
  unlock_passphrase_rejected: unlockPassphraseRejectedMessage,
  custody_file_missing: daemonExited('custody_file_missing'),
  custody_unavailable: daemonExited('custody_unavailable'),
  installation_occupied:
    'Another daemon took this installation first. Run `stendar daemon status` to see it.',
  legacy_state_layout: daemonExited('legacy_state_layout'),
  migration_blocked: `${daemonExited('migration_blocked')} ${blockedMigrationStep}`,
  lineage_mismatch: daemonExited('lineage_mismatch'),
  database_files_refused: `${daemonExited('database_files_refused')} ${refusedDatabaseFilesStep}`,
  untyped: daemonExited('untyped'),
  release_files_missing: 'The daemon release files are missing.',
  socket_in_use:
    'Another program holds the daemon socket. Run `stendar daemon status` for the next step.',
  socket_not_private:
    'Another user owns the daemon socket or its directory, or others can open it. Remove it, then start again.',
  start_in_progress: 'Another daemon start is in progress.',
  readiness_timeout: 'The daemon did not become reachable in time.',
} satisfies Record<StartFailedReason, string>;

const startFailureMessage = (reason: StartFailedReason): string => startFailureMessages[reason];
type NotSetUpReason = 'enrollment_record_unreadable' | 'no_enrollment_receipt';
const notSetUpMessages = {
  enrollment_record_unreadable: (recordPath: string) =>
    `The enrollment record ${recordPath} cannot be read. Repair or remove it, then run \`stendar setup\`.`,
  no_enrollment_receipt: () => 'This installation is not set up. Run `stendar setup`.',
} satisfies Record<NotSetUpReason, (recordPath: string) => string>;

export const notSetUpMessage = (refusal: {
  readonly reason: NotSetUpReason;
  readonly recordPath: string;
}): string => notSetUpMessages[refusal.reason](refusal.recordPath);
export const setupWhileDaemonRunsMessage =
  'A daemon is already running, and setup enrolls only through a daemon that it starts. Run `stendar daemon stop`, then `stendar setup`.';
const resolveDaemonLaunch = (): InternalProgramLaunch => internalProgramLaunch('daemon');
const runtimeSocketUnavailable =
  'The runtime socket is unavailable. Do not send a passphrase to this endpoint.';
const unsupportedProcessOwnership =
  'Detached daemon lifecycle requires Linux/WSL for process ownership verification.';

const isDaemonProcessOwnershipSupported = (platform: NodeJS.Platform): boolean =>
  platform === 'linux' || platform === 'android';

interface UnlockRefused {
  readonly kind: 'unlock-refused';
  readonly message: string;
}

const handUnlockPassphrase = (child: ChildProcess, passphrase: Buffer): void => {
  const owned = Buffer.from(passphrase);
  const stream = child.stdio[unlockPassphraseDescriptorSlot];
  if (stream === null || stream === undefined || !('end' in stream)) {
    owned.fill(0);
    return;
  }
  stream.on('error', () => undefined);
  stream.once('close', () => {
    owned.fill(0);
  });
  stream.end(owned);
};

type DaemonExitReason = DaemonStartupFailureReason | 'untyped';

type StartFailedReason = Exclude<StartFailureReason, 'directory_refused'>;

export type StartFailed = HistoryWarning &
  (
    | {
        readonly kind: 'start-failed';
        readonly reason: Exclude<StartFailedReason, 'release_files_missing'>;
      }
    | {
        readonly kind: 'start-failed';
        readonly reason: 'release_files_missing';
        readonly detail: string;
      }
  );

export const startFailedMessage = (failure: StartFailed): string =>
  failure.reason === 'release_files_missing' ? failure.detail : startFailureMessage(failure.reason);

const unresolvedDaemonPackage = 'the local-runtime package is not installed beside the CLI';

const missingReleaseFiles = (cause: unknown): ReleaseFilesMissing =>
  cause instanceof ReleaseFilesMissing
    ? cause
    : new ReleaseFilesMissing(unresolvedDaemonPackage, { cause });

const startupFailureStreamOf = (child: ChildProcess): Readable | undefined => {
  const stream: unknown = Reflect.get(child.stdio ?? [], startupFailureDescriptorSlot);
  return stream instanceof Readable ? stream : undefined;
};

const destroyStartupFailureStream = (stream: Readable | undefined): void => {
  if (stream !== undefined && !stream.destroyed) stream.destroy();
};

const startupFailureStreamEnds = ['close', 'end', 'error'] as const;

type Startup =
  | { readonly kind: 'started' }
  | { readonly kind: 'exited'; readonly reason: DaemonExitReason };

const exitOf = (child: ChildProcess): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (hasExited(child)) {
      resume(Effect.void);
      return;
    }
    const onExit = (): void => resume(Effect.void);
    child.once('exit', onExit);
    return Effect.sync(() => child.off('exit', onExit));
  });

const startupOf = (child: ChildProcess): Effect.Effect<Startup> => {
  const untyped = Effect.as(exitOf(child), { kind: 'exited' as const, reason: 'untyped' as const });
  const stream = startupFailureStreamOf(child);
  if (stream === undefined) return untyped;
  const chunks: Buffer[] = [];
  let length = 0;
  let overflowed = false;
  let ended = false;
  for (const event of startupFailureStreamEnds) {
    stream.once(event, () => {
      ended = true;
    });
  }
  stream.on('error', () => undefined);
  stream.on('data', (chunk: Buffer) => {
    if (overflowed) return;
    length += chunk.byteLength;
    if (length > daemonStartupFailureByteLimit) {
      overflowed = true;
      chunks.length = 0;
      destroyStartupFailureStream(stream);
      return;
    }
    chunks.push(chunk);
  });
  const drained = Effect.callback<void>((resume) => {
    if (ended) {
      resume(Effect.void);
      return;
    }
    const finish = (): void => resume(Effect.void);
    for (const event of startupFailureStreamEnds) stream.once(event, finish);
    return Effect.sync(() => {
      for (const event of startupFailureStreamEnds) stream.off(event, finish);
    });
  });
  const drainedAfterExit = Effect.andThen(
    exitOf(child),
    Effect.timeoutOption(drained, startupFailureDrainMs),
  );
  return Effect.raceFirst(drained, drainedAfterExit).pipe(
    Effect.andThen(Effect.sync(() => destroyStartupFailureStream(stream))),
    Effect.flatMap((): Effect.Effect<Startup> => {
      const said = parseDaemonStartupFailure(overflowed ? Buffer.alloc(0) : Buffer.concat(chunks));
      switch (said.kind) {
        case 'started':
          return Effect.succeed({ kind: 'started' });
        case 'reason':
          return Effect.succeed({ kind: 'exited', reason: said.reason });
        case 'malformed':
          return untyped;
      }
    }),
  );
};

export interface SpawnedDaemon {
  readonly child: ChildProcess;
  readonly startup: Effect.Effect<Startup>;
}

export const listeningToStartup = (child: ChildProcess): SpawnedDaemon => ({
  child,
  startup: startupOf(child),
});

const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

const daemonExitDetail = (child: ChildProcess): string =>
  `daemon exited ${String(child.exitCode ?? child.signalCode)}`;

const exitedDuringStartup = (
  child: ChildProcess,
  reason: DaemonExitReason,
): AdmissionFailure | UnlockRefused =>
  reason === 'unlock_passphrase_rejected'
    ? { kind: 'unlock-refused', message: unlockPassphraseRejectedMessage }
    : {
        kind: 'unavailable',
        detail: reason === 'untyped' ? daemonExitDetail(child) : startFailureMessage(reason),
      };

interface ListeningEndpoint {
  readonly socketPath: string;
  readonly trustRecordPath: string;
  readonly system?: SystemEndpointOwner | undefined;
}

export const daemonAnswers = (endpoint: ListeningEndpoint): Effect.Effect<boolean> =>
  Effect.map(
    defectOnRejection(() =>
      observeDaemonListener(endpoint, AbortSignal.timeout(livenessTimeoutMs)),
    ),
    (listener) => listener.kind === 'answers',
  );

const serviceStatePollRounds = 10;

export type ServiceStartWait = 'ready' | 'locked' | 'stopped' | 'timed-out';

export const waitForServiceStart = <E>(input: {
  readonly trustRecordPath: string;
  readonly socketPath: string;
  readonly system: SystemEndpointOwner;
  readonly locked: () => boolean;
  readonly stopped: Effect.Effect<boolean, E>;
}): Effect.Effect<ServiceStartWait, E> =>
  Effect.gen(function* () {
    const deadline = Date.now() + readyTimeoutMs;
    for (let round = 1; Date.now() < deadline; round += 1) {
      if (existsSync(input.trustRecordPath) && (yield* daemonAnswers(input))) {
        return 'ready';
      }
      if (input.locked()) return 'locked';
      if (round % serviceStatePollRounds === 0 && (yield* input.stopped)) {
        return 'stopped';
      }
      yield* Effect.sleep('50 millis');
    }
    return 'timed-out';
  });

interface LaunchFiles {
  readonly env: NodeJS.ProcessEnv;
  readonly stateDirectory: string;
  readonly logDescriptor: number;
}

export interface SpawnInput extends LaunchFiles {
  readonly unlockPassphrase: Buffer;
}

export interface LockedSpawnInput extends LaunchFiles {
  readonly locked: true;
}

export interface DaemonAccount {
  readonly uid: number;
  readonly gid: number;
  readonly home: string;
}

class DaemonLaunchIoFailed extends Error {
  override readonly name = 'DaemonLaunchIoFailed';

  constructor(step: string, options: ErrorOptions) {
    super(`the daemon launch could not ${step}${errnoSuffix(options.cause)}`, options);
  }
}

const launchIo = <A>(step: string, perform: () => A): Effect.Effect<A, DaemonLaunchIoFailed> =>
  Effect.try({ try: perform, catch: (cause) => cause }).pipe(
    Effect.catch((cause) =>
      errnoCodeOf(cause) === undefined
        ? Effect.die(cause)
        : Effect.fail(new DaemonLaunchIoFailed(step, { cause })),
    ),
  );

const spawnEnrollmentDaemon = (
  input: SpawnInput | LockedSpawnInput,
): Effect.Effect<SpawnedDaemon, Error> => spawnEnrollmentDaemonAs(undefined)(input);

export const spawnEnrollmentDaemonAs =
  (
    account: DaemonAccount | undefined,
    resolveLaunch: () => InternalProgramLaunch = resolveDaemonLaunch,
  ) =>
  (input: SpawnInput | LockedSpawnInput): Effect.Effect<SpawnedDaemon, Error> =>
    Effect.gen(function* () {
      const launch = yield* Effect.try({
        try: resolveLaunch,
        catch: (cause) => missingReleaseFiles(cause),
      });
      const locked = 'locked' in input;
      const env = buildComposedDaemonChildEnv(
        input.env,
        locked
          ? { locked: true, startupFailure: String(startupFailureDescriptorSlot) }
          : {
              admission: String(admissionDescriptorSlot),
              unlockPassphrase: String(unlockPassphraseDescriptorSlot),
              startupFailure: String(startupFailureDescriptorSlot),
            },
      );
      const handedSlot = locked ? 'ignore' : 'pipe';
      const spawned = yield* launchIo('start the daemon process', () =>
        listeningToStartup(
          spawn(launch.command, [...launch.args], {
            cwd: input.stateDirectory,
            env: account === undefined ? env : { ...env, HOME: account.home },
            stdio: ['ignore', 'ignore', input.logDescriptor, handedSlot, handedSlot, 'pipe'],
            detached: true,
            ...(account === undefined ? {} : { uid: account.uid, gid: account.gid }),
          }),
        ),
      );
      const { child } = spawned;
      child.on('error', () => undefined);
      if (!locked) handUnlockPassphrase(child, input.unlockPassphrase);
      return spawned;
    });

const openedLog = (
  stateDirectory: string,
): Effect.Effect<number, DaemonLaunchIoFailed, Scope.Scope> =>
  Effect.acquireRelease(
    launchIo('open the daemon log', () =>
      openSync(daemonLogPath(stateDirectory), daemonLogOpenFlags, 0o600),
    ),
    (descriptor) => Effect.sync(() => closeSync(descriptor)),
  );

const exitsWithin = (child: ChildProcess, milliseconds: number): Effect.Effect<boolean> =>
  Effect.callback((resume) => {
    if (hasExited(child)) {
      resume(Effect.succeed(true));
      return;
    }
    const detach = (): void => {
      clearTimeout(timer);
      child.off('exit', onExit);
    };
    const finish = (exited: boolean): void => {
      detach();
      resume(Effect.succeed(exited));
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), milliseconds);
    child.once('exit', onExit);
    return Effect.sync(detach);
  });

const stopChild = (child: ChildProcess): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (child.pid === undefined || hasExited(child)) return;
    child.kill('SIGTERM');
    if (yield* exitsWithin(child, daemonExitWaitMs)) return;
    child.kill('SIGKILL');
    yield* exitsWithin(child, daemonExitWaitMs);
  });

class CustodyRecordUnwritable extends Error {
  override readonly name = 'CustodyRecordUnwritable';

  constructor(options: ErrorOptions) {
    super('setup could not record the custody mode', options);
  }
}

export const errnoSuffix = (cause: unknown): string => {
  const code = errnoCodeOf(cause);
  return code === undefined ? '' : ` (${code})`;
};

class StateDirectoryUncreatable extends Error {
  override readonly name = 'StateDirectoryUncreatable';

  constructor(options: { readonly cause: unknown }) {
    super(
      `setup could not create the daemon state directory${errnoSuffix(options.cause)}`,
      options,
    );
  }
}

const startInProgressDetail = 'another daemon start is in progress';

export const startLockUnavailableCode = 'start_lock_unavailable';

export interface StartLockUnavailable {
  readonly kind: 'start-lock-unavailable';
  readonly detail: string;
}

export const startLockReleaseFailedCode = 'start_lock_release_failed';

export interface StartLockReleaseFailed {
  readonly kind: 'start-lock-release-failed';
  readonly detail: string;
}

const untakenStartLock = (stateDirectory: string, detail: string): StartLockUnavailable => ({
  kind: 'start-lock-unavailable',
  detail: `daemon start lock ${composedDaemonStartLockPath(stateDirectory)} could not be taken (${detail})`,
});

type StartLockAttempt =
  | { readonly kind: 'held'; readonly lock: HeldProcessLock }
  | { readonly kind: 'busy' }
  | StartLockUnavailable;

const attemptStartLock = async (stateDirectory: string): Promise<StartLockAttempt> => {
  const attempt = await attemptComposedDaemonStartLock(stateDirectory);
  switch (attempt.kind) {
    case 'held':
      return attempt;
    case 'busy':
      return { kind: 'busy' };
    case 'unreadable':
    case 'unavailable':
      return untakenStartLock(stateDirectory, attempt.detail);
  }
};

type HoldStartLock = (
  stateDirectory: string,
) => Effect.Effect<StartLockAttempt, never, Scope.Scope>;

export interface RetainedStartLock {
  readonly stateDirectory: string;
  readonly lock: HeldProcessLock;
}

interface StartLockRetained extends StartLockReleaseFailed {
  readonly retainedStartLock: RetainedStartLock;
}

interface StartLockReleaseFailure {
  readonly detail: string;
  readonly error: string;
  readonly retained: RetainedStartLock;
}

const startLockReleaseDetail = (stateDirectory: string, error: string): string =>
  `daemon start lock ${composedDaemonStartLockPath(stateDirectory)} could not be released (${error}); run \`stendar daemon status\` to see whether the daemon runs. ${unreleasedLockAdvice(
    {
      refuses: daemonStartLockRefuses,
      holder: `stendar command on the state in ${stateDirectory}`,
    },
  )}`;

const releaseStartLock = (
  stateDirectory: string,
  lock: StartLockAttempt,
  onReleaseFailed: (failure: StartLockReleaseFailure) => void,
): Effect.Effect<void> => {
  if (lock.kind !== 'held') return Effect.void;
  return defectOnRejection(() => lock.lock.release()).pipe(
    Effect.flatMap((released) =>
      Effect.sync(() => {
        if (released.kind === 'released') return;
        onReleaseFailed({
          detail: startLockReleaseDetail(stateDirectory, released.detail),
          error: released.detail,
          retained: { stateDirectory, lock: lock.lock },
        });
      }),
    ),
  );
};

const reportingStartLockRelease = <A, B>(
  run: (holdStartLock: HoldStartLock) => Effect.Effect<A>,
  onReleaseFailed: (result: A, failure: StartLockReleaseFailure) => B,
  takeStartLock: (stateDirectory: string) => Promise<StartLockAttempt> = attemptStartLock,
): Effect.Effect<A | B> =>
  Effect.suspend(() => {
    let releaseFailure: StartLockReleaseFailure | undefined;
    const holdStartLock: HoldStartLock = (stateDirectory) =>
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () => takeStartLock(stateDirectory),
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) =>
            Effect.succeed(untakenStartLock(stateDirectory, lockFailureDetail(cause))),
          ),
        ),
        (lock) =>
          releaseStartLock(stateDirectory, lock, (failure) => {
            releaseFailure = failure;
          }),
      );
    return Effect.map(run(holdStartLock), (result) =>
      releaseFailure === undefined ? result : onReleaseFailed(result, releaseFailure),
    );
  });

const retakingStartLock =
  (retained: RetainedStartLock) =>
  async (stateDirectory: string): Promise<StartLockAttempt> => {
    const namesThisProcess =
      stateDirectory === retained.stateDirectory &&
      (await composedDaemonStartLockNamesThisProcess(stateDirectory).catch((cause: unknown) => {
        if (errnoCodeOf(cause) === undefined) throw cause;
        return false;
      }));
    return namesThisProcess
      ? { kind: 'held', lock: retained.lock }
      : attemptStartLock(stateDirectory);
  };

const startLockReleaseFailed = (
  _result: unknown,
  failure: StartLockReleaseFailure,
): StartLockReleaseFailed => ({
  kind: 'start-lock-release-failed',
  detail: failure.detail,
});

type HoldPresence = Effect.Success<HoldDaemon<OccupiedDaemon>>;

const unwritableHistory = (cause: unknown): string =>
  `the daemon run history could not be updated${errnoSuffix(cause)}`;

interface HistoryWarning {
  readonly historyDetail?: string;
}

export const historyWarning = (detail: string): string =>
  `${capitalized(detail)}, so \`stendar daemon status\` may show an older run.`;

const keepHistory = (write: () => void): HistoryWarning => {
  try {
    write();
    return {};
  } catch (cause) {
    if (cause instanceof TypeError) throw cause;
    return { historyDetail: unwritableHistory(cause) };
  }
};

const recordFailure = (
  hold: HoldDaemon<OccupiedDaemon>,
  host: DaemonRunHost,
  reason: RecordedStartFailureReason,
): Effect.Effect<HistoryWarning> =>
  Effect.scoped(
    Effect.map(hold, (presence) =>
      presence.kind === 'absent'
        ? keepHistory(() => recordFailedDaemonStart(presence.held, { host, reason }))
        : {},
    ),
  );

export type HeldStopResult =
  | ({ readonly kind: 'stopped'; readonly pid: number } & HistoryWarning & NothingRuns)
  | ({ readonly kind: 'not-running' } & NothingRuns)
  | { readonly kind: 'exit-timeout'; readonly pid: number }
  | {
      readonly kind: 'occupied';
      readonly occupied: OccupiedDaemon;
      readonly signalled: boolean;
    }
  | StartLockUnavailable
  | { readonly kind: 'unavailable'; readonly detail: string };

interface StopStartLockReleaseFailed extends StartLockReleaseFailed {
  readonly error: string;
  readonly stop: HeldStopResult;
}

export type StopDaemonResult = HeldStopResult | StopStartLockReleaseFailed;

export const stopOutcomeOf = (result: StopDaemonResult): HeldStopResult =>
  result.kind === 'start-lock-release-failed' ? result.stop : result;

interface StoppingDaemon {
  readonly pid: number;
  readonly recordsStop: boolean;
  readonly mayRun: () => boolean;
}

const stopPollMs = 25;

const endsWithProcess = (occupied: OccupiedDaemon): boolean => {
  switch (occupied.kind) {
    case 'runs':
    case 'lock-held':
    case 'service-runs':
    case 'service-unsettled':
      return true;
    case 'service-lock':
      return occupied.lock.kind === 'lock-held';
    case 'lock-unreadable':
      return occupied.fault === 'lost';
    case 'socket-answers':
    case 'socket-unsettled':
      return false;
  }
};

const waitForLock = (
  input: StopWork & { readonly stopping: StoppingDaemon },
): Effect.Effect<HeldStopResult> =>
  Effect.gen(function* () {
    const { stopping } = input;
    const { pid, recordsStop } = stopping;
    const deadline = Date.now() + (input.waitMilliseconds ?? daemonExitWaitMs);
    const look = Effect.scoped(
      Effect.map(input.hold, (presence: HoldPresence) => {
        if (presence.kind !== 'absent') return { stopped: undefined, occupied: presence };
        const { held } = presence;
        const history = recordsStop ? keepHistory(() => recordStoppedDaemon(held, pid)) : {};
        const stopped = held.vouch({ kind: 'stopped' as const, pid, ...history });
        return stopped.kind === 'stopped'
          ? { stopped, occupied: undefined }
          : { stopped: undefined, occupied: stopped };
      }),
    );
    for (;;) {
      const { stopped, occupied } = yield* look;
      if (stopped !== undefined) return stopped;
      const replaced = occupied.kind === 'runs' && occupied.run.pid !== pid;
      if (replaced || !endsWithProcess(occupied)) {
        return { kind: 'occupied', occupied, signalled: true };
      }
      if (Date.now() >= deadline) {
        return stopping.mayRun()
          ? { kind: 'exit-timeout', pid }
          : { kind: 'occupied', occupied, signalled: true };
      }
      yield* Effect.sleep(stopPollMs);
    }
  });

interface StopWork {
  readonly hold: HoldDaemon<OccupiedDaemon>;
  readonly waitMilliseconds?: number | undefined;
}

type FoundInstallation = OccupiedInstallation | ({ readonly kind: 'not-running' } & NothingRuns);

const findDaemon = (hold: HoldDaemon<OccupiedInstallation>): Effect.Effect<FoundInstallation> =>
  Effect.scoped(
    Effect.map(hold, (presence) =>
      presence.kind === 'absent' ? presence.held.vouch({ kind: 'not-running' }) : presence,
    ),
  );

const stopFound = (
  input: Omit<StopWork, 'hold'> & {
    readonly hold: HoldDaemon<OccupiedInstallation>;
    readonly found: FoundInstallation;
    readonly host: DaemonRunHost;
  },
): Effect.Effect<HeldStopResult> => {
  const { found, host } = input;
  if (found.kind === 'not-running') return Effect.succeed(found);
  if (found.kind !== 'runs') {
    return Effect.succeed({ kind: 'occupied', occupied: found, signalled: false });
  }
  return Effect.suspend(() => {
    const { run } = found;
    found.stop();
    const mayRun = (): boolean => {
      try {
        return host.processStartTime(run.pid) === run.startTimeTicks;
      } catch {
        return true;
      }
    };
    return waitForLock({ ...input, stopping: { pid: run.pid, recordsStop: true, mayRun } });
  });
};

const holdingStartLock = (
  stateDirectory: string,
  holdStartLock: HoldStartLock,
  stop: Effect.Effect<HeldStopResult>,
): Effect.Effect<HeldStopResult> =>
  Effect.scoped(
    Effect.gen(function* () {
      const lock = yield* holdStartLock(stateDirectory);
      if (lock.kind === 'busy')
        return { kind: 'unavailable' as const, detail: startInProgressDetail };
      if (lock.kind === 'start-lock-unavailable') return lock;
      return yield* stop;
    }),
  ).pipe(exitingOnTermination);

const stopLockReleaseFailed = (
  stop: HeldStopResult,
  failure: StartLockReleaseFailure,
): StopStartLockReleaseFailed => ({
  kind: 'start-lock-release-failed',
  detail: failure.detail,
  error: failure.error,
  stop,
});

export const stopRecordedDaemon = (input: {
  readonly installation: UserInstallation;
  readonly host: DaemonRunHost;
  readonly signal?: SignalDaemon | undefined;
  readonly waitMilliseconds?: number | undefined;
}): Effect.Effect<StopDaemonResult> => {
  const { installation, host, signal, waitMilliseconds } = input;
  const hold = NoDaemon.onInstallation({ installation, host, signal });
  return reportingStartLockRelease(
    (holdStartLock) =>
      holdingStartLock(
        installation.stateDirectory,
        holdStartLock,
        Effect.flatMap(findDaemon(hold), (found) =>
          stopFound({ hold, found, host, waitMilliseconds }),
        ),
      ),
    stopLockReleaseFailed,
  );
};

interface StopLaunchedInput extends StopWork {
  readonly stateDirectory: string;
  readonly child: ChildProcess;
  readonly recordsStop: boolean;
  readonly retainedStartLock?: RetainedStartLock | undefined;
}

const stopLaunchedChild = (input: StopLaunchedInput): Effect.Effect<HeldStopResult> =>
  Effect.gen(function* () {
    const { child, hold, recordsStop } = input;
    const waitMilliseconds = input.waitMilliseconds ?? daemonExitWaitMs;
    const { pid } = child;
    if (pid === undefined || hasExited(child)) {
      const presence = yield* Effect.scoped(
        Effect.map(hold, (found) =>
          found.kind === 'absent' ? found.held.vouch({ kind: 'not-running' as const }) : found,
        ),
      );
      return presence.kind === 'not-running'
        ? presence
        : { kind: 'occupied' as const, occupied: presence, signalled: false };
    }
    child.kill('SIGTERM');
    if (!(yield* exitsWithin(child, waitMilliseconds))) {
      return { kind: 'exit-timeout' as const, pid };
    }
    return yield* waitForLock({
      hold,
      waitMilliseconds,
      stopping: { pid, recordsStop, mayRun: () => false },
    });
  });

export const stopLaunchedDaemon = (input: StopLaunchedInput): Effect.Effect<StopDaemonResult> => {
  const { retainedStartLock, stateDirectory } = input;
  const stopping = (holdStartLock: HoldStartLock) =>
    holdingStartLock(stateDirectory, holdStartLock, stopLaunchedChild(input));
  return retainedStartLock === undefined
    ? reportingStartLockRelease(stopping, stopLockReleaseFailed)
    : reportingStartLockRelease(
        stopping,
        (stopped) => stopped,
        retakingStartLock(retainedStartLock),
      );
};

interface DaemonEndpoint {
  readonly socketPath: string;
  readonly trustRecordPath: string;
}

const boundedLiveness = (endpoint: DaemonEndpoint) =>
  createInstallationClient({
    socketPath: endpoint.socketPath,
    trustRecordPath: endpoint.trustRecordPath,
    signal: AbortSignal.timeout(livenessTimeoutMs),
  }).liveness();

const trustReadSuffix = (cause: unknown): string => {
  if (cause instanceof InvalidTrustRecord) return ` (${cause.reason})`;
  if (cause instanceof ResourceUnavailable) return errnoSuffix(cause.cause);
  return errnoSuffix(cause);
};

const trustReadFailure = (cause: unknown): string | undefined =>
  cause instanceof ClientProtocolError &&
  cause.origin === 'client' &&
  cause.code === 'INSTALLATION_TRUST_UNAVAILABLE'
    ? `the installation trust record could not be read${trustReadSuffix(cause.cause)}`
    : undefined;

const inconclusiveDetail = (cause: unknown): string => {
  if (cause instanceof ClientProtocolError && cause.origin === 'daemon') {
    return `the daemon socket answered with ${cause.code}: ${cause.message}`;
  }
  const trustUnread = trustReadFailure(cause);
  if (trustUnread !== undefined)
    return `${trustUnread}, so the daemon socket could not be identified`;
  if (cause instanceof Error && cause.name === 'AbortError') {
    return `the daemon socket did not answer within ${String(livenessTimeoutMs / 1_000)} seconds`;
  }
  const reason = cause instanceof Error ? `${cause.message}${errnoSuffix(cause)}` : 'unknown error';
  return `the daemon socket gave no answer: ${reason}`;
};

export const observeDaemonEndpoint = (
  endpoint: ListeningEndpoint,
): Promise<DaemonEndpointObservation> =>
  boundedLiveness(endpoint).then(
    (): DaemonEndpointObservation => ({ kind: 'responding' }),
    async (cause: unknown): Promise<DaemonEndpointObservation> => {
      if (nothingListensAt(endpoint.socketPath, cause)) return { kind: 'absent' };
      const listener = await observeDaemonListener(
        endpoint,
        AbortSignal.timeout(livenessTimeoutMs),
      );
      const detail = inconclusiveDetail(cause);
      switch (listener.kind) {
        case 'absent':
          return { kind: 'absent' };
        case 'answers':
          return { kind: 'unknown', detail, listens: true };
        case 'unknown':
          return { kind: 'unknown', detail };
      }
    },
  );

export interface RecordedDaemonRun {
  readonly endpoint: DaemonEndpointObservation;
  readonly record: ReadDaemonRunRecord;
  readonly report: DaemonRunReport;
}

export const checkRecordedDaemon = async <
  Layout extends DaemonEndpoint & { readonly stateDirectory: string },
>(
  layout: Layout,
  host: DaemonRunHost,
  observe: (layout: Layout) => Promise<DaemonEndpointObservation> = observeDaemonEndpoint,
): Promise<RecordedDaemonRun> => {
  const endpoint = await observe(layout);
  const { stateDirectory, socketPath } = layout;
  return { endpoint, ...(await lookAtDaemon({ stateDirectory, socketPath, endpoint, host })) };
};

export const reportRecordedDaemonRun = async (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly host: DaemonRunHost;
}): Promise<{ readonly report: DaemonRunReport; readonly step?: string | undefined }> => {
  const layout = resolveRunningInstallationLayout({ platform: input.platform, env: input.env });
  if (layout.kind !== 'located') {
    return {
      report: {
        kind: 'unknown',
        detail: installationPathsDetail(layout),
        bootIdentity: input.host.bootIdentity().kind,
      },
    };
  }
  const { report } = await checkRecordedDaemon(layout, input.host);
  return report.kind === 'unknown' && report.inTheWay !== undefined
    ? { report, step: explainOccupied(report.inTheWay, input.platform).step }
    : { report };
};

const withUnlockPassphrase = <A, B, E, R>(
  read: Effect.Effect<UnlockPassphraseRead>,
  onRefused: (message: string) => A,
  use: (passphrase: Buffer) => Effect.Effect<B, E, R>,
): Effect.Effect<A | B, E, R> =>
  Effect.flatMap(
    read,
    (unlock): Effect.Effect<A | B, E, R> =>
      unlock.kind === 'rejected'
        ? Effect.succeed(onRefused(unlock.message))
        : use(unlock.bytes).pipe(Effect.ensuring(Effect.sync(() => unlock.bytes.fill(0)))),
  );

const notSetUpReason = (enrollment: ReadEnrollmentClient): NotSetUpReason | undefined => {
  if (enrollment.kind === 'unreadable') return 'enrollment_record_unreadable';
  if (enrollment.kind === 'absent') return 'no_enrollment_receipt';
  return hasEnrolledReceipt(enrollment.record) ? undefined : 'no_enrollment_receipt';
};

interface StartDaemonBase {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly host?: HostFacts;
  readonly dependencies?: LaunchDependencies & { readonly observeListener?: ObserveListener };
}

type StartUnlock =
  | {
      readonly readUnlockPassphrase: Effect.Effect<UnlockPassphraseRead>;
      readonly locked?: never;
    }
  | { readonly locked: true; readonly readUnlockPassphrase?: never };

type StartDaemonInput = StartDaemonBase & StartUnlock;

interface OccupiedStart {
  readonly kind: 'occupied';
  readonly occupied: OccupiedDaemon;
}

type StartDaemonResult =
  | { readonly kind: 'started'; readonly pid: number }
  | { readonly kind: 'locked'; readonly pid: number }
  | { readonly kind: 'already-running'; readonly pid: number }
  | { readonly kind: 'already-locked'; readonly pid: number }
  | { readonly kind: 'running-locked'; readonly pid: number }
  | { readonly kind: 'running-unlocked'; readonly pid: number }
  | { readonly kind: 'not-set-up'; readonly reason: NotSetUpReason; readonly recordPath: string }
  | {
      readonly kind: 'refused';
      readonly reason: 'directory_refused';
      readonly refusal: MountRefusal;
    }
  | { readonly kind: 'rejected'; readonly message: string }
  | OccupiedStart
  | StartFailed
  | StartLockUnavailable
  | StartLockReleaseFailed
  | { readonly kind: 'unavailable'; readonly detail: string };

type LocatedLayout = Extract<
  ReturnType<typeof resolveRunningInstallationLayout>,
  { readonly kind: 'located' }
>;

type Launch =
  | { readonly kind: 'unlocked'; readonly unlockPassphrase: Buffer }
  | { readonly kind: 'locked' };

type LaunchResult =
  | { readonly kind: 'started'; readonly pid: number }
  | (StartFailed & { readonly reason: RecordedStartFailureReason })
  | { readonly kind: 'unavailable'; readonly detail: string };

const lockMarkerOf = (layout: LocatedLayout): string => runtimeLockMarkerPath(layout.socketPath);

const runsLocked = (layout: LocatedLayout): boolean => ownRuntimeLockMarker(lockMarkerOf(layout));

export type SpawnLockedDaemon = (input: LockedSpawnInput) => Effect.Effect<SpawnedDaemon, unknown>;

interface LaunchDependencies {
  readonly spawnDaemon?: SpawnDaemon;
  readonly spawnLockedDaemon?: SpawnLockedDaemon;
}

const awaitStartup = ({
  child,
  startup,
}: SpawnedDaemon): Effect.Effect<Startup | { readonly kind: 'timed-out' }> =>
  Effect.timeoutOrElse(startup, {
    duration: readyTimeoutMs,
    orElse: () => Effect.succeed({ kind: 'timed-out' as const }),
  }).pipe(
    Effect.map((said) =>
      said.kind === 'started' && hasExited(child)
        ? { kind: 'exited' as const, reason: 'untyped' as const }
        : said,
    ),
  );

interface LaunchedChild {
  readonly daemon: SpawnedDaemon;
  readonly keep: () => void;
}

const launchedChild = <E>(
  held: NoDaemon,
  spawnChild: (logDescriptor: number) => Effect.Effect<SpawnedDaemon, E>,
): Effect.Effect<LaunchedChild, E | DaemonLaunchIoFailed, Scope.Scope> =>
  Effect.gen(function* () {
    let kept = false;
    const logDescriptor = yield* openedLog(held.stateDirectory);
    yield* defectOnRejection(() => held.handOver());
    const daemon = yield* Effect.acquireRelease(
      Effect.tap(spawnChild(logDescriptor), ({ child }) => Effect.sync(() => child.unref())),
      ({ child }) =>
        Effect.suspend(() => {
          destroyStartupFailureStream(startupFailureStreamOf(child));
          return kept ? Effect.void : stopChild(child);
        }),
    );
    return {
      daemon,
      keep: () => {
        kept = true;
      },
    };
  });

const launchDaemon = (input: {
  readonly layout: LocatedLayout;
  readonly env: NodeJS.ProcessEnv;
  readonly launch: Launch;
  readonly dependencies: LaunchDependencies | undefined;
  readonly held: NoDaemon;
}): Effect.Effect<LaunchResult, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layout, held, dependencies } = input;
      yield* Effect.try({
        try: () => {
          held.requireHeld();
        },
        catch: (cause) => cause,
      });
      const { daemon, keep } = yield* launchedChild(held, (logDescriptor) => {
        const files = { env: input.env, stateDirectory: layout.stateDirectory, logDescriptor };
        return input.launch.kind === 'locked'
          ? (dependencies?.spawnLockedDaemon ?? spawnEnrollmentDaemon)({ ...files, locked: true })
          : (dependencies?.spawnDaemon ?? spawnEnrollmentDaemon)({
              ...files,
              unlockPassphrase: input.launch.unlockPassphrase,
            });
      });
      const said = yield* awaitStartup(daemon);
      if (said.kind !== 'started') {
        return {
          kind: 'start-failed' as const,
          reason: said.kind === 'exited' ? said.reason : ('readiness_timeout' as const),
        };
      }
      const { pid } = daemon.child;
      if (pid === undefined) {
        return { kind: 'unavailable' as const, detail: 'the daemon process has no ID' };
      }
      keep();
      return { kind: 'started' as const, pid };
    }),
  ).pipe(
    Effect.catch(
      (cause: unknown): Effect.Effect<LaunchResult, unknown> =>
        cause instanceof ReleaseFilesMissing
          ? Effect.succeed({
              kind: 'start-failed',
              reason: 'release_files_missing',
              detail: cause.message,
            })
          : Effect.fail(cause),
    ),
  );

const recordingInterruption = <A, E>(
  hold: HoldDaemon<OccupiedDaemon>,
  host: DaemonRunHost,
  launch: Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.onInterrupt(launch, () => Effect.asVoid(recordFailure(hold, host, 'untyped')));

const launchOnce = (input: {
  readonly hold: HoldDaemon<OccupiedInstallation>;
  readonly host: HostFacts;
  readonly launch: (held: NoDaemon) => Effect.Effect<LaunchResult, unknown>;
}): Effect.Effect<LaunchResult | OccupiedInstallation, unknown> =>
  Effect.gen(function* () {
    const { hold, host, launch } = input;
    const launched = yield* recordingInterruption(
      hold,
      host,
      Effect.scoped(
        Effect.flatMap(
          hold,
          (presence): Effect.Effect<LaunchResult | OccupiedInstallation, unknown> =>
            presence.kind === 'absent' ? launch(presence.held) : Effect.succeed(presence),
        ),
      ),
    );
    return launched.kind === 'start-failed'
      ? { ...launched, ...(yield* recordFailure(hold, host, launched.reason)) }
      : launched;
  });

const locateDaemon = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): LocatedLayout | { readonly kind: 'unavailable'; readonly detail: string } => {
  if (!isDaemonProcessOwnershipSupported(input.platform)) {
    return { kind: 'unavailable', detail: unsupportedProcessOwnership };
  }
  const layout = resolveRunningInstallationLayout({ platform: input.platform, env: input.env });
  return layout.kind === 'located'
    ? layout
    : { kind: 'unavailable', detail: installationPathsDetail(layout) };
};

const systemProfileOnly = {
  kind: 'unavailable' as const,
  detail: 'this computer runs Stendar as a system service, so use sudo stendar daemon commands',
};

const launchFailed = (cause: unknown) =>
  Effect.succeed({
    kind: 'unavailable' as const,
    detail: cause instanceof Error ? cause.message : 'daemon launch failed',
  });

const startHoldingStartLock = (
  input: StartDaemonInput,
  holdStartLock: HoldStartLock,
): Effect.Effect<StartDaemonResult> =>
  Effect.scoped(
    Effect.gen(function* () {
      const layout = locateDaemon(input);
      if (layout.kind !== 'located') return layout;
      const host = hostFactsOf(input);
      const refusal = windowsMountRefusal({ platform: input.platform, layout, host });
      if (refusal !== undefined) {
        return { kind: 'refused' as const, reason: 'directory_refused' as const, refusal };
      }
      const lock = yield* holdStartLock(layout.stateDirectory);
      if (lock.kind === 'busy') {
        return { kind: 'start-failed' as const, reason: 'start_in_progress' as const };
      }
      if (lock.kind === 'start-lock-unavailable') return lock;
      const installation = UserInstallation.of(layout);
      if (installation === undefined) return systemProfileOnly;
      const occupiedBy = (occupied: OccupiedInstallation) => {
        if (occupied.kind !== 'runs') return { kind: 'occupied' as const, occupied };
        const { pid } = occupied.run;
        if (!runsLocked(layout)) {
          return input.locked === true
            ? { kind: 'running-unlocked' as const, pid }
            : { kind: 'already-running' as const, pid };
        }
        return input.locked === true
          ? { kind: 'already-locked' as const, pid }
          : { kind: 'running-locked' as const, pid };
      };
      const hold = NoDaemon.onInstallation({
        installation,
        host,
        observeListener: input.dependencies?.observeListener,
      });
      const before = yield* findDaemon(hold);
      if (before.kind !== 'not-running') return occupiedBy(before);
      const notSetUp = notSetUpReason(readEnrollmentClient(layout.configDirectory));
      if (notSetUp !== undefined) {
        return {
          kind: 'not-set-up' as const,
          reason: notSetUp,
          recordPath: enrollmentClientPath(layout.configDirectory),
        };
      }
      const launch = (next: Launch) =>
        Effect.map(
          launchOnce({
            hold,
            host,
            launch: (held) =>
              launchDaemon({
                layout,
                env: input.env,
                launch: next,
                dependencies: input.dependencies,
                held,
              }),
          }),
          (launched) =>
            launched.kind === 'started' ||
            launched.kind === 'start-failed' ||
            launched.kind === 'unavailable'
              ? launched
              : occupiedBy(launched),
        );
      if (input.locked === true) {
        const launched = yield* launch({ kind: 'locked' });
        return launched.kind === 'started'
          ? { kind: 'locked' as const, pid: launched.pid }
          : launched;
      }
      return yield* withUnlockPassphrase(
        input.readUnlockPassphrase,
        (message) => ({ kind: 'rejected' as const, message }),
        (unlockPassphrase) => launch({ kind: 'unlocked', unlockPassphrase }),
      );
    }),
  ).pipe(Effect.catch(launchFailed), exitingOnTermination);

export const startRecordedDaemon = (input: StartDaemonInput): Effect.Effect<StartDaemonResult> =>
  reportingStartLockRelease(
    (holdStartLock) => startHoldingStartLock(input, holdStartLock),
    startLockReleaseFailed,
  );

interface UnlockDaemonInput {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly readUnlockPassphrase: Effect.Effect<UnlockPassphraseRead>;
  readonly host?: HostFacts;
  readonly dependencies?: Pick<LaunchDependencies, 'spawnDaemon' | 'spawnLockedDaemon'>;
}

type LaunchFailure = {
  readonly reason: StartFailed['reason'] | 'unavailable';
  readonly detail: string;
};

const launchFailureOf = (
  failed: StartFailed | { readonly kind: 'unavailable'; readonly detail: string },
): LaunchFailure =>
  failed.kind === 'start-failed'
    ? { reason: failed.reason, detail: startFailedMessage(failed) }
    : { reason: 'unavailable', detail: failed.detail };

type UnlockDaemonResult =
  | { readonly kind: 'unlocked'; readonly pid: number }
  | { readonly kind: 'already-unlocked' }
  | ({ readonly kind: 'not-running' } & NothingRuns)
  | { readonly kind: 'not-responding' }
  | (OccupiedStart & { readonly lockedDaemonSignalled: boolean })
  | { readonly kind: 'rejected'; readonly message: string }
  | ({ readonly kind: 'unlock-failed' } & LaunchFailure &
      (
        | { readonly relocked: true }
        | ({
            readonly relocked: false;
            readonly relockReason: LaunchFailure['reason'];
            readonly relockDetail: string;
          } & AfterFailedRelock)
      ))
  | StartLockUnavailable
  | StartLockReleaseFailed
  | { readonly kind: 'unavailable'; readonly detail: string };

export type AfterFailedRelock =
  | ({ readonly runState: NoProcessRunState; readonly nothingRuns: true } & NothingRuns)
  | {
      readonly runState: Exclude<DaemonRunState, NoProcessRunState | 'unknown'>;
      readonly nothingRuns: false;
    }
  | { readonly runState: 'unknown'; readonly runStateDetail: string; readonly nothingRuns: false };

const failureDetail = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  return error instanceof Error ? `${error.message}${errnoSuffix(error)}` : 'unknown error';
};

const unlessInterrupted =
  <A>(recover: (cause: Cause.Cause<unknown>) => A) =>
  <B, E, R>(effect: Effect.Effect<B, E, R>): Effect.Effect<A | B, never, R> =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(recover(cause)),
      ),
    );

const decideAfterFailedRelock = (
  layout: LocatedLayout,
  host: HostFacts,
  hold: HoldDaemon<OccupiedInstallation>,
  platform: NodeJS.Platform,
): Effect.Effect<AfterFailedRelock> =>
  Effect.scoped(
    Effect.gen(function* () {
      const taken = yield* hold;
      const presence =
        taken.kind === 'absent'
          ? taken.held.vouch({
              runState: endedRunState(readDaemonRunRecord(layout.stateDirectory), host),
              nothingRuns: true as const,
            })
          : taken;
      if ('nothingRuns' in presence) return presence;
      const unknown = {
        runState: 'unknown' as const,
        runStateDetail: explainOccupied(presence, platform).found,
        nothingRuns: false as const,
      };
      if (presence.kind !== 'runs') return unknown;
      const { report } = yield* defectOnRejection(() => checkRecordedDaemon(layout, host));
      return report.kind === 'runs'
        ? { runState: report.runState, nothingRuns: false as const }
        : unknown;
    }),
  ).pipe(
    unlessInterrupted(
      (cause): AfterFailedRelock => ({
        runState: 'unknown',
        runStateDetail: failureDetail(cause),
        nothingRuns: false,
      }),
    ),
  );

const unlockHoldingStartLock = (
  input: UnlockDaemonInput,
  holdStartLock: HoldStartLock,
): Effect.Effect<UnlockDaemonResult> =>
  Effect.scoped(
    Effect.gen(function* () {
      const layout = locateDaemon(input);
      if (layout.kind !== 'located') return layout;
      const host = hostFactsOf(input);
      const lock = yield* holdStartLock(layout.stateDirectory);
      if (lock.kind === 'busy') {
        return { kind: 'unavailable' as const, detail: startInProgressDetail };
      }
      if (lock.kind === 'start-lock-unavailable') return lock;
      const installation = UserInstallation.of(layout);
      if (installation === undefined) return systemProfileOnly;
      const hold = NoDaemon.onInstallation({ installation, host });
      const { report } = yield* defectOnRejection(() => checkRecordedDaemon(layout, host));
      if (report.kind === 'runs' && report.runState === 'running') {
        return { kind: 'already-unlocked' as const };
      }
      const before = yield* findDaemon(hold);
      if (before.kind === 'not-running') return before;
      if (before.kind !== 'runs') {
        return { kind: 'occupied' as const, occupied: before, lockedDaemonSignalled: false };
      }
      if (report.kind !== 'runs' || report.runState !== 'locked') {
        return { kind: 'not-responding' as const };
      }
      const launch = (next: Launch): Effect.Effect<LaunchResult> =>
        launchOnce({
          hold,
          host,
          launch: (held) =>
            launchDaemon({
              layout,
              env: input.env,
              launch: next,
              dependencies: input.dependencies,
              held,
            }),
        }).pipe(
          Effect.map(
            (launched): LaunchResult =>
              launched.kind === 'started' ||
              launched.kind === 'start-failed' ||
              launched.kind === 'unavailable'
                ? launched
                : {
                    kind: 'unavailable',
                    detail: explainOccupied(launched, input.platform).found,
                  },
          ),
          unlessInterrupted((cause) => ({
            kind: 'unavailable' as const,
            detail: failureDetail(cause),
          })),
        );
      return yield* withUnlockPassphrase(
        input.readUnlockPassphrase,
        (message): UnlockDaemonResult => ({ kind: 'rejected', message }),
        (unlockPassphrase) =>
          Effect.gen(function* () {
            const found = yield* findDaemon(hold);
            if (found.kind === 'runs' && !found.isSameAs(before)) {
              return {
                kind: 'occupied' as const,
                occupied: found,
                lockedDaemonSignalled: false,
              };
            }
            const stopped = yield* stopFound({ hold, found, host });
            if (stopped.kind === 'occupied') {
              return {
                kind: 'occupied' as const,
                occupied: stopped.occupied,
                lockedDaemonSignalled: stopped.signalled,
              };
            }
            if (stopped.kind === 'exit-timeout') {
              return {
                kind: 'unavailable' as const,
                detail: 'the locked daemon did not stop, so it is still locked',
              };
            }
            const unlocked = yield* launch({ kind: 'unlocked', unlockPassphrase });
            if (unlocked.kind === 'started') {
              return { kind: 'unlocked' as const, pid: unlocked.pid };
            }
            const failure = launchFailureOf(unlocked);
            const relocked = yield* launch({ kind: 'locked' });
            if (relocked.kind === 'started') {
              return { kind: 'unlock-failed' as const, ...failure, relocked: true as const };
            }
            const relockFailure = launchFailureOf(relocked);
            return {
              kind: 'unlock-failed' as const,
              ...failure,
              relocked: false as const,
              relockReason: relockFailure.reason,
              relockDetail: relockFailure.detail,
              ...(yield* decideAfterFailedRelock(layout, host, hold, input.platform)),
            };
          }),
      );
    }),
  ).pipe(Effect.catch(launchFailed), exitingOnTermination);

export const unlockRecordedDaemon = (input: UnlockDaemonInput): Effect.Effect<UnlockDaemonResult> =>
  reportingStartLockRelease(
    (holdStartLock) => unlockHoldingStartLock(input, holdStartLock),
    startLockReleaseFailed,
  );

const admissionSocketOf = (child: ChildProcess): Socket | undefined => {
  const stream = child.stdio[admissionDescriptorSlot];
  return stream instanceof Socket ? stream : undefined;
};

interface DaemonRunning {
  readonly kind: 'daemon-running';
}

interface ReleaseUnrecorded {
  readonly kind: 'release-unrecorded';
  readonly refusal: StateRefusal;
}

export interface PreparedDaemon extends HistoryWarning {
  readonly spawned: boolean;
  readonly admission:
    | AdmissionDecision
    | AdmissionFailure
    | UnlockRefused
    | DaemonRunning
    | ReleaseUnrecorded
    | StartLockRetained;
  readonly child: ChildProcess | undefined;
}

const daemonRunning: PreparedDaemon = {
  spawned: false,
  admission: { kind: 'daemon-running' },
  child: undefined,
};

const unavailable = (detail: string, spawned = false, child?: ChildProcess): PreparedDaemon => ({
  spawned,
  admission: { kind: 'unavailable', detail },
  child,
});

export type SpawnDaemon = (input: SpawnInput) => Effect.Effect<SpawnedDaemon, unknown>;

const withValidHumanId = (
  admission: AdmissionDecision | AdmissionFailure,
): AdmissionDecision | AdmissionFailure => {
  if (admission.kind !== 'initialized') return admission;
  return isValidHumanId(admission.humanId)
    ? admission
    : { kind: 'unavailable', detail: 'unexpected admission response' };
};

interface AdmittedLaunch {
  readonly prepared: PreparedDaemon;
  readonly failure?: RecordedStartFailureReason;
}

const admitOnLaunchedDaemon = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly unlockPassphrase: Buffer;
  readonly publicKey: Uint8Array;
  readonly held: NoDaemon;
  readonly spawnDaemon: SpawnDaemon;
  readonly onDaemonKept: ((daemon: PreparedDaemon) => void) | undefined;
}): Effect.Effect<AdmittedLaunch, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { stateDirectory } = input.held;
      const { daemon, keep } = yield* launchedChild(input.held, (logDescriptor) =>
        input.spawnDaemon({
          env: input.env,
          stateDirectory,
          logDescriptor,
          unlockPassphrase: input.unlockPassphrase,
        }),
      );
      const { child, startup } = daemon;
      const admissionSocket = admissionSocketOf(child);
      if (admissionSocket === undefined) {
        return {
          prepared: unavailable('enrollment admission descriptor is unavailable', true, child),
        };
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (!admissionSocket.destroyed) admissionSocket.destroy();
        }),
      );
      const abandon = (
        failure: RecordedStartFailureReason,
        admission: AdmissionFailure | UnlockRefused,
      ): AdmittedLaunch => ({ failure, prepared: { spawned: true, admission, child } });
      const exitedWith = (reason: DaemonExitReason): AdmittedLaunch =>
        abandon(reason, exitedDuringStartup(child, reason));
      const timedOut = (detail: string): AdmittedLaunch =>
        abandon('readiness_timeout', { kind: 'unavailable', detail });
      const exited = Effect.flatMap(startup, (said) =>
        said.kind === 'exited' ? Effect.succeed(said) : Effect.never,
      );
      let admissionClosed = false;
      const markClosed = (): void => {
        admissionClosed = true;
      };
      admissionSocket.once('end', markClosed);
      admissionSocket.once('error', markClosed);
      const answered = yield* Effect.raceFirst(
        requestAdmission(admissionSocket, input.publicKey).pipe(
          Effect.map((admission) => ({ kind: 'answered' as const, admission })),
        ),
        exited,
      );
      admissionSocket.off('end', markClosed);
      admissionSocket.off('error', markClosed);
      const settled =
        answered.kind === 'answered' && answered.admission.kind === 'unavailable' && admissionClosed
          ? Option.getOrElse(
              yield* Effect.timeoutOption(exited, startupExitGraceMs),
              () => answered,
            )
          : answered;
      if (settled.kind === 'exited') return exitedWith(settled.reason);
      const admission = withValidHumanId(settled.admission);
      if (admission.kind === 'unavailable') return timedOut(admission.detail);
      const said = yield* awaitStartup(daemon);
      if (said.kind === 'exited') return exitedWith(said.reason);
      if (said.kind === 'timed-out') return timedOut('daemon did not become ready');
      keep();
      const kept: PreparedDaemon = { spawned: true, admission, child };
      input.onDaemonKept?.(kept);
      return { prepared: kept };
    }),
  );

interface PrepareDaemonInput {
  readonly hold?: HoldDaemon<OccupiedDaemon> | undefined;
  readonly prepareLaunch?: ((held: NoDaemon) => void) | undefined;
  readonly recordRelease: (held: NoDaemon) => StateRefusal | undefined;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly readUnlockPassphrase: Effect.Effect<UnlockPassphraseRead>;
  readonly publicKey: Uint8Array;
  readonly host?: HostFacts;
  readonly onDaemonKept?: (daemon: PreparedDaemon) => void;
  readonly dependencies?: {
    readonly spawnDaemon?: SpawnDaemon;
  };
}

export const setupHoldOf = (
  layout: LocatedLayout,
  host: DaemonRunHost,
): HoldDaemon<OccupiedDaemon> | undefined => {
  const installation = UserInstallation.of(layout);
  return installation === undefined ? undefined : NoDaemon.onInstallation({ installation, host });
};

const launchForSetup = (
  input: PrepareDaemonInput,
  held: NoDaemon,
  unlockPassphrase: Buffer,
): Effect.Effect<AdmittedLaunch, unknown> =>
  Effect.gen(function* () {
    const refusal = yield* Effect.try({
      try: () => input.recordRelease(held),
      catch: (cause) => cause,
    });
    if (refusal !== undefined) {
      return {
        prepared: {
          spawned: false,
          admission: { kind: 'release-unrecorded' as const, refusal },
          child: undefined,
        },
      };
    }
    yield* Effect.try({
      try: () => recordEncryptedFileCustody(held),
      catch: (cause) =>
        cause instanceof DaemonLockLost ? cause : new CustodyRecordUnwritable({ cause }),
    });
    yield* Effect.try({ try: () => input.prepareLaunch?.(held), catch: (cause) => cause });
    return yield* admitOnLaunchedDaemon({
      env: input.env,
      unlockPassphrase,
      publicKey: input.publicKey,
      held,
      spawnDaemon: input.dependencies?.spawnDaemon ?? spawnEnrollmentDaemon,
      onDaemonKept: input.onDaemonKept,
    });
  }).pipe(
    Effect.catch(
      (cause: unknown): Effect.Effect<AdmittedLaunch, unknown> =>
        cause instanceof ReleaseFilesMissing
          ? Effect.succeed({
              failure: 'release_files_missing',
              prepared: unavailable(cause.message),
            })
          : Effect.fail(cause),
    ),
  );

const prepareHoldingStartLock = (
  input: PrepareDaemonInput,
  holdStartLock: HoldStartLock,
): Effect.Effect<PreparedDaemon> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (!isDaemonProcessOwnershipSupported(input.platform)) {
        return unavailable(unsupportedProcessOwnership);
      }
      const layout = resolveRunningInstallationLayout({ platform: input.platform, env: input.env });
      if (layout.kind !== 'located') return unavailable(installationPathsDetail(layout));
      yield* Effect.try({
        try: () => mkdirSync(layout.stateDirectory, { recursive: true, mode: 0o700 }),
        catch: (cause) => new StateDirectoryUncreatable({ cause }),
      });
      const lock = yield* holdStartLock(layout.stateDirectory);
      if (lock.kind === 'busy') return unavailable(startInProgressDetail);
      if (lock.kind === 'start-lock-unavailable') return unavailable(lock.detail);
      const host = hostFactsOf(input);
      const hold = input.hold ?? setupHoldOf(layout, host);
      if (hold === undefined) return unavailable(systemProfileOnly.detail);
      const recordsHistory = input.hold === undefined;
      const occupiedBy = (occupied: OccupiedDaemon): PreparedDaemon => {
        if (occupied.kind === 'runs') return daemonRunning;
        const { found, step } = explainOccupied(occupied, input.platform);
        return unavailable(`${found}. ${step}, then run setup again`);
      };
      const before = yield* Effect.scoped(
        Effect.map(hold, (presence) => (presence.kind === 'absent' ? undefined : presence)),
      );
      if (before !== undefined) return occupiedBy(before);
      return yield* withUnlockPassphrase(
        input.readUnlockPassphrase,
        (message): PreparedDaemon => ({
          spawned: false,
          admission: { kind: 'unlock-refused', message },
          child: undefined,
        }),
        (unlockPassphrase) =>
          Effect.gen(function* () {
            const launch = Effect.scoped(
              Effect.flatMap(
                hold,
                (presence): Effect.Effect<AdmittedLaunch, unknown> =>
                  presence.kind === 'absent'
                    ? launchForSetup(input, presence.held, unlockPassphrase)
                    : Effect.succeed({ prepared: occupiedBy(presence) }),
              ),
            );
            const launched = yield* recordsHistory
              ? recordingInterruption(hold, host, launch)
              : launch;
            const { failure, prepared } = launched;
            if (failure === undefined || !recordsHistory) return prepared;
            return { ...prepared, ...(yield* recordFailure(hold, host, failure)) };
          }),
      );
    }),
  ).pipe(
    Effect.catch((cause: unknown) =>
      Effect.succeed(unavailable(cause instanceof Error ? cause.message : 'daemon launch failed')),
    ),
  );

export const prepareDaemonAdmission = (input: PrepareDaemonInput): Effect.Effect<PreparedDaemon> =>
  reportingStartLockRelease(
    (holdStartLock) => prepareHoldingStartLock(input, holdStartLock),
    (prepared, failure): PreparedDaemon => ({
      ...prepared,
      admission: prepared.spawned
        ? {
            kind: 'start-lock-release-failed',
            detail: failure.detail,
            retainedStartLock: failure.retained,
          }
        : { kind: 'unavailable', detail: failure.detail },
    }),
  );

export const daemonReachability = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly ready: boolean; readonly detail: string }> =>
  Effect.gen(function* () {
    const layout = resolveRunningInstallationLayout({ platform: input.platform, env: input.env });
    if (layout.kind !== 'located') return { ready: false, detail: installationPathsDetail(layout) };
    if (yield* daemonAnswers(layout)) return { ready: true, detail: '' };
    return { ready: false, detail: runtimeSocketUnavailable };
  });
