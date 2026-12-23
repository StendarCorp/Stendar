import { setTimeout as delay } from 'node:timers/promises';
import type { InstallationLayout } from '@stendar/control/lifecycle';
import { defectOnRejection } from '@stendar/control/resources';
import { signalProcess, type SignalOutcome } from '@stendar/control/resources/process-signal';
import { Effect, type Scope } from 'effect';
import {
  firstInTheWay,
  socketAnswer,
  type Answer,
  type InstallationInTheWay,
} from './daemon-answers.js';
import {
  lockPlaceOf,
  lostLock,
  takeDaemonLock,
  type DaemonLockAttempt,
  type DaemonLockHold,
  type DaemonLockLook,
  type LockInTheWay,
  type UnreadableLock,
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
  readonly configDirectory: string;
  readonly stateDirectory: string;
  readonly socketPath: string;

  private constructor(place: DaemonPlace) {
    this.configDirectory = place.configDirectory;
    this.stateDirectory = place.stateDirectory;
    this.socketPath = place.socketPath;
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

export type DaemonPresence<InTheWay> =
  | InTheWay
  | { readonly kind: 'absent'; readonly held: NoDaemon };

export type HoldDaemon<InTheWay> = Effect.Effect<DaemonPresence<InTheWay>, never, Scope.Scope>;

export type WhileNoDaemonRuns<InTheWay, T> =
  | { readonly kind: 'done'; readonly value: T }
  | { readonly kind: 'occupied'; readonly occupied: InTheWay };

export class NoDaemon {
  readonly #place: DaemonPlace;
  readonly #lock: DaemonLockHold;

  private constructor(place: DaemonPlace, lock: DaemonLockHold) {
    this.#place = place;
    this.#lock = lock;
  }

  static onInstallation(question: InstallationQuestion): HoldDaemon<OccupiedInstallation> {
    return NoDaemon.#scoped(() => NoDaemon.#askInstallation(question));
  }

  static onService<InTheWay extends { readonly kind: string }>(
    question: ServiceQuestion<InTheWay>,
  ): HoldDaemon<InTheWay | LockInTheWay> {
    return NoDaemon.#scoped(() => NoDaemon.#askService(question));
  }

  static #scoped<InTheWay>(ask: () => Promise<DaemonPresence<InTheWay>>): HoldDaemon<InTheWay> {
    return Effect.acquireRelease(defectOnRejection(ask), (presence) =>
      NoDaemon.#isAbsent(presence)
        ? defectOnRejection(() => presence.held.#lock.release())
        : Effect.void,
    );
  }

  static #isAbsent(
    presence: unknown,
  ): presence is { readonly kind: 'absent'; readonly held: NoDaemon } {
    return (
      typeof presence === 'object' &&
      presence !== null &&
      'held' in presence &&
      presence.held instanceof NoDaemon
    );
  }

  static async #unlessInTheWay<InTheWay>(
    place: DaemonPlace,
    lock: DaemonLockHold,
    look: () => Promise<InTheWay | undefined>,
  ): Promise<DaemonPresence<InTheWay | UnreadableLock>> {
    let absent = false;
    try {
      const inTheWay = (await look()) ?? lostLock(lock);
      if (inTheWay !== undefined) return inTheWay;
      absent = true;
      return { kind: 'absent', held: new NoDaemon(place, lock) };
    } finally {
      if (!absent) await lock.release();
    }
  }

  static async #askInstallation(
    question: InstallationQuestion,
  ): Promise<DaemonPresence<OccupiedInstallation>> {
    const { installation, host } = question;
    const { stateDirectory, socketPath } = installation;
    for (let takes = 1; ; takes += 1) {
      const attempt: DaemonLockAttempt = takeDaemonLock(stateDirectory);
      if (attempt.kind === 'taken') {
        return NoDaemon.#unlessInTheWay(installation, attempt.lock, async () => {
          const listener = await (question.observeListener ?? observeListener)(socketPath);
          return firstInTheWay<InstallationInTheWay>({
            socket: socketAnswer(socketPath, listener),
          });
        });
      }
      if (attempt.kind === 'lock-unreadable') return attempt;
      const run = confirmedDaemonProcess({
        place: lockPlaceOf(stateDirectory),
        stored: readDaemonRunRecord(stateDirectory),
        host,
      });
      if (run !== undefined) return new RunningDaemon(run, question.signal ?? signalProcess);
      if (takes === takesFromUnnamedHolder) return attempt;
      await delay(takeAgainMilliseconds);
    }
  }

  static async #askService<InTheWay extends { readonly kind: string }>(
    question: ServiceQuestion<InTheWay>,
  ): Promise<DaemonPresence<InTheWay | LockInTheWay>> {
    const { place, helper, unit } = question;
    const attempt = await takeServiceLock({
      launch: helper,
      stateDirectory: place.stateDirectory,
    });
    const look = async () => firstInTheWay<InTheWay>({ unit: await unit() });
    return attempt.kind === 'taken'
      ? NoDaemon.#unlessInTheWay<InTheWay | LockInTheWay>(place, attempt.lock, look)
      : ((await look()) ?? attempt);
  }

  get stateDirectory(): string {
    return this.#place.stateDirectory;
  }

  get configDirectory(): string {
    return this.#place.configDirectory;
  }

  requireHeld(): void {
    this.#lock.requireHeld();
  }

  moveState(to: string): void {
    this.#lock.moveDirectory({ from: this.stateDirectory, to });
  }

  async handOver(): Promise<void> {
    this.requireHeld();
    await this.#lock.release();
  }

  vouch<T extends object>(value: T): (T & NothingRuns) | UnreadableLock {
    const lost = lostLock(this.#lock);
    if (lost !== undefined) return lost;
    if (!this.#covers(value)) throw new TypeError('nothing vouches for this value');
    return value;
  }

  #covers<T extends object>(_value: T): _value is T & NothingRuns {
    return true;
  }
}

export const whileNoDaemonRuns = <InTheWay extends { readonly kind: string }, T>(
  hold: HoldDaemon<InTheWay>,
  work: (held: NoDaemon) => Promise<T> | T,
): Promise<WhileNoDaemonRuns<InTheWay, T>> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(hold, (presence) =>
        'held' in presence
          ? Effect.map(
              Effect.tryPromise({
                try: async () => work(presence.held),
                catch: (cause) => cause,
              }),
              (value): WhileNoDaemonRuns<InTheWay, T> => ({ kind: 'done', value }),
            )
          : Effect.succeed<WhileNoDaemonRuns<InTheWay, T>>({
              kind: 'occupied',
              occupied: presence,
            }),
      ),
    ),
  );

export const lookForDaemonBesideService = (question: {
  readonly place: DaemonPlace;
  readonly helper: HelperLaunch;
}): Promise<DaemonLockLook> =>
  lookAtServiceLock({
    launch: question.helper,
    stateDirectory: question.place.stateDirectory,
  });
