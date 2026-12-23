import fs from 'node:fs';
import path from 'node:path';
import { createStateFileSync } from '@stendar/control/resources/state-file';
import { openSqliteConnection, type SqliteConnection } from './sqlite-connection.js';

const sqliteSidecarSuffixes = ['-wal', '-shm', '-journal'] as const;
export const ownerDirectoryMode = 0o700;
export const ownerFileMode = 0o600;

const ownedByCurrentUser = (stats: fs.Stats | fs.BigIntStats): boolean =>
  typeof process.getuid !== 'function' || Number(stats.uid) === process.getuid();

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

const sqliteIndexPath = (databasePath: string): string => `${databasePath}-shm`;

export const sqliteArtifactPaths = (databasePath: string): readonly string[] => [
  databasePath,
  ...sqliteSidecarSuffixes.map((suffix) => `${databasePath}${suffix}`),
];

export const isEnoent = (cause: unknown): boolean =>
  cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';

const pathEntry = (entryPath: string): fs.BigIntStats | undefined => {
  try {
    return fs.lstatSync(entryPath, { bigint: true });
  } catch (cause) {
    if (isEnoent(cause)) return undefined;
    throw cause;
  }
};

export const pathEntryExists = (entryPath: string): boolean => pathEntry(entryPath) !== undefined;

export type SqliteArtifacts = ReadonlyMap<string, fs.BigIntStats>;

const requireSeparateFiles = (databasePath: string, artifacts: SqliteArtifacts): void => {
  const pathByFile = new Map<string, string>();
  for (const [artifactPath, stats] of artifacts) {
    if (stats.nlink <= 1n) continue;
    if (artifactPath === sqliteIndexPath(databasePath)) {
      throw new Error(`${artifactPath} must have no second name, because SQLite writes to it`);
    }
    const file = `${String(stats.dev)}:${String(stats.ino)}`;
    const samePath = pathByFile.get(file);
    if (samePath !== undefined) {
      throw new Error(`${artifactPath} must not be the same file as ${samePath}`);
    }
    pathByFile.set(file, artifactPath);
  }
};

export const inspectSqliteArtifacts = (databasePath: string): SqliteArtifacts => {
  const artifacts = new Map<string, fs.BigIntStats>();
  for (const artifactPath of sqliteArtifactPaths(databasePath)) {
    const stats = pathEntry(artifactPath);
    if (stats === undefined) continue;
    if (!stats.isFile()) throw new Error(`${artifactPath} must be a real file`);
    if (!ownedByCurrentUser(stats)) {
      throw new Error(`${artifactPath} must be owned by the current user`);
    }
    artifacts.set(artifactPath, stats);
  }
  requireSeparateFiles(databasePath, artifacts);
  return artifacts;
};

export const restrictSqliteArtifacts = (databasePath: string): SqliteArtifacts => {
  const artifacts = inspectSqliteArtifacts(databasePath);
  for (const artifactPath of artifacts.keys()) fs.chmodSync(artifactPath, ownerFileMode);
  return artifacts;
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

export const openExclusiveSqliteOccupancy = (input: {
  readonly databasePath: string;
  readonly directoryLabel: string;
  readonly directoryOwnership: DirectoryOwnership;
  readonly tableName: 'stendar_occupancy' | 'stendar_encrypted_secret_occupancy';
  readonly busyTimeoutMs: number;
}): SqliteConnection => {
  const directoryPath = path.dirname(input.databasePath);
  const preexistingArtifacts = new Set(
    sqliteArtifactPaths(input.databasePath).filter(pathEntryExists),
  );
  const restrict = (): void => {
    restrictOwnerDirectory({
      directoryPath,
      label: input.directoryLabel,
      ownership: input.directoryOwnership,
    });
    for (const artifactPath of inspectSqliteArtifacts(input.databasePath).keys()) {
      if (!preexistingArtifacts.has(artifactPath)) fs.chmodSync(artifactPath, ownerFileMode);
    }
  };
  restrict();
  let database: SqliteConnection | undefined;
  try {
    createOwnerFileIfAbsent(input.databasePath);
    restrict();
    database = openSqliteConnection(input.databasePath);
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
    if (database?.open === true) database.close();
    throw cause;
  }
};
