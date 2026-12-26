import type { TrustedTimeObservation } from '../../../src/lifecycle/index.js';
import { monotonicEpoch } from '../../../src/resources/index.js';

export const validSessionsAfterResume: TrustedTimeObservation = {
  wallClockMilliseconds: 61_000,
  status: 'trusted',
  checkpoint: {
    wallClockMilliseconds: 61_001,
    monotonicMilliseconds: 61_001,
    monotonicEpoch: monotonicEpoch('epoch-one'),
    status: 'trusted',
    lastTrustedWallClockMilliseconds: 61_001,
  },
  hostResumed: true,
  timeDrivenAuthorityTransitionsAllowed: true,
  sessionsAndChallengesValid: true,
  uncertainty: null,
  retryAfterMilliseconds: 0,
};
