import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import type { LineagePosture } from '@stendar/control/lifecycle';

export const productDatabaseApplicationIds = {
  ordinary: 1_398_036_036,
  verification_fixture: 1_398_036_038,
} as const satisfies Record<LineagePosture, number>;

type ProductDatabaseIdentity = 'absent' | 'empty' | 'unreadable' | 'unrecognized' | LineagePosture;

export interface InspectedProductDatabase {
  readonly identity: ProductDatabaseIdentity;
  readonly isUnchanged: () => boolean;
  readonly release: () => void;
}

const sqliteHeader = {
  length: 100,
  signature: Buffer.from('SQLite format 3\0', 'latin1'),
  applicationIdOffset: 68,
} as const;

const legacyFileNames = ['audit.v1.jsonl', 'runtime-state.v1.sqlite'] as const;

const absentDatabase: InspectedProductDatabase = {
  identity: 'absent',
  isUnchanged: () => false,
  release: () => undefined,
};

const openForReading = (databasePath: string): number | undefined => {
  try {
    return openSync(databasePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  }
};

const identityOf = (applicationId: number): ProductDatabaseIdentity => {
  switch (applicationId) {
    case productDatabaseApplicationIds.ordinary:
      return 'ordinary';
    case productDatabaseApplicationIds.verification_fixture:
      return 'verification_fixture';
    default:
      return 'unrecognized';
  }
};

const readIdentity = (descriptor: number): ProductDatabaseIdentity => {
  const header = Buffer.alloc(sqliteHeader.length);
  const length = readSync(descriptor, header, 0, header.length, 0);
  if (length === 0) return 'empty';
  const isSqlite =
    length === header.length &&
    header.subarray(0, sqliteHeader.signature.length).equals(sqliteHeader.signature);
  return isSqlite ? identityOf(header.readInt32BE(sqliteHeader.applicationIdOffset)) : 'unreadable';
};

const sameFile = (left: BigIntStats, right: BigIntStats | undefined): boolean =>
  right !== undefined && left.dev === right.dev && left.ino === right.ino;

export const inspectProductDatabase = (databasePath: string): InspectedProductDatabase => {
  const descriptor = openForReading(databasePath);
  if (descriptor === undefined) return absentDatabase;
  let held = true;
  const release = (): void => {
    if (!held) return;
    held = false;
    closeSync(descriptor);
  };
  try {
    const inspected = fstatSync(descriptor, { bigint: true });
    if (!inspected.isFile()) throw new Error('the product database is not a regular file');
    const identity = readIdentity(descriptor);
    return {
      identity,
      isUnchanged: () =>
        held &&
        sameFile(inspected, lstatSync(databasePath, { bigint: true, throwIfNoEntry: false })) &&
        readIdentity(descriptor) === identity,
      release,
    };
  } catch (cause) {
    release();
    throw cause;
  }
};

export const legacyFilesPresent = (stateDirectory: string): boolean =>
  legacyFileNames.some((name) => existsSync(path.join(stateDirectory, name)));
