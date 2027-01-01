import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { Effect, Semaphore, type Scope } from 'effect';
import {
  StorageTransactionError,
  statingWhatIsStored,
  storageTransactionError,
  StoredRow,
  StoredRows,
  type ProductDatabaseResource,
  type StorageInspection,
  type TransactionContext,
} from '@stendar/control/resources';

interface SqliteTestReadAccess {
  readonly queryValue: (sql: string, parameters?: readonly unknown[]) => StoredRow;
  readonly queryRows: (sql: string, parameters?: readonly unknown[]) => StoredRows;
}

interface SqliteTestWriteAccess extends SqliteTestReadAccess {
  readonly execute: (sql: string, parameters?: readonly unknown[]) => void;
}

export interface SqliteTestDatabase extends ProductDatabaseResource {
  readonly readTransaction: (context: TransactionContext) => SqliteTestReadAccess;
  readonly writeTransaction: (context: TransactionContext) => SqliteTestWriteAccess;
}

const issuedContexts = new WeakSet<object>();

const isIssuedContext = (value: object): value is TransactionContext => issuedContexts.has(value);

const issueContext = (): TransactionContext => {
  const context = Object.freeze({});
  issuedContexts.add(context);
  if (!isIssuedContext(context)) {
    throw new TypeError('the transaction context was not recorded as issued');
  }
  return context;
};

const isRow = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const storage = <A>(statement: () => A): A => {
  try {
    return statement();
  } catch (cause) {
    throw storageTransactionError(cause);
  }
};

const storageStep = <A>(statement: () => A) =>
  Effect.try({ try: statement, catch: storageTransactionError });

const accessTo = (database: Database.Database): SqliteTestWriteAccess => ({
  execute: (sql, parameters = []) => {
    storage(() => database.prepare(sql).run(...parameters));
  },
  queryValue: (sql, parameters = []) =>
    storage(() => {
      const row: unknown = database.prepare(sql).get(...parameters);
      return new StoredRow(isRow(row) ? { ...row } : {});
    }),
  queryRows: (sql, parameters = []) =>
    storage(
      () =>
        new StoredRows(
          database
            .prepare(sql)
            .all(...parameters)
            .filter(isRow),
        ),
    ),
});

const storageFailures = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | StorageTransactionError, R> =>
  Effect.catchDefect(effect, (defect) =>
    defect instanceof StorageTransactionError ? Effect.fail(defect) : Effect.die(defect),
  );

const firstRow = (rows: unknown): Readonly<Record<string, unknown>> | undefined => {
  const first: unknown = Array.isArray(rows) ? rows[0] : undefined;
  return isRow(first) ? first : undefined;
};

const makeDatabase = (
  database: Database.Database,
  settings: ProductDatabaseResource['settings'],
): SqliteTestDatabase => {
  const permit = Semaphore.makeUnsafe(1);
  const readAccess = new Map<TransactionContext, SqliteTestReadAccess>();
  const writeAccess = new Map<TransactionContext, SqliteTestWriteAccess>();
  const transaction =
    (mode: 'read' | 'write') =>
    <A, E, R>(operation: (context: TransactionContext) => Effect.Effect<A, E, R>) => {
      const start = mode === 'read' ? null : `transaction_start_${randomBytes(16).toString('hex')}`;
      const storedBeforeRollback = () => {
        if (start === null) return 'nothing';
        try {
          database.exec(`ROLLBACK TO ${start}`);
          return 'nothing';
        } catch {
          return 'unknown';
        }
      };
      return permit.withPermit(
        Effect.acquireUseRelease(
          storageStep(() => {
            database.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
            if (start !== null) database.exec(`SAVEPOINT ${start}`);
            const context = issueContext();
            const access = accessTo(database);
            readAccess.set(context, access);
            if (mode === 'write') writeAccess.set(context, access);
            return context;
          }).pipe(Effect.mapError(statingWhatIsStored('nothing'))),
          (context) =>
            Effect.flatMap(
              storageFailures(
                Effect.suspend(() => {
                  if (mode === 'read') {
                    storage(() => database.pragma('query_only = ON'));
                  }
                  return operation(context);
                }),
              ).pipe(
                Effect.mapError((failure) => statingWhatIsStored(storedBeforeRollback())(failure)),
              ),
              (value) =>
                storageStep(() => {
                  database.exec('COMMIT');
                  return value;
                }),
            ),
          (context) =>
            Effect.sync(() => {
              readAccess.delete(context);
              writeAccess.delete(context);
              try {
                if (database.inTransaction) database.exec('ROLLBACK');
              } finally {
                if (mode === 'read') database.pragma('query_only = OFF');
              }
            }),
        ),
      );
    };
  const accessFor = <Access>(
    accesses: ReadonlyMap<TransactionContext, Access>,
    context: TransactionContext,
  ): Access => {
    const access = accesses.get(context);
    if (access === undefined) {
      throw storageTransactionError(new Error('the transaction context is not open'));
    }
    return access;
  };
  return {
    settings,
    inspect: () =>
      permit.withPermit(
        Effect.sync((): StorageInspection => {
          const detail = String(database.pragma('quick_check', { simple: true }));
          return { integrity: detail === 'ok' ? 'ok' : 'damaged', detail };
        }),
      ),
    checkpoint: () =>
      permit.withPermit(
        Effect.sync(() => {
          const row = firstRow(database.pragma('wal_checkpoint(PASSIVE)'));
          return {
            busy: Number(row?.busy) !== 0,
            logFrames: Number(row?.log ?? 0),
            checkpointedFrames: Number(row?.checkpointed ?? 0),
          };
        }),
      ),
    read: transaction('read'),
    write: transaction('write'),
    readTransaction: (context) => accessFor(readAccess, context),
    writeTransaction: (context) => accessFor(writeAccess, context),
  };
};

export const openSqliteTestDatabase = (
  databasePath: string,
  busyTimeoutMs = 250,
): Effect.Effect<SqliteTestDatabase, never, Scope.Scope> => {
  const settings = {
    journalMode: 'wal',
    synchronous: 'full',
    fullfsync: false,
    foreignKeys: true,
    busyTimeoutMs,
  } as const satisfies ProductDatabaseResource['settings'];
  return Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => {
        const database = new Database(databasePath);
        database.pragma(`journal_mode = ${settings.journalMode}`);
        database.pragma(`synchronous = ${settings.synchronous}`);
        database.pragma(`busy_timeout = ${String(settings.busyTimeoutMs)}`);
        database.pragma('foreign_keys = ON');
        return database;
      }),
      (database) => Effect.sync(() => database.close()),
    ),
    (database) => makeDatabase(database, settings),
  );
};
