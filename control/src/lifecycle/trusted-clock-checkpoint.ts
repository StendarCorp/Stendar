import { isObservedTrustedClockCheckpoint } from '../resources/index.js';
import type {
  ObservedTrustedClockCheckpoint,
  TransactionContext,
  TrustedClockCheckpoint,
} from '../resources/index.js';
import type { LifecyclePersistenceAccess } from './assembly.js';
import { observeTrustedTime, type TrustedTimeObservation } from './index.js';

const storedCheckpointSupersedes = (input: {
  readonly stored: TrustedClockCheckpoint;
  readonly incoming: ObservedTrustedClockCheckpoint;
}): boolean =>
  input.stored.status === 'trusted' &&
  input.incoming.status === 'trusted' &&
  observeTrustedTime({
    previous: input.incoming,
    wallClockMilliseconds: input.stored.wallClockMilliseconds,
    monotonicMilliseconds: input.stored.monotonicMilliseconds,
    monotonicEpoch: input.stored.monotonicEpoch,
  }).status === 'trusted';

const storedUncertaintyOutlastsIncoming = (input: {
  readonly stored: TrustedClockCheckpoint;
  readonly incoming: ObservedTrustedClockCheckpoint;
  readonly recorded: TrustedTimeObservation;
}): boolean =>
  input.stored.status === 'clock_uncertain' &&
  input.incoming.status === 'trusted' &&
  input.recorded.status === 'clock_uncertain';

const incomingIsLaterInStoredEpoch = (input: {
  readonly stored: TrustedClockCheckpoint;
  readonly incoming: ObservedTrustedClockCheckpoint;
}): boolean =>
  input.incoming.monotonicEpoch === input.stored.monotonicEpoch &&
  input.incoming.monotonicMilliseconds > input.stored.monotonicMilliseconds;

export const writeTrustedClockCheckpoint = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'execute'>;
    readonly checkpoint: ObservedTrustedClockCheckpoint;
    readonly previous: TrustedClockCheckpoint | null;
  },
): void => {
  if (!isObservedTrustedClockCheckpoint(input.checkpoint)) {
    throw new TypeError('trusted clock checkpoint was not observed');
  }
  const { previous } = input;
  if (
    previous !== null &&
    storedCheckpointSupersedes({ stored: previous, incoming: input.checkpoint })
  ) {
    return;
  }
  const recorded = observeTrustedTime({
    previous,
    wallClockMilliseconds: input.checkpoint.wallClockMilliseconds,
    monotonicMilliseconds: input.checkpoint.monotonicMilliseconds,
    monotonicEpoch: input.checkpoint.monotonicEpoch,
  });
  const persistedReading =
    previous !== null &&
    storedUncertaintyOutlastsIncoming({ stored: previous, incoming: input.checkpoint, recorded })
      ? incomingIsLaterInStoredEpoch({ stored: previous, incoming: input.checkpoint })
        ? recorded.checkpoint
        : previous
      : input.checkpoint;
  input.access.execute(
    context,
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds, discontinuity_count) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET wall_clock_milliseconds = excluded.wall_clock_milliseconds, monotonic_milliseconds = excluded.monotonic_milliseconds, monotonic_epoch = excluded.monotonic_epoch, status = excluded.status, last_trusted_wall_clock_milliseconds = MAX(stendar_lifecycle_trusted_time_checkpoints.last_trusted_wall_clock_milliseconds, excluded.last_trusted_wall_clock_milliseconds), discontinuity_count = stendar_lifecycle_trusted_time_checkpoints.discontinuity_count + excluded.discontinuity_count',
    [
      persistedReading.wallClockMilliseconds,
      persistedReading.monotonicMilliseconds,
      persistedReading.monotonicEpoch,
      persistedReading.status,
      input.checkpoint.lastTrustedWallClockMilliseconds,
      recorded.hostResumed || !recorded.sessionsAndChallengesValid ? 1 : 0,
    ],
  );
};
