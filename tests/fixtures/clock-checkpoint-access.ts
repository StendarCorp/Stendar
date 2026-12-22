import { Effect } from 'effect';
import type { LifecyclePersistenceAccess } from '@stendar/control/lifecycle/assembly';
import type { TrustedClockResource } from '@stendar/control/resources';

const checkpointTable = 'stendar_lifecycle_trusted_time_checkpoints';

export const withClockCheckpoint = <Access extends Pick<LifecyclePersistenceAccess, 'queryRows'>>(
  clock: TrustedClockResource,
  access: Access,
): Access => ({
  ...access,
  queryRows: (context, sql, parameters) => {
    if (!sql.includes(checkpointTable)) return access.queryRows(context, sql, parameters);
    const checkpoint = Effect.runSync(clock.readCheckpoint());
    return checkpoint === null
      ? []
      : [
          {
            wall_clock_milliseconds: checkpoint.wallClockMilliseconds,
            monotonic_milliseconds: checkpoint.monotonicMilliseconds,
            monotonic_epoch: checkpoint.monotonicEpoch,
            status: checkpoint.status,
            last_trusted_wall_clock_milliseconds: checkpoint.lastTrustedWallClockMilliseconds,
          },
        ];
  },
});
