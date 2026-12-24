import { startFailedMessage, type FailedLaunch, type UnlockFailed } from './daemon-launch.js';
import { capitalized, explainOccupied } from './daemon-occupied.js';

interface ExplainedLaunch {
  readonly reason: string;
  readonly detail: string;
  readonly step?: string;
}

const explainLaunch = (failed: FailedLaunch, platform: NodeJS.Platform): ExplainedLaunch => {
  switch (failed.kind) {
    case 'start-failed':
      return { reason: failed.reason, detail: startFailedMessage(failed) };
    case 'unavailable':
      return { reason: failed.kind, detail: failed.detail };
    case 'occupied': {
      const { found, step } = explainOccupied(failed.occupied, platform);
      return { reason: 'unavailable', detail: found, step };
    }
  }
};

const said = ({ detail, step }: ExplainedLaunch): string =>
  step === undefined ? detail : `${capitalized(detail)}. ${step}.`;

export const reportedUnlockFailure = (
  { failed, relock }: UnlockFailed,
  platform: NodeJS.Platform,
): { readonly result: object; readonly message: string } => {
  const unlock = explainLaunch(failed, platform);
  const { reason, detail } = unlock;
  const result = { kind: 'unlock-failed', reason, detail };
  if (relock.kind === 'started') {
    return {
      result: { ...result, relocked: true },
      message: `${said(unlock)}\nThe daemon did not unlock, and it is locked again. Run \`stendar daemon unlock\` to try again.`,
    };
  }
  const relocking = explainLaunch(relock.failed, platform);
  const { after } = relock;
  const unknown = after.runState === 'unknown' ? explainLaunch(after.because, platform) : undefined;
  const failure = `${said(unlock)}\nThe daemon did not unlock, and it did not start locked again: ${said(relocking)}`;
  return {
    result: {
      ...result,
      relocked: false,
      relockReason: relocking.reason,
      relockDetail: relocking.detail,
      runState: after.runState,
      ...(unknown === undefined ? {} : { runStateDetail: unknown.detail }),
      nothingRuns: after.nothingRuns,
    },
    message: after.nothingRuns
      ? `${failure}\nNothing runs now. Run \`stendar daemon start --locked\` and then \`stendar daemon unlock\`, or run \`stendar daemon start\` at a terminal.`
      : `${failure}\nStendar could not confirm that no daemon process runs (${unknown === undefined ? `run state: ${after.runState}` : `checking for one failed: ${unknown.detail}`}). Run \`stendar doctor\` for the next step.`,
  };
};
