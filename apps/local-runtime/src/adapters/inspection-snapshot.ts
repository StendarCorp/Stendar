import fs from 'node:fs';
import path from 'node:path';
import {
  restrictOwnerDirectory,
  restrictSqliteArtifacts,
  sqliteArtifactPaths,
} from './owner-restricted-sqlite.js';
import { openSqliteConnection, type SqliteConnection } from './sqlite-connection.js';

const inspectionSnapshotDirectory = (stateDirectory: string): string =>
  path.join(stateDirectory, 'inspection-snapshot');

export const discardInspectionSnapshot = (stateDirectory: string): void => {
  fs.rmSync(inspectionSnapshotDirectory(stateDirectory), { recursive: true, force: true });
};

export const readInspectionSnapshot = <A>(
  databasePath: string,
  read: (database: SqliteConnection) => A,
): A => {
  const stateDirectory = path.dirname(databasePath);
  const directoryPath = inspectionSnapshotDirectory(stateDirectory);
  const snapshotPath = path.join(directoryPath, path.basename(databasePath));
  try {
    restrictOwnerDirectory({
      directoryPath,
      label: 'inspection snapshot directory',
      ownership: 'stendar-owned',
    });
    for (const artifactPath of sqliteArtifactPaths(databasePath)) {
      if (artifactPath !== databasePath && !fs.existsSync(artifactPath)) continue;
      fs.copyFileSync(artifactPath, path.join(directoryPath, path.basename(artifactPath)));
    }
    restrictSqliteArtifacts(snapshotPath);
    const database = openSqliteConnection(snapshotPath, { readonly: true, fileMustExist: true });
    try {
      return read(database);
    } finally {
      database.close();
    }
  } finally {
    discardInspectionSnapshot(stateDirectory);
  }
};
