import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { restrictOwnerDirectory } from './owner-restricted-sqlite.js';

const variableSqliteReadsAtItsFirstOpen = 'SQLITE_TMPDIR';
const sqliteTemporaryFileName = /^etilqs_[0-9a-f]{1,16}$/u;

const temporaryDirectory = (stateDirectory: string): string =>
  path.join(stateDirectory, 'sqlite-temporary');

let sqliteMayHoldAPointerToTheVariable = false;

export const keepSqliteTemporaryFilesInStateDirectory = (stateDirectory: string): void => {
  const directoryPath = temporaryDirectory(stateDirectory);
  restrictOwnerDirectory({
    directoryPath,
    label: 'SQLite temporary directory',
    ownership: 'stendar-owned',
  });
  if (sqliteMayHoldAPointerToTheVariable) return;
  sqliteMayHoldAPointerToTheVariable = true;
  process.env[variableSqliteReadsAtItsFirstOpen] = directoryPath;
};

export const removeAbandonedSqliteTemporaryFiles = (stateDirectory: string): void => {
  const directoryPath = temporaryDirectory(stateDirectory);
  for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
    if (!entry.isFile() || !sqliteTemporaryFileName.test(entry.name)) continue;
    rmSync(path.join(directoryPath, entry.name), { force: true });
  }
};
