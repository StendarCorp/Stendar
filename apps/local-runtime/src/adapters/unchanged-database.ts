import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Data } from 'effect';
import { sqliteArtifactPaths } from './owner-restricted-sqlite.js';

export class DatabaseReadRefused extends Data.TaggedError('DatabaseReadRefused')<{
  readonly cause: unknown;
}> {
  readonly nextStep =
    'Close every program that has product.sqlite open, then start the daemon again. If it still does not start, keep the state directory as it is and contact support.';
}

interface FileState {
  readonly size: bigint;
  readonly identity: string;
}

const fileState = (file: string): FileState | undefined => {
  const stats = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stats === undefined
    ? undefined
    : {
        size: stats.size,
        identity: `${stats.ino} ${stats.size} ${stats.mtimeNs}`,
      };
};

const databaseState = (databasePath: string) => {
  const [database, writeAheadLog, sharedMemory, journal] =
    sqliteArtifactPaths(databasePath).map(fileState);
  return { database, writeAheadLog, sharedMemory, journal };
};

type DatabaseState = ReturnType<typeof databaseState>;

const hasContent = (file: FileState | undefined): boolean => file !== undefined && file.size > 0n;

const lockFree = 'vfs=unix-none';

const openMode = (state: DatabaseState): string => {
  if (hasContent(state.writeAheadLog)) {
    return state.sharedMemory === undefined ? lockFree : 'readonly_shm=1';
  }
  return hasContent(state.journal) ? 'readonly_shm=1' : 'immutable=1';
};

const sameState = (before: DatabaseState, after: DatabaseState): boolean =>
  before.database?.identity === after.database?.identity &&
  before.writeAheadLog?.identity === after.writeAheadLog?.identity &&
  before.sharedMemory?.identity === after.sharedMemory?.identity &&
  before.journal?.identity === after.journal?.identity;

const readOnce = <A>(
  databasePath: string,
  mode: string,
  read: (database: DatabaseSync) => A,
): A => {
  const location = pathToFileURL(databasePath);
  location.search = mode;
  const database = new DatabaseSync(location, { readOnly: true });
  try {
    if (mode === lockFree) database.exec('PRAGMA locking_mode = EXCLUSIVE');
    return read(database);
  } finally {
    database.close();
  }
};

export const readUnchangedDatabase = <A>(
  databasePath: string,
  read: (database: DatabaseSync) => A,
): A => {
  try {
    const before = databaseState(databasePath);
    const result = readOnce(databasePath, openMode(before), read);
    if (!sameState(before, databaseState(databasePath))) {
      throw new Error('the database changed while it was read');
    }
    return result;
  } catch (cause) {
    throw new DatabaseReadRefused({ cause });
  }
};
