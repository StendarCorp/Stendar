import fs from 'node:fs';
import path from 'node:path';
import { Effect, Schedule } from 'effect';
import type { Scope } from 'effect/Scope';
import { daemonLockFile, OccupancyHeld, OccupancyUnavailable } from '@stendar/control/lifecycle';
import {
  inspectSqliteFiles,
  isSqliteLocked,
  openExclusiveSqliteOccupancy,
  type ExclusiveSqliteOccupancy,
  type SqliteFileSet,
} from './owner-restricted-sqlite.js';

const heldLock = Symbol('held state directory lock');

export interface StateDirectoryOccupancy {
  readonly stateDirectory: string;
  readonly databasePath: string;
  readonly [heldLock]: true;
}

interface OccupancyInput {
  readonly stateDirectory: string;
  readonly busyTimeoutMs: number;
}

interface HeldOccupancy {
  readonly databasePath: string;
  occupancy: ExclusiveSqliteOccupancy;
}

const replacementCheckInterval = '1 second';

const openOccupancy = (databasePath: string, busyTimeoutMs: number): ExclusiveSqliteOccupancy =>
  openExclusiveSqliteOccupancy({
    databasePath,
    directoryLabel: 'state directory',
    directoryOwnership: 'stendar-owned',
    tableName: 'stendar_occupancy',
    busyTimeoutMs,
  });

const holdReplacedFile = (held: HeldOccupancy): void => {
  const { databasePath, occupancy } = held;
  if (occupancy.isAtPath() || !fs.existsSync(path.dirname(databasePath))) return;
  held.occupancy = openOccupancy(databasePath, 0);
  occupancy.database.close();
};

const keepHoldingPath = (held: HeldOccupancy): Effect.Effect<void, never, Scope> =>
  Effect.try(() => holdReplacedFile(held)).pipe(
    Effect.ignore,
    Effect.repeat(Schedule.spaced(replacementCheckInterval)),
    Effect.forkScoped,
    Effect.asVoid,
  );

export const acquireSqliteStateDirectoryOccupancy = (
  input: OccupancyInput,
): Effect.Effect<StateDirectoryOccupancy, OccupancyHeld | OccupancyUnavailable, Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: (): HeldOccupancy => {
        const databasePath = path.join(input.stateDirectory, daemonLockFile);
        return { databasePath, occupancy: openOccupancy(databasePath, input.busyTimeoutMs) };
      },
      catch: (cause) =>
        isSqliteLocked(cause)
          ? new OccupancyHeld({ stateDirectory: input.stateDirectory })
          : new OccupancyUnavailable({ stateDirectory: input.stateDirectory, cause }),
    }),
    (held) =>
      Effect.sync(() => {
        if (held.occupancy.database.open) held.occupancy.database.close();
      }),
  ).pipe(
    Effect.tap(keepHoldingPath),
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
