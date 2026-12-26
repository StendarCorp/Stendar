import {
  observeTrustedTime,
  trustedTimeAfterFailedCheckpointRead,
  type TrustedTimeObservation,
} from '../../../src/lifecycle/index.js';
import { monotonicEpoch, type TransactionContext } from '../../../src/resources/index.js';
import { writeTrustedClockCheckpoint } from '../../../src/lifecycle/trusted-clock-checkpoint.js';

const epoch = monotonicEpoch('epoch-one');

export const continuousTrustedTime: TrustedTimeObservation = {
  wallClockMilliseconds: 61_000,
  status: 'trusted',
  checkpoint: {
    wallClockMilliseconds: 61_000,
    monotonicMilliseconds: 61_000,
    monotonicEpoch: epoch,
    status: 'trusted',
    lastTrustedWallClockMilliseconds: 61_000,
  },
  hostResumed: false,
  timeDrivenAuthorityTransitionsAllowed: true,
  sessionsAndChallengesValid: true,
  uncertainty: null,
  retryAfterMilliseconds: 0,
};

export const trustedResume: TrustedTimeObservation = {
  wallClockMilliseconds: 61_000,
  status: 'trusted',
  checkpoint: {
    wallClockMilliseconds: 61_001,
    monotonicMilliseconds: 61_001,
    monotonicEpoch: epoch,
    status: 'trusted',
    lastTrustedWallClockMilliseconds: 61_001,
  },
  hostResumed: true,
  timeDrivenAuthorityTransitionsAllowed: true,
  sessionsAndChallengesValid: false,
  uncertainty: null,
  retryAfterMilliseconds: 0,
};

export const uncertainTime: TrustedTimeObservation = {
  wallClockMilliseconds: 61_000,
  status: 'clock_uncertain',
  checkpoint: {
    wallClockMilliseconds: 1_000,
    monotonicMilliseconds: 1_000,
    monotonicEpoch: epoch,
    status: 'clock_uncertain',
    lastTrustedWallClockMilliseconds: 2_000,
  },
  hostResumed: false,
  timeDrivenAuthorityTransitionsAllowed: false,
  sessionsAndChallengesValid: false,
  uncertainty: 'behind-last-trusted',
  retryAfterMilliseconds: 1_000,
};

export const failedRead: TrustedTimeObservation = trustedTimeAfterFailedCheckpointRead({
  monotonicEpoch: epoch,
  wallClockMilliseconds: 61_000,
});

export const writeObservedCheckpoint = (context: TransactionContext) =>
  writeTrustedClockCheckpoint(context, {
    access: { execute: () => undefined },
    checkpoint: observeTrustedTime({
      previous: null,
      wallClockMilliseconds: 1_000,
      monotonicMilliseconds: 1_000,
      monotonicEpoch: epoch,
    }).checkpoint,
    previous: null,
  });
