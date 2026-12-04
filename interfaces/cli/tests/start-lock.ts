import { attemptComposedDaemonStartLock } from '../src/integration/child-env.js';
import type { HeldProcessLock, ProcessLockDependencies } from '../src/integration/process-lock.js';

export const heldStartLock = async (
  stateDirectory: string,
  dependencies?: ProcessLockDependencies,
): Promise<HeldProcessLock> => {
  const attempt = await attemptComposedDaemonStartLock(stateDirectory, dependencies);
  if (attempt.kind !== 'held') {
    throw new Error(`the daemon start lock in ${stateDirectory} was ${attempt.kind}`);
  }
  return attempt.lock;
};

export const whileStartLockHeld = async <T>(
  stateDirectory: string,
  run: () => Promise<T>,
): Promise<T> => {
  const lock = await heldStartLock(stateDirectory);
  try {
    return await run();
  } finally {
    await lock.release();
  }
};
