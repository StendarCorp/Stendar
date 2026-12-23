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

export const namedProcesses = (
  processes: readonly number[],
  one: string,
  several: string,
): string =>
  processes.length === 1
    ? `process ${processes.join('')} ${one}`
    : `processes ${processes.join(', ')} ${several}`;

export const foundInTheWay = (found: InstallationInTheWay): string => {
  switch (found.kind) {
    case 'lock-held': {
      const holder =
        found.holders.kind === 'listed'
          ? namedProcesses(found.holders.processes, 'holds', 'hold')
          : 'a process holds';
      return `${holder} the daemon lock ${found.path}, and Stendar cannot confirm that it is the daemon it started`;
    }
    case 'lock-unreadable':
      return `the daemon lock ${found.path} could not be opened (${found.detail})`;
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
