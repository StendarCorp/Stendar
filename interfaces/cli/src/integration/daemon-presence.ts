import { observeListenerAt, type ListenerObservation } from '@stendar/client-protocol';
import {
  confirmedDaemonProcess,
  daemonLockHolders,
  HeldDaemonLock,
  readDaemonRunRecord,
  type DaemonLockHolders,
  type DaemonRunHost,
  type LaunchedDaemonRunRecord,
} from '@stendar/client-protocol/installation';
import type { InstallationLayout } from '@stendar/control/lifecycle';
import { signalProcess, type RecordedProcess } from '@stendar/control/resources/process-signal';
import type { AccountProcesses } from './account-processes.js';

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
  | { readonly kind: 'lock-held'; readonly path: string; readonly holders: DaemonLockHolders }
  | { readonly kind: 'lock-unreadable'; readonly path: string; readonly detail: string }
  | { readonly kind: 'socket-answers'; readonly path: string };

export type OccupiedService =
  | { readonly kind: 'service-unsettled'; readonly state: string }
  | { readonly kind: 'account-processes'; readonly processes: readonly number[] }
  | { readonly kind: 'processes-hidden'; readonly detail: string };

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

const vouchedFor = new WeakSet<object>();

const isVouchedFor = <T extends object>(value: T): value is T & NothingRuns =>
  vouchedFor.has(value);

const settledServiceStates: ReadonlySet<string> = new Set(['inactive', 'failed']);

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
    const run = confirmedDaemonProcess(readDaemonRunRecord(stateDirectory), host);
    if (attempt.kind !== 'taken') {
      if (run !== undefined) return { kind: 'runs', run };
      return attempt.kind === 'held'
        ? { kind: 'lock-held', path: attempt.path, holders: daemonLockHolders(attempt.path) }
        : { kind: 'lock-unreadable', path: attempt.path, detail: attempt.detail };
    }
    const { lock } = attempt;
    let proof: NoDaemon | undefined;
    try {
      if (run !== undefined) return { kind: 'runs', run };
      const listener = await (input.observeListener ?? observeListener)(socketPath);
      if (listener.kind === 'answers') return { kind: 'socket-answers', path: socketPath };
      proof = new NoDaemon(lock);
      return { kind: 'absent', proof };
    } finally {
      if (proof === undefined) lock.release();
    }
  }

  static onService(input: {
    readonly state: string;
    readonly processes: AccountProcesses;
  }): ServicePresence {
    const { state, processes } = input;
    if (!settledServiceStates.has(state)) return { kind: 'service-unsettled', state };
    if (processes.kind === 'hidden') return { kind: 'processes-hidden', detail: processes.detail };
    return processes.pids.length > 0
      ? { kind: 'account-processes', processes: processes.pids }
      : { kind: 'absent', proof: new NoDaemon() };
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
    vouchedFor.add(value);
    if (!isVouchedFor(value)) throw new TypeError('the result that no daemon runs was not kept');
    return value;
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
    mayRun: () => confirmedDaemonProcess({ kind: 'present', record: run }, host) !== undefined,
  };
};
