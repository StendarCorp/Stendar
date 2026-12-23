import path from 'node:path';
import { Effect } from 'effect';
import type { Scope } from 'effect/Scope';
import { OccupancyHeld, OccupancyUnavailable } from '@stendar/control/lifecycle';
import {
  inspectSqliteFiles,
  isSqliteLocked,
  openExclusiveSqliteOccupancy,
  type SqliteFileSet,
} from './owner-restricted-sqlite.js';

const occupancyDatabaseFileName = 'occupancy.sqlite';

const heldLock = Symbol('held state directory lock');

export interface StateDirectoryOccupancy {
  readonly stateDirectory: string;
  readonly databasePath: string;
  readonly [heldLock]: true;
}

export const acquireSqliteStateDirectoryOccupancy = (input: {
  readonly stateDirectory: string;
  readonly busyTimeoutMs: number;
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
  ).pipe(
    Effect.map(({ databasePath }) => ({
      stateDirectory: input.stateDirectory,
      databasePath,
      [heldLock]: true as const,
    })),
  );

export const inspectHeldProductFiles = (
  { stateDirectory }: StateDirectoryOccupancy,
  productDatabasePath: string,
): Effect.Effect<SqliteFileSet, OccupancyUnavailable> =>
  Effect.try({
    try: () => inspectSqliteFiles(productDatabasePath),
    catch: (cause) => new OccupancyUnavailable({ stateDirectory, cause }),
  });
