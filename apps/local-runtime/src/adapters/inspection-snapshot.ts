import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { restrictSqliteArtifacts, sqliteArtifactPaths } from './owner-restricted-sqlite.js';
import { openSqliteConnection, type SqliteConnection } from './sqlite-connection.js';
import { openStateTemporaryDirectory } from './state-temporary-directory.js';

export const readInspectionSnapshot = <A>(
  databasePath: string,
  read: (database: SqliteConnection) => A,
): A => {
  const snapshotPath = path.join(
    openStateTemporaryDirectory(path.dirname(databasePath)),
    `inspected-${randomBytes(8).toString('hex')}.sqlite`,
  );
  try {
    for (const artifactPath of sqliteArtifactPaths(databasePath)) {
      if (artifactPath !== databasePath && !fs.existsSync(artifactPath)) continue;
      const suffix = artifactPath.slice(databasePath.length);
      fs.copyFileSync(artifactPath, `${snapshotPath}${suffix}`, fs.constants.COPYFILE_EXCL);
    }
    restrictSqliteArtifacts(snapshotPath);
    const database = openSqliteConnection(snapshotPath, { readonly: true, fileMustExist: true });
    try {
      return read(database);
    } finally {
      database.close();
    }
  } finally {
    for (const artifactPath of sqliteArtifactPaths(snapshotPath)) {
      fs.rmSync(artifactPath, { force: true });
    }
  }
};
