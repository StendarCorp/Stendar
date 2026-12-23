import fs from 'node:fs';
import path from 'node:path';
import { Data } from 'effect';
import { createStateFileSync } from '@stendar/control/resources/state-file';
import { openSqliteConnection, type SqliteConnection } from './sqlite-connection.js';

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

const sqliteFiles = [
  { role: 'database', suffix: '' },
  { role: 'log', suffix: '-wal' },
  { role: 'index', suffix: '-shm' },
  { role: 'journal', suffix: '-journal' },
] as const;

type SqliteFileRole = (typeof sqliteFiles)[number]['role'];

export const sqliteArtifactPaths = (databasePath: string): readonly string[] =>
  sqliteFiles.map(({ suffix }) => `${databasePath}${suffix}`);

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

const restrictOwnerFileIfPresent = (filePath: string, tightenMode: boolean): void => {
  const stats = pathEntry(filePath);
  if (stats === undefined) return;
  if (!stats.isFile()) {
    throw new Error(`${filePath} must be a real file`);
  }
  if (!ownedByCurrentUser(stats)) {
    throw new Error(`${filePath} must be owned by the current user`);
  }
  if (tightenMode) fs.chmodSync(filePath, ownerFileMode);
};

const sqliteFileFaults = {
  not_a_real_file: 'must be a real file',
  owned_by_another_user: 'must be owned by the current user',
  same_file_as_another: 'must not be the same file as another of the database files',
  second_name: 'must have no second name, because SQLite writes to it',
} as const;

export type SqliteFileFault = keyof typeof sqliteFileFaults;

export class SqliteFileRefused extends Data.TaggedError('SqliteFileRefused')<{
  readonly path: string;
  readonly fault: SqliteFileFault;
}> {
  override get message(): string {
    return `${this.path} ${sqliteFileFaults[this.fault]}`;
  }
}

export interface SqliteFileEntry {
  readonly path: string;
  readonly role: SqliteFileRole;
  readonly isRealFile: boolean;
  readonly isOwned: boolean;
  readonly identity: string;
  readonly names: bigint;
  readonly size: bigint;
}

export type SqliteFileSet =
  | {
      readonly kind: 'absent';
      readonly blockedBy: string | undefined;
      readonly refusal: SqliteFileRefused | undefined;
    }
  | { readonly kind: 'unsafe'; readonly refusal: SqliteFileRefused }
  | { readonly kind: 'empty' }
  | { readonly kind: 'stored' };

const refusalAmong = (present: readonly SqliteFileEntry[]): SqliteFileRefused | undefined => {
  for (const { path: at, isRealFile, isOwned } of present) {
    if (!isRealFile) return new SqliteFileRefused({ path: at, fault: 'not_a_real_file' });
    if (!isOwned) return new SqliteFileRefused({ path: at, fault: 'owned_by_another_user' });
  }
  const identities = new Set<string>();
  for (const { path: at, identity } of present) {
    if (identities.has(identity)) {
      return new SqliteFileRefused({ path: at, fault: 'same_file_as_another' });
    }
    identities.add(identity);
  }
  const shared = present.find(({ role, names }) => role === 'index' && names > 1n);
  return shared && new SqliteFileRefused({ path: shared.path, fault: 'second_name' });
};

export const decideSqliteFiles = (present: readonly SqliteFileEntry[]): SqliteFileSet => {
  const refusal = refusalAmong(present);
  const database = present.find(({ role }) => role === 'database');
  if (database === undefined) {
    return {
      kind: 'absent',
      blockedBy: present.find(({ role }) => role !== 'index')?.path,
      refusal,
    };
  }
  if (refusal !== undefined) return { kind: 'unsafe', refusal };
  return { kind: database.size === 0n ? 'empty' : 'stored' };
};

export const inspectSqliteFiles = (databasePath: string): SqliteFileSet =>
  decideSqliteFiles(
    sqliteFiles.flatMap(({ role, suffix }) => {
      const at = `${databasePath}${suffix}`;
      const stats = pathEntry(at);
      if (stats === undefined) return [];
      return {
        path: at,
        role,
        isRealFile: stats.isFile(),
        isOwned: ownedByCurrentUser(stats),
        identity: `${String(stats.dev)}:${String(stats.ino)}`,
        names: stats.nlink,
        size: stats.size,
      };
    }),
  );

export const restrictSqliteFiles = (databasePath: string): SqliteFileSet => {
  const files = inspectSqliteFiles(databasePath);
  if (files.kind === 'unsafe') throw files.refusal;
  if (files.kind !== 'absent') {
    for (const filePath of sqliteArtifactPaths(databasePath).filter(pathEntryExists)) {
      fs.chmodSync(filePath, ownerFileMode);
    }
  }
  return files;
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
