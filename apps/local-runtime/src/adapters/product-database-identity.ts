import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import type { LineagePosture } from '@stendar/control/lifecycle';

export const productDatabaseApplicationIds = {
  ordinary: 1_398_036_036,
  verification_fixture: 1_398_036_038,
} as const satisfies Record<LineagePosture, number>;

export type ProductDatabaseIdentity = 'absent' | 'empty' | 'unrecognized' | LineagePosture;

const sqliteHeader = {
  length: 100,
  signature: Buffer.from('SQLite format 3\0', 'latin1'),
  applicationIdOffset: 68,
} as const;

const legacyFileNames = ['audit.v1.jsonl', 'runtime-state.v1.sqlite'] as const;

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

export const readProductDatabaseIdentity = (databasePath: string): ProductDatabaseIdentity => {
  const descriptor = openForReading(databasePath);
  if (descriptor === undefined) return 'absent';
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new Error('the product database is not a regular file');
    }
    const header = Buffer.alloc(sqliteHeader.length);
    const length = readSync(descriptor, header, 0, header.length, 0);
    if (length === 0) return 'empty';
    if (
      length < header.length ||
      !header.subarray(0, sqliteHeader.signature.length).equals(sqliteHeader.signature)
    ) {
      throw new Error('the product database has no SQLite header');
    }
    return identityOf(header.readInt32BE(sqliteHeader.applicationIdOffset));
  } finally {
    closeSync(descriptor);
  }
};

export const legacyLayoutPresent = (input: {
  readonly stateDirectory: string;
  readonly productDatabasePath: string;
}): boolean =>
  readProductDatabaseIdentity(input.productDatabasePath) === 'unrecognized' ||
  legacyFileNames.some((name) => existsSync(path.join(input.stateDirectory, name)));

export const storedLineagePosture = (databasePath: string): 'fresh' | LineagePosture => {
  const identity = readProductDatabaseIdentity(databasePath);
  switch (identity) {
    case 'absent':
    case 'empty':
      return 'fresh';
    case 'unrecognized':
      throw new Error('the product database changed while the start inspected it');
    case 'ordinary':
    case 'verification_fixture':
      return identity;
  }
};
