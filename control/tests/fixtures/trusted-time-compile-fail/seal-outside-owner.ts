import { observedTrustedClockCheckpoint as recordReading } from '../../../src/lifecycle/index.js';
import { observedTrustedClockCheckpoint } from '../../../src/resources/index.js';
import { monotonicEpoch } from '../../../src/resources/index.js';

const forged = {
  wallClockMilliseconds: 0,
  monotonicMilliseconds: 0,
  monotonicEpoch: monotonicEpoch('epoch-one'),
  status: 'trusted',
  lastTrustedWallClockMilliseconds: 0,
} as const;

export const sealedByRenamedImport = recordReading(forged);
export const sealedThroughResources = observedTrustedClockCheckpoint(forged);
