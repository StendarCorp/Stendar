import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DatabaseReadRefused,
  readUnchangedDatabase,
} from '../../src/adapters/unchanged-database.js';

const directories: string[] = [];
const writers: Database.Database[] = [];

afterEach(() => {
  for (const writer of writers.splice(0)) writer.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const temporaryDatabasePath = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-unchanged-database-'));
  directories.push(directory);
  return path.join(directory, 'product.sqlite');
};

const openWriter = (databasePath: string): Database.Database => {
  const writer = new Database(databasePath);
  writers.push(writer);
  writer.pragma('journal_mode = WAL');
  writer.exec('CREATE TABLE merged (id INTEGER)');
  writer.pragma('wal_checkpoint(TRUNCATE)');
  return writer;
};

const fillPastTheCache = (writer: Database.Database): void => {
  writer.pragma('cache_size = 2');
  writer.exec(
    'BEGIN; CREATE TABLE uncommitted (bytes BLOB); INSERT INTO uncommitted WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) SELECT randomblob(2000) FROM n',
  );
};

const leftByACrash = (databasePath: string, suffixes: readonly string[]): string => {
  const copyPath = temporaryDatabasePath();
  for (const suffix of suffixes) copyFileSync(`${databasePath}${suffix}`, `${copyPath}${suffix}`);
  return copyPath;
};

const crashedMidTransaction = (suffixes: readonly string[]): string => {
  const databasePath = temporaryDatabasePath();
  const writer = openWriter(databasePath);
  writer.exec('CREATE TABLE committed (id INTEGER)');
  fillPastTheCache(writer);
  return leftByACrash(databasePath, suffixes);
};

const filesBeside = (databasePath: string) => {
  const directory = path.dirname(databasePath);
  return readdirSync(directory).map((name) => {
    const { mtimeNs, mode, ino } = statSync(path.join(directory, name), { bigint: true });
    return {
      name,
      mtimeNs,
      mode,
      ino,
      bytes: readFileSync(path.join(directory, name)).toString('base64'),
    };
  });
};

const tableNames = (databasePath: string): readonly unknown[] =>
  readUnchangedDatabase(databasePath, (database) =>
    database
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map(({ name }) => name),
  );

describe('reading a database without changing a file', () => {
  it('reads a database that was closed cleanly', () => {
    const databasePath = temporaryDatabasePath();
    openWriter(databasePath).close();
    const before = filesBeside(databasePath);

    expect(tableNames(databasePath)).toEqual(['merged']);

    expect(before.map(({ name }) => name)).toEqual(['product.sqlite']);
    expect(filesBeside(databasePath)).toEqual(before);
  });

  it('reads a database whose write-ahead log is empty', () => {
    const source = temporaryDatabasePath();
    openWriter(source);
    const databasePath = leftByACrash(source, ['', '-wal', '-shm']);
    const before = filesBeside(databasePath);

    expect(tableNames(databasePath)).toEqual(['merged']);

    expect(statSync(`${databasePath}-wal`).size).toBe(0);
    expect(filesBeside(databasePath)).toEqual(before);
  });

  it('reads what a crashed writer committed to the write-ahead log, and nothing it had not committed', () => {
    const databasePath = crashedMidTransaction(['', '-wal', '-shm']);
    const before = filesBeside(databasePath);

    expect(tableNames(databasePath)).toEqual(['merged', 'committed']);

    expect(filesBeside(databasePath)).toEqual(before);
  });

  it('reads the same when the shared-memory file is missing, and neither merges the log nor adds that file', () => {
    const databasePath = crashedMidTransaction(['', '-wal']);
    const before = filesBeside(databasePath);

    expect(tableNames(databasePath)).toEqual(['merged', 'committed']);

    expect(existsSync(`${databasePath}-shm`)).toBe(false);
    expect(filesBeside(databasePath)).toEqual(before);
  });

  it('reads committed data while another connection is writing', () => {
    const databasePath = temporaryDatabasePath();
    const writer = openWriter(databasePath);
    writer.exec('CREATE TABLE committed (id INTEGER)');
    writer.exec('BEGIN IMMEDIATE; CREATE TABLE uncommitted (id INTEGER)');

    expect(tableNames(databasePath)).toEqual(['merged', 'committed']);
  });

  it('refuses a rollback journal that still has to be applied', () => {
    const source = temporaryDatabasePath();
    const writer = new Database(source);
    writers.push(writer);
    writer.exec('CREATE TABLE merged (id INTEGER)');
    fillPastTheCache(writer);
    const databasePath = leftByACrash(source, ['', '-journal']);
    const before = filesBeside(databasePath);

    expect(() => tableNames(databasePath)).toThrow(DatabaseReadRefused);

    expect(filesBeside(databasePath)).toEqual(before);
  });

  it.each(['', '-wal'])(
    'refuses a result when product.sqlite%s changed during the read',
    (suffix) => {
      const databasePath = temporaryDatabasePath();
      openWriter(databasePath).close();

      expect(() =>
        readUnchangedDatabase(databasePath, () => {
          appendFileSync(`${databasePath}${suffix}`, 'changed');
          return 'read';
        }),
      ).toThrow(DatabaseReadRefused);
    },
  );
});
