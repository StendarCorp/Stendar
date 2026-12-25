import { setTimeout as delay } from 'node:timers/promises';
import type { InstallationLayout } from '@stendar/control/lifecycle';
import { defectOnRejection } from '@stendar/control/resources';
import { signalProcess, type SignalOutcome } from '@stendar/control/resources/process-signal';
import { Cause, Effect, Exit } from 'effect';
import {
  ChangeRecord,
  type ChangesMade,
  type DaemonChange,
  type DaemonLaunch,
  type StopRequest,
} from './change-record.js';
import {
  firstInTheWay,
  socketAnswer,
  type Answer,
  type InstallationInTheWay,
  type SocketInTheWay,
} from './daemon-answers.js';
import {
  DaemonLockLost,
  lockPlaceOf,
  takeDaemonLock,
  type DaemonLockAttempt,
  type DaemonLockHold,
  type LockInTheWay,
  type LostLock,
} from './daemon-lock.js';
import {
  confirmedDaemonProcess,
  observeDaemonListener,
  readDaemonRunRecord,
  type DaemonRunHost,
  type ListenerObservation,
  type OwnDaemonRunRecord,
} from './installation.js';
import { lookAtServiceLock, takeServiceLock, type HelperLaunch } from './service-lock.js';

export type { HelperLaunch } from './service-lock.js';
export type {
  ChangesMade,
  DaemonChange,
  DaemonLaunch,
  DataMove,
  RecordedChange,
  StopRequest,
} from './change-record.js';

const takeAgainMilliseconds = 50;
const takesFromUnnamedHolder = 4;
const listenerTimeoutMilliseconds = 5_000;

export type DaemonPlace = Pick<
  Extract<InstallationLayout, { readonly kind: 'located' }>,
  'configDirectory' | 'stateDirectory' | 'socketPath'
>;

export class UserInstallation implements DaemonPlace {
  readonly #place: DaemonPlace;

  private constructor(place: DaemonPlace) {
    this.#place = place;
  }

  get configDirectory(): string {
    return this.#place.configDirectory;
  }

  get stateDirectory(): string {
    return this.#place.stateDirectory;
  }

  get socketPath(): string {
    return this.#place.socketPath;
  }

  static of(
    layout: DaemonPlace &
      Pick<Extract<InstallationLayout, { readonly kind: 'located' }>, 'profile'>,
  ): UserInstallation | undefined {
    return layout.profile === 'system' ? undefined : new UserInstallation(layout);
  }
}

export type SignalDaemon = (
  target: Parameters<typeof signalProcess>[0],
  signal: NodeJS.Signals,
) => SignalOutcome | void;

class RunningDaemon {
  readonly kind = 'runs';
  readonly run: OwnDaemonRunRecord;
  readonly #signal: SignalDaemon;
  readonly #record: ChangeRecord;

  constructor(run: OwnDaemonRunRecord, signal: SignalDaemon, record: ChangeRecord) {
    this.run = run;
    this.#signal = signal;
    this.#record = record;
  }

  isSameAs({ run }: RunningDaemon): boolean {
    return run.pid === this.run.pid && run.startTimeTicks === this.run.startTimeTicks;
  }

  stop(): void {
    const { pid, startTimeTicks: startTime } = this.run;
    const stop = this.#record.begin({ kind: 'daemon-stop', pid });
    if (this.#signal({ pid, startTime }, 'SIGTERM') !== 'gone') stop.settle('done');
  }
}

export type { RunningDaemon };

export type OccupiedInstallation = RunningDaemon | InstallationInTheWay;

export type ObserveListener = (socketPath: string) => Promise<ListenerObservation>;

const listenerTimeout = (): AbortSignal => AbortSignal.timeout(listenerTimeoutMilliseconds);

const observeListener: ObserveListener = (socketPath) =>
  observeDaemonListener({ socketPath }, listenerTimeout());

export interface InstallationQuestion {
  readonly installation: UserInstallation;
  readonly host: DaemonRunHost;
  readonly observeListener?: ObserveListener | undefined;
  readonly signal?: SignalDaemon | undefined;
}

export interface ServiceQuestion<InTheWay> {
  readonly place: DaemonPlace;
  readonly superuser?: number | undefined;
  readonly helper: HelperLaunch;
  readonly unit: () => Promise<Answer<InTheWay>>;
}

declare const nothingRuns: unique symbol;

export interface NothingRuns {
  readonly [nothingRuns]: true;
}

export interface ServiceLockInTheWay {
  readonly kind: 'service-lock';
  readonly lock: Exclude<LockInTheWay, LostLock>;
}

export interface ServiceSocketInTheWay {
  readonly kind: 'service-socket';
  readonly socket: SocketInTheWay;
}

const besideService = (lock: LockInTheWay): ServiceLockInTheWay | LostLock =>
  lock.kind === 'lock-lost' ? lock : { kind: 'service-lock', lock };

const serviceSocketAnswer = (
  socket: ReturnType<typeof socketAnswer>,
): Answer<ServiceSocketInTheWay> =>
  socket.kind === 'no' ? socket : { kind: 'service-socket', socket };

class HeldLocks {
  readonly #locks: DaemonLockHold[] = [];
  #lost: LostLock | undefined;
  #handedOver = false;

  constructor(lock: DaemonLockHold) {
    this.#locks.push(lock);
  }

  include(others: HeldLocks): void {
    this.#locks.push(...others.#locks.splice(0));
  }

  lost(): LostLock | undefined {
    if (this.#handedOver) return this.#lost;
    for (const lock of this.#locks) this.#lost ??= lock.lost();
    return this.#lost;
  }

  get isHeld(): boolean {
    return !this.#handedOver && this.lost() === undefined;
  }

  requireHeld(): void {
    if (this.#handedOver) throw new TypeError('the daemon lock was handed over');
    const lost = this.lost();
    if (lost !== undefined) throw new DaemonLockLost(lost);
  }

  moveDirectory(move: { readonly from: string; readonly to: string }): void {
    this.#locks[0]?.moveDirectory(move);
  }

  async handOver(): Promise<void> {
    this.requireHeld();
    this.#handedOver = true;
    await this.release();
  }

  async release(): Promise<void> {
    for (const lock of this.#locks) await lock.release();
  }
}

class LaunchTurn {
  #open = true;

  spend(): void {
    if (!this.#open) throw new TypeError('this launch turn is over');
    this.#open = false;
  }

  close(): void {
    this.#open = false;
  }
}

export type { LaunchTurn };

export interface LaunchedUnderNoLock<T> {
  readonly launched: T;
  readonly hasEnded: () => void;
}

export class NoDaemon {
  readonly #place: DaemonPlace;
  readonly #locks: HeldLocks;
  readonly #record: ChangeRecord;

  constructor(place: DaemonPlace, locks: HeldLocks, record: ChangeRecord) {
    this.#place = place;
    this.#locks = locks;
    this.#record = record;
  }

  get stateDirectory(): string {
    return this.#place.stateDirectory;
  }

  get configDirectory(): string {
    return this.#place.configDirectory;
  }

  get isHeld(): boolean {
    return this.#locks.isHeld;
  }

  requireHeld(): void {
    this.#locks.requireHeld();
  }

  change<T extends number | boolean | void>(change: DaemonChange, make: () => T): T {
    this.requireHeld();
    const begun = this.#record.begin(change);
    const made = make();
    begun.settle('done');
    return made;
  }

  async changeByCommand<T extends { readonly code: number }>(
    change: DaemonChange,
    run: () => Promise<T>,
  ): Promise<T> {
    this.requireHeld();
    const begun = this.#record.begin(change);
    const ran = await run();
    if (ran.code === 0) begun.settle('done');
    return ran;
  }

  moveState(to: string): void {
    const move = { from: this.stateDirectory, to };
    this.change({ kind: 'moved-aside', directory: 'state', ...move }, () => {
      this.#locks.moveDirectory(move);
    });
  }

  launch<T, E, R>(
    launch: DaemonLaunch,
    start: (turn: LaunchTurn) => Effect.Effect<T, E, R>,
    hasStarted: (launched: T) => boolean = () => true,
  ): Effect.Effect<LaunchedUnderNoLock<T>, E, R> {
    return Effect.gen({ self: this }, function* () {
      yield* defectOnRejection(() => this.#locks.handOver());
      const begun = this.#record.begin(launch);
      const turn = new LaunchTurn();
      const launched = yield* Effect.ensuring(
        Effect.suspend(() => start(turn)),
        Effect.sync(() => turn.close()),
      );
      if (hasStarted(launched)) begun.settle('done');
      return { launched, hasEnded: () => begun.settle('ended') };
    });
  }

  vouch<T extends object>(value: T): T & NothingRuns {
    this.requireHeld();
    if (!this.#covers(value)) throw new TypeError('nothing vouches for this value');
    return value;
  }

  #covers<T extends object>(_value: T): _value is T & NothingRuns {
    return true;
  }
}

export interface Occupied<InTheWay> {
  readonly kind: 'occupied';
  readonly occupied: InTheWay | LostLock;
  readonly made: ChangesMade;
}

export type WhileNoDaemonRuns<InTheWay, T> =
  | { readonly kind: 'done'; readonly value: T }
  | Occupied<InTheWay>;

type Asked<InTheWay> =
  | { readonly kind: 'free'; readonly place: DaemonPlace; readonly locks: HeldLocks }
  | Omit<Occupied<InTheWay>, 'made'>;

export type TakeAgain<InTheWay> = () => Promise<InTheWay | LostLock | undefined>;

const occupiedBy = <InTheWay>(
  occupied: InTheWay | LostLock,
): Extract<Asked<InTheWay>, { readonly kind: 'occupied' }> => ({
  kind: 'occupied',
  occupied,
});

const underLock = async <InTheWay>(
  place: DaemonPlace,
  lock: DaemonLockHold,
  look: () => Promise<InTheWay | undefined>,
): Promise<Asked<InTheWay>> => {
  const locks = new HeldLocks(lock);
  let free = false;
  try {
    const inTheWay = (await look()) ?? locks.lost();
    if (inTheWay !== undefined) return occupiedBy(inTheWay);
    free = true;
    return { kind: 'free', place, locks };
  } finally {
    if (!free) await locks.release();
  }
};

const askInstallation = async (
  question: InstallationQuestion,
  record: ChangeRecord,
): Promise<Asked<OccupiedInstallation>> => {
  const { installation, host } = question;
  const { stateDirectory, socketPath } = installation;
  for (let takes = 1; ; takes += 1) {
    const attempt: DaemonLockAttempt = takeDaemonLock(stateDirectory);
    if (attempt.kind === 'taken') {
      return underLock(installation, attempt.lock, async () => {
        const listener = await (question.observeListener ?? observeListener)(socketPath);
        return firstInTheWay<InstallationInTheWay>({
          socket: socketAnswer(socketPath, listener),
        });
      });
    }
    if (attempt.kind !== 'lock-held') return occupiedBy(attempt);
    const run = confirmedDaemonProcess({
      place: lockPlaceOf(stateDirectory),
      stored: readDaemonRunRecord(stateDirectory),
      host,
    });
    if (run !== undefined) {
      return occupiedBy(new RunningDaemon(run, question.signal ?? signalProcess, record));
    }
    if (takes === takesFromUnnamedHolder) return occupiedBy(attempt);
    await delay(takeAgainMilliseconds);
  }
};

const askService = async <InTheWay extends { readonly kind: string }>(
  question: ServiceQuestion<InTheWay>,
): Promise<Asked<InTheWay | ServiceLockInTheWay | ServiceSocketInTheWay>> => {
  const { place, superuser, helper, unit } = question;
  const attempt = await takeServiceLock({ launch: helper, stateDirectory: place.stateDirectory });
  const unitInTheWay = async () => firstInTheWay<InTheWay>({ unit: await unit() });
  if (attempt.kind !== 'taken') {
    return occupiedBy((await unitInTheWay()) ?? besideService(attempt));
  }
  return underLock<InTheWay | ServiceLockInTheWay | ServiceSocketInTheWay>(
    place,
    attempt.lock,
    async () =>
      (await unitInTheWay()) ??
      firstInTheWay<ServiceSocketInTheWay>({
        socket: serviceSocketAnswer(
          socketAnswer(
            place.socketPath,
            await observeDaemonListener(
              {
                socketPath: place.socketPath,
                system: { serviceDirectory: place.stateDirectory, superuser },
              },
              listenerTimeout(),
            ),
          ),
        ),
      }),
  );
};

export class DaemonHold<InTheWay> {
  readonly #ask: () => Promise<Asked<InTheWay>>;
  readonly #record: ChangeRecord;

  private constructor(record: ChangeRecord, ask: () => Promise<Asked<InTheWay>>) {
    this.#record = record;
    this.#ask = ask;
  }

  static onInstallation(question: InstallationQuestion): DaemonHold<OccupiedInstallation> {
    const record = new ChangeRecord();
    return new DaemonHold(record, () => askInstallation(question, record));
  }

  static onService<InTheWay extends { readonly kind: string }>(
    question: ServiceQuestion<InTheWay>,
  ): DaemonHold<InTheWay | ServiceLockInTheWay | ServiceSocketInTheWay> {
    return new DaemonHold(new ChangeRecord(), () => askService(question));
  }

  get made(): ChangesMade {
    return this.#record.made;
  }

  occupiedBy<Found extends InTheWay | LostLock>(
    occupied: Found,
  ): Occupied<InTheWay> & { readonly occupied: Found } {
    return { kind: 'occupied', occupied, made: this.made };
  }

  async requestStop<T>(
    request: StopRequest,
    ask: () => Promise<T> | T,
    wasSent: (asked: T) => boolean,
  ): Promise<T> {
    const begun = this.#record.begin(request);
    const asked = await ask();
    if (wasSent(asked)) begun.settle('done');
    return asked;
  }

  whileNoDaemonRuns<T, E>(
    work: (held: NoDaemon, takeAgain: TakeAgain<InTheWay>) => Effect.Effect<T, E>,
  ): Effect.Effect<WhileNoDaemonRuns<InTheWay, T>, E> {
    return Effect.acquireUseRelease(
      defectOnRejection(this.#ask),
      (asked): Effect.Effect<WhileNoDaemonRuns<InTheWay, T>, E> => {
        if (asked.kind === 'occupied') return Effect.succeed(this.occupiedBy(asked.occupied));
        const { place, locks } = asked;
        const takeAgain = async () => {
          const again = await this.#ask();
          if (again.kind === 'occupied') return again.occupied;
          locks.include(again.locks);
          return undefined;
        };
        return Effect.flatMap(
          Effect.exit(
            Effect.suspend(() => work(new NoDaemon(place, locks, this.#record), takeAgain)),
          ),
          (ended): Effect.Effect<WhileNoDaemonRuns<InTheWay, T>, E> => {
            const interrupted = Exit.isFailure(ended) && Cause.hasInterruptsOnly(ended.cause);
            const lost = interrupted ? undefined : locks.lost();
            return lost === undefined
              ? Effect.map(ended, (value) => ({ kind: 'done', value }))
              : Effect.succeed(this.occupiedBy(lost));
          },
        );
      },
      (asked) =>
        asked.kind === 'occupied' ? Effect.void : defectOnRejection(() => asked.locks.release()),
    );
  }

  settledWhileNoDaemonRuns<T>(
    work: (held: NoDaemon, takeAgain: TakeAgain<InTheWay>) => Promise<T> | T,
  ): Promise<WhileNoDaemonRuns<InTheWay, T>> {
    return Effect.runPromise(
      this.whileNoDaemonRuns((held, takeAgain) =>
        Effect.tryPromise({
          try: async () => work(held, takeAgain),
          catch: (cause) => cause,
        }),
      ),
    );
  }
}

export const lookForDaemonBesideService = async (question: {
  readonly place: DaemonPlace;
  readonly helper: HelperLaunch;
}): Promise<ServiceLockInTheWay | LostLock | undefined> => {
  const look = await lookAtServiceLock({
    launch: question.helper,
    stateDirectory: question.place.stateDirectory,
  });
  return look.kind === 'free' ? undefined : besideService(look);
};
