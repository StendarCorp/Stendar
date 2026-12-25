import path from 'node:path';
import { Deferred, Effect, Queue, Schedule } from 'effect';
import type { Scope } from 'effect/Scope';
import { lookAt, requireFound, type FileIdentity } from '@stendar/client-protocol/installation';
import {
  daemonLockFile,
  OccupancyHeld,
  OccupancyLost,
  OccupancyUnavailable,
} from '@stendar/control/lifecycle';
import { isSameStateFile } from '@stendar/control/resources/state-file';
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
  readonly lost: Effect.Effect<never, OccupancyLost>;
  readonly isHeld: () => boolean;
  readonly directory: FileIdentity;
  readonly file: () => FileIdentity;
  readonly retaken: Effect.Effect<void>;
  readonly [heldLock]: true;
}

interface OccupancyInput {
  readonly stateDirectory: string;
  readonly busyTimeoutMs: number;
}

interface HeldOccupancy {
  readonly databasePath: string;
  readonly directory: FileIdentity;
  occupancy: ExclusiveSqliteOccupancy;
}

const pathCheckInterval = '500 millis';
const retakeInterval = '50 millis';
const retakeRetries = 9;

const openOccupancy = (databasePath: string, busyTimeoutMs: number): ExclusiveSqliteOccupancy =>
  openExclusiveSqliteOccupancy({
    databasePath,
    directoryLabel: 'state directory',
    directoryOwnership: 'stendar-owned',
    tableName: 'stendar_occupancy',
    busyTimeoutMs,
  });

const directoryOf = (databasePath: string): FileIdentity => {
  const directory = path.dirname(databasePath);
  return requireFound(lookAt(directory));
};

const requireSameDirectory = (databasePath: string, directory: FileIdentity): void => {
  if (!isSameStateFile(directory, directoryOf(databasePath))) {
    throw new Error(`${path.dirname(databasePath)} is not the directory that this daemon uses`);
  }
};

const deniedLookCodes: ReadonlySet<unknown> = new Set(['EACCES', 'EPERM']);

const staysUntilSeenElsewhere = ({ isAtPath }: ExclusiveSqliteOccupancy): boolean => {
  try {
    return isAtPath();
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && deniedLookCodes.has(cause.code)) return true;
    throw cause;
  }
};

const holdFileAtPath = (held: HeldOccupancy): 'kept' | 'retaken' => {
  const { databasePath, directory, occupancy } = held;
  if (staysUntilSeenElsewhere(occupancy)) return 'kept';
  requireSameDirectory(databasePath, directory);
  const retaken = openOccupancy(databasePath, 0);
  try {
    requireSameDirectory(databasePath, directory);
  } catch (cause) {
    retaken.database.close();
    throw cause;
  }
  held.occupancy = retaken;
  occupancy.database.close();
  return 'retaken';
};

const loseWithPath = (
  stateDirectory: string,
  held: HeldOccupancy,
  retakes: Queue.Queue<'retaken'>,
): Effect.Effect<never, OccupancyLost> =>
  Effect.try({
    try: () => holdFileAtPath(held),
    catch: (cause) => new OccupancyLost({ stateDirectory, cause }),
  }).pipe(
    Effect.retry({ schedule: Schedule.spaced(retakeInterval), times: retakeRetries }),
    Effect.tap((found) => (found === 'retaken' ? Queue.offer(retakes, found) : Effect.void)),
    Effect.andThen(Effect.sleep(pathCheckInterval)),
    Effect.forever,
  );

export const acquireSqliteStateDirectoryOccupancy = (
  input: OccupancyInput,
): Effect.Effect<StateDirectoryOccupancy, OccupancyHeld | OccupancyUnavailable, Scope> =>
  Effect.gen(function* () {
    const { stateDirectory, busyTimeoutMs } = input;
    const held = yield* Effect.acquireRelease(
      Effect.try({
        try: (): HeldOccupancy => {
          const databasePath = path.join(stateDirectory, daemonLockFile);
          const occupancy = openOccupancy(databasePath, busyTimeoutMs);
          return { databasePath, directory: directoryOf(databasePath), occupancy };
        },
        catch: (cause) =>
          isSqliteLocked(cause)
            ? new OccupancyHeld({ stateDirectory })
            : new OccupancyUnavailable({ stateDirectory, cause }),
      }),
      ({ occupancy }) =>
        Effect.sync(() => {
          if (occupancy.database.open) occupancy.database.close();
        }),
    );
    const lost = yield* Deferred.make<never, OccupancyLost>();
    const retakes = yield* Queue.sliding<'retaken'>(1);
    yield* loseWithPath(stateDirectory, held, retakes).pipe(
      Effect.catch((cause) => Deferred.fail(lost, cause)),
      Effect.forkScoped,
    );
    return {
      stateDirectory,
      databasePath: held.databasePath,
      lost: Deferred.await(lost),
      isHeld: () => held.occupancy.isAtPath(),
      directory: held.directory,
      file: () => held.occupancy.file,
      retaken: Effect.asVoid(Queue.take(retakes)),
      [heldLock]: true as const,
    };
  });

export const inspectHeldProductFiles = (
  { stateDirectory }: StateDirectoryOccupancy,
  productDatabasePath: string,
): Effect.Effect<SqliteFileSet, OccupancyUnavailable> =>
  Effect.try({
    try: () => inspectSqliteFiles(productDatabasePath),
    catch: (cause) => new OccupancyUnavailable({ stateDirectory, cause }),
  });
