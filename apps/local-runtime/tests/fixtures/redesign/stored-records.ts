import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface StoredRecords {
  readonly files: Readonly<Record<string, string>>;
  readonly tables: Readonly<Record<string, readonly unknown[]>>;
}

const databaseTables = (databasePath: string): StoredRecords['tables'] => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-stored-records-'));
  try {
    const copy = path.join(directory, path.basename(databasePath));
    for (const suffix of ['', '-wal']) {
      if (fs.existsSync(`${databasePath}${suffix}`)) {
        fs.copyFileSync(`${databasePath}${suffix}`, `${copy}${suffix}`);
      }
    }
    const database = new Database(copy, { fileMustExist: true });
    try {
      const names = database
        .prepare<[], string>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .pluck()
        .all();
      return Object.fromEntries(
        names.map((name) => [name, database.prepare(`SELECT * FROM "${name}"`).all()]),
      );
    } finally {
      database.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const holdsNoRecord = (entryPath: string, databasePath: string): boolean =>
  entryPath === path.join(path.dirname(databasePath), 'daemon-process.json') ||
  entryPath === `${databasePath}-shm` ||
  (entryPath === `${databasePath}-wal` && fs.statSync(entryPath).size === 0);

const describeEntry = (entryPath: string): string => {
  const stats = fs.lstatSync(entryPath);
  const mode = stats.mode.toString(8);
  return stats.isFile() ? `${mode} ${fs.readFileSync(entryPath).toString('base64')}` : mode;
};

export const readStoredRecords = (directory: string, databasePath: string): StoredRecords => ({
  files: Object.fromEntries(
    fs
      .readdirSync(directory, { recursive: true, encoding: 'utf8' })
      .map((entry) => path.join(directory, entry))
      .filter((entryPath) => !holdsNoRecord(entryPath, databasePath))
      .map((entryPath) => [path.relative(directory, entryPath), describeEntry(entryPath)]),
  ),
  tables: databaseTables(databasePath),
});
