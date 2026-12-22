import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { Effect, Semaphore } from 'effect';
import type { Scope } from 'effect/Scope';
import { createStateFileSync } from '@stendar/control/resources/state-file';
import {
  ownerFileMode,
  requireOwnedSqliteArtifacts,
  restrictOwnerDirectory,
  restrictSqliteArtifacts,
  sqliteArtifactPaths,
} from './owner-restricted-sqlite.js';
import { LINEAGE_POSTURES, type LineagePosture } from '@stendar/control/lifecycle';
import {
  inspectProductDatabase,
  productDatabaseApplicationIds,
  type InspectedProductDatabase,
} from './product-database-identity.js';
import {
  openSqliteConnection,
  type SqliteConnection,
  type SqliteOpenOptions,
} from './sqlite-connection.js';
import {
  StorageInitializationError,
  StorageOpenError,
  StorageSettingError,
  StorageTransactionError,
  storageTransactionError as transactionError,
  type CheckpointFacts,
  type ProductDatabaseOpenOptions,
  type DamagedProductDatabaseResource,
  type StorageInspection,
  type StorageResourceError,
  type StorageSettingName,
  type TransactionContext,
  type VerifiedConnectionSettings,
} from '@stendar/control/resources';

const synchronousNames = new Map<number, 'full'>([[2, 'full']]);
const minimumBusyTimeoutMs = 1;
const maximumBusyTimeoutMs = 60_000;
const sqliteVersionField = { start: 96, end: 100 } as const;

const isEnoent = (cause: unknown): boolean =>
  cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';

const pathEntryExists = (artifactPath: string): boolean => {
  try {
    lstatSync(artifactPath);
    return true;
  } catch (cause) {
    if (isEnoent(cause)) {
      return false;
    }
    throw cause;
  }
};

const productDatabasePage = (lineagePosture: LineagePosture): Buffer => {
  const database = openSqliteConnection(':memory:');
  try {
    database.pragma(`application_id = ${productDatabaseApplicationIds[lineagePosture]}`);
    return database.serialize();
  } finally {
    database.close();
  }
};

const startsProductDatabasePage = (filePath: string, size: bigint): boolean =>
  LINEAGE_POSTURES.some((lineagePosture) => {
    const page = productDatabasePage(lineagePosture);
    if (size > page.length) return false;
    const bytes = readFileSync(filePath);
    const expected = page.subarray(0, bytes.length);
    const { start, end } = sqliteVersionField;
    expected.subarray(start, end).set(bytes.subarray(start, end));
    return expected.equals(bytes);
  });

const creatingDatabasePath = (databasePath: string): string => `${databasePath}.creating`;

const leftByInterruptedCreation = (databasePath: string): 'nothing' | 'known' | 'unknown' => {
  const options = { bigint: true, throwIfNoEntry: false } as const;
  const creatingPath = creatingDatabasePath(databasePath);
  const creating = lstatSync(creatingPath, options);
  if (creating === undefined) return 'nothing';
  if (!creating.isFile()) return 'unknown';
  const database = lstatSync(databasePath, options);
  if (database?.dev === creating.dev && database.ino === creating.ino) return 'known';
  return creating.nlink === 1n && startsProductDatabasePage(creatingPath, creating.size)
    ? 'known'
    : 'unknown';
};

const restrictStateDirectory = (databasePath: string): void => {
  restrictOwnerDirectory({
    directoryPath: path.dirname(databasePath),
    label: 'product database directory',
    ownership: 'stendar-owned',
  });
};

const closeDatabasePreservingWal = (databasePath: string, database: SqliteConnection): void => {
  let walRetentionConnection: SqliteConnection | undefined;
  const failures: unknown[] = [];
  try {
    walRetentionConnection = openSqliteConnection(databasePath, {
      readonly: true,
      fileMustExist: true,
    });
    walRetentionConnection.exec('BEGIN');
    walRetentionConnection.prepare('SELECT COUNT(*) FROM sqlite_schema').get();
  } catch (cause) {
    failures.push(cause);
  } finally {
    try {
      if (database.open) {
        database.close();
      }
    } catch (cause) {
      failures.push(cause);
    }
    try {
      if (walRetentionConnection?.open === true) {
        walRetentionConnection.close();
      }
    } catch (cause) {
      failures.push(cause);
    }
  }
  const onlyFailure = failures.at(0);
  if (onlyFailure instanceof Error && failures.length === 1) {
    throw onlyFailure;
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'closing the product database failed');
  }
};

const missingDatabaseError = (databasePath: string): StorageOpenError =>
  new StorageOpenError({
    path: databasePath,
    cause: new Error('database does not exist; initialize fresh state explicitly'),
  });

interface SqliteProductDatabaseOpenOptions<Refusal> extends ProductDatabaseOpenOptions {
  readonly inspected?: InspectedProductDatabase;
  readonly refusalFrom?: (stored: SqliteReadAccess) => Refusal | undefined;
}

export interface SqliteReadAccess {
  readonly queryValue: (sql: string, parameters?: readonly unknown[]) => unknown;
  readonly queryRows: (
    sql: string,
    parameters?: readonly unknown[],
  ) => readonly Readonly<Record<string, unknown>>[];
}

export interface SqliteWriteAccess extends SqliteReadAccess {
  readonly execute: (sql: string, parameters?: readonly unknown[]) => void;
}

export interface SqliteProductDatabaseResource {
  readonly kind: 'healthy';
  readonly settings: VerifiedConnectionSettings;
  readonly inspect: () => Effect.Effect<StorageInspection, StorageTransactionError>;
  readonly checkpoint: () => Effect.Effect<CheckpointFacts, StorageTransactionError>;
  readonly write: <A, E, R>(
    operation: (context: TransactionContext) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StorageTransactionError, R>;
  readonly read: <A, E, R>(
    operation: (context: TransactionContext) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StorageTransactionError, R>;
  readonly migrationWrite: <A, E, R>(
    operation: (context: TransactionContext) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StorageTransactionError, R>;
  readonly readTransaction: (context: TransactionContext) => SqliteReadAccess;
  readonly writeTransaction: (context: TransactionContext) => SqliteWriteAccess;
}

const issuedContexts = new WeakSet<object>();

const isIssuedContext = (value: object): value is TransactionContext => issuedContexts.has(value);

const makeContext = (): TransactionContext => {
  const context = Object.freeze({});
  issuedContexts.add(context);
  if (!isIssuedContext(context)) {
    throw new TypeError('the transaction context was not recorded as issued');
  }
  return context;
};

const isSqliteRow = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sqliteRow = (value: unknown): Readonly<Record<string, unknown>> => {
  if (!isSqliteRow(value)) {
    throw new TypeError('SQLite returned a row that is not an object');
  }
  return value;
};

const storageFailure = <A, E>(operation: () => A, mapError: (cause: unknown) => E) =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(operation());
    } catch (cause) {
      return Effect.fail(mapError(cause));
    }
  });

const readVerifiedSetting = (database: SqliteConnection, setting: StorageSettingName): unknown => {
  return database.pragma(setting, { simple: true });
};

const verifySetting = (
  setting: StorageSettingName,
  expected: string | number | boolean,
  actual: unknown,
): void => {
  if (actual !== expected) {
    throw new StorageSettingError({ setting, expected, actual });
  }
};

const configureConnection = (
  database: SqliteConnection,
  options: ProductDatabaseOpenOptions,
): VerifiedConnectionSettings => {
  database.pragma('journal_mode = WAL');
  database.pragma('synchronous = FULL');
  database.pragma('foreign_keys = ON');
  database.pragma(`busy_timeout = ${options.busyTimeoutMs}`);
  if (process.platform === 'darwin') {
    database.pragma('fullfsync = ON');
  }

  const journalMode = readVerifiedSetting(database, 'journal_mode');
  verifySetting('journal_mode', 'wal', journalMode);
  const synchronousValue = readVerifiedSetting(database, 'synchronous');
  const synchronous = synchronousNames.get(Number(synchronousValue));
  verifySetting('synchronous', 'full', synchronous);
  const foreignKeys = readVerifiedSetting(database, 'foreign_keys');
  verifySetting('foreign_keys', 1, foreignKeys);
  const busyTimeout = readVerifiedSetting(database, 'busy_timeout');
  verifySetting('busy_timeout', options.busyTimeoutMs, busyTimeout);
  const fullfsync = readVerifiedSetting(database, 'fullfsync');
  if (process.platform === 'darwin') {
    verifySetting('fullfsync', 1, fullfsync);
  }

  return {
    journalMode: 'wal',
    synchronous: 'full',
    fullfsync: process.platform === 'darwin',
    foreignKeys: true,
    busyTimeoutMs: options.busyTimeoutMs,
  };
};

const validateOptions = (options: ProductDatabaseOpenOptions): void => {
  if (
    !Number.isInteger(options.busyTimeoutMs) ||
    options.busyTimeoutMs < minimumBusyTimeoutMs ||
    options.busyTimeoutMs > maximumBusyTimeoutMs
  ) {
    throw new StorageOpenError({
      path: options.databasePath,
      cause: new RangeError(
        `busyTimeoutMs must be an integer from ${minimumBusyTimeoutMs} through ${maximumBusyTimeoutMs}`,
      ),
    });
  }
};

const runSqlite = <A>(operation: () => A): A => {
  try {
    return operation();
  } catch (cause) {
    throw cause instanceof StorageTransactionError ? cause : transactionError(cause);
  }
};

const transactionFailureFromDefect = (defect: unknown): StorageTransactionError | undefined => {
  if (defect instanceof StorageTransactionError) {
    return defect;
  }
  if (!(defect instanceof Error) || !('code' in defect) || typeof defect.code !== 'string') {
    return undefined;
  }
  if (!defect.code.startsWith('SQLITE_')) {
    return undefined;
  }
  return transactionError(defect);
};

const storableParameters = (parameters: readonly unknown[]): readonly unknown[] => {
  if (parameters.some((parameter) => typeof parameter === 'string' && !parameter.isWellFormed())) {
    throw new StorageTransactionError({
      kind: 'operation-failed',
      cause: new TypeError('SQLite text parameters must be well-formed Unicode'),
    });
  }
  return parameters;
};

const makeTransactionAccess = (database: SqliteConnection): SqliteWriteAccess => ({
  execute: (sql, parameters = []) => {
    runSqlite(() => {
      database.prepare(sql).run(...storableParameters(parameters));
    });
  },
  queryValue: (sql, parameters = []) =>
    runSqlite(() => {
      const row: unknown = database.prepare(sql).get(...storableParameters(parameters));
      if (row === undefined) {
        return undefined;
      }
      return Object.values(sqliteRow(row))[0];
    }),
  queryRows: (sql, parameters = []) =>
    runSqlite(() =>
      database
        .prepare(sql)
        .all(...storableParameters(parameters))
        .map(sqliteRow),
    ),
});

const schemaObjectNames = (database: SqliteConnection): readonly string[] =>
  database
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type IN ('index', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => String(sqliteRow(row).name));

const migrationDamage = (
  database: SqliteConnection,
  before: readonly string[],
): string | undefined => {
  const after = new Set(schemaObjectNames(database));
  const removed = before.filter((name) => !after.has(name));
  if (removed.length > 0) {
    return `the migration removes indexes or triggers without creating them again: ${removed.join(', ')}`;
  }
  const violations: unknown = database.pragma('foreign_key_check');
  const count = Array.isArray(violations) ? violations.length : 0;
  return count === 0
    ? undefined
    : `the migration leaves rows that reference a missing row: ${String(count)}`;
};

const makeResource = (
  database: SqliteConnection,
  settings: VerifiedConnectionSettings,
): SqliteProductDatabaseResource => {
  const connectionPermit = Semaphore.makeUnsafe(1);
  const readAccess = new Map<TransactionContext, SqliteReadAccess>();
  const writeAccess = new Map<TransactionContext, SqliteWriteAccess>();
  const withConnection = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    connectionPermit.withPermit(effect);
  const invalidateConnection = () =>
    storageFailure(() => {
      if (database.open) {
        database.close();
      }
    }, transactionError);
  const runTransaction = <A, E, R>(
    mode: 'read' | 'write',
    operation: (context: TransactionContext) => Effect.Effect<A, E, R>,
  ) => {
    const queryOnly = mode === 'read';
    const acquire = storageFailure(() => {
      database.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        if (queryOnly) {
          database.pragma('query_only = ON');
        }
      } catch (cause) {
        database.exec('ROLLBACK');
        throw cause;
      }
      const context = makeContext();
      const access = makeTransactionAccess(database);
      readAccess.set(context, {
        queryValue: access.queryValue,
        queryRows: access.queryRows,
      });
      if (mode === 'write') {
        writeAccess.set(context, access);
      }
      return context;
    }, transactionError);
    const cleanup = (context: TransactionContext) =>
      Effect.sync(() => {
        readAccess.delete(context);
        writeAccess.delete(context);
        if (queryOnly && database.open) {
          database.pragma('query_only = OFF');
        }
      });

    return Effect.flatMap(acquire, (context) =>
      Effect.matchCauseEffect(
        Effect.catchDefect(operation(context), (defect) => {
          const failure = transactionFailureFromDefect(defect);
          return failure === undefined ? Effect.die(defect) : Effect.fail(failure);
        }),
        {
          onFailure: (operationFailure) =>
            Effect.matchEffect(
              storageFailure(() => database.exec('ROLLBACK'), transactionError),
              {
                onFailure: (finalizationFailure) =>
                  Effect.matchEffect(invalidateConnection(), {
                    onFailure: (invalidationFailure) =>
                      Effect.fail(
                        new StorageTransactionError({
                          kind: finalizationFailure.kind,
                          cause: {
                            operationFailure,
                            finalizationFailure: finalizationFailure.cause,
                            invalidationFailure: invalidationFailure.cause,
                          },
                        }),
                      ),
                    onSuccess: () =>
                      Effect.fail(
                        new StorageTransactionError({
                          kind: finalizationFailure.kind,
                          cause: {
                            operationFailure,
                            finalizationFailure: finalizationFailure.cause,
                          },
                        }),
                      ),
                  }),
                onSuccess: () => Effect.failCause(operationFailure),
              },
            ).pipe(Effect.ensuring(cleanup(context))),
          onSuccess: (value) =>
            Effect.matchEffect(
              storageFailure(() => database.exec('COMMIT'), transactionError),
              {
                onFailure: (finalizationFailure) =>
                  Effect.matchEffect(invalidateConnection(), {
                    onFailure: (invalidationFailure) =>
                      Effect.fail(
                        new StorageTransactionError({
                          kind: finalizationFailure.kind,
                          cause: {
                            finalizationFailure: finalizationFailure.cause,
                            invalidationFailure: invalidationFailure.cause,
                          },
                        }),
                      ),
                    onSuccess: () => Effect.fail(finalizationFailure),
                  }),
                onSuccess: () => Effect.succeed(value),
              },
            ).pipe(Effect.ensuring(cleanup(context))),
        },
      ),
    );
  };

  return {
    kind: 'healthy',
    settings,
    inspect: () =>
      withConnection(
        storageFailure((): StorageInspection => {
          const detail = String(database.pragma('quick_check', { simple: true }));
          return { integrity: detail === 'ok' ? 'ok' : 'damaged', detail };
        }, transactionError),
      ),
    checkpoint: () =>
      withConnection(
        storageFailure((): CheckpointFacts => {
          const rows: unknown = database.pragma('wal_checkpoint(PASSIVE)');
          const first: unknown = Array.isArray(rows) ? rows[0] : undefined;
          const row = first === undefined ? undefined : sqliteRow(first);
          return {
            busy: Number(row?.busy) !== 0,
            logFrames: Number(row?.log ?? 0),
            checkpointedFrames: Number(row?.checkpointed ?? 0),
          };
        }, transactionError),
      ),
    readTransaction: (context) => {
      const access = readAccess.get(context);
      if (access === undefined) {
        throw new StorageTransactionError({ kind: 'operation-failed' });
      }
      return access;
    },
    writeTransaction: (context) => {
      const access = writeAccess.get(context);
      if (access === undefined) {
        throw new StorageTransactionError({ kind: 'operation-failed' });
      }
      return access;
    },
    write: (operation) => withConnection(runTransaction('write', operation)),
    read: (operation) => withConnection(runTransaction('read', operation)),
    migrationWrite: (operation) =>
      withConnection(
        Effect.acquireUseRelease(
          storageFailure(() => {
            database.pragma('foreign_keys = OFF');
            if (database.pragma('foreign_keys', { simple: true }) !== 0) {
              throw new Error('foreign key enforcement did not turn off for the migration');
            }
          }, transactionError),
          () =>
            runTransaction('write', (context) =>
              Effect.flatMap(
                storageFailure(() => schemaObjectNames(database), transactionError),
                (before) =>
                  Effect.flatMap(operation(context), (value) =>
                    Effect.flatMap(
                      storageFailure(() => migrationDamage(database, before), transactionError),
                      (damage) =>
                        damage === undefined
                          ? Effect.succeed(value)
                          : Effect.fail(
                              new StorageTransactionError({
                                kind: 'operation-failed',
                                cause: new Error(damage),
                              }),
                            ),
                    ),
                  ),
              ),
            ),
          () =>
            Effect.sync(() => {
              if (!database.open) return;
              let enforced = false;
              try {
                if (database.inTransaction) database.exec('ROLLBACK');
                database.pragma('foreign_keys = ON');
                enforced = database.pragma('foreign_keys', { simple: true }) === 1;
              } finally {
                if (!enforced && database.open) database.close();
              }
            }),
        ),
      ),
  };
};

type OpenedProductDatabase<Refusal> =
  | {
      readonly kind: 'healthy';
      readonly database: SqliteConnection;
      readonly resource: SqliteProductDatabaseResource;
    }
  | { readonly kind: 'damaged'; readonly resource: DamagedProductDatabaseResource }
  | { readonly kind: 'refused'; readonly refusal: Refusal };

const damagedDatabase = (
  detail: string,
): { readonly kind: 'damaged'; readonly resource: DamagedProductDatabaseResource } => ({
  kind: 'damaged',
  resource: {
    kind: 'damaged',
    inspect: () => Effect.succeed({ integrity: 'damaged', detail } as const),
  },
});

const isDamageReport = (cause: unknown): boolean =>
  cause instanceof Error &&
  /file is not a database|database disk image is malformed/iu.test(cause.message);

const openInspected = (
  databasePath: string,
  inspected: InspectedProductDatabase,
  options: SqliteOpenOptions,
): SqliteConnection => {
  const database = openSqliteConnection(databasePath, { ...options, fileMustExist: true });
  if (inspected.isUnchanged()) return database;
  database.close();
  throw new Error('the product database was replaced or changed its identity during the start');
};

const requireApplicationId = (database: SqliteConnection, lineagePosture: LineagePosture): void => {
  const applicationId: unknown = database.pragma('application_id', { simple: true });
  if (applicationId !== productDatabaseApplicationIds[lineagePosture]) {
    throw new Error('the product database changed its identity during the start');
  }
};

const inspectReadOnly = <Refusal>(
  options: SqliteProductDatabaseOpenOptions<Refusal>,
  inspected: InspectedProductDatabase,
  lineagePosture: LineagePosture,
): Exclude<OpenedProductDatabase<Refusal>, { readonly kind: 'healthy' }> | undefined => {
  const database = openInspected(options.databasePath, inspected, { readonly: true });
  try {
    const integrity = String(database.pragma('quick_check', { simple: true }));
    if (integrity !== 'ok') return damagedDatabase(integrity);
    requireApplicationId(database, lineagePosture);
    const { queryValue, queryRows } = makeTransactionAccess(database);
    const refusal = options.refusalFrom?.({ queryValue, queryRows });
    return refusal === undefined ? undefined : { kind: 'refused', refusal };
  } catch (cause) {
    if (isDamageReport(cause)) return damagedDatabase('integrity-check-failed');
    throw cause;
  } finally {
    database.close();
  }
};

const openForWriting = (
  options: ProductDatabaseOpenOptions,
  inspected: InspectedProductDatabase,
  lineagePosture: LineagePosture,
): OpenedProductDatabase<never> => {
  const { databasePath } = options;
  restrictStateDirectory(databasePath);
  restrictSqliteArtifacts(databasePath);
  if (leftByInterruptedCreation(databasePath) === 'known') {
    unlinkSync(creatingDatabasePath(databasePath));
  }
  const database = openInspected(databasePath, inspected, {});
  inspected.release();
  try {
    requireApplicationId(database, lineagePosture);
  } catch (cause) {
    closeDatabasePreservingWal(databasePath, database);
    throw cause;
  }
  try {
    const settings = configureConnection(database, options);
    restrictSqliteArtifacts(databasePath);
    return { kind: 'healthy', database, resource: makeResource(database, settings) };
  } catch (cause) {
    database.close();
    throw cause;
  }
};

const openStored = <Refusal>(
  options: SqliteProductDatabaseOpenOptions<Refusal>,
  inspected: InspectedProductDatabase,
): OpenedProductDatabase<Refusal> => {
  switch (inspected.identity) {
    case 'absent':
      throw missingDatabaseError(options.databasePath);
    case 'empty':
    case 'unrecognized':
      return damagedDatabase('product-database-identity-missing');
    case 'unreadable':
      return damagedDatabase('integrity-check-failed');
    case 'ordinary':
    case 'verification_fixture':
      requireOwnedSqliteArtifacts(options.databasePath);
      return (
        inspectReadOnly(options, inspected, inspected.identity) ??
        openForWriting(options, inspected, inspected.identity)
      );
  }
};

export const openSqliteProductDatabase = <Refusal = never>(
  options: SqliteProductDatabaseOpenOptions<Refusal>,
): Effect.Effect<
  SqliteProductDatabaseResource | DamagedProductDatabaseResource,
  StorageResourceError | Refusal,
  Scope
> =>
  Effect.acquireRelease(
    storageFailure(
      () => {
        validateOptions(options);
        const inspected = options.inspected ?? inspectProductDatabase(options.databasePath);
        try {
          return openStored(options, inspected);
        } finally {
          inspected.release();
        }
      },
      (cause) =>
        cause instanceof StorageSettingError || cause instanceof StorageOpenError
          ? cause
          : new StorageOpenError({ path: options.databasePath, cause }),
    ),
    (opened) =>
      Effect.sync(() => {
        if (opened.kind === 'healthy' && opened.database.open) {
          closeDatabasePreservingWal(options.databasePath, opened.database);
        }
      }),
  ).pipe(
    Effect.flatMap(
      (
        opened,
      ): Effect.Effect<SqliteProductDatabaseResource | DamagedProductDatabaseResource, Refusal> =>
        opened.kind === 'refused' ? Effect.fail(opened.refusal) : Effect.succeed(opened.resource),
    ),
  );

const createProductDatabase = (databasePath: string, lineagePosture: LineagePosture): void => {
  const alreadyExists = (existingPath: string): StorageInitializationError =>
    new StorageInitializationError({ path: existingPath, reason: 'already-exists' });
  const existingPath = sqliteArtifactPaths(databasePath).find(
    (artifactPath) => artifactPath !== `${databasePath}-shm` && pathEntryExists(artifactPath),
  );
  if (existingPath !== undefined) throw alreadyExists(existingPath);
  requireOwnedSqliteArtifacts(databasePath);
  const creatingPath = creatingDatabasePath(databasePath);
  const left = leftByInterruptedCreation(databasePath);
  if (left === 'unknown') throw alreadyExists(creatingPath);
  restrictStateDirectory(databasePath);
  if (left === 'known') unlinkSync(creatingPath);
  const created = createStateFileSync({
    path: databasePath,
    temporaryPath: creatingPath,
    contents: productDatabasePage(lineagePosture),
    mode: ownerFileMode,
  });
  if (created.kind === 'exists') throw alreadyExists(databasePath);
  if (created.kind === 'not-created') throw created.cause;
};

export const initializeFreshSqliteProductDatabase = (
  options: ProductDatabaseOpenOptions & { readonly lineagePosture?: LineagePosture },
): Effect.Effect<void, StorageInitializationError> =>
  storageFailure(
    () => {
      validateOptions(options);
      createProductDatabase(options.databasePath, options.lineagePosture ?? 'ordinary');
    },
    (cause) =>
      cause instanceof StorageInitializationError
        ? cause
        : new StorageInitializationError({
            path: options.databasePath,
            reason: 'open-failed',
            cause,
          }),
  );
