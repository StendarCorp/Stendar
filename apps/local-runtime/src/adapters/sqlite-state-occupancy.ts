import fs from 'node:fs';
import path from 'node:path';
import { Effect, Schedule } from 'effect';
import type { Scope } from 'effect/Scope';
import { daemonLockFile, OccupancyHeld, OccupancyUnavailable } from '@stendar/control/lifecycle';
import { isSqliteLocked, openExclusiveSqliteOccupancy } from './owner-restricted-sqlite.js';
import type { SqliteConnection } from './sqlite-connection.js';

export interface StateDirectoryOccupancy {
  readonly databasePath: string;
}

interface OccupancyInput {
  readonly stateDirectory: string;
  readonly busyTimeoutMs: number;
}

interface HeldOccupancy {
  readonly databasePath: string;
  database: SqliteConnection;
  file: fs.BigIntStats | undefined;
}

const replacementCheckInterval = '1 second';

const fileAt = (filePath: string): fs.BigIntStats | undefined =>
  fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });

const openOccupancy = (input: OccupancyInput): HeldOccupancy => {
  const databasePath = path.join(input.stateDirectory, daemonLockFile);
  const database = openExclusiveSqliteOccupancy({
    databasePath,
    directoryLabel: 'state directory',
    directoryOwnership: 'stendar-owned',
    tableName: 'stendar_occupancy',
    busyTimeoutMs: input.busyTimeoutMs,
  });
  return { databasePath, database, file: fileAt(databasePath) };
};

const holdReplacedFile = (held: HeldOccupancy): void => {
  const stateDirectory = path.dirname(held.databasePath);
  if (!fs.existsSync(stateDirectory)) return;
  const present = fileAt(held.databasePath);
  if (present !== undefined && present.ino === held.file?.ino && present.dev === held.file.dev) {
    return;
  }
  const replacement = openOccupancy({ stateDirectory, busyTimeoutMs: 0 });
  const abandoned = held.database;
  held.database = replacement.database;
  held.file = replacement.file;
  abandoned.close();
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
      try: () => openOccupancy(input),
      catch: (cause) =>
        isSqliteLocked(cause)
          ? new OccupancyHeld({ stateDirectory: input.stateDirectory })
          : new OccupancyUnavailable({ stateDirectory: input.stateDirectory, cause }),
    }),
    (held) =>
      Effect.sync(() => {
        if (held.database.open) held.database.close();
      }),
  ).pipe(
    Effect.tap(keepHoldingPath),
    Effect.map(({ databasePath }) => ({ databasePath })),
  );
