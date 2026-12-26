import type { TrustedTimeObservation } from '../../../src/lifecycle/index.js';
import { monotonicEpoch } from '../../../src/resources/index.js';

export const uncertainTimeWithTrustedCheckpoint: TrustedTimeObservation = {
  wallClockMilliseconds: 61_000,
  status: 'clock_uncertain',
  checkpoint: {
    wallClockMilliseconds: 1_000,
    monotonicMilliseconds: 1_000,
    monotonicEpoch: monotonicEpoch('epoch-one'),
    status: 'trusted',
    lastTrustedWallClockMilliseconds: 1_000,
  },
  hostResumed: false,
  timeDrivenAuthorityTransitionsAllowed: false,
  sessionsAndChallengesValid: false,
  uncertainty: 'stabilizing',
  retryAfterMilliseconds: 60_000,
};
