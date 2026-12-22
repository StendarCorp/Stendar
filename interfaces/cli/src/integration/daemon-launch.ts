import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { Readable } from 'node:stream';
import {
  ClientProtocolError,
  nothingListensAt,
  type ListenerObservation,
} from '@stendar/client-protocol';
import {
  createInstallationClient,
  daemonLogOpenFlags,
  daemonLogPath,
  daemonStartupFailureByteLimit,
  enrollmentClientPath,
  hasEnrolledReceipt,
  nothingAcceptsAtUserSocket,
  ownRuntimeLockMarker,
  parseDaemonStartupFailure,
  readDaemonRunHistory,
  readDaemonRunRecord,
  readEnrollmentClient,
  recordEncryptedFileCustody,
  requestAdmission,
  reportDaemonRun,
  runtimeLockMarkerPath,
  type AdmissionDecision,
  type AdmissionFailure,
  type DaemonRunHost,
  type DaemonRunRecord,
  type LaunchedDaemonRunRecord,
  type DaemonRunReport,
  type DaemonEndpointObservation,
  type DaemonRunState,
  type NoProcessRunState,
  type FailedToStart,
  type DaemonStartupFailureReason,
  type HostBootIdentity,
  type ReadDaemonRunRecord,
  type ReadEnrollmentClient,
  type RecordedStartFailureReason,
  type StartFailureReason,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import {
  signalProcess,
  signalUnconfirmedProcess,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';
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
  defaultHostFacts,
  windowsMountRefusal,
  type HostFacts,
  type MountRefusal,
} from './host-platform.js';
import { installationPathsDetail } from './endpoints.js';
import {
  covers,
  detailsOf,
  findingOf,
  groundOf,
  observeListener,
  openRunLedger,
  processesLeft,
  recordGoOn,
  reportQuiet,
  runsLeft,
  settleDaemon,
  type DaemonPlace,
  type LaunchGround,
  type ObserveListener,
  type Quiet,
  type RunLedger,
  type SomeUnsettled,
  type Unsettled,
} from './daemon-presence.js';
import { errnoCodeOf } from './errno.js';
import { isValidHumanId } from './enrolled-human.js';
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

const startFailureMessages = {
  unlock_passphrase_rejected: unlockPassphraseRejectedMessage,
  custody_file_missing: daemonExited('custody_file_missing'),
  custody_unavailable: daemonExited('custody_unavailable'),
  installation_occupied: daemonExited('installation_occupied'),
  legacy_state_layout: daemonExited('legacy_state_layout'),
  migration_blocked: `${daemonExited('migration_blocked')} ${blockedMigrationStep}`,
  lineage_mismatch: daemonExited('lineage_mismatch'),
  untyped: daemonExited('untyped'),
  release_files_missing: 'The daemon release files are missing.',
  socket_in_use: 'Another process holds the daemon socket.',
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

export type StartFailed =
  | {
      readonly kind: 'start-failed';
      readonly reason: Exclude<StartFailedReason, 'release_files_missing'>;
    }
  | {
      readonly kind: 'start-failed';
      readonly reason: 'release_files_missing';
      readonly detail: string;
    };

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

const releaseStartupFailureStream = (child: ChildProcess): Effect.Effect<void> =>
  Effect.sync(() => destroyStartupFailureStream(startupFailureStreamOf(child)));

const startupFailureStreamEnds = ['close', 'end', 'error'] as const;

const collectStartupFailure = (child: ChildProcess): Effect.Effect<Buffer | undefined> => {
  const stream = startupFailureStreamOf(child);
  if (stream === undefined) return Effect.succeed(undefined);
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
  return drained.pipe(
    Effect.timeoutOption(startupFailureDrainMs),
    Effect.andThen(Effect.sync(() => destroyStartupFailureStream(stream))),
    Effect.map(() => (overflowed ? undefined : Buffer.concat(chunks))),
  );
};

export interface SpawnedDaemon {
  readonly child: ChildProcess;
  readonly startupFailure: Effect.Effect<Buffer | undefined>;
}

export const startCollectingStartupFailure = (child: ChildProcess): SpawnedDaemon => ({
  child,
  startupFailure: collectStartupFailure(child),
});

const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

const daemonExitDetail = (child: ChildProcess): string =>
  `daemon exited ${String(child.exitCode ?? child.signalCode)}`;

const startupExit = (
  child: ChildProcess,
  handoff: Effect.Effect<Buffer | undefined>,
): Effect.Effect<DaemonExitReason> =>
  Effect.callback<void>((resume) => {
    if (hasExited(child)) {
      resume(Effect.void);
      return;
    }
    const onExit = (): void => resume(Effect.void);
    child.once('exit', onExit);
    return Effect.sync(() => child.off('exit', onExit));
  }).pipe(
    Effect.andThen(handoff),
    Effect.map((bytes) => {
      if (bytes === undefined) return 'untyped';
      const failure = parseDaemonStartupFailure(bytes);
      return failure.kind === 'reason' ? failure.reason : 'untyped';
    }),
  );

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

type Readiness =
  | { readonly kind: 'ready' }
  | { readonly kind: 'not-ready' }
  | { readonly kind: 'exited'; readonly reason: DaemonExitReason };

const exitOf = (
  child: ChildProcess,
  handoff: Effect.Effect<Buffer | undefined>,
): Effect.Effect<Readiness> =>
  startupExit(child, handoff).pipe(Effect.map((reason) => ({ kind: 'exited' as const, reason })));

const awaitReadiness = (
  child: ChildProcess,
  handoff: Effect.Effect<Buffer | undefined>,
  ready: Effect.Effect<boolean>,
): Effect.Effect<Readiness> =>
  Effect.raceFirst(
    ready.pipe(Effect.map((isReady): Readiness => ({ kind: isReady ? 'ready' : 'not-ready' }))),
    exitOf(child, handoff),
  ).pipe(
    Effect.flatMap((readiness) =>
      readiness.kind !== 'exited' && hasExited(child)
        ? exitOf(child, handoff)
        : Effect.succeed(readiness),
    ),
  );

const answersOn = (socketPath: string): Effect.Effect<boolean> =>
  Effect.map(
    defectOnRejection(() => observeListener(socketPath)),
    (listener) => listener.kind === 'answers',
  );

const serviceStatePollRounds = 10;

export type ServiceStartWait = 'ready' | 'locked' | 'stopped' | 'timed-out';

export const waitForServiceStart = <E>(input: {
  readonly trustRecordPath: string;
  readonly socketPath: string;
  readonly locked: () => boolean;
  readonly stopped: Effect.Effect<boolean, E>;
}): Effect.Effect<ServiceStartWait, E> =>
  Effect.gen(function* () {
    const deadline = Date.now() + readyTimeoutMs;
    for (let round = 1; Date.now() < deadline; round += 1) {
      if (existsSync(input.trustRecordPath) && (yield* answersOn(input.socketPath))) {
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

export const waitForInstallationFiles = (input: {
  readonly trustRecordPath: string;
  readonly socketPath: string;
}): Effect.Effect<boolean> =>
  Effect.map(
    waitForServiceStart({
      ...input,
      locked: () => false,
      stopped: Effect.succeed(false),
    }),
    (waited) => waited === 'ready',
  );

export interface SpawnInput {
  readonly env: NodeJS.ProcessEnv;
  readonly stateDirectory: string;
  readonly unlockPassphrase: Buffer;
}

export interface LockedSpawnInput {
  readonly env: NodeJS.ProcessEnv;
  readonly stateDirectory: string;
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
    Effect.scoped(
      Effect.gen(function* () {
        yield* launchIo('create the state folder', () => {
          mkdirSync(input.stateDirectory, { recursive: true, mode: 0o700 });
        });
        const logFd = yield* Effect.acquireRelease(
          launchIo('open the daemon log', () =>
            openSync(daemonLogPath(input.stateDirectory), daemonLogOpenFlags, 0o600),
          ),
          (fd) => Effect.sync(() => closeSync(fd)),
        );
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
          startCollectingStartupFailure(
            spawn(launch.command, [...launch.args], {
              cwd: input.stateDirectory,
              env: account === undefined ? env : { ...env, HOME: account.home },
              stdio: ['ignore', 'ignore', logFd, handedSlot, handedSlot, 'pipe'],
              detached: true,
              ...(account === undefined ? {} : { uid: account.uid, gid: account.gid }),
            }),
          ),
        );
        const { child } = spawned;
        child.on('error', () => undefined);
        if (!locked) handUnlockPassphrase(child, input.unlockPassphrase);
        return spawned;
      }),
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

const failedToStart = (reason: RecordedStartFailureReason): FailedToStart => ({
  kind: 'failed_to_start',
  reason,
});

class DaemonRunRecordUnwritable extends Error {
  override readonly name = 'DaemonRunRecordUnwritable';

  constructor(options: ErrorOptions) {
    super('daemon run record could not be written', options);
  }
}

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

export type StartLockAttempt =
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

const recoverUnwritableRecord =
  <A>(onUnwritable: (detail: string) => A) =>
  <B, E, R>(effect: Effect.Effect<B, E, R>): Effect.Effect<A | B, E, R> =>
    effect.pipe(
      Effect.catchDefect((defect) =>
        defect instanceof DaemonRunRecordUnwritable
          ? Effect.succeed(onUnwritable(defect.message))
          : Effect.die(defect),
      ),
    );

const recordRun = (
  ledger: RunLedger,
  record: DaemonRunRecord,
): Effect.Effect<void, DaemonRunRecordUnwritable> => keepingRecord(() => ledger.write(record));

const keepingRecord = <A>(work: () => A): Effect.Effect<A, DaemonRunRecordUnwritable> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(work());
    } catch (cause) {
      return cause instanceof TypeError
        ? Effect.die(cause)
        : Effect.fail(new DaemonRunRecordUnwritable({ cause }));
    }
  });

const recordUnlaunchedRun = (
  ledger: RunLedger,
  host: DaemonRunHost,
  reason: RecordedStartFailureReason,
): Effect.Effect<void, DaemonRunRecordUnwritable> =>
  recordRun(ledger, {
    version: 'daemon-process.v1',
    boot: host.bootIdentity(),
    startedAt: new Date().toISOString(),
    end: failedToStart(reason),
  });

type WarnUnsettled = (unsettled: SomeUnsettled) => void;

type BeforeLaunch =
  | { readonly kind: 'free'; readonly ground: LaunchGround }
  | { readonly kind: 'running'; readonly pid: number }
  | { readonly kind: 'socket-in-use' };

const beforeLaunch = (input: {
  readonly lock: HeldProcessLock;
  readonly place: DaemonPlace;
  readonly host: HostFacts;
  readonly observeListener: ObserveListener | undefined;
}): Effect.Effect<BeforeLaunch, DaemonRunRecordUnwritable> =>
  Effect.gen(function* () {
    const { lock, place, host } = input;
    const presence = yield* defectOnRejection(() => settleDaemon(input));
    if (presence.kind === 'runs') return { kind: 'running' as const, pid: presence.run.pid };
    if (
      presence.kind === 'unsettled' &&
      presence.unsettled.some((item) => item.what === 'socket' && item.evidence === 'answers')
    ) {
      const ledger = yield* keepingRecord(() => openRunLedger({ lock, place, ground: presence }));
      yield* recordUnlaunchedRun(ledger, host, 'socket_in_use');
      return { kind: 'socket-in-use' as const };
    }
    return { kind: 'free' as const, ground: presence };
  });

const launchedRun = (
  child: ChildProcess,
  host: DaemonRunHost,
): Omit<LaunchedDaemonRunRecord, 'end'> | undefined => {
  if (child.pid === undefined) return undefined;
  const startTimeTicks = host.processStartTime(child.pid);
  if (startTimeTicks === undefined) return undefined;
  return {
    version: 'daemon-process.v1',
    boot: host.bootIdentity(),
    pid: child.pid,
    startTimeTicks,
    startedAt: new Date().toISOString(),
  };
};

export type HeldStopResult =
  | ({ readonly kind: 'stopped'; readonly pid: number } & Quiet)
  | ({ readonly kind: 'not-running' } & Quiet)
  | { readonly kind: 'exit-timeout'; readonly pid: number }
  | { readonly kind: 'unsettled'; readonly unsettled: SomeUnsettled; readonly signalled: boolean }
  | StartLockUnavailable
  | { readonly kind: 'unavailable'; readonly detail: string };

export interface StopStartLockReleaseFailed extends StartLockReleaseFailed {
  readonly error: string;
  readonly stop: HeldStopResult;
}

export type StopDaemonResult = HeldStopResult | StopStartLockReleaseFailed;

export const stopOutcomeOf = (result: StopDaemonResult): HeldStopResult =>
  result.kind === 'start-lock-release-failed' ? result.stop : result;

export interface StopDaemonDependencies {
  readonly bootIdentity: () => HostBootIdentity;
  readonly readStartTimeTicks: (pid: number) => string | undefined;
  readonly signal: (target: RecordedProcess, signal: NodeJS.Signals) => void;
  readonly signalUnconfirmed: (pid: number, signal: NodeJS.Signals) => void;
  readonly observeListener: ObserveListener;
  readonly sleep: (milliseconds: number) => Effect.Effect<void>;
  readonly writeRunRecord?: (stateDirectory: string, record: DaemonRunRecord) => void;
}

const defaultStopDependencies: StopDaemonDependencies = {
  bootIdentity: defaultHostFacts.bootIdentity,
  readStartTimeTicks: defaultHostFacts.processStartTime,
  signal: (target, signal) => {
    signalProcess(target, signal);
  },
  signalUnconfirmed: (pid, signal) => {
    signalUnconfirmedProcess(pid, signal);
  },
  observeListener,
  sleep: (milliseconds) => Effect.sleep(`${milliseconds} millis`),
};

interface StopDaemonInput {
  readonly place: DaemonPlace;
  readonly despite?: readonly string[];
  readonly alsoUnsettled?: readonly Unsettled[];
  readonly dependencies?: Partial<StopDaemonDependencies>;
  readonly waitMilliseconds?: number;
}

const stopRecordedProcesses = (
  input: StopDaemonInput & { readonly lock: HeldProcessLock },
): Effect.Effect<HeldStopResult, DaemonRunRecordUnwritable> =>
  Effect.gen(function* () {
    const { lock, place } = input;
    const { stateDirectory } = place;
    const despite = input.despite ?? [];
    const dependencies = { ...defaultStopDependencies, ...input.dependencies };
    const host = {
      bootIdentity: dependencies.bootIdentity,
      processStartTime: dependencies.readStartTimeTicks,
    };
    const left = processesLeft(stateDirectory, host);
    const targets = left.filter(
      (item) => item.evidence === 'there' || despite.includes(findingOf(item)),
    );
    const chosen = targets.filter(({ evidence }) => evidence === 'unconfirmed');
    if (chosen.length > 0) {
      yield* keepingRecord(() =>
        recordGoOn({ lock, stateDirectory, command: 'stop', despite: chosen, left }),
      );
    }
    for (const { run, evidence } of targets) {
      if (evidence === 'there') {
        dependencies.signal({ pid: run.pid, startTime: run.startTimeTicks }, 'SIGTERM');
      } else {
        dependencies.signalUnconfirmed(run.pid, 'SIGTERM');
      }
    }
    const targetRuns = targets.map(({ run }) => run);
    const stillLeft = () => runsLeft(targetRuns, host);
    const deadline = Date.now() + (input.waitMilliseconds ?? daemonExitWaitMs);
    while (targets.length > 0 && stillLeft().length > 0 && Date.now() < deadline) {
      yield* dependencies.sleep(25);
    }
    const remaining = stillLeft().find(
      (item) => item.evidence === 'there' || despite.includes(findingOf(item)),
    );
    if (remaining !== undefined) return { kind: 'exit-timeout' as const, pid: remaining.run.pid };
    const presence = groundOf(
      yield* defectOnRejection(() =>
        settleDaemon({
          lock,
          place,
          host,
          observeListener: dependencies.observeListener,
          seen: left.map(({ run }) => run),
          alsoUnsettled: input.alsoUnsettled ?? [],
        }),
      ),
    );
    const [target] = targets;
    if (presence.kind === 'unsettled') {
      return {
        kind: 'unsettled' as const,
        unsettled: presence.unsettled,
        signalled: target !== undefined,
      };
    }
    if (target === undefined) {
      return yield* keepingRecord(() =>
        reportQuiet({ lock, proof: presence.proof, value: { kind: 'not-running' as const } }),
      );
    }
    const kept = readDaemonRunRecord(stateDirectory);
    const latest = kept.kind === 'present' && 'pid' in kept.record ? kept.record : undefined;
    return yield* keepingRecord(() =>
      reportQuiet({
        lock,
        proof: presence.proof,
        value: { kind: 'stopped' as const, pid: target.run.pid },
        stopped:
          latest?.end.kind === 'started' && targets.some(({ run }) => run.pid === latest.pid)
            ? latest
            : undefined,
        writeRunRecord: dependencies.writeRunRecord,
      }),
    );
  });

const stopHoldingStartLock = (
  input: StopDaemonInput,
  holdStartLock: HoldStartLock,
): Effect.Effect<HeldStopResult> =>
  Effect.scoped(
    Effect.gen(function* () {
      const lock = yield* holdStartLock(input.place.stateDirectory);
      if (lock.kind === 'busy')
        return { kind: 'unavailable' as const, detail: startInProgressDetail };
      if (lock.kind === 'start-lock-unavailable') return lock;
      return yield* stopRecordedProcesses({ ...input, lock: lock.lock });
    }),
  ).pipe(
    Effect.catch((unwritable: DaemonRunRecordUnwritable) =>
      Effect.succeed({ kind: 'unavailable' as const, detail: unwritable.message }),
    ),
    exitingOnTermination,
  );

const stopLockReleaseFailed = (
  stop: HeldStopResult,
  failure: StartLockReleaseFailure,
): StopStartLockReleaseFailed => ({
  kind: 'start-lock-release-failed',
  detail: failure.detail,
  error: failure.error,
  stop,
});

export const stopRecordedDaemon = (input: StopDaemonInput): Effect.Effect<StopDaemonResult> =>
  reportingStartLockRelease(
    (holdStartLock) => stopHoldingStartLock(input, holdStartLock),
    stopLockReleaseFailed,
  );

export const stopRecordedDaemonUnderRetainedLock = (
  input: StopDaemonInput,
  retained: RetainedStartLock,
): Effect.Effect<StopDaemonResult> =>
  reportingStartLockRelease(
    (holdStartLock) => stopHoldingStartLock(input, holdStartLock),
    (stopped) => stopped,
    retakingStartLock(retained),
  );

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
  if (trustUnread !== undefined) return `${trustUnread}, so the daemon socket was not checked`;
  if (cause instanceof Error && cause.name === 'AbortError') {
    return `the daemon socket did not answer within ${String(livenessTimeoutMs / 1_000)} seconds`;
  }
  const reason = cause instanceof Error ? `${cause.message}${errnoSuffix(cause)}` : 'unknown error';
  return `the daemon socket gave no answer: ${reason}`;
};

const unansweredEndpoint = (endpoint: DaemonEndpoint, cause: unknown): DaemonEndpointObservation =>
  nothingListensAt(endpoint.socketPath, cause)
    ? { kind: 'absent' }
    : { kind: 'unknown', detail: inconclusiveDetail(cause) };

const observeEndpoint = (endpoint: DaemonEndpoint): Promise<DaemonEndpointObservation> =>
  boundedLiveness(endpoint).then(
    (): DaemonEndpointObservation => ({ kind: 'responding' }),
    (cause: unknown) => unansweredEndpoint(endpoint, cause),
  );

const listenerOf = (endpoint: DaemonEndpointObservation): ListenerObservation =>
  endpoint.kind === 'responding' ? { kind: 'answers' } : endpoint;

export const observeDaemonEndpoint = (
  endpoint: DaemonEndpoint,
): Promise<DaemonEndpointObservation> =>
  boundedLiveness(endpoint).then(
    (): DaemonEndpointObservation => ({ kind: 'responding' }),
    async (cause: unknown): Promise<DaemonEndpointObservation> => {
      const trustUnread = trustReadFailure(cause);
      if (trustUnread === undefined) return unansweredEndpoint(endpoint, cause);
      const absent = await nothingAcceptsAtUserSocket({
        socketPath: endpoint.socketPath,
        signal: AbortSignal.timeout(livenessTimeoutMs),
      });
      return absent
        ? { kind: 'absent' }
        : {
            kind: 'unknown',
            detail: `${trustUnread}, so the daemon socket could not be identified`,
          };
    },
  );

export interface RecordedDaemonRun {
  readonly endpoint: DaemonEndpointObservation;
  readonly record: ReadDaemonRunRecord;
  readonly report: DaemonRunReport;
}

export const checkRecordedDaemon = async <Layout extends DaemonPlace & DaemonEndpoint>(
  layout: Layout,
  host: DaemonRunHost,
  observe: (layout: Layout) => Promise<DaemonEndpointObservation> = observeDaemonEndpoint,
): Promise<RecordedDaemonRun> => {
  const endpoint = await observe(layout);
  const history = readDaemonRunHistory(layout.stateDirectory);
  const report = reportDaemonRun({
    history,
    endpoint,
    host,
    runtimeLocked: () => ownRuntimeLockMarker(runtimeLockMarkerPath(layout.socketPath)),
  });
  return { endpoint, record: history.latest, report };
};

export const reportRecordedDaemonRun = async (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly host: DaemonRunHost;
}): Promise<DaemonRunReport> => {
  const layout = resolveRunningInstallationLayout({ platform: input.platform, env: input.env });
  if (layout.kind !== 'located') {
    return {
      kind: 'unknown',
      why: 'record_unreadable',
      bootIdentity: input.host.bootIdentity().kind,
    };
  }
  return (await checkRecordedDaemon(layout, input.host)).report;
};

type WaitForReady = (input: {
  readonly trustRecordPath: string;
  readonly socketPath: string;
}) => Effect.Effect<boolean>;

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
  readonly warnUnsettled: WarnUnsettled;
  readonly dependencies?: {
    readonly spawnDaemon?: SpawnDaemon;
    readonly observeListener?: ObserveListener;
    readonly waitForReady?: WaitForReady;
  };
}

type StartUnlock =
  | {
      readonly readUnlockPassphrase: Effect.Effect<UnlockPassphraseRead>;
      readonly locked?: never;
    }
  | { readonly locked: true; readonly readUnlockPassphrase?: never };

type StartDaemonInput = StartDaemonBase & StartUnlock;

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
  | StartFailed
  | { readonly kind: 'unavailable'; readonly detail: string };

type SpawnWitness = { spawned: 'nothing' | 'spawning' | ChildProcess };

type LaunchedProcess = 'none' | 'exited' | 'may-run';

interface LaunchAttempt {
  readonly result: LaunchResult;
  readonly process: LaunchedProcess;
}

const launchedProcessOf = (witness: SpawnWitness): LaunchedProcess => {
  const { spawned } = witness;
  if (spawned === 'nothing') return 'none';
  if (spawned === 'spawning') return 'may-run';
  return hasExited(spawned) ? 'exited' : 'may-run';
};

const spawnCreatedNoProcess = (cause: unknown): boolean =>
  cause instanceof ReleaseFilesMissing || cause instanceof DaemonLaunchIoFailed;

const lockMarkerOf = (layout: LocatedLayout): string => runtimeLockMarkerPath(layout.socketPath);

const runsLocked = (layout: LocatedLayout): boolean => ownRuntimeLockMarker(lockMarkerOf(layout));

const waitForLockMarker = (markerPath: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (ownRuntimeLockMarker(markerPath)) return true;
      yield* Effect.sleep('50 millis');
    }
    return false;
  });

export type SpawnLockedDaemon = (input: LockedSpawnInput) => Effect.Effect<SpawnedDaemon, unknown>;

interface LaunchDependencies {
  readonly spawnDaemon?: SpawnDaemon;
  readonly spawnLockedDaemon?: SpawnLockedDaemon;
  readonly waitForReady?: WaitForReady;
}

const launchDaemon = (input: {
  readonly layout: LocatedLayout;
  readonly host: HostFacts;
  readonly env: NodeJS.ProcessEnv;
  readonly launch: Launch;
  readonly dependencies: LaunchDependencies | undefined;
  readonly witness?: SpawnWitness;
  readonly lock: HeldProcessLock;
  readonly ground: LaunchGround;
}): Effect.Effect<LaunchResult, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layout, host, lock, ground } = input;
      const ledger = yield* keepingRecord(() => openRunLedger({ lock, place: layout, ground }));
      const witness = input.witness ?? { spawned: 'nothing' };
      const spawnInput = { env: input.env, stateDirectory: layout.stateDirectory };
      if (input.launch.kind === 'locked') {
        const markerPath = lockMarkerOf(layout);
        yield* Effect.try({
          try: () => rmSync(markerPath, { force: true }),
          catch: (cause) => cause,
        });
      }
      witness.spawned = 'spawning';
      const spawned = yield* (
        input.launch.kind === 'locked'
          ? (input.dependencies?.spawnLockedDaemon ?? spawnEnrollmentDaemon)({
              ...spawnInput,
              locked: true,
            })
          : (input.dependencies?.spawnDaemon ?? spawnEnrollmentDaemon)({
              ...spawnInput,
              unlockPassphrase: input.launch.unlockPassphrase,
            })
      ).pipe(
        Effect.tap(({ child }) =>
          Effect.sync(() => {
            witness.spawned = child;
          }),
        ),
        Effect.tapError((cause: unknown) =>
          Effect.sync(() => {
            if (spawnCreatedNoProcess(cause)) witness.spawned = 'nothing';
          }),
        ),
        Effect.map((daemon) => ({ kind: 'spawned' as const, daemon })),
        Effect.catch((cause: unknown) =>
          cause instanceof ReleaseFilesMissing
            ? Effect.succeed({ kind: 'release-files-missing' as const, detail: cause.message })
            : Effect.fail(cause),
        ),
      );
      if (spawned.kind === 'release-files-missing') {
        const failure: StartFailed = {
          kind: 'start-failed',
          reason: 'release_files_missing',
          detail: spawned.detail,
        };
        yield* recordUnlaunchedRun(ledger, host, failure.reason);
        return failure;
      }
      const { child, startupFailure: handoff } = spawned.daemon;
      child.unref();
      yield* Effect.addFinalizer(() => releaseStartupFailureStream(child));
      const run = launchedRun(child, host);
      if (run === undefined) {
        yield* stopChild(child);
        return { kind: 'unavailable' as const, detail: 'daemon process identity is unavailable' };
      }
      let recorded = false;
      let failure: Exclude<RecordedStartFailureReason, 'release_files_missing'> = 'untyped';
      yield* Effect.addFinalizer(() =>
        recorded
          ? Effect.void
          : stopChild(child).pipe(
              Effect.andThen(
                Effect.suspend(() => recordRun(ledger, { ...run, end: failedToStart(failure) })),
              ),
              Effect.orDie,
            ),
      );
      const readiness = yield* awaitReadiness(
        child,
        handoff,
        input.launch.kind === 'locked'
          ? waitForLockMarker(lockMarkerOf(layout))
          : (input.dependencies?.waitForReady ?? waitForInstallationFiles)({
              trustRecordPath: layout.trustRecordPath,
              socketPath: layout.socketPath,
            }),
      );
      if (readiness.kind !== 'ready') {
        failure = readiness.kind === 'exited' ? readiness.reason : 'readiness_timeout';
        return { kind: 'start-failed' as const, reason: failure };
      }
      if (host.processStartTime(run.pid) !== run.startTimeTicks) {
        return { kind: 'unavailable' as const, detail: 'daemon process identity is unavailable' };
      }
      yield* recordRun(ledger, { ...run, end: { kind: 'started' } });
      recorded = true;
      return { kind: 'started' as const, pid: run.pid };
    }),
  );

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
      const occupiedBy = (before: Exclude<BeforeLaunch, { readonly kind: 'free' }>) => {
        if (before.kind === 'socket-in-use') {
          return { kind: 'start-failed' as const, reason: 'socket_in_use' as const };
        }
        const { pid } = before;
        if (!runsLocked(layout)) {
          return input.locked === true
            ? { kind: 'running-unlocked' as const, pid }
            : { kind: 'already-running' as const, pid };
        }
        return input.locked === true
          ? { kind: 'already-locked' as const, pid }
          : { kind: 'running-locked' as const, pid };
      };
      const check = beforeLaunch({
        lock: lock.lock,
        place: layout,
        host,
        observeListener: input.dependencies?.observeListener,
      });
      const before = yield* check;
      if (before.kind !== 'free') return occupiedBy(before);
      const notSetUp = notSetUpReason(readEnrollmentClient(layout.configDirectory));
      if (notSetUp !== undefined) {
        return {
          kind: 'not-set-up' as const,
          reason: notSetUp,
          recordPath: enrollmentClientPath(layout.configDirectory),
        };
      }
      const launch = (next: Launch) =>
        Effect.gen(function* () {
          const now = yield* check;
          if (now.kind !== 'free') return occupiedBy(now);
          if (now.ground.kind === 'unsettled') input.warnUnsettled(now.ground.unsettled);
          return yield* launchDaemon({
            layout,
            host,
            env: input.env,
            launch: next,
            dependencies: input.dependencies,
            lock: lock.lock,
            ground: now.ground,
          });
        });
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
  ).pipe(
    Effect.catch(launchFailed),
    recoverUnwritableRecord((detail) => ({ kind: 'unavailable' as const, detail })),
    exitingOnTermination,
  );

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
  readonly despite?: readonly string[];
  readonly warnUnsettled: WarnUnsettled;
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
  | { readonly kind: 'not-running' }
  | { readonly kind: 'not-responding' }
  | { readonly kind: 'record-unreadable'; readonly unsettled: readonly Unsettled[] }
  | {
      readonly kind: 'run-state-unknown';
      readonly detail: string;
      readonly unsettled: readonly Unsettled[];
    }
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
  | ({ readonly runState: NoProcessRunState; readonly nothingRuns: true } & Quiet)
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

const launchesLeft = (attempts: readonly LaunchAttempt[]): readonly Unsettled[] =>
  attempts.some((attempt) => attempt.process === 'may-run')
    ? [{ what: 'launch', detail: 'a process that this command launched was not seen to exit' }]
    : [];

const decideAfterFailedRelock = (input: {
  readonly lock: HeldProcessLock;
  readonly layout: LocatedLayout;
  readonly host: HostFacts;
  readonly attempts: readonly [LaunchAttempt, LaunchAttempt];
}): Effect.Effect<AfterFailedRelock> =>
  Effect.gen(function* () {
    const { lock, layout, host } = input;
    const { endpoint, report } = yield* defectOnRejection(() =>
      checkRecordedDaemon(layout, host, observeEndpoint),
    );
    if (endpoint.kind === 'unknown') {
      return { runState: 'unknown', runStateDetail: endpoint.detail, nothingRuns: false } as const;
    }
    switch (report.kind) {
      case 'unknown':
        return report.why === 'record_unreadable'
          ? ({ runState: report.why, nothingRuns: false } as const)
          : ({ runState: 'unknown', runStateDetail: report.detail, nothingRuns: false } as const);
      case 'runs':
        return { runState: report.runState, nothingRuns: false } as const;
      case 'does-not-run': {
        const presence = groundOf(
          yield* defectOnRejection(() =>
            settleDaemon({
              lock,
              place: layout,
              host,
              recordExpected: true,
              alsoUnsettled: launchesLeft(input.attempts),
            }),
          ),
        );
        return presence.kind === 'absent'
          ? reportQuiet({
              lock,
              proof: presence.proof,
              value: { runState: report.runState, nothingRuns: true } as const,
            })
          : ({
              runState: 'unknown',
              runStateDetail: detailsOf(presence.unsettled),
              nothingRuns: false,
            } as const);
      }
    }
  }).pipe(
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
      const held = lock.lock;
      const despite = input.despite ?? [];
      const settle = (
        known: Pick<
          Parameters<typeof settleDaemon>[0],
          'alsoUnsettled' | 'observeListener' | 'seen'
        > = {},
      ) => defectOnRejection(() => settleDaemon({ lock: held, place: layout, host, ...known }));
      const { endpoint, report } = yield* defectOnRejection(() =>
        checkRecordedDaemon(layout, host),
      );
      switch (report.kind) {
        case 'unknown': {
          const presence = groundOf(
            yield* settle({ observeListener: () => Promise.resolve(listenerOf(endpoint)) }),
          );
          const unsettled = presence.kind === 'unsettled' ? presence.unsettled : [];
          if (unsettled.length > 0 && covers(despite, unsettled)) break;
          return report.why === 'record_unreadable'
            ? { kind: 'record-unreadable' as const, unsettled }
            : { kind: 'run-state-unknown' as const, detail: report.detail, unsettled };
        }
        case 'does-not-run':
          return { kind: 'not-running' as const };
        case 'runs':
          if (report.runState === 'running') return { kind: 'already-unlocked' as const };
          if (report.runState === 'not_responding') return { kind: 'not-responding' as const };
          break;
        default:
          return report satisfies never;
      }
      const launch = (next: Launch, ground: LaunchGround): Effect.Effect<LaunchAttempt> =>
        Effect.suspend(() => {
          const witness: SpawnWitness = { spawned: 'nothing' };
          return launchDaemon({
            layout,
            host,
            env: input.env,
            launch: next,
            dependencies: input.dependencies,
            witness,
            lock: held,
            ground,
          }).pipe(
            unlessInterrupted((cause) => ({
              kind: 'unavailable' as const,
              detail: failureDetail(cause),
            })),
            Effect.map((result) => ({ result, process: launchedProcessOf(witness) })),
          );
        });
      return yield* withUnlockPassphrase(
        input.readUnlockPassphrase,
        (message): UnlockDaemonResult => ({ kind: 'rejected', message }),
        (unlockPassphrase) =>
          Effect.gen(function* () {
            let stoppedLocked = false;
            if (report.kind === 'runs') {
              const stopped = yield* stopRecordedProcesses({
                lock: held,
                place: layout,
                dependencies: {
                  bootIdentity: host.bootIdentity,
                  readStartTimeTicks: host.processStartTime,
                },
              });
              if (stopped.kind === 'exit-timeout') {
                return {
                  kind: 'unavailable' as const,
                  detail: 'the locked daemon did not stop, so it is still locked',
                };
              }
              stoppedLocked =
                stopped.kind === 'stopped' || (stopped.kind === 'unsettled' && stopped.signalled);
            }
            const ground = groundOf(yield* settle());
            if (ground.kind === 'unsettled') {
              if (covers(despite, ground.unsettled)) {
                yield* keepingRecord(() =>
                  recordGoOn({
                    lock: held,
                    stateDirectory: layout.stateDirectory,
                    command: 'unlock',
                    despite: ground.unsettled,
                    left: ground.unsettled,
                  }),
                );
              } else if (stoppedLocked) {
                input.warnUnsettled(ground.unsettled);
              } else {
                return {
                  kind: 'run-state-unknown' as const,
                  detail: ground.unsettled[0].detail,
                  unsettled: ground.unsettled,
                };
              }
            }
            const unlocked = yield* launch({ kind: 'unlocked', unlockPassphrase }, ground);
            if (unlocked.result.kind === 'started') {
              return { kind: 'unlocked' as const, pid: unlocked.result.pid };
            }
            const failure = launchFailureOf(unlocked.result);
            const relocked = yield* launch(
              { kind: 'locked' },
              groundOf(yield* settle({ alsoUnsettled: launchesLeft([unlocked]) })),
            );
            if (relocked.result.kind === 'started') {
              return { kind: 'unlock-failed' as const, ...failure, relocked: true as const };
            }
            const relockFailure = launchFailureOf(relocked.result);
            const afterRelock = yield* decideAfterFailedRelock({
              lock: held,
              layout,
              host,
              attempts: [unlocked, relocked],
            });
            return {
              kind: 'unlock-failed' as const,
              ...failure,
              relocked: false as const,
              relockReason: relockFailure.reason,
              relockDetail: relockFailure.detail,
              ...afterRelock,
            };
          }),
      );
    }),
  ).pipe(
    Effect.catch(launchFailed),
    recoverUnwritableRecord((detail) => ({ kind: 'unavailable' as const, detail })),
    exitingOnTermination,
  );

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

export interface PreparedDaemon {
  readonly spawned: boolean;
  readonly admission:
    | AdmissionDecision
    | AdmissionFailure
    | UnlockRefused
    | DaemonRunning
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

type LaunchEnd =
  | { readonly kind: 'keep' }
  | { readonly kind: 'stop' }
  | {
      readonly kind: 'stop-and-record-failure';
      readonly run: Omit<LaunchedDaemonRunRecord, 'end'>;
      readonly reason: RecordedStartFailureReason;
    };

const withValidHumanId = (
  admission: AdmissionDecision | AdmissionFailure,
): AdmissionDecision | AdmissionFailure => {
  if (admission.kind !== 'initialized') return admission;
  return isValidHumanId(admission.humanId)
    ? admission
    : { kind: 'unavailable', detail: 'unexpected admission response' };
};

const admitOnLaunchedDaemon = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly unlockPassphrase: Buffer;
  readonly publicKey: Uint8Array;
  readonly stateDirectory: string;
  readonly ledger: RunLedger;
  readonly host: HostFacts;
  readonly spawnDaemon: SpawnDaemon;
  readonly ready: Effect.Effect<boolean>;
  readonly onDaemonKept: ((daemon: PreparedDaemon) => void) | undefined;
}): Effect.Effect<PreparedDaemon, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { child, startupFailure: handoff } = yield* input.spawnDaemon({
        env: input.env,
        stateDirectory: input.stateDirectory,
        unlockPassphrase: input.unlockPassphrase,
      });
      child.unref();
      const admissionSocket = admissionSocketOf(child);
      let launchEnd: LaunchEnd = { kind: 'stop' };
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          destroyStartupFailureStream(startupFailureStreamOf(child));
          if (admissionSocket !== undefined && !admissionSocket.destroyed)
            admissionSocket.destroy();
          switch (launchEnd.kind) {
            case 'keep':
              return Effect.void;
            case 'stop':
              return stopChild(child);
            case 'stop-and-record-failure':
              return stopChild(child).pipe(
                Effect.andThen(
                  recordRun(input.ledger, {
                    ...launchEnd.run,
                    end: failedToStart(launchEnd.reason),
                  }),
                ),
                Effect.orDie,
              );
          }
        }),
      );
      if (admissionSocket === undefined) {
        return unavailable('enrollment admission descriptor is unavailable', true, child);
      }
      const run = launchedRun(child, input.host);
      if (run === undefined) {
        return unavailable('daemon process identity is unavailable', true, child);
      }
      yield* recordRun(input.ledger, { ...run, end: { kind: 'started' } });
      const exited = startupExit(child, handoff).pipe(
        Effect.map((reason) => ({ kind: 'exited' as const, reason })),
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
      const abandon = (
        reason: RecordedStartFailureReason,
        admission: AdmissionFailure | UnlockRefused,
      ): PreparedDaemon => {
        launchEnd = { kind: 'stop-and-record-failure', run, reason };
        return { spawned: true, admission, child };
      };
      const exitedWith = (reason: DaemonExitReason): PreparedDaemon =>
        abandon(reason, exitedDuringStartup(child, reason));
      const timedOut = (detail: string): PreparedDaemon =>
        abandon('readiness_timeout', { kind: 'unavailable', detail });
      if (settled.kind === 'exited') return exitedWith(settled.reason);
      const admission = withValidHumanId(settled.admission);
      if (hasExited(child)) return exitedWith(yield* startupExit(child, handoff));
      if (admission.kind === 'unavailable') return timedOut(admission.detail);
      const readiness = yield* awaitReadiness(child, handoff, input.ready);
      if (readiness.kind === 'exited') return exitedWith(readiness.reason);
      if (readiness.kind === 'not-ready') return timedOut('daemon did not become ready');
      launchEnd = { kind: 'keep' };
      const kept: PreparedDaemon = { spawned: true, admission, child };
      input.onDaemonKept?.(kept);
      return kept;
    }),
  );

interface PrepareDaemonInput {
  readonly warnUnsettled: WarnUnsettled;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly readUnlockPassphrase: Effect.Effect<UnlockPassphraseRead>;
  readonly publicKey: Uint8Array;
  readonly host?: HostFacts;
  readonly onDaemonKept?: (daemon: PreparedDaemon) => void;
  readonly dependencies?: {
    readonly spawnDaemon?: SpawnDaemon;
    readonly waitForReady?: WaitForReady;
  };
}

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
      const check = beforeLaunch({
        lock: lock.lock,
        place: layout,
        host,
        observeListener: undefined,
      });
      const occupiedBy = (before: Exclude<BeforeLaunch, { readonly kind: 'free' }>) =>
        before.kind === 'running'
          ? daemonRunning
          : unavailable(startFailureMessage('socket_in_use'));
      const before = yield* check;
      if (before.kind !== 'free') return occupiedBy(before);
      return yield* withUnlockPassphrase(
        input.readUnlockPassphrase,
        (message): PreparedDaemon => ({
          spawned: false,
          admission: { kind: 'unlock-refused', message },
          child: undefined,
        }),
        (unlockPassphrase) =>
          Effect.gen(function* () {
            yield* Effect.try({
              try: () => recordEncryptedFileCustody(layout.configDirectory),
              catch: (cause) => new CustodyRecordUnwritable({ cause }),
            });
            const now = yield* check;
            if (now.kind !== 'free') return occupiedBy(now);
            const { ground } = now;
            if (ground.kind === 'unsettled') input.warnUnsettled(ground.unsettled);
            const ledger = yield* keepingRecord(() =>
              openRunLedger({ lock: lock.lock, place: layout, ground }),
            );
            return yield* admitOnLaunchedDaemon({
              env: input.env,
              unlockPassphrase,
              publicKey: input.publicKey,
              stateDirectory: layout.stateDirectory,
              ledger,
              host,
              spawnDaemon: input.dependencies?.spawnDaemon ?? spawnEnrollmentDaemon,
              ready: (input.dependencies?.waitForReady ?? waitForInstallationFiles)(layout),
              onDaemonKept: input.onDaemonKept,
            }).pipe(
              Effect.catch((cause: unknown) =>
                cause instanceof ReleaseFilesMissing
                  ? recordUnlaunchedRun(ledger, host, 'release_files_missing').pipe(
                      Effect.as(unavailable(cause.message)),
                    )
                  : Effect.fail(cause),
              ),
            );
          }),
      );
    }),
  ).pipe(
    Effect.catch((cause: unknown) =>
      Effect.succeed(unavailable(cause instanceof Error ? cause.message : 'daemon launch failed')),
    ),
    recoverUnwritableRecord(unavailable),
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
    if (yield* answersOn(layout.socketPath)) return { ready: true, detail: '' };
    return { ready: false, detail: runtimeSocketUnavailable };
  });
