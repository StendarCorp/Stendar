import type { ChildProcess } from 'node:child_process';
import { closeSync } from 'node:fs';
import { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { ClientProtocolError, nothingListensAt } from '@stendar/client-protocol';
import {
  createInstallationClient,
  daemonStartupFailureByteLimit,
  enrollmentClientPath,
  hasEnrolledReceipt,
  lookAtDaemon,
  lookAtOwnRuntimeLock,
  observeDaemonListener,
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
  type ClosedDirectory,
  type LostLock,
  type SystemEndpointOwner,
  endedRunState,
  resolveRunningInstallationLayout,
  lookThrough,
} from '@stendar/client-protocol/installation';
import {
  DaemonHold,
  UserInstallation,
  type ChangesMade,
  type LaunchTurn,
  type NoDaemon,
  type NothingRuns,
  type Occupied,
  type ObserveListener,
  type OccupiedInstallation,
  type SignalDaemon,
  type WhileNoDaemonRuns,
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
import {
  capitalized,
  inTheWaySentence,
  mayStillRun,
  closedDirectoryStep,
  type OccupiedDaemon,
} from './daemon-occupied.js';
import {
  askLaunchedDaemonToStop,
  createStateDirectory,
  endFailedLaunch,
  openLaunchLog,
  spawnDaemonProcess,
} from './installation-changes.js';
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
  readonly waitMilliseconds?: number | undefined;
}): Effect.Effect<ServiceStartWait, E> =>
  Effect.gen(function* () {
    const deadline = Date.now() + (input.waitMilliseconds ?? readyTimeoutMs);
    for (let round = 1; Date.now() < deadline; round += 1) {
      if (lookThrough(input.trustRecordPath).kind === 'present' && (yield* daemonAnswers(input))) {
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
  readonly turn: LaunchTurn;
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
          spawnDaemonProcess(input.turn, launch, {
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

const openedLog = (held: NoDaemon): Effect.Effect<number, DaemonLaunchIoFailed, Scope.Scope> =>
  Effect.acquireRelease(
    launchIo('open the daemon log', () => openLaunchLog(held)),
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
    endFailedLaunch(child, 'SIGTERM');
    if (yield* exitsWithin(child, daemonExitWaitMs)) return;
    endFailedLaunch(child, 'SIGKILL');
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
  readonly step?: string;
}

export const startLockReleaseFailedCode = 'start_lock_release_failed';

export interface StartLockReleaseFailed {
  readonly kind: 'start-lock-release-failed';
  readonly detail: string;
}

const untakenStartLock = (
  stateDirectory: string,
  detail: string,
  closed?: ClosedDirectory,
): StartLockUnavailable => ({
  kind: 'start-lock-unavailable',
  detail: `daemon start lock ${composedDaemonStartLockPath(stateDirectory)} could not be taken (${detail})`,
  ...(closed === undefined ? {} : { step: closedDirectoryStep(closed) }),
});

export const startLockUnavailableMessage = (
  { detail, step }: StartLockUnavailable,
  again: string,
): string => (step === undefined ? detail : `${detail}. ${step}, then run ${again} again.`);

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
      return untakenStartLock(stateDirectory, attempt.detail, attempt.closed);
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

const unwritableHistory = (cause: unknown): string =>
  `the daemon run history could not be updated${errnoSuffix(cause)}`;

interface HistoryWarning {
  readonly historyDetail?: string;
  readonly historyInTheWay?: OccupiedDaemon;
}

export const historyWarning = (
  { historyDetail, historyInTheWay }: HistoryWarning,
  platform: NodeJS.Platform,
): string | undefined => {
  if (historyDetail === undefined) return undefined;
  const warning = `${capitalized(historyDetail)}, so \`stendar daemon status\` may show an older run.`;
  return historyInTheWay === undefined
    ? warning
    : `${warning} ${inTheWaySentence(historyInTheWay, platform)}`;
};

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
  hold: DaemonHold<OccupiedDaemon>,
  host: DaemonRunHost,
  reason: RecordedStartFailureReason,
): Effect.Effect<HistoryWarning> =>
  Effect.map(
    hold.whileNoDaemonRuns((held) =>
      Effect.sync(() => keepHistory(() => recordFailedDaemonStart(held, { host, reason }))),
    ),
    (recorded): HistoryWarning => {
      if (recorded.kind === 'done') return recorded.value;
      const { occupied } = recorded;
      return occupied.kind === 'runs'
        ? {}
        : { historyDetail: unwritableHistory(undefined), historyInTheWay: occupied };
    },
  );

export type HeldStopResult =
  | ({ readonly kind: 'stopped'; readonly pid: number } & HistoryWarning & NothingRuns)
  | ({ readonly kind: 'not-running' } & NothingRuns)
  | { readonly kind: 'exit-timeout'; readonly pid: number }
  | Occupied<OccupiedDaemon>
  | StartLockUnavailable
  | { readonly kind: 'unavailable'; readonly detail: string };

interface StopStartLockReleaseFailed extends StartLockReleaseFailed {
  readonly error: string;
  readonly stop: HeldStopResult;
}

export type StopDaemonResult = HeldStopResult | StopStartLockReleaseFailed;

export const stopOutcomeOf = (result: StopDaemonResult): HeldStopResult =>
  result.kind === 'start-lock-release-failed' ? result.stop : result;

const stopPollMs = 25;

const mayEndWith =
  (pid: number | undefined) =>
  (occupied: OccupiedDaemon): boolean => {
    switch (occupied.kind) {
      case 'runs':
        return occupied.run.pid === pid;
      case 'lock-held':
      case 'lock-lost':
      case 'service-runs':
      case 'service-unsettled':
        return true;
      case 'service-lock':
        return occupied.lock.kind === 'lock-held';
      case 'lock-unreadable':
      case 'service-socket':
      case 'socket-answers':
      case 'socket-unsettled':
        return false;
    }
  };

export const claimWhenNothingRuns = <InTheWay, Claim extends NothingRuns>(input: {
  readonly hold: DaemonHold<InTheWay>;
  readonly claim: (held: NoDaemon) => Claim;
  readonly mayEnd: (occupied: NoInfer<InTheWay> | LostLock) => boolean;
  readonly waitMilliseconds?: number | undefined;
}): Effect.Effect<WhileNoDaemonRuns<InTheWay, Claim>> =>
  Effect.gen(function* () {
    const { hold, claim, mayEnd, waitMilliseconds = daemonExitWaitMs } = input;
    const deadline = Date.now() + waitMilliseconds;
    for (;;) {
      const answer = yield* hold.whileNoDaemonRuns((held) => Effect.sync(() => claim(held)));
      if (answer.kind === 'done') return answer;
      if (!mayEnd(answer.occupied) || Date.now() >= deadline) return answer;
      yield* Effect.sleep(stopPollMs);
    }
  });

interface StopWork {
  readonly hold: DaemonHold<OccupiedDaemon>;
  readonly waitMilliseconds?: number | undefined;
}

const waitForStop = (
  input: StopWork & {
    readonly pid: number;
    readonly recordsStop: boolean;
    readonly mayRun: () => boolean;
  },
): Effect.Effect<HeldStopResult> => {
  const { hold, pid, recordsStop, mayRun, waitMilliseconds } = input;
  const mayEnd = mayEndWith(pid);
  return Effect.map(
    claimWhenNothingRuns({
      hold,
      claim: (held) => {
        const history = recordsStop ? keepHistory(() => recordStoppedDaemon(held, pid)) : {};
        return held.vouch({ kind: 'stopped' as const, pid, ...history });
      },
      mayEnd,
      waitMilliseconds,
    }),
    (answer): HeldStopResult => {
      if (answer.kind === 'done') return answer.value;
      return mayEnd(answer.occupied) && mayRun() ? { kind: 'exit-timeout', pid } : answer;
    },
  );
};

type NotRunning = { readonly kind: 'not-running' } & NothingRuns;

type FoundInstallation = Occupied<OccupiedInstallation> | NotRunning;

const notRunning = (held: NoDaemon): NotRunning => held.vouch({ kind: 'not-running' });

const findDaemon = (
  hold: DaemonHold<OccupiedInstallation>,
  waitMilliseconds = 0,
): Effect.Effect<FoundInstallation> =>
  Effect.map(
    claimWhenNothingRuns({
      hold,
      claim: notRunning,
      mayEnd: ({ kind }) => kind === 'lock-lost',
      waitMilliseconds,
    }),
    (answer) => (answer.kind === 'done' ? answer.value : answer),
  );

const stopFound = (
  input: Omit<StopWork, 'hold'> & {
    readonly hold: DaemonHold<OccupiedInstallation>;
    readonly found: FoundInstallation;
    readonly host: DaemonRunHost;
  },
): Effect.Effect<HeldStopResult> => {
  const { found, host, hold, waitMilliseconds } = input;
  if (found.kind === 'not-running') return Effect.succeed(found);
  const { occupied } = found;
  if (occupied.kind !== 'runs') return Effect.succeed(found);
  return Effect.suspend(() => {
    const { run } = occupied;
    occupied.stop();
    const mayRun = (): boolean => {
      try {
        return host.processStartTime(run.pid) === run.startTimeTicks;
      } catch {
        return true;
      }
    };
    return waitForStop({ hold, waitMilliseconds, pid: run.pid, recordsStop: true, mayRun });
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
  const { installation, host, signal, waitMilliseconds = daemonExitWaitMs } = input;
  const hold = DaemonHold.onInstallation({ installation, host, signal });
  return reportingStartLockRelease(
    (holdStartLock) =>
      holdingStartLock(
        installation.stateDirectory,
        holdStartLock,
        Effect.flatMap(findDaemon(hold, waitMilliseconds), (found) =>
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
      const answer = yield* claimWhenNothingRuns({
        hold,
        claim: notRunning,
        mayEnd: mayEndWith(pid),
        waitMilliseconds,
      });
      return answer.kind === 'done' ? answer.value : answer;
    }
    yield* defectOnRejection(() => askLaunchedDaemonToStop(hold, child, pid));
    if (!(yield* exitsWithin(child, waitMilliseconds))) {
      return { kind: 'exit-timeout' as const, pid };
    }
    return yield* waitForStop({
      hold,
      waitMilliseconds,
      pid,
      recordsStop,
      mayRun: () => false,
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
}): Promise<{ readonly report: DaemonRunReport; readonly inTheWay?: string | undefined }> => {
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
    ? { report, inTheWay: mayStillRun(report.inTheWay, input.platform) }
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

type OccupiedStart = Occupied<OccupiedDaemon>;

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

const runsLocked = (layout: LocatedLayout): boolean =>
  lookAtOwnRuntimeLock(lockMarkerOf(layout)).kind === 'locked';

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
  spawnChild: (turn: LaunchTurn, logDescriptor: number) => Effect.Effect<SpawnedDaemon, E>,
): Effect.Effect<LaunchedChild, E | DaemonLaunchIoFailed, Scope.Scope> =>
  Effect.gen(function* () {
    let kept = false;
    const logDescriptor = yield* openedLog(held);
    const { launched } = yield* Effect.acquireRelease(
      held
        .launch({ kind: 'daemon-start' }, (turn) => spawnChild(turn, logDescriptor))
        .pipe(Effect.tap(({ launched: { child } }) => Effect.sync(() => child.unref()))),
      ({ launched: { child }, hasEnded }) =>
        Effect.gen(function* () {
          destroyStartupFailureStream(startupFailureStreamOf(child));
          if (kept) return;
          yield* stopChild(child);
          if (hasExited(child)) hasEnded();
        }),
    );
    return {
      daemon: launched,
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
      const { daemon, keep } = yield* launchedChild(held, (turn, logDescriptor) => {
        const files = {
          turn,
          env: input.env,
          stateDirectory: layout.stateDirectory,
          logDescriptor,
        };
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
  hold: DaemonHold<OccupiedDaemon>,
  host: DaemonRunHost,
  launch: Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.onInterrupt(launch, () => Effect.asVoid(recordFailure(hold, host, 'untyped')));

const launchOnce = (input: {
  readonly hold: DaemonHold<OccupiedInstallation>;
  readonly host: HostFacts;
  readonly launch: (held: NoDaemon) => Effect.Effect<LaunchResult, unknown>;
}): Effect.Effect<LaunchResult | Occupied<OccupiedInstallation>, unknown> =>
  Effect.gen(function* () {
    const { hold, host, launch } = input;
    const answer = yield* recordingInterruption(hold, host, hold.whileNoDaemonRuns(launch));
    if (answer.kind === 'occupied') return answer;
    const launched = answer.value;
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
      const occupiedBy = (answer: Occupied<OccupiedInstallation>) => {
        const { occupied } = answer;
        if (occupied.kind !== 'runs') return answer;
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
      const hold = DaemonHold.onInstallation({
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
          (launched) => (launched.kind === 'occupied' ? occupiedBy(launched) : launched),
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

export type FailedLaunch =
  | StartFailed
  | OccupiedStart
  | { readonly kind: 'unavailable'; readonly detail: string };

export interface UnlockFailed {
  readonly kind: 'unlock-failed';
  readonly made: ChangesMade;
  readonly failed: FailedLaunch;
  readonly relock:
    | { readonly kind: 'started' }
    | { readonly kind: 'failed'; readonly failed: FailedLaunch; readonly after: AfterFailedRelock };
}

type UnlockDaemonResult =
  | { readonly kind: 'unlocked'; readonly pid: number }
  | { readonly kind: 'already-unlocked' }
  | ({ readonly kind: 'not-running' } & NothingRuns)
  | { readonly kind: 'not-responding' }
  | OccupiedStart
  | { readonly kind: 'rejected'; readonly message: string }
  | UnlockFailed
  | StartLockUnavailable
  | StartLockReleaseFailed
  | { readonly kind: 'unavailable'; readonly detail: string };

type AfterFailedRelock =
  | ({ readonly runState: NoProcessRunState; readonly nothingRuns: true } & NothingRuns)
  | {
      readonly runState: Exclude<DaemonRunState, NoProcessRunState | 'unknown'>;
      readonly nothingRuns: false;
    }
  | {
      readonly runState: 'unknown';
      readonly because: OccupiedStart | { readonly kind: 'unavailable'; readonly detail: string };
      readonly nothingRuns: false;
    };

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
  hold: DaemonHold<OccupiedInstallation>,
): Effect.Effect<AfterFailedRelock> =>
  Effect.gen(function* () {
    const answer = yield* hold.whileNoDaemonRuns((held) =>
      Effect.sync(() =>
        held.vouch({
          runState: endedRunState(readDaemonRunRecord(layout.stateDirectory), host),
          nothingRuns: true as const,
        }),
      ),
    );
    if (answer.kind === 'done') return answer.value;
    const unknown = {
      runState: 'unknown' as const,
      because: answer,
      nothingRuns: false as const,
    };
    if (answer.occupied.kind !== 'runs') return unknown;
    const { report } = yield* defectOnRejection(() => checkRecordedDaemon(layout, host));
    return report.kind === 'runs'
      ? { runState: report.runState, nothingRuns: false as const }
      : unknown;
  }).pipe(
    unlessInterrupted(
      (cause): AfterFailedRelock => ({
        runState: 'unknown',
        because: { kind: 'unavailable', detail: failureDetail(cause) },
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
      const hold = DaemonHold.onInstallation({ installation, host });
      const { report } = yield* defectOnRejection(() => checkRecordedDaemon(layout, host));
      if (report.kind === 'runs' && report.runState === 'running') {
        return { kind: 'already-unlocked' as const };
      }
      const first = yield* findDaemon(hold);
      if (first.kind === 'not-running') return first;
      const before = first.occupied;
      if (before.kind !== 'runs') return first;
      if (report.kind !== 'runs' || report.runState !== 'locked') {
        return { kind: 'not-responding' as const };
      }
      const launch = (next: Launch): Effect.Effect<LaunchResult | Occupied<OccupiedInstallation>> =>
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
            if (
              found.kind === 'occupied' &&
              found.occupied.kind === 'runs' &&
              !found.occupied.isSameAs(before)
            ) {
              return found;
            }
            const stopped = yield* stopFound({ hold, found, host });
            if (stopped.kind === 'occupied') return stopped;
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
            const relocked = yield* launch({ kind: 'locked' });
            return {
              kind: 'unlock-failed' as const,
              made: hold.made,
              failed: unlocked,
              relock:
                relocked.kind === 'started'
                  ? { kind: 'started' as const }
                  : {
                      kind: 'failed' as const,
                      failed: relocked,
                      after: yield* decideAfterFailedRelock(layout, host, hold),
                    },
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
    | OccupiedStart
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
      const { daemon, keep } = yield* launchedChild(input.held, (turn, logDescriptor) =>
        input.spawnDaemon({
          turn,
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
  readonly hold?: DaemonHold<OccupiedDaemon> | undefined;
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
): DaemonHold<OccupiedDaemon> | undefined => {
  const installation = UserInstallation.of(layout);
  return installation === undefined ? undefined : DaemonHold.onInstallation({ installation, host });
};

const socketTaken = (
  hold: DaemonHold<OccupiedDaemon>,
  { profile, socketPath }: LocatedLayout,
): OccupiedStart => {
  const socket = { kind: 'socket-answers' as const, path: socketPath };
  return hold.occupiedBy(profile === 'system' ? { kind: 'service-socket', socket } : socket);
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
      catch: (cause) => new CustodyRecordUnwritable({ cause }),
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
        try: () => createStateDirectory(layout.stateDirectory),
        catch: (cause) => new StateDirectoryUncreatable({ cause }),
      });
      const lock = yield* holdStartLock(layout.stateDirectory);
      if (lock.kind === 'busy') return unavailable(startInProgressDetail);
      if (lock.kind === 'start-lock-unavailable') {
        return unavailable(startLockUnavailableMessage(lock, 'setup'));
      }
      const host = hostFactsOf(input);
      const hold = input.hold ?? setupHoldOf(layout, host);
      if (hold === undefined) return unavailable(systemProfileOnly.detail);
      const recordsHistory = input.hold === undefined;
      const occupiedBy = (answer: OccupiedStart): PreparedDaemon =>
        answer.occupied.kind === 'runs'
          ? daemonRunning
          : { spawned: false, admission: answer, child: undefined };
      const before = yield* hold.whileNoDaemonRuns(() => Effect.void);
      if (before.kind === 'occupied') return occupiedBy(before);
      return yield* withUnlockPassphrase(
        input.readUnlockPassphrase,
        (message): PreparedDaemon => ({
          spawned: false,
          admission: { kind: 'unlock-refused', message },
          child: undefined,
        }),
        (unlockPassphrase) =>
          Effect.gen(function* () {
            const launch = hold.whileNoDaemonRuns((held) =>
              launchForSetup(input, held, unlockPassphrase),
            );
            const answer = yield* recordsHistory
              ? recordingInterruption(hold, host, launch)
              : launch;
            if (answer.kind === 'occupied') return occupiedBy(answer);
            const { failure } = answer.value;
            const prepared =
              failure === 'socket_in_use'
                ? { ...answer.value.prepared, admission: socketTaken(hold, layout) }
                : answer.value.prepared;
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
