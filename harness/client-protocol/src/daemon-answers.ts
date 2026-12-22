import {
  daemonLockHolders,
  type DaemonLockHolders,
  type DaemonLockObservation,
} from './daemon-lock.js';

export type Answer<InTheWay> = { readonly kind: 'no' } | InTheWay;

export type LockInTheWay =
  | { readonly kind: 'lock-held'; readonly path: string; readonly holders: DaemonLockHolders }
  | { readonly kind: 'lock-unreadable'; readonly path: string; readonly detail: string };

export type SocketInTheWay =
  | { readonly kind: 'socket-answers'; readonly path: string }
  | { readonly kind: 'socket-unsettled'; readonly path: string; readonly detail: string };

export type InstallationInTheWay = LockInTheWay | SocketInTheWay;

export type InstallationAnswers = Readonly<{
  lock: Answer<LockInTheWay>;
  socket: Answer<SocketInTheWay>;
}>;

const isInTheWay = <InTheWay extends { readonly kind: string }>(
  answer: Answer<InTheWay>,
): answer is InTheWay => answer.kind !== 'no';

export const firstInTheWay = <InTheWay extends { readonly kind: string }>(
  answers: Readonly<Record<string, Answer<InTheWay>>>,
): InTheWay | undefined => Object.values(answers).find(isInTheWay);

export const lockAnswer = (lock: DaemonLockObservation): Answer<LockInTheWay> => {
  switch (lock.kind) {
    case 'free':
      return { kind: 'no' };
    case 'held':
      return { kind: 'lock-held', path: lock.path, holders: daemonLockHolders(lock.path) };
    case 'unreadable':
      return { kind: 'lock-unreadable', path: lock.path, detail: lock.detail };
  }
};

export const socketAnswer = (
  path: string,
  listener:
    | { readonly kind: 'answers' | 'absent' }
    | { readonly kind: 'unknown'; readonly detail: string },
): Answer<SocketInTheWay> => {
  switch (listener.kind) {
    case 'absent':
      return { kind: 'no' };
    case 'answers':
      return { kind: 'socket-answers', path };
    case 'unknown':
      return { kind: 'socket-unsettled', path, detail: listener.detail };
  }
};
