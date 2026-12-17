import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { installationLayoutEnvironmentKeys } from '@stendar/control/lifecycle';
import {
  HeldProcessLock,
  processLockNamesThisProcess,
  type ProcessLockAttempt,
  type ProcessLockDependencies,
} from './process-lock.js';

const baselineEnvironmentKeys = new Set<string>([
  ...installationLayoutEnvironmentKeys,
  'ComSpec',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'PATH',
  'Path',
  'SHELL',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_CACHE_HOME',
]);

const strippedStendarKeys = new Set([
  'STENDAR_PASSPHRASE',
  'STENDAR_SECRET',
  'STENDAR_PASSWORD',
  'STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE',
  'STENDAR_ENROLLMENT_ADMISSION_FD',
  'STENDAR_UNLOCK_PASSPHRASE_FD',
  'STENDAR_STARTUP_FAILURE_FD',
  'STENDAR_START_LOCKED',
]);

export type ComposedDaemonDescriptors =
  | {
      readonly admission?: string;
      readonly unlockPassphrase?: string;
      readonly startupFailure?: string;
      readonly locked?: never;
    }
  | {
      readonly locked: true;
      readonly startupFailure?: string;
      readonly admission?: never;
      readonly unlockPassphrase?: never;
    };

export const buildComposedDaemonChildEnv = (
  source: NodeJS.ProcessEnv,
  descriptors: ComposedDaemonDescriptors = {},
): NodeJS.ProcessEnv => {
  const result: NodeJS.ProcessEnv = {};
  for (const key of baselineEnvironmentKeys) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) result[key] = value;
  }
  for (const [key, value] of Object.entries(source)) {
    if (!key.startsWith('STENDAR_') || key.endsWith('_TOKEN') || strippedStendarKeys.has(key)) {
      continue;
    }
    if (typeof value === 'string' && value.length > 0) result[key] = value;
  }
  if (descriptors.admission !== undefined) {
    result.STENDAR_ENROLLMENT_ADMISSION_FD = descriptors.admission;
  }
  if (descriptors.unlockPassphrase !== undefined) {
    result.STENDAR_UNLOCK_PASSPHRASE_FD = descriptors.unlockPassphrase;
  }
  if (descriptors.startupFailure !== undefined) {
    result.STENDAR_STARTUP_FAILURE_FD = descriptors.startupFailure;
  }
  if (descriptors.locked === true) result.STENDAR_START_LOCKED = '1';
  return result;
};

const startLockFileName = 'composed-daemon-start.lock';

export const daemonStartLockHolder = 'daemon start';

export const daemonStartLockRefuses =
  'A stendar daemon start, daemon stop, setup, install and uninstall refuse';

export const composedDaemonStartLockPath = (stateDirectory: string): string =>
  resolve(stateDirectory, startLockFileName);

export const composedDaemonStartLockNamesThisProcess = (stateDirectory: string): Promise<boolean> =>
  processLockNamesThisProcess(composedDaemonStartLockPath(stateDirectory));

export const attemptComposedDaemonStartLock = (
  stateDirectory: string,
  dependencies?: ProcessLockDependencies,
): Promise<ProcessLockAttempt> =>
  HeldProcessLock.attempt({
    path: composedDaemonStartLockPath(stateDirectory),
    prepare: async () => {
      await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    },
    ...(dependencies === undefined ? {} : { dependencies }),
  });
