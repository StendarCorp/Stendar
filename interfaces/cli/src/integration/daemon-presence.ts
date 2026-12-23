import { observeListenerAt, type ListenerObservation } from '@stendar/client-protocol';
import {
  confirmedDaemonProcess,
  firstInTheWay,
  HeldDaemonLock,
  listedDaemonLock,
  lockAnswer,
  readDaemonRunRecord,
  socketAnswer,
  type Answer,
  type DaemonRunHost,
  type InstallationAnswers,
  type InstallationInTheWay,
  type LaunchedDaemonRunRecord,
} from '@stendar/client-protocol/installation';
import type { InstallationLayout } from '@stendar/control/lifecycle';
import { signalProcess, type RecordedProcess } from '@stendar/control/resources/process-signal';

type InstallationPlace = Pick<
  Extract<InstallationLayout, { readonly kind: 'located' }>,
  'profile' | 'stateDirectory' | 'socketPath'
>;

export class UserInstallation {
  readonly #layout: InstallationPlace;

  private constructor(layout: InstallationPlace) {
    this.#layout = layout;
  }

  static of(layout: InstallationPlace): UserInstallation | undefined {
    return layout.profile === 'system' ? undefined : new UserInstallation(layout);
  }

  get stateDirectory(): string {
    return this.#layout.stateDirectory;
  }

  get socketPath(): string {
    return this.#layout.socketPath;
  }
}

export type OccupiedInstallation =
  | { readonly kind: 'runs'; readonly run: LaunchedDaemonRunRecord }
  | InstallationInTheWay;

type UnitInTheWay =
  | { readonly kind: 'service-runs'; readonly state: string }
  | { readonly kind: 'service-unsettled'; readonly state: string };

export type ServiceLockInTheWay =
  | {
      readonly kind: 'service-lock-held';
      readonly path: string;
      readonly processes: readonly number[];
    }
  | { readonly kind: 'service-lock-unreadable'; readonly path: string; readonly detail: string };

export type OccupiedService = UnitInTheWay | ServiceLockInTheWay;

type ServiceAnswers = Readonly<{
  unit: Answer<UnitInTheWay>;
  lock: Answer<ServiceLockInTheWay>;
}>;

export type ServiceUnitAnswer = ServiceAnswers['unit'];

export const serviceLockAnswer = (stateDirectory: string): ServiceAnswers['lock'] => {
  const lock = listedDaemonLock(stateDirectory);
  switch (lock.kind) {
    case 'free':
      return { kind: 'no' };
    case 'held':
      return { kind: 'service-lock-held', path: lock.path, processes: lock.processes };
    case 'unreadable':
      return { kind: 'service-lock-unreadable', path: lock.path, detail: lock.detail };
  }
};

type DaemonAbsent = { readonly kind: 'absent'; readonly proof: NoDaemon };

export type InstallationPresence = OccupiedInstallation | DaemonAbsent;
export type ServicePresence = OccupiedService | DaemonAbsent;

export type ObserveListener = (socketPath: string) => Promise<ListenerObservation>;

const listenerTimeoutMs = 5_000;

export const observeListener: ObserveListener = (socketPath) =>
  observeListenerAt(socketPath, AbortSignal.timeout(listenerTimeoutMs));

declare const nothingRuns: unique symbol;

export interface NothingRuns {
  readonly [nothingRuns]: true;
}

export class NoDaemon {
  readonly #lock: HeldDaemonLock | undefined;
  #released = false;

  private constructor(lock?: HeldDaemonLock) {
    this.#lock = lock;
  }

  static async onInstallation(input: {
    readonly installation: UserInstallation;
    readonly host: DaemonRunHost;
    readonly observeListener?: ObserveListener | undefined;
  }): Promise<InstallationPresence> {
    const { installation, host } = input;
    const { stateDirectory, socketPath } = installation;
    const attempt = HeldDaemonLock.take(stateDirectory);
    const lock = attempt.kind === 'taken' ? attempt.lock : undefined;
    let proof: NoDaemon | undefined;
    try {
      const run = confirmedDaemonProcess(readDaemonRunRecord(stateDirectory), host);
      if (run !== undefined) return { kind: 'runs', run };
      const answers: InstallationAnswers = {
        lock: attempt.kind === 'taken' ? { kind: 'no' } : lockAnswer(attempt),
        socket: socketAnswer(
          socketPath,
          await (input.observeListener ?? observeListener)(socketPath),
        ),
      };
      const inTheWay = firstInTheWay<InstallationInTheWay>(answers);
      if (inTheWay !== undefined) return inTheWay;
      proof = new NoDaemon(lock);
      return { kind: 'absent', proof };
    } finally {
      if (proof === undefined) lock?.release();
    }
  }

  static async onService(input: {
    readonly stateDirectory: string;
    readonly unit: () => Promise<ServiceUnitAnswer>;
  }): Promise<ServicePresence> {
    const look = async (): Promise<OccupiedService | undefined> => {
      const lock = serviceLockAnswer(input.stateDirectory);
      const answers: ServiceAnswers = { unit: await input.unit(), lock };
      return firstInTheWay<OccupiedService>(answers);
    };
    const first = await look();
    const inTheWay = first?.kind === 'service-lock-held' ? await look() : first;
    return inTheWay ?? { kind: 'absent', proof: new NoDaemon() };
  }

  requireHeld(): void {
    if (this.#released) throw new TypeError('the proof that no daemon runs was released');
    this.#lock?.requireHeld();
  }

  moveInstallation(move: { readonly from: string; readonly to: string }): void {
    this.requireHeld();
    if (this.#lock === undefined) throw new TypeError(`no daemon lock covers ${move.from}`);
    this.#lock.moveDirectory(move);
  }

  vouch<T extends object>(value: T): T & NothingRuns {
    this.requireHeld();
    if (!this.#covers(value)) throw new TypeError('the proof that no daemon runs was released');
    return value;
  }

  #covers<T extends object>(_value: T): _value is T & NothingRuns {
    return !this.#released;
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#lock?.release();
  }
}

export type SignalDaemon = (target: RecordedProcess, signal: NodeJS.Signals) => void;

export interface SignalledDaemon {
  readonly run: LaunchedDaemonRunRecord;
  readonly mayRun: () => boolean;
}

export const signalConfirmedDaemon = (input: {
  readonly installation: UserInstallation;
  readonly host: DaemonRunHost;
  readonly signal?: SignalDaemon | undefined;
}): SignalledDaemon | undefined => {
  const { installation, host } = input;
  const run = confirmedDaemonProcess(readDaemonRunRecord(installation.stateDirectory), host);
  if (run === undefined) return undefined;
  (input.signal ?? signalProcess)({ pid: run.pid, startTime: run.startTimeTicks }, 'SIGTERM');
  return {
    run,
    mayRun: () => {
      try {
        return host.processStartTime(run.pid) === run.startTimeTicks;
      } catch {
        return true;
      }
    },
  };
};
