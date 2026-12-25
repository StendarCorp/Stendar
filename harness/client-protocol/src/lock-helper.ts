import { lstatSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fileIdentityText,
  HeldDaemonLock,
  lookAtDaemonLock,
  lookFor,
  type FileIdentity,
  type LockInTheWay,
} from './daemon-lock.js';

const takeAttempts = 5;
const takeAgainMilliseconds = 50;
const superuser = 0;

export const busyAnswer = 'busy\n';
export const freeAnswer = 'free\n';
export const lostAnswer = 'lost\n';
const heldPrefix = 'held ';

export type HelperRequest = 'hold' | 'look';

export const heldAnswer = (file: FileIdentity): string =>
  `${heldPrefix}${fileIdentityText(file)}\n`;

export const isHeldAnswer = (answer: string | undefined): boolean =>
  answer?.startsWith(heldPrefix) === true;

const refusedAnswer = (refused: LockInTheWay): string | undefined => {
  switch (refused.kind) {
    case 'lock-held':
      return busyAnswer;
    case 'lock-lost':
      return lostAnswer;
    case 'lock-unreadable':
      return undefined;
  }
};

const becomeOwnerOf = (stateDirectory: string): boolean => {
  const { getuid, geteuid, getgid, getegid, getgroups, setgroups, setgid, setuid } = process;
  if (
    getuid === undefined ||
    geteuid === undefined ||
    getgid === undefined ||
    getegid === undefined ||
    getgroups === undefined
  ) {
    throw new Error('this platform has no accounts');
  }
  const directory = lookFor(() => lstatSync(stateDirectory));
  if (directory.kind === 'unreadable') throw directory.cause;
  if (directory.kind === 'absent' || !directory.found.isDirectory()) return false;
  const facts = directory.found;
  if (getuid() !== superuser || facts.uid === superuser) return true;
  setgroups?.([]);
  setgid?.(facts.gid);
  setuid?.(facts.uid);
  const changed =
    getuid() === facts.uid &&
    geteuid() === facts.uid &&
    getgid() === facts.gid &&
    getegid() === facts.gid &&
    getgroups().every((group) => group === facts.gid);
  if (!changed) throw new Error('the account did not change');
  return true;
};

const takePatiently = async (
  stateDirectory: string,
): Promise<ReturnType<typeof HeldDaemonLock.take>> => {
  for (let attempts = 1; ; attempts += 1) {
    const attempt = HeldDaemonLock.take(stateDirectory);
    if (attempt.kind !== 'lock-held' || attempts === takeAttempts) return attempt;
    await delay(takeAgainMilliseconds);
  }
};

const answerOf = async (
  request: string | undefined,
  stateDirectory: string,
): Promise<string | undefined> => {
  if (request === 'look') {
    const look = lookAtDaemonLock(stateDirectory);
    return look.kind === 'free' ? freeAnswer : refusedAnswer(look);
  }
  if (request !== 'hold') return undefined;
  const attempt = await takePatiently(stateDirectory);
  if (attempt.kind !== 'taken') return refusedAnswer(attempt);
  process.stdin.once('close', () => {
    attempt.lock.letGo();
    process.exit(0);
  });
  process.stdin.resume();
  return heldAnswer(attempt.lock.file);
};

export const runServiceLockHelper = async (argv: readonly string[]): Promise<void> => {
  const [request, stateDirectory] = argv;
  if (stateDirectory === undefined) throw new Error('the state directory is missing');
  const answer = becomeOwnerOf(stateDirectory)
    ? await answerOf(request, stateDirectory)
    : lostAnswer;
  if (answer === undefined) {
    process.exitCode = 1;
    return;
  }
  process.stdout.write(answer);
};
