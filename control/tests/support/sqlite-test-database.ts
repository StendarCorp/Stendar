import Database from 'better-sqlite3-multiple-ciphers';
import { Effect, Semaphore, type Scope } from 'effect';
import {
  logOfThisFiber,
  makeUnreadableLog,
  StoredRow,
  StoredRows,
  StorageTransactionError,
  storageTransactionError,
  type LogWriter,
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

export interface AlterableTestDatabase extends SqliteTestDatabase {
  readonly snapshot: () => Buffer;
  readonly alter: <A>(change: (database: Database.Database) => A) => A;
  readonly tablesInWrites: ReadonlySet<string>;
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

const READS_ONLY = /^\s*SELECT\b/iu;

const accessTo = (
  database: Database.Database,
  statements: Map<string, Database.Statement>,
  context: TransactionContext,
  tablesInWrites: Set<string>,
): SqliteTestWriteAccess => {
  const prepared = (sql: string): Database.Statement => {
    if (!database.inTransaction) throw new Error('the transaction has already ended');
    const known = statements.get(sql);
    if (known !== undefined) return known;
    if (!READS_ONLY.test(sql)) {
      for (const name of sql.match(/stendar_\w+/gu) ?? []) tablesInWrites.add(name);
    }
    const statement = database.prepare(sql);
    statements.set(sql, statement);
    return statement;
  };
  return {
    execute: (sql, parameters = []) => {
      storage(() => prepared(sql).run(...parameters));
    },
    queryValue: (sql, parameters = []) =>
      storage(() => {
        const row: unknown = prepared(sql).get(...parameters);
        return new StoredRow(context, isRow(row) ? { ...row } : {});
      }),
    queryRows: (sql, parameters = []) =>
      storage(
        () =>
          new StoredRows(
            context,
            prepared(sql)
              .all(...parameters)
              .filter(isRow),
          ),
      ),
  };
};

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

const snapshotOf = (database: Database.Database): Buffer => {
  const snapshot = database.serialize();
  snapshot.fill(1, 18, 20);
  return snapshot;
};

const makeDatabase = (
  database: Database.Database,
  settings: ProductDatabaseResource['settings'],
  logged: LogWriter,
): AlterableTestDatabase => {
  const permit = Semaphore.makeUnsafe(1);
  const logUnreadable = makeUnreadableLog();
  const statements = new Map<string, Database.Statement>();
  const tablesInWrites = new Set<string>();
  const readAccess = new Map<TransactionContext, SqliteTestReadAccess>();
  const writeAccess = new Map<TransactionContext, SqliteTestWriteAccess>();
  const transaction =
    (mode: 'read' | 'write') =>
    <A, E, R>(operation: (context: TransactionContext) => Effect.Effect<A, E, R>) =>
      permit.withPermit(
        Effect.acquireUseRelease(
          storageStep(() => {
            database.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
            if (mode === 'read') {
              try {
                database.exec('PRAGMA query_only = ON');
              } catch (cause) {
                database.exec('ROLLBACK');
                throw cause;
              }
            }
            const context = issueContext();
            const access = accessTo(database, statements, context, tablesInWrites);
            readAccess.set(context, access);
            if (mode === 'write') writeAccess.set(context, access);
            return context;
          }),
          (context) =>
            Effect.flatMap(storageFailures(operation(context)), (value) =>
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
                if (mode === 'read') database.exec('PRAGMA query_only = OFF');
              }
            }).pipe(Effect.ensuring(logged(logUnreadable(context)))),
        ),
      );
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
    snapshot: () => snapshotOf(database),
    alter: (change) => change(database),
    tablesInWrites,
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
  source: string | Buffer,
  busyTimeoutMs = 250,
): Effect.Effect<AlterableTestDatabase, never, Scope.Scope> => {
  const settings = {
    journalMode: 'wal',
    synchronous: 'full',
    fullfsync: false,
    foreignKeys: true,
    busyTimeoutMs,
  } as const satisfies ProductDatabaseResource['settings'];
  return Effect.flatMap(
    Effect.acquireRelease(
      Effect.sync(() => {
        const database = new Database(source);
        database.pragma(`journal_mode = ${settings.journalMode}`);
        database.pragma(`synchronous = ${settings.synchronous}`);
        database.pragma(`busy_timeout = ${String(settings.busyTimeoutMs)}`);
        database.pragma('foreign_keys = ON');
        return database;
      }),
      (database) => Effect.sync(() => database.close()),
    ),
    (database) => Effect.map(logOfThisFiber, (logged) => makeDatabase(database, settings, logged)),
  );
};
