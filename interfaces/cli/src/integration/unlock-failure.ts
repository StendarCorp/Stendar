import type { AfterFailedRelock } from './daemon-launch.js';
import type { Unsettled } from './daemon-presence.js';
import { goOnAdvice } from './unsettled-message.js';

export const unlockRunStateUnknown = (
  detail: string,
  unsettled: readonly Unsettled[] = [],
  command = 'stendar daemon unlock',
): string =>
  `Stendar could not tell whether a daemon runs: ${detail}. Nothing was unlocked. ${goOnAdvice(command, unsettled)}`;

export const unlockRecordUnreadable = (unsettled: readonly Unsettled[]): string =>
  `The daemon run record cannot be read, so nothing was unlocked. ${goOnAdvice('stendar daemon unlock', unsettled)}`;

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
