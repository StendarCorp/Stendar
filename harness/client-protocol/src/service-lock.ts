import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, type BigIntStats } from 'node:fs';
import { processStat } from '@stendar/control/resources/process-signal';
import { isSameStateFile } from '@stendar/control/resources/state-file';
import {
  AbsentStateDirectory,
  belongsWithItsDirectory,
  daemonLockPath,
  lostLock,
  lookFor,
  replacedDetail,
  unreachableDetail,
  unreachableLock,
  type DaemonLockAttempt,
  type DaemonLockHold,
  type DaemonLockLook,
  type FileIdentity,
  type LockFault,
  type LockInTheWay,
  type Looked,
  type LostLock,
} from './daemon-lock.js';
import {
  busyAnswer,
  freeAnswer,
  heldAnswer,
  isHeldAnswer,
  lostAnswer,
  type HelperRequest,
} from './lock-helper.js';

const answerMilliseconds = 5_000;
const endMilliseconds = 2_000;
const answerByteLimit = 128;

interface HelperProgram {
  readonly command: string;
  readonly args: readonly string[];
}

export type HelperLaunch = () => HelperProgram;

interface Asked {
  readonly helper: ChildProcess | undefined;
  readonly answer: string | undefined;
  readonly cutOff: boolean;
  readonly late: boolean;
}

type ServiceLockFault = Exclude<LockFault, 'wrong-account' | 'unreachable'>;

const entryAt = (path: string): Looked<BigIntStats> =>
  lookFor(() => lstatSync(path, { bigint: true }));

const faultDetails: Readonly<Record<ServiceLockFault, string>> = {
  'not-a-directory': 'its directory is a link or no directory at all',
  'not-a-file': 'it is not a regular file',
  'other-account': 'it does not belong to the account that owns its directory',
  'not-asked': 'the process that locks it could not start',
  unanswered: 'the process that locks it gave no answer',
  unusable: 'the service account could not lock it',
};

const unreadable = (path: string, fault: ServiceLockFault): LockInTheWay => ({
  kind: 'lock-unreadable',
  path,
  detail: faultDetails[fault],
  fault,
});

const unlocked = (path: string, asked: Asked): LockInTheWay => {
  const entry = entryAt(path);
  if (entry.kind === 'unreadable') return unreachableLock(path, entry.cause);
  if (entry.kind === 'present' && !entry.found.isFile()) return unreadable(path, 'not-a-file');
  if (asked.helper?.pid === undefined) return unreadable(path, 'not-asked');
  if (entry.kind === 'absent') return unreadable(path, 'unanswered');
  if (!belongsWithItsDirectory(path)) return unreadable(path, 'other-account');
  return unreadable(path, asked.late ? 'unanswered' : 'unusable');
};

const endedDetail = 'the process that locks it was ended';

const wasEnded = ({ helper, cutOff, late }: Asked): boolean =>
  !late && (cutOff || (helper?.signalCode ?? null) !== null);

const refusedByHelper = (path: string, asked: Asked): LockInTheWay => {
  if (asked.answer === busyAnswer) return { kind: 'lock-held', path };
  if (asked.answer === lostAnswer) return lostLock(path, replacedDetail);
  return wasEnded(asked) ? lostLock(path, endedDetail) : unlocked(path, asked);
};

const hasEnded = (helper: ChildProcess): boolean =>
  helper.pid === undefined || helper.exitCode !== null || helper.signalCode !== null;

const isRunning = (helper: ChildProcess): boolean => {
  if (hasEnded(helper) || helper.pid === undefined) return false;
  if (process.platform !== 'linux') return true;
  const stat = processStat(helper.pid);
  return (
    stat !== undefined && stat.parentPid === process.pid && !['Z', 'X', 'x'].includes(stat.state)
  );
};

const ends = (helper: ChildProcess, milliseconds: number): Promise<boolean> =>
  new Promise((resolve) => {
    if (hasEnded(helper)) {
      resolve(true);
      return;
    }
    const finish = (ended: boolean): void => {
      clearTimeout(timer);
      helper.off('exit', onExit);
      resolve(ended);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), milliseconds);
    helper.once('exit', onExit);
  });

const endHelper = async (helper: ChildProcess | undefined): Promise<void> => {
  if (helper === undefined) return;
  helper.stdin?.destroy();
  if (await ends(helper, endMilliseconds)) return;
  helper.kill('SIGKILL');
  await ends(helper, endMilliseconds);
};

const firstLineOf = (helper: ChildProcess): Promise<Omit<Asked, 'helper'>> =>
  new Promise((resolve) => {
    let received = '';
    const finish = (asked: Partial<Omit<Asked, 'helper'>> = {}): void => {
      clearTimeout(timer);
      resolve({ answer: undefined, cutOff: false, late: false, ...asked });
    };
    const timer = setTimeout(() => finish({ late: true }), answerMilliseconds);
    helper.once('error', () => finish());
    helper.stdout?.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
      if (received.length > answerByteLimit) finish();
      else if (received.includes('\n')) finish({ answer: received });
    });
    helper.stdout?.once('close', () => finish({ cutOff: received.length > 0 }));
  });

const startHelper = (
  launch: HelperLaunch,
  request: HelperRequest,
  stateDirectory: string,
): ChildProcess | undefined => {
  try {
    const { command, args } = launch();
    const helper: ChildProcess = spawn(command, [...args, request, stateDirectory], {
      cwd: '/',
      detached: true,
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    helper.on('error', () => undefined);
    helper.stdin?.on('error', () => undefined);
    return helper;
  } catch {
    return undefined;
  }
};

const askHelper = async (
  launch: HelperLaunch,
  request: HelperRequest,
  stateDirectory: string,
): Promise<Asked> => {
  const helper = startHelper(launch, request, stateDirectory);
  return helper === undefined
    ? { helper, answer: undefined, cutOff: false, late: false }
    : { helper, ...(await firstLineOf(helper)) };
};

class ServiceLock implements DaemonLockHold {
  readonly #helper: ChildProcess;
  readonly #path: string;
  readonly #file: FileIdentity;
  #silent = true;
  #released = false;

  constructor(helper: ChildProcess, path: string, file: FileIdentity) {
    this.#helper = helper;
    this.#path = path;
    this.#file = file;
    helper.stdout?.on('data', () => {
      this.#silent = false;
    });
    helper.stdout?.once('close', () => {
      this.#silent = false;
    });
  }

  lost(): LostLock | undefined {
    if (this.#released) throw new TypeError(`the service lock ${this.#path} was released`);
    if (!this.#silent || !isRunning(this.#helper)) {
      return lostLock(this.#path, 'the process that held it ended');
    }
    const present = entryAt(this.#path);
    if (present.kind === 'unreadable') return lostLock(this.#path, unreachableDetail);
    return present.kind === 'present' &&
      present.found.isFile() &&
      isSameStateFile(this.#file, present.found)
      ? undefined
      : lostLock(this.#path, replacedDetail);
  }

  moveDirectory(move: { readonly from: string }): never {
    throw new TypeError(`the state of the service in ${move.from} is not moved`);
  }

  async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    await endHelper(this.#helper);
  }
}

export const takeServiceLock = async (input: {
  readonly launch: HelperLaunch;
  readonly stateDirectory: string;
}): Promise<DaemonLockAttempt> => {
  const { launch, stateDirectory } = input;
  const path = daemonLockPath(stateDirectory);
  const directory = entryAt(stateDirectory);
  if (directory.kind === 'absent') {
    return { kind: 'taken', lock: new AbsentStateDirectory(stateDirectory) };
  }
  if (directory.kind === 'unreadable') return unreachableLock(path, directory.cause);
  if (!directory.found.isDirectory()) return unreadable(path, 'not-a-directory');
  const asked = await askHelper(launch, 'hold', stateDirectory);
  const { helper, answer } = asked;
  const file = entryAt(path);
  if (
    helper !== undefined &&
    file.kind === 'present' &&
    file.found.isFile() &&
    answer === heldAnswer(file.found)
  ) {
    return { kind: 'taken', lock: new ServiceLock(helper, path, file.found) };
  }
  await endHelper(helper);
  if (file.kind === 'unreadable') return unreachableLock(path, file.cause);
  return isHeldAnswer(answer) ? lostLock(path, replacedDetail) : refusedByHelper(path, asked);
};

export const lookAtServiceLock = async (input: {
  readonly launch: HelperLaunch;
  readonly stateDirectory: string;
}): Promise<DaemonLockLook> => {
  const { launch, stateDirectory } = input;
  const path = daemonLockPath(stateDirectory);
  const directory = entryAt(stateDirectory);
  if (directory.kind === 'absent') return { kind: 'free' };
  if (directory.kind === 'unreadable') return unreachableLock(path, directory.cause);
  if (!directory.found.isDirectory()) return unreadable(path, 'not-a-directory');
  const asked = await askHelper(launch, 'look', stateDirectory);
  const { helper, answer } = asked;
  await endHelper(helper);
  return answer === freeAnswer ? { kind: 'free' } : refusedByHelper(path, asked);
};
