import { lstatSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fileIdentityText,
  HeldDaemonLock,
  lookAtDaemonLock,
  type FileIdentity,
} from './daemon-lock.js';

const takeAttempts = 5;
const takeAgainMilliseconds = 50;
const superuser = 0;

export const busyAnswer = 'busy\n';
export const freeAnswer = 'free\n';

export type HelperRequest = 'hold' | 'look';

export const heldAnswer = (file: FileIdentity): string => `held ${fileIdentityText(file)}\n`;

const becomeOwnerOf = (stateDirectory: string): void => {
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
  const facts = lstatSync(stateDirectory);
  if (!facts.isDirectory()) throw new Error('the state directory is not a directory');
  if (getuid() !== superuser || facts.uid === superuser) return;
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
    if (look.kind === 'free') return freeAnswer;
    return look.kind === 'lock-held' ? busyAnswer : undefined;
  }
  if (request !== 'hold') return undefined;
  const attempt = await takePatiently(stateDirectory);
  if (attempt.kind === 'lock-held') return busyAnswer;
  if (attempt.kind !== 'taken') return undefined;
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
  becomeOwnerOf(stateDirectory);
  const answer = await answerOf(request, stateDirectory);
  if (answer === undefined) {
    process.exitCode = 1;
    return;
  }
  process.stdout.write(answer);
};
