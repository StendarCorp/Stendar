import { startFailedMessage, type FailedLaunch, type UnlockFailed } from './daemon-launch.js';
import { failedUnlockMessage, inTheWaySentence, OccupiedDetail } from './daemon-occupied.js';

interface ToldLaunch {
  readonly reason: string;
  readonly detail: string | OccupiedDetail;
  readonly said: string;
}

const tellLaunch = (failed: FailedLaunch, platform: NodeJS.Platform): ToldLaunch => {
  switch (failed.kind) {
    case 'start-failed': {
      const detail = startFailedMessage(failed);
      return { reason: failed.reason, detail, said: detail };
    }
    case 'unavailable':
      return { reason: failed.kind, detail: failed.detail, said: failed.detail };
    case 'occupied':
      return {
        reason: 'unavailable',
        detail: new OccupiedDetail(failed.occupied, platform),
        said: inTheWaySentence(failed.occupied, platform),
      };
  }
};

const asSentence = (said: string): string => (/[.!?]$/u.test(said) ? said : `${said}.`);

export const reportedUnlockFailure = (
  { failed, relock, made }: UnlockFailed,
  platform: NodeJS.Platform,
): { readonly result: Readonly<Record<string, unknown>>; readonly message: string } => {
  const unlock = tellLaunch(failed, platform);
  const { reason, detail } = unlock;
  const result = { kind: 'unlock-failed', reason, detail };
  if (relock.kind === 'started') {
    return {
      result: { ...result, relocked: true },
      message: failedUnlockMessage({
        unit: 'daemon',
        unlock: unlock.said,
        relock: undefined,
        made,
        now: 'locked',
        next: 'Run `stendar daemon unlock` to try again.',
      }),
    };
  }
  const relocking = tellLaunch(relock.failed, platform);
  const { after } = relock;
  const unknown = after.runState === 'unknown' ? tellLaunch(after.because, platform) : undefined;
  const told = new Set([unlock.said]);
  const once = (said: string): string => {
    if (told.has(said)) return 'the reason is the same.';
    told.add(said);
    return said;
  };
  const relockSaid = once(relocking.said);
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
    message: failedUnlockMessage({
      unit: 'daemon',
      unlock: unlock.said,
      relock: relockSaid,
      made,
      now: {
        said: after.nothingRuns
          ? 'Nothing runs now.'
          : `Stendar could not confirm that no daemon process runs: ${unknown === undefined ? `the run state is ${after.runState}.` : asSentence(once(unknown.said))}`,
      },
      next: after.nothingRuns
        ? 'Run `stendar daemon start --locked` and then `stendar daemon unlock`, or run `stendar daemon start` at a terminal.'
        : 'Run `stendar doctor` for the next step.',
    }),
  };
};
