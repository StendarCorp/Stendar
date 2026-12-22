import path from 'node:path';
import { Effect } from 'effect';
import type { Scope } from 'effect/Scope';
import { OccupancyHeld, OccupancyUnavailable } from '@stendar/control/lifecycle';
import { isSqliteLocked, openExclusiveSqliteOccupancy } from './owner-restricted-sqlite.js';

const occupancyDatabaseFileName = 'occupancy.sqlite';

export interface StateDirectoryOccupancy {
  readonly databasePath: string;
}

export const acquireSqliteStateDirectoryOccupancy = (input: {
  readonly stateDirectory: string;
  readonly busyTimeoutMs: number;
  readonly ownsProcess?: boolean | undefined;
}): Effect.Effect<StateDirectoryOccupancy, OccupancyHeld | OccupancyUnavailable, Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const databasePath = path.join(input.stateDirectory, occupancyDatabaseFileName);
        const database = openExclusiveSqliteOccupancy({
          databasePath,
          directoryLabel: 'state directory',
          directoryOwnership: 'stendar-owned',
          tableName: 'stendar_occupancy',
          busyTimeoutMs: input.busyTimeoutMs,
          ownsProcess: input.ownsProcess,
        });
        return { databasePath, database };
      },
      catch: (cause) =>
        isSqliteLocked(cause)
          ? new OccupancyHeld({ stateDirectory: input.stateDirectory })
          : new OccupancyUnavailable({ stateDirectory: input.stateDirectory, cause }),
    }),
    ({ database }) =>
      Effect.sync(() => {
        if (database.open) database.close();
      }),
  ).pipe(Effect.map(({ databasePath }) => ({ databasePath })));
