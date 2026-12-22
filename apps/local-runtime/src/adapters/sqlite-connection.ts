import Database from 'better-sqlite3-multiple-ciphers';
import { packagedAddonPath } from '@stendar/control/resources/packaged';

export type SqliteConnection = Database.Database;

export type SqliteOpenOptions = Omit<Database.Options, 'nativeBinding'>;

export const openSqliteConnection = (
  databasePath: string,
  options: SqliteOpenOptions = {},
): SqliteConnection => {
  const nativeBinding = packagedAddonPath('better-sqlite3');
  return new Database(
    databasePath,
    nativeBinding === undefined ? options : { ...options, nativeBinding },
  );
};

export const keepSqliteTemporaryFilesIn = (directory: string): void => {
  process.env.SQLITE_TMPDIR = directory;
};
