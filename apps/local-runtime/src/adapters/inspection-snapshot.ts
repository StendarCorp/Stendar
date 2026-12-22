import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Option, Schema } from 'effect';
import { ownerFileMode, sqliteArtifactPaths } from './owner-restricted-sqlite.js';
import { openSqliteConnection, type SqliteConnection } from './sqlite-connection.js';

const snapshotFileName = /^(inspected-[0-9a-f]{16})\.(?:json|sqlite(?:-wal|-shm|-journal)?)$/u;
const copyChunkBytes = 1024 * 1024;

type InodesByName = ReadonlyMap<string, string>;

const decodeRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const snapshotOf = (name: string): string | undefined => snapshotFileName.exec(name)?.[1];

const inodeAt = (filePath: string): string | undefined => {
  const stats = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  return stats?.isFile() === true ? String(stats.ino) : undefined;
};

const removeCreatedFiles = (directory: string, created: InodesByName): void => {
  for (const [name, inode] of created) {
    const filePath = path.join(directory, name);
    if (inodeAt(filePath) === inode) fs.rmSync(filePath);
  }
};

const createFile = <A>(
  filePath: string,
  created: Map<string, string>,
  use: (descriptor: number) => A,
): A => {
  const descriptor = fs.openSync(filePath, 'wx', ownerFileMode);
  try {
    created.set(path.basename(filePath), String(fs.fstatSync(descriptor, { bigint: true }).ino));
    return use(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
};

const writeRecord = (recordPath: string, created: Map<string, string>): void => {
  createFile(recordPath, created, (descriptor) => {
    fs.writeFileSync(descriptor, JSON.stringify(Object.fromEntries(created)));
    fs.fsyncSync(descriptor);
  });
};

const copyContent = (sourcePath: string, targetPath: string): void => {
  const source = fs.openSync(sourcePath, 'r');
  try {
    const target = fs.openSync(targetPath, 'r+');
    try {
      const chunk = Buffer.allocUnsafe(copyChunkBytes);
      for (;;) {
        const length = fs.readSync(source, chunk);
        if (length === 0) return;
        fs.writeFileSync(target, chunk.subarray(0, length));
      }
    } finally {
      fs.closeSync(target);
    }
  } finally {
    fs.closeSync(source);
  }
};

export const readInspectionSnapshot = <A>(
  databasePath: string,
  read: (database: SqliteConnection) => A,
): A => {
  const directory = path.dirname(databasePath);
  const snapshotName = `inspected-${randomBytes(8).toString('hex')}`;
  const snapshotPath = path.join(directory, `${snapshotName}.sqlite`);
  const created = new Map<string, string>();
  try {
    for (const artifactPath of sqliteArtifactPaths(snapshotPath)) {
      createFile(artifactPath, created, () => undefined);
    }
    writeRecord(path.join(directory, `${snapshotName}.json`), created);
    for (const artifactPath of sqliteArtifactPaths(databasePath)) {
      if (artifactPath !== databasePath && !fs.existsSync(artifactPath)) continue;
      copyContent(artifactPath, `${snapshotPath}${artifactPath.slice(databasePath.length)}`);
    }
    const database = openSqliteConnection(snapshotPath, { readonly: true, fileMustExist: true });
    try {
      return read(database);
    } finally {
      database.close();
    }
  } finally {
    removeCreatedFiles(directory, created);
  }
};

type SnapshotRecord =
  | { readonly kind: 'verified'; readonly created: InodesByName }
  | { readonly kind: 'unverified' };

const readRecord = (directory: string, recordName: string): SnapshotRecord => {
  const recordPath = path.join(directory, recordName);
  const inode = inodeAt(recordPath);
  if (inode === undefined) return { kind: 'unverified' };
  const recorded = decodeRecord(fs.readFileSync(recordPath, 'utf8'));
  if (Option.isNone(recorded)) return { kind: 'unverified' };
  const created = new Map(Object.entries(recorded.value));
  const describesItsOwnSnapshot =
    created.get(recordName) === inode &&
    [...created.keys()].every((name) => snapshotOf(name) === snapshotOf(recordName));
  return describesItsOwnSnapshot ? { kind: 'verified', created } : { kind: 'unverified' };
};

const snapshotFileNames = (directory: string): readonly string[] =>
  fs.readdirSync(directory).filter((name) => snapshotOf(name) !== undefined);

export const removeAbandonedInspectionSnapshots = (directory: string): void => {
  for (const name of snapshotFileNames(directory)) {
    if (!name.endsWith('.json')) continue;
    const record = readRecord(directory, name);
    if (record.kind === 'verified') removeCreatedFiles(directory, record.created);
  }
};

export const unverifiedInspectionSnapshotFiles = (directory: string): number =>
  snapshotFileNames(directory).length;
