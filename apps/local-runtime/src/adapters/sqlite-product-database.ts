import { randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import path from 'node:path';
import { Effect, Semaphore } from 'effect';
import type { Scope } from 'effect/Scope';
import { createStateFileSync } from '@stendar/control/resources/state-file';
import {
  inspectSqliteFiles,
  isEnoent,
  ownerFileMode,
  pathEntryExists,
  restrictOwnerDirectory,
  restrictSqliteFiles,
  sqliteArtifactPaths,
} from './owner-restricted-sqlite.js';
import { openSqliteConnection, type SqliteConnection } from './sqlite-connection.js';
import {
  StorageInitializationError,
  StorageOpenError,
  StorageSettingError,
  StorageTransactionError,
  statingWhatIsStored,
  storageTransactionError as transactionError,
  StoredRow,
  StoredRows,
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
const productDatabaseApplicationId = 1_398_036_036;

const removePathIfPresent = (artifactPath: string): void => {
  try {
    unlinkSync(artifactPath);
  } catch (cause) {
    if (!isEnoent(cause)) {
      throw cause;
    }
  }
};

const removeCreatedDatabaseUnit = (
  databasePath: string,
  createdSidecarPaths: readonly string[],
): unknown[] => {
  try {
    removePathIfPresent(databasePath);
  } catch (cause) {
    return [cause];
  }
  const cleanupFailures: unknown[] = [];
  for (const sidecarPath of createdSidecarPaths) {
    try {
      removePathIfPresent(sidecarPath);
    } catch (cause) {
      cleanupFailures.push(cause);
    }
  }
  return cleanupFailures;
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

interface SqliteProductDatabaseOpenOptions extends ProductDatabaseOpenOptions {}

export interface SqliteReadAccess {
  readonly queryValue: (sql: string, parameters?: readonly unknown[]) => StoredRow;
  readonly queryRows: (sql: string, parameters?: readonly unknown[]) => StoredRows;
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
  options: SqliteProductDatabaseOpenOptions,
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
      return new StoredRow(row === undefined ? {} : { ...sqliteRow(row) });
    }),
  queryRows: (sql, parameters = []) =>
    runSqlite(
      () =>
        new StoredRows(
          database
            .prepare(sql)
            .all(...storableParameters(parameters))
            .map(sqliteRow),
        ),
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
    const start = queryOnly ? null : `transaction_start_${randomBytes(16).toString('hex')}`;
    const storedBeforeRollback = () => {
      if (start === null) return 'nothing';
      try {
        database.exec(`ROLLBACK TO ${start}`);
        return 'nothing';
      } catch {
        return 'unknown';
      }
    };
    const begin = storageFailure(() => {
      database.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        if (start !== null) database.exec(`SAVEPOINT ${start}`);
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
    const acquire = Effect.suspend(() =>
      Effect.mapError(
        begin,
        statingWhatIsStored(database.open && !database.inTransaction ? 'nothing' : 'unknown'),
      ),
    );
    const cleanup = (context: TransactionContext) =>
      Effect.sync(() => {
        readAccess.delete(context);
        writeAccess.delete(context);
        if (queryOnly && database.open) {
          database.pragma('query_only = OFF');
        }
      });

    return Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(acquire, (context) =>
        Effect.matchCauseEffect(
          restore(
            Effect.catchDefect(
              Effect.suspend(() => {
                if (queryOnly) {
                  runSqlite(() => database.pragma('query_only = ON'));
                }
                return operation(context);
              }),
              (defect) => {
                const failure = transactionFailureFromDefect(defect);
                return failure === undefined ? Effect.die(defect) : Effect.fail(failure);
              },
            ),
          ),
          {
            onFailure: (operationFailure) =>
              Effect.matchEffect(
                storageFailure(() => {
                  const stored = storedBeforeRollback();
                  database.exec('ROLLBACK');
                  return stored;
                }, transactionError),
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
                  onSuccess: (stored) =>
                    Effect.mapError(
                      Effect.failCause(operationFailure),
                      statingWhatIsStored(stored),
                    ),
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

export const openSqliteProductDatabase = (
  options: SqliteProductDatabaseOpenOptions,
): Effect.Effect<
  SqliteProductDatabaseResource | DamagedProductDatabaseResource,
  StorageResourceError,
  Scope
> =>
  Effect.acquireRelease(
    storageFailure(
      () => {
        validateOptions(options);
        restrictStateDirectory(options.databasePath);
        const files = restrictSqliteFiles(options.databasePath);
        if (files.kind === 'absent') throw missingDatabaseError(options.databasePath);
        if (files.kind === 'empty') {
          return {
            database: null,
            resource: {
              kind: 'damaged',
              inspect: () =>
                Effect.succeed({
                  integrity: 'damaged',
                  detail: 'product-database-identity-missing',
                } as const),
            } satisfies DamagedProductDatabaseResource,
          };
        }
        const inspectionDatabase = openSqliteConnection(options.databasePath, {
          readonly: true,
          fileMustExist: true,
        });
        try {
          const integrity = String(inspectionDatabase.pragma('quick_check', { simple: true }));
          if (integrity !== 'ok') {
            inspectionDatabase.close();
            return {
              database: null,
              resource: {
                kind: 'damaged',
                inspect: () => Effect.succeed({ integrity: 'damaged', detail: integrity } as const),
              } satisfies DamagedProductDatabaseResource,
            };
          }
          const applicationId = Number(
            inspectionDatabase.pragma('application_id', { simple: true }),
          );
          if (applicationId !== productDatabaseApplicationId) {
            inspectionDatabase.close();
            return {
              database: null,
              resource: {
                kind: 'damaged',
                inspect: () =>
                  Effect.succeed({
                    integrity: 'damaged',
                    detail: 'product-database-identity-missing',
                  } as const),
              } satisfies DamagedProductDatabaseResource,
            };
          }
          inspectionDatabase.close();
          const database = openSqliteConnection(options.databasePath, { fileMustExist: true });
          try {
            const settings = configureConnection(database, options);
            restrictSqliteFiles(options.databasePath);
            return { database, resource: makeResource(database, settings) };
          } catch (cause) {
            database.close();
            if (cause instanceof StorageSettingError) {
              throw cause;
            }
            throw new StorageOpenError({ path: options.databasePath, cause });
          }
        } catch (cause) {
          if (inspectionDatabase.open) {
            inspectionDatabase.close();
          }
          if (cause instanceof StorageSettingError || cause instanceof StorageOpenError) {
            throw cause;
          }
          if (
            cause instanceof Error &&
            /file is not a database|database disk image is malformed/iu.test(cause.message)
          ) {
            return {
              database: null,
              resource: {
                kind: 'damaged',
                inspect: () =>
                  Effect.succeed({
                    integrity: 'damaged',
                    detail: 'integrity-check-failed',
                  } as const),
              } satisfies DamagedProductDatabaseResource,
            };
          }
          throw new StorageOpenError({ path: options.databasePath, cause });
        }
      },
      (cause) =>
        cause instanceof StorageSettingError || cause instanceof StorageOpenError
          ? cause
          : new StorageOpenError({ path: options.databasePath, cause }),
    ),
    ({ database, resource }) =>
      Effect.sync(() => {
        if (database?.open === true) {
          if (resource.kind === 'healthy') {
            closeDatabasePreservingWal(options.databasePath, database);
          } else {
            database.close();
          }
        }
      }),
  ).pipe(Effect.map(({ resource }) => resource));

export const initializeFreshSqliteProductDatabase = (
  options: ProductDatabaseOpenOptions,
): Effect.Effect<void, StorageInitializationError> =>
  storageFailure(
    () => {
      try {
        validateOptions(options);
      } catch (cause) {
        throw new StorageInitializationError({
          path: options.databasePath,
          reason: 'open-failed',
          cause,
        });
      }
      const files = inspectSqliteFiles(options.databasePath);
      const existingPath = files.kind === 'absent' ? files.blockedBy : options.databasePath;
      if (existingPath !== undefined) {
        throw new StorageInitializationError({ path: existingPath, reason: 'already-exists' });
      }
      if (files.kind === 'absent' && files.refusal !== undefined) throw files.refusal;
      const createdSidecarPaths = sqliteArtifactPaths(options.databasePath).filter(
        (artifactPath) => artifactPath !== options.databasePath && !pathEntryExists(artifactPath),
      );
      restrictStateDirectory(options.databasePath);
      const created = createStateFileSync({
        path: options.databasePath,
        contents: new Uint8Array(),
        mode: ownerFileMode,
      });
      if (created.kind === 'exists') {
        throw new StorageInitializationError({
          path: options.databasePath,
          reason: 'already-exists',
        });
      }
      if (created.kind === 'not-created') {
        throw new StorageInitializationError({
          path: options.databasePath,
          reason: 'open-failed',
          cause: created.cause,
        });
      }
      try {
        const database = openSqliteConnection(options.databasePath);
        try {
          configureConnection(database, options);
          database.pragma(`application_id = ${productDatabaseApplicationId}`);
          restrictSqliteFiles(options.databasePath);
        } finally {
          database.close();
        }
      } catch (cause) {
        const cleanupFailures = removeCreatedDatabaseUnit(
          options.databasePath,
          createdSidecarPaths,
        );
        throw new StorageInitializationError({
          path: options.databasePath,
          reason: 'open-failed',
          cause,
          ...(cleanupFailures.length > 0 ? { cleanupFailures } : {}),
        });
      }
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
