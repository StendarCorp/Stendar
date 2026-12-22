import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readInspectionSnapshot,
  removeAbandonedInspectionSnapshots,
} from '../../src/adapters/inspection-snapshot.js';
import {
  openSqliteConnection,
  type SqliteConnection,
} from '../../src/adapters/sqlite-connection.js';

const { chosenBytes } = vi.hoisted(() => ({ chosenBytes: { current: '' } }));

vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return {
    ...crypto,
    randomBytes: (size: number) =>
      chosenBytes.current === ''
        ? crypto.randomBytes(size)
        : Buffer.from(chosenBytes.current, 'hex'),
  };
});

const directories: string[] = [];

afterEach(() => {
  chosenBytes.current = '';
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const stateDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-inspection-snapshot-'));
  directories.push(directory);
  return directory;
};

const productDatabase = (directory: string, journalMode: 'wal' | 'delete' = 'wal'): string => {
  const databasePath = path.join(directory, 'product.sqlite');
  const database = openSqliteConnection(databasePath);
  database.pragma(`journal_mode = ${journalMode}`);
  database.exec('CREATE TABLE inspected (id INTEGER)');
  database.close();
  return databasePath;
};

const tableNames = (database: SqliteConnection): readonly unknown[] =>
  database.prepare('SELECT name FROM sqlite_schema').pluck().all();

const snapshotName = `inspected-${'a'.repeat(16)}`;

const recordOf = (directory: string, names: readonly string[]): string =>
  JSON.stringify(
    Object.fromEntries(
      names.map((name) => [name, String(statSync(path.join(directory, name)).ino)]),
    ),
  );

describe('an inspection snapshot', () => {
  it.each(['wal', 'delete'] as const)(
    'reads a database in %s mode and leaves the directory as it was',
    (journalMode) => {
      const directory = stateDirectory();
      const databasePath = productDatabase(directory, journalMode);
      const before = readdirSync(directory);

      expect(readInspectionSnapshot(databasePath, tableNames)).toEqual(['inspected']);

      expect(readdirSync(directory)).toEqual(before);
    },
  );

  it('reads what the write-ahead log holds', () => {
    const directory = stateDirectory();
    const databasePath = productDatabase(directory);
    const writer = openSqliteConnection(databasePath);
    writer.exec('CREATE TABLE only_in_the_log (id INTEGER)');

    const names = readInspectionSnapshot(databasePath, tableNames);
    writer.close();

    expect(names).toEqual(['inspected', 'only_in_the_log']);
  });

  it('leaves a file that took the place of one it created', () => {
    const directory = stateDirectory();
    const databasePath = productDatabase(directory);
    chosenBytes.current = 'a'.repeat(16);

    readInspectionSnapshot(databasePath, () => {
      const replacement = path.join(directory, 'replacement');
      writeFileSync(replacement, 'kept');
      renameSync(replacement, path.join(directory, `${snapshotName}.sqlite-journal`));
    });

    expect(readdirSync(directory)).toEqual([`${snapshotName}.sqlite-journal`, 'product.sqlite']);
    expect(readFileSync(path.join(directory, `${snapshotName}.sqlite-journal`), 'utf8')).toBe(
      'kept',
    );
  });

  it.each(['.sqlite', '.sqlite-wal', '.sqlite-shm', '.sqlite-journal', '.json'])(
    'removes only what it created when a file named %s is already there',
    (suffix) => {
      const directory = stateDirectory();
      const databasePath = productDatabase(directory);
      chosenBytes.current = 'a'.repeat(16);
      const existing = path.join(directory, `${snapshotName}${suffix}`);
      writeFileSync(existing, 'kept');

      expect(() => readInspectionSnapshot(databasePath, tableNames)).toThrow('EEXIST');

      expect(readdirSync(directory)).toEqual([path.basename(existing), 'product.sqlite']);
      expect(readFileSync(existing, 'utf8')).toBe('kept');
    },
  );

  it('removes everything it created when the copy fails part of the way', () => {
    const directory = stateDirectory();
    const databasePath = productDatabase(directory);
    mkdirSync(`${databasePath}-journal`);

    expect(() => readInspectionSnapshot(databasePath, tableNames)).toThrow('EISDIR');

    expect(readdirSync(directory)).toEqual(['product.sqlite', 'product.sqlite-journal']);
  });
});

describe('removing abandoned inspection snapshots', () => {
  it('leaves copies whose record came with them from a backup', () => {
    const backup = stateDirectory();
    const directory = stateDirectory();
    const names = [`${snapshotName}.json`, `${snapshotName}.sqlite`];
    for (const name of names) writeFileSync(path.join(backup, name), 'restored');
    writeFileSync(path.join(backup, `${snapshotName}.json`), recordOf(backup, names));
    for (const name of names) copyFileSync(path.join(backup, name), path.join(directory, name));

    removeAbandonedInspectionSnapshots(directory);

    expect(readdirSync(directory)).toEqual(names);
  });

  it.each([
    ['names a file outside its snapshot', ['product.sqlite', `${snapshotName}.json`]],
    ['does not name itself', [`${snapshotName}.sqlite`]],
  ])('removes nothing for a record that %s', (_case, recorded) => {
    const directory = stateDirectory();
    const names = [`${snapshotName}.json`, `${snapshotName}.sqlite`, 'product.sqlite'];
    for (const name of names) writeFileSync(path.join(directory, name), 'kept');
    writeFileSync(path.join(directory, `${snapshotName}.json`), recordOf(directory, recorded));

    removeAbandonedInspectionSnapshots(directory);

    expect(readdirSync(directory)).toEqual(names);
  });

  it.each(['', '{', '[]', '{"inspected":1}'])('removes nothing for the record %j', (record) => {
    const directory = stateDirectory();
    const names = [`${snapshotName}.json`, `${snapshotName}.sqlite`];
    for (const name of names) writeFileSync(path.join(directory, name), record);

    removeAbandonedInspectionSnapshots(directory);

    expect(readdirSync(directory)).toEqual(names);
  });
});
