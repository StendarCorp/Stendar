import Database from 'better-sqlite3-multiple-ciphers';
import { packagedAddonPath } from '@stendar/control/resources/packaged';

export type SqliteConnection = Database.Database;

export type SqliteOpenOptions = Omit<Database.Options, 'nativeBinding'>;

let sqliteReadItsEnvironment = false;

export const openSqliteConnection = (
  databasePath: string,
  options: SqliteOpenOptions = {},
): SqliteConnection => {
  const nativeBinding = packagedAddonPath('better-sqlite3');
  sqliteReadItsEnvironment = true;
  return new Database(
    databasePath,
    nativeBinding === undefined ? options : { ...options, nativeBinding },
  );
};

export const keepSqliteTemporaryFilesIn = (directory: string): void => {
  if (sqliteReadItsEnvironment) {
    throw new Error('SQLite already chose the directory for its temporary files');
  }
  process.env.SQLITE_TMPDIR = directory;
};
