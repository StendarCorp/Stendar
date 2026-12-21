import type { AfterFailedRelock } from './daemon-launch.js';

export const unlockFailedStopped = (
  failed: { readonly relockDetail: string } & AfterFailedRelock,
): string => {
  const failure = `The daemon did not unlock, and it did not start locked again: ${failed.relockDetail}`;
  if (failed.nothingRuns) {
    return `${failure}\nNothing runs now. Run \`stendar daemon start --locked\` and then \`stendar daemon unlock\`, or run \`stendar daemon start\` at a terminal.`;
  }
  const checked =
    failed.runState === 'unknown'
      ? `checking for one failed: ${failed.runStateDetail}`
      : `run state: ${failed.runState}`;
  return `${failure}\nStendar could not confirm that no daemon process runs (${checked}). Run \`stendar doctor\` for the next step.`;
};
