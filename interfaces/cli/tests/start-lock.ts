import { attemptComposedDaemonStartLock } from '../src/integration/child-env.js';
import { HeldProcessLock } from '../src/integration/process-lock.js';

export const heldLock = async (lockPath: string): Promise<HeldProcessLock> => {
  const attempt = await HeldProcessLock.attempt({ path: lockPath });
  if (attempt.kind !== 'held') throw new Error(`the lock at ${lockPath} was ${attempt.kind}`);
  return attempt.lock;
};

export const heldStartLock = async (stateDirectory: string): Promise<HeldProcessLock> => {
  const attempt = await attemptComposedDaemonStartLock(stateDirectory);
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
