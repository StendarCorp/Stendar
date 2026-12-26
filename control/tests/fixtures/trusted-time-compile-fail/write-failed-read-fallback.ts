import { trustedTimeAfterFailedCheckpointRead } from '../../../src/lifecycle/index.js';
import { monotonicEpoch, type TransactionContext } from '../../../src/resources/index.js';
import { writeTrustedClockCheckpoint } from '../../../src/lifecycle/trusted-clock-checkpoint.js';

export const writeFailedReadFallback = (context: TransactionContext) =>
  writeTrustedClockCheckpoint(context, {
    access: { execute: () => undefined },
    checkpoint: trustedTimeAfterFailedCheckpointRead({
      monotonicEpoch: monotonicEpoch('epoch-one'),
      wallClockMilliseconds: 61_000,
    }).checkpoint,
    previous: null,
  });
