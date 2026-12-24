import type { DaemonLockLook, LockInTheWay } from './daemon-lock.js';

export type Answer<InTheWay> = { readonly kind: 'no' } | InTheWay;

export type SocketInTheWay =
  | { readonly kind: 'socket-answers'; readonly path: string }
  | { readonly kind: 'socket-unsettled'; readonly path: string; readonly detail: string };

export type InstallationInTheWay = LockInTheWay | SocketInTheWay;

export type InstallationAnswers = Readonly<{
  lock: Answer<LockInTheWay>;
  socket: Answer<SocketInTheWay>;
}>;

export const foundInTheWay = (found: InstallationInTheWay): string => {
  switch (found.kind) {
    case 'lock-held':
      return `a process holds the daemon lock ${found.path}, and the daemon run record does not name it`;
    case 'lock-unreadable':
      return `Stendar could not tell whether a daemon holds the lock ${found.path} (${found.detail})`;
    case 'lock-lost':
      return `Stendar could not rely on the daemon lock ${found.path}, because ${found.detail}`;
    case 'socket-answers':
      return `a program answers on the daemon socket ${found.path}, but nothing holds the daemon lock`;
    case 'socket-unsettled':
      return `Stendar could not tell whether a program answers on the daemon socket ${found.path} (${found.detail}), but nothing holds the daemon lock`;
  }
};

const isInTheWay = <InTheWay extends { readonly kind: string }>(
  answer: Answer<InTheWay>,
): answer is InTheWay => answer.kind !== 'no';

export const firstInTheWay = <InTheWay extends { readonly kind: string }>(
  answers: Readonly<Record<string, Answer<InTheWay>>>,
): InTheWay | undefined => Object.values(answers).find(isInTheWay);

export const lockAnswer = (lock: DaemonLockLook): Answer<LockInTheWay> =>
  lock.kind === 'free' ? { kind: 'no' } : lock;

export const socketAnswer = (
  path: string,
  listener:
    | { readonly kind: 'answers' | 'absent' }
    | { readonly kind: 'unknown'; readonly detail: string; readonly listens?: true },
): Answer<SocketInTheWay> => {
  switch (listener.kind) {
    case 'absent':
      return { kind: 'no' };
    case 'answers':
      return { kind: 'socket-answers', path };
    case 'unknown':
      return listener.listens === true
        ? { kind: 'socket-answers', path }
        : { kind: 'socket-unsettled', path, detail: listener.detail };
  }
};
