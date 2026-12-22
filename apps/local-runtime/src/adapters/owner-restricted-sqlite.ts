import fs from 'node:fs';
import path from 'node:path';
import { createStateFileSync } from '@stendar/control/resources/state-file';
import { openSqliteConnection, type SqliteConnection } from './sqlite-connection.js';

const sqliteSidecarSuffixes = ['-wal', '-shm', '-journal'] as const;
export const ownerDirectoryMode = 0o700;
export const ownerFileMode = 0o600;

const ownedByCurrentUser = (stats: fs.Stats): boolean =>
  typeof process.getuid !== 'function' || stats.uid === process.getuid();

const groupOrWorldWritable = 0o022;

export type DirectoryOwnership = 'stendar-owned' | 'user-chosen';

export const restrictOwnerDirectory = ({
  directoryPath,
  label,
  ownership,
}: {
  readonly directoryPath: string;
  readonly label: string;
  readonly ownership: DirectoryOwnership;
}): void => {
  const preexisting = fs.existsSync(directoryPath) && ownership === 'user-chosen';
  fs.mkdirSync(directoryPath, { recursive: true, mode: ownerDirectoryMode });
  const stats = fs.lstatSync(directoryPath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory`);
  }
  if (!ownedByCurrentUser(stats)) {
    throw new Error(`${label} must be owned by the current user`);
  }
  if (!preexisting) {
    fs.chmodSync(directoryPath, ownerDirectoryMode);
    return;
  }
  if (process.platform !== 'win32' && (stats.mode & groupOrWorldWritable) !== 0) {
    throw new Error(
      `${label} ${directoryPath} is writable by other users; remove group and world write access or choose another directory`,
    );
  }
};

export const sqliteArtifactPaths = (databasePath: string): readonly string[] => [
  databasePath,
  ...sqliteSidecarSuffixes.map((suffix) => `${databasePath}${suffix}`),
];

const restrictOwnerFileIfPresent = (filePath: string, tightenMode: boolean): void => {
  if (!fs.existsSync(filePath)) return;
  const stats = fs.lstatSync(filePath);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`${filePath} must be a real file`);
  }
  if (!ownedByCurrentUser(stats)) {
    throw new Error(`${filePath} must be owned by the current user`);
  }
  if (tightenMode) fs.chmodSync(filePath, ownerFileMode);
};

export const restrictSqliteArtifacts = (databasePath: string): void => {
  for (const artifactPath of sqliteArtifactPaths(databasePath)) {
    restrictOwnerFileIfPresent(artifactPath, true);
  }
};

export const isSqliteLocked = (cause: unknown): boolean =>
  cause instanceof Error &&
  (('code' in cause &&
    typeof cause.code === 'string' &&
    (cause.code.startsWith('SQLITE_BUSY') || cause.code.startsWith('SQLITE_LOCKED'))) ||
    /database is (?:busy|locked)/iu.test(cause.message));

const createOwnerFileIfAbsent = (filePath: string): void => {
  const created = createStateFileSync({
    path: filePath,
    contents: new Uint8Array(),
    mode: ownerFileMode,
  });
  if (created.kind === 'not-created') throw created.cause;
};

const fileAt = (filePath: string): fs.BigIntStats | undefined =>
  fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });

export interface ExclusiveSqliteOccupancy {
  readonly database: SqliteConnection;
  readonly isAtPath: () => boolean;
}

interface OccupancyFile {
  readonly databasePath: string;
  readonly directoryLabel: string;
  readonly directoryOwnership: DirectoryOwnership;
  readonly tableName: 'stendar_occupancy' | 'stendar_encrypted_secret_occupancy';
  readonly busyTimeoutMs: number;
}

const lockOccupancyFile = (input: OccupancyFile, restrict: () => void): SqliteConnection => {
  const database = openSqliteConnection(input.databasePath, { fileMustExist: true });
  try {
    database.pragma(`busy_timeout = ${input.busyTimeoutMs}`);
    const lockingMode = database.pragma('locking_mode = EXCLUSIVE', { simple: true });
    if (lockingMode !== 'exclusive') {
      throw new Error(`SQLite refused exclusive locking for ${input.directoryLabel}`);
    }
    database.exec(
      `CREATE TABLE IF NOT EXISTS ${input.tableName} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), held INTEGER NOT NULL CHECK (held = 1))`,
    );
    database.exec('BEGIN EXCLUSIVE');
    database
      .prepare(
        `INSERT INTO ${input.tableName} (singleton, held) VALUES (1, 1) ON CONFLICT(singleton) DO UPDATE SET held = excluded.held`,
      )
      .run();
    database.exec('COMMIT');
    restrict();
    return database;
  } catch (cause) {
    database.close();
    throw cause;
  }
};

const occupancyAttempts = 5;

export const openExclusiveSqliteOccupancy = (input: OccupancyFile): ExclusiveSqliteOccupancy => {
  const { databasePath } = input;
  let failure: unknown = new Error(
    `${databasePath} was replaced each time Stendar locked it for ${input.directoryLabel}`,
  );
  for (let attempt = 0; attempt < occupancyAttempts; attempt += 1) {
    const preexistingArtifacts = new Set(
      sqliteArtifactPaths(databasePath).filter((artifactPath) => fs.existsSync(artifactPath)),
    );
    const restrict = (): void => {
      restrictOwnerDirectory({
        directoryPath: path.dirname(databasePath),
        label: input.directoryLabel,
        ownership: input.directoryOwnership,
      });
      for (const artifactPath of sqliteArtifactPaths(databasePath)) {
        restrictOwnerFileIfPresent(artifactPath, !preexistingArtifacts.has(artifactPath));
      }
    };
    let opened = fileAt(databasePath);
    const isAtPath = (): boolean => {
      const present = fileAt(databasePath);
      return present?.ino === opened?.ino && present?.dev === opened?.dev;
    };
    try {
      restrict();
      createOwnerFileIfAbsent(databasePath);
      opened = fileAt(databasePath);
      restrict();
      const database = lockOccupancyFile(input, restrict);
      if (opened !== undefined && isAtPath()) return { database, isAtPath };
      database.close();
    } catch (cause) {
      if (isAtPath()) throw cause;
      failure = cause;
    }
  }
  throw failure;
};
