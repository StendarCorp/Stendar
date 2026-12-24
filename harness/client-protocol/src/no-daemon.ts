import { setTimeout as delay } from 'node:timers/promises';
import type { InstallationLayout } from '@stendar/control/lifecycle';
import { defectOnRejection } from '@stendar/control/resources';
import { signalProcess, type SignalOutcome } from '@stendar/control/resources/process-signal';
import { Cause, Effect, Exit } from 'effect';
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
  readDaemonRunRecord,
  type DaemonRunHost,
  type OwnDaemonRunRecord,
} from './installation.js';
import { observeListenerAt, type ListenerObservation } from './listener.js';
import { lookAtServiceLock, takeServiceLock, type HelperLaunch } from './service-lock.js';

export type { HelperLaunch } from './service-lock.js';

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

  constructor(run: OwnDaemonRunRecord, signal: SignalDaemon) {
    this.run = run;
    this.#signal = signal;
  }

  isSameAs({ run }: RunningDaemon): boolean {
    return run.pid === this.run.pid && run.startTimeTicks === this.run.startTimeTicks;
  }

  stop(): void {
    this.#signal({ pid: this.run.pid, startTime: this.run.startTimeTicks }, 'SIGTERM');
  }
}

export type { RunningDaemon };

export type OccupiedInstallation = RunningDaemon | InstallationInTheWay;

export type ObserveListener = (socketPath: string) => Promise<ListenerObservation>;

const observeListener: ObserveListener = (socketPath) =>
  observeListenerAt(socketPath, AbortSignal.timeout(listenerTimeoutMilliseconds));

export interface InstallationQuestion {
  readonly installation: UserInstallation;
  readonly host: DaemonRunHost;
  readonly observeListener?: ObserveListener | undefined;
  readonly signal?: SignalDaemon | undefined;
}

export interface ServiceQuestion<InTheWay> {
  readonly place: DaemonPlace;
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
    this.requireHeld();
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

export class NoDaemon {
  readonly #place: DaemonPlace;
  readonly #locks: HeldLocks;

  constructor(place: DaemonPlace, locks: HeldLocks) {
    this.#place = place;
    this.#locks = locks;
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

  moveState(to: string): void {
    this.#locks.moveDirectory({ from: this.stateDirectory, to });
  }

  handOver(): Promise<void> {
    return this.#locks.handOver();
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
}

export type WhileNoDaemonRuns<InTheWay, T> =
  | { readonly kind: 'done'; readonly value: T }
  | Occupied<InTheWay>;

type Asked<InTheWay> =
  | { readonly kind: 'free'; readonly place: DaemonPlace; readonly locks: HeldLocks }
  | Occupied<InTheWay>;

export type TakeAgain<InTheWay> = () => Promise<InTheWay | LostLock | undefined>;

const occupiedBy = <InTheWay>(occupied: InTheWay | LostLock): Occupied<InTheWay> => ({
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
      return occupiedBy(new RunningDaemon(run, question.signal ?? signalProcess));
    }
    if (takes === takesFromUnnamedHolder) return occupiedBy(attempt);
    await delay(takeAgainMilliseconds);
  }
};

const askService = async <InTheWay extends { readonly kind: string }>(
  question: ServiceQuestion<InTheWay>,
): Promise<Asked<InTheWay | ServiceLockInTheWay | ServiceSocketInTheWay>> => {
  const { place, helper, unit } = question;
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
          socketAnswer(place.socketPath, await observeListener(place.socketPath)),
        ),
      }),
  );
};

export class DaemonHold<InTheWay> {
  readonly #ask: () => Promise<Asked<InTheWay>>;

  private constructor(ask: () => Promise<Asked<InTheWay>>) {
    this.#ask = ask;
  }

  static onInstallation(question: InstallationQuestion): DaemonHold<OccupiedInstallation> {
    return new DaemonHold(() => askInstallation(question));
  }

  static onService<InTheWay extends { readonly kind: string }>(
    question: ServiceQuestion<InTheWay>,
  ): DaemonHold<InTheWay | ServiceLockInTheWay | ServiceSocketInTheWay> {
    return new DaemonHold(() => askService(question));
  }

  whileNoDaemonRuns<T, E>(
    work: (held: NoDaemon, takeAgain: TakeAgain<InTheWay>) => Effect.Effect<T, E>,
  ): Effect.Effect<WhileNoDaemonRuns<InTheWay, T>, E> {
    return Effect.acquireUseRelease(
      defectOnRejection(this.#ask),
      (asked): Effect.Effect<WhileNoDaemonRuns<InTheWay, T>, E> => {
        if (asked.kind === 'occupied') return Effect.succeed(asked);
        const { place, locks } = asked;
        const takeAgain = async () => {
          const again = await this.#ask();
          if (again.kind === 'occupied') return again.occupied;
          locks.include(again.locks);
          return undefined;
        };
        return Effect.flatMap(
          Effect.exit(Effect.suspend(() => work(new NoDaemon(place, locks), takeAgain))),
          (ended): Effect.Effect<WhileNoDaemonRuns<InTheWay, T>, E> => {
            const interrupted = Exit.isFailure(ended) && Cause.hasInterruptsOnly(ended.cause);
            const lost = interrupted ? undefined : locks.lost();
            return lost === undefined
              ? Effect.map(ended, (value) => ({ kind: 'done', value }))
              : Effect.succeed(occupiedBy<InTheWay>(lost));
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
