import type { TrustedTimeObservation } from '../../../src/lifecycle/index.js';
import { monotonicEpoch } from '../../../src/resources/index.js';

export const uncertaintyWithoutReason: TrustedTimeObservation = {
  wallClockMilliseconds: 61_000,
  status: 'clock_uncertain',
  checkpoint: {
    wallClockMilliseconds: 1_000,
    monotonicMilliseconds: 1_000,
    monotonicEpoch: monotonicEpoch('epoch-one'),
    status: 'clock_uncertain',
    lastTrustedWallClockMilliseconds: 1_000,
  },
  hostResumed: false,
  timeDrivenAuthorityTransitionsAllowed: false,
  sessionsAndChallengesValid: false,
  uncertainty: null,
  retryAfterMilliseconds: 60_000,
};
