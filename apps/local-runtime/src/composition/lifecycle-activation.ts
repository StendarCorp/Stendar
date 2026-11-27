import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { Effect } from 'effect';
import type { Scope } from 'effect/Scope';
import {
  FRESH_ISOLATED_STATE_PROCEDURE,
  LegacyStateLayout,
  LineagePostureMismatch,
  LineagePostureUnprepared,
  observeTrustedTime,
  OccupancyUnavailable,
  type AdmissionEpoch,
  type LifecycleCapabilityActivation,
  type LineagePosture,
  type MigrationDefinition,
  type MigrationApplicationResult,
  type MigrationHistoryAuthorization,
  type TrustedTimeObservation,
} from '@stendar/control/lifecycle';
import {
  LINEAGE_POSTURE_FACT_ID,
  LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS,
  lineagePostureSelectStatement,
  parseLineagePosture,
  advanceExecutionGeneration,
  commitAdmissionEpoch,
  markInstallationIdentityGenerationPublished,
  makeLifecyclePersistence,
  claimInstallationIdentityStaging,
  clearInstallationIdentityStaging,
  readInstallationIdentityGenerations,
  readInstallationIdentityStaging,
  readTrustedClockCheckpoint,
  recordLineagePosture,
  stageInstallationIdentityGeneration,
  writeTrustedClockCheckpoint,
  type LifecyclePersistenceAccess,
} from '@stendar/control/lifecycle/assembly';
import {
  StorageTransactionError,
  type MonotonicEpoch,
  type ResourceUnavailable,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { applyMigrationSequence, defineMigrationSequence } from '@stendar/control/lifecycle';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../adapters/sqlite-product-database.js';
import { acquireSqliteStateDirectoryOccupancy } from '../adapters/sqlite-state-occupancy.js';
import { type InstallationIdentityGenerationStore } from './installation-identity.js';

const legacyAuditFileName = 'audit.v1.jsonl';
const legacyRuntimeStateFileName = 'runtime-state.v1.sqlite';
const migrationHistoryTableName = 'stendar_lifecycle_migration_history';
const lineagePostureTableName = LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS[0].tableName;

export interface ExchangeLifecycleActivation {
  readonly lineagePosture: LineagePosture;
  readonly capabilityActivations?: readonly LifecycleCapabilityActivation[];
}

export interface LifecycleActivationResult {
  readonly admissionEpoch: AdmissionEpoch;
  readonly executionGeneration: number | null;
  readonly activatedAt: string;
  readonly migration: MigrationApplicationResult;
  readonly trustedTime: TrustedTimeObservation;
  readonly resource: SqliteProductDatabaseResource;
}

export interface LifecycleActivationStorage {
  readonly acquireOccupancy: (input: {
    readonly stateDirectory: string;
    readonly busyTimeoutMs: number;
  }) => Effect.Effect<unknown, unknown, Scope>;
  readonly productDatabaseExists: (databasePath: string) => boolean;
  readonly inspectLegacyLayout: (input: {
    readonly stateDirectory: string;
    readonly productDatabasePath: string;
  }) => Effect.Effect<boolean, OccupancyUnavailable>;
  readonly inspectLineagePosture: (input: {
    readonly productDatabasePath: string;
  }) => Effect.Effect<'fresh' | LineagePosture, OccupancyUnavailable>;
  readonly initializeProductDatabase: typeof initializeFreshSqliteProductDatabase;
  readonly openProductDatabase: typeof openSqliteProductDatabase;
}

const sqliteLifecycleActivationStorage: LifecycleActivationStorage = {
  acquireOccupancy: acquireSqliteStateDirectoryOccupancy,
  productDatabaseExists: fs.existsSync,
  inspectLegacyLayout: (input) =>
    Effect.try({
      try: () => legacyLayoutDetected(input, databaseHasLegacyLayout),
      catch: (cause) =>
        new OccupancyUnavailable({
          stateDirectory: input.stateDirectory,
          cause,
        }),
    }),
  inspectLineagePosture: (input) =>
    Effect.try({
      try: () => inspectSqliteLineagePosture(input.productDatabasePath),
      catch: (cause) =>
        new OccupancyUnavailable({
          stateDirectory: path.dirname(input.productDatabasePath),
          cause,
        }),
    }),
  initializeProductDatabase: initializeFreshSqliteProductDatabase,
  openProductDatabase: openSqliteProductDatabase,
};

const schemaTableNames = (database: Database.Database): readonly string[] => {
  const rows: readonly unknown[] = database
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();
  return rows.map((row) => {
    if (
      typeof row !== 'object' ||
      row === null ||
      !('name' in row) ||
      typeof row.name !== 'string'
    ) {
      throw new TypeError('invalid SQLite schema table row');
    }
    return row.name;
  });
};

const withReadOnlyDatabase = <A>(
  databasePath: string,
  read: (database: Database.Database) => A,
): A => {
  const snapshotDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-lineage-inspect-'));
  try {
    const snapshotPath = path.join(snapshotDirectory, path.basename(databasePath));
    fs.copyFileSync(databasePath, snapshotPath);
    fs.chmodSync(snapshotPath, 0o600);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const companion = `${databasePath}${suffix}`;
      if (!fs.existsSync(companion)) continue;
      const destination = `${snapshotPath}${suffix}`;
      fs.copyFileSync(companion, destination);
      fs.chmodSync(destination, 0o600);
    }
    const database = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    try {
      return read(database);
    } finally {
      database.close();
    }
  } finally {
    fs.rmSync(snapshotDirectory, { recursive: true, force: true });
  }
};

const legacyLayoutDetected = (
  input: { readonly stateDirectory: string; readonly productDatabasePath: string },
  databaseIsLegacy: (databasePath: string) => boolean,
): boolean =>
  (fs.existsSync(input.productDatabasePath) && databaseIsLegacy(input.productDatabasePath)) ||
  fs.existsSync(path.join(input.stateDirectory, legacyAuditFileName)) ||
  fs.existsSync(path.join(input.stateDirectory, legacyRuntimeStateFileName));

const databaseHasLegacyTables = (database: Database.Database): boolean => {
  const tableNames = schemaTableNames(database);
  return tableNames.length > 0 && !tableNames.includes(migrationHistoryTableName);
};

const databaseHasLegacyLayout = (databasePath: string): boolean =>
  withReadOnlyDatabase(databasePath, databaseHasLegacyTables);

const payloadDefinesLineagePosture = (payload: unknown): boolean =>
  typeof payload === 'object' &&
  payload !== null &&
  'factId' in payload &&
  payload.factId === LINEAGE_POSTURE_FACT_ID;

const migrationDefinesLineagePosture = (definition: MigrationDefinition): boolean => {
  switch (definition.kind) {
    case 'transactional':
      return payloadDefinesLineagePosture(definition.definition);
    case 'phased':
      return (
        payloadDefinesLineagePosture(definition.definition) ||
        definition.phases.some((phase) => payloadDefinesLineagePosture(phase.definition))
      );
    default: {
      const unexpected: never = definition;
      throw new TypeError(`unexpected migration definition: ${String(unexpected)}`);
    }
  }
};

const lineagePostureTablePresent = (
  resource: SqliteProductDatabaseResource,
): Effect.Effect<boolean, StorageTransactionError> =>
  resource.read((context) =>
    Effect.sync(() => {
      const count = resource
        .readTransaction(context)
        .queryValue("SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = ?", [
          lineagePostureTableName,
        ]);
      return count === 1;
    }),
  );

const inspectSqliteLineagePosture = (productDatabasePath: string): 'fresh' | LineagePosture => {
  if (!fs.existsSync(productDatabasePath)) return 'fresh';
  return withReadOnlyDatabase(productDatabasePath, (database) => {
    const tableNames = schemaTableNames(database);
    if (tableNames.length === 0) return 'fresh';
    if (tableNames.includes(lineagePostureTableName)) {
      const row: unknown = database.prepare(lineagePostureSelectStatement).get();
      if (row === undefined) return 'fresh';
      if (typeof row !== 'object' || row === null || !('posture' in row)) {
        throw new TypeError('invalid lineage posture row');
      }
      return parseLineagePosture(row.posture);
    }
    if (tableNames.includes(migrationHistoryTableName)) return 'ordinary';
    throw new TypeError('lineage posture inspection found tables without migration history');
  });
};

const makePersistence = (resource: SqliteProductDatabaseResource) =>
  makeLifecyclePersistence({
    read: resource.read,
    access: {
      queryValue: (context, sql, parameters) =>
        resource.readTransaction(context).queryValue(sql, parameters),
      queryRows: (context, sql, parameters) =>
        resource.readTransaction(context).queryRows(sql, parameters),
      execute: (context, sql, parameters) =>
        resource.writeTransaction(context).execute(sql, parameters),
    },
  });

const commitActivation = (input: {
  readonly resource: SqliteProductDatabaseResource;
  readonly instanceId: string;
  readonly recordedAt: string;
  readonly wallClockMilliseconds: number;
  readonly monotonicMilliseconds: number;
  readonly monotonicEpoch: MonotonicEpoch;
  readonly exchangeLifecycle?: ExchangeLifecycleActivation | undefined;
}) =>
  input.resource.write((context) =>
    Effect.try({
      try: () => {
        const access = {
          queryValue: (
            transactionContext: typeof context,
            sql: string,
            parameters?: readonly unknown[],
          ) => input.resource.writeTransaction(transactionContext).queryValue(sql, parameters),
          queryRows: (
            transactionContext: typeof context,
            sql: string,
            parameters?: readonly unknown[],
          ) => input.resource.writeTransaction(transactionContext).queryRows(sql, parameters),
          execute: (
            transactionContext: typeof context,
            sql: string,
            parameters?: readonly unknown[],
          ) => input.resource.writeTransaction(transactionContext).execute(sql, parameters),
        };
        const trustedTime = observeTrustedTime({
          previous: readTrustedClockCheckpoint(context, { access }),
          wallClockMilliseconds: input.wallClockMilliseconds,
          monotonicMilliseconds: input.monotonicMilliseconds,
          monotonicEpoch: input.monotonicEpoch,
        });
        const capabilityActivations = input.exchangeLifecycle?.capabilityActivations;
        const admissionEpoch = commitAdmissionEpoch(context, {
          access,
          instanceId: input.instanceId,
          recordedAt: input.recordedAt,
          ...(capabilityActivations === undefined ? {} : { activations: capabilityActivations }),
        });
        const executionGeneration =
          capabilityActivations === undefined
            ? null
            : advanceExecutionGeneration(context, {
                access,
                ownerId: admissionEpoch.instanceId,
                recordedAt: input.recordedAt,
              });
        if (input.exchangeLifecycle !== undefined) {
          recordLineagePosture(context, {
            access,
            posture: input.exchangeLifecycle.lineagePosture,
            recordedAt: input.recordedAt,
          });
        }
        writeTrustedClockCheckpoint(context, {
          access,
          checkpoint: trustedTime.checkpoint,
        });
        return { admissionEpoch, executionGeneration, trustedTime };
      },
      catch: (cause) =>
        cause instanceof LineagePostureUnprepared
          ? cause
          : new StorageTransactionError({
              kind: 'operation-failed',
              cause,
            }),
    }),
  );

const finishActivation = (input: {
  readonly resource: SqliteProductDatabaseResource;
  readonly migration: MigrationApplicationResult;
  readonly clock: TrustedClockResource;
  readonly mintInstanceId: () => string;
  readonly exchangeLifecycle?: ExchangeLifecycleActivation | undefined;
}) =>
  Effect.flatMap(input.clock.wallClockNow(), (wallClockMilliseconds) =>
    Effect.flatMap(input.clock.monotonicEpoch(), (monotonicEpoch) =>
      Effect.flatMap(input.clock.monotonicNow(), (monotonicMilliseconds) => {
        const recordedAt = new Date(wallClockMilliseconds).toISOString();
        return Effect.map(
          commitActivation({
            resource: input.resource,
            instanceId: input.mintInstanceId(),
            recordedAt,
            wallClockMilliseconds,
            monotonicMilliseconds,
            monotonicEpoch,
            exchangeLifecycle: input.exchangeLifecycle,
          }),
          ({ admissionEpoch, executionGeneration, trustedTime }) => ({
            admissionEpoch,
            executionGeneration,
            activatedAt: recordedAt,
            migration: input.migration,
            trustedTime,
            resource: input.resource,
          }),
        );
      }),
    ),
  );

export const activateLifecycle = (input: {
  readonly stateDirectory: string;
  readonly productDatabasePath: string;
  readonly busyTimeoutMs: number;
  readonly migrationDefinitions: (
    resource: SqliteProductDatabaseResource,
  ) => readonly MigrationDefinition[];
  readonly authorizeMigrations: (
    sequence: ReturnType<typeof defineMigrationSequence>,
  ) => MigrationHistoryAuthorization;
  readonly clock: TrustedClockResource;
  readonly mintInstanceId?: () => string;
  readonly storage?: LifecycleActivationStorage;
  readonly exchangeLifecycle?: ExchangeLifecycleActivation | undefined;
}): Effect.Effect<LifecycleActivationResult, unknown, Scope> =>
  Effect.suspend(() => {
    const storage = input.storage ?? sqliteLifecycleActivationStorage;
    const exchangeLifecycle = input.exchangeLifecycle;
    const openProductState = Effect.flatMap(
      storage.productDatabaseExists(input.productDatabasePath)
        ? Effect.void
        : storage.initializeProductDatabase({
            databasePath: input.productDatabasePath,
            busyTimeoutMs: input.busyTimeoutMs,
          }),
      () =>
        Effect.flatMap(
          storage.openProductDatabase({
            databasePath: input.productDatabasePath,
            busyTimeoutMs: input.busyTimeoutMs,
          }),
          (resource) => {
            if (resource.kind !== 'healthy') {
              return Effect.fail(new Error('product database is damaged'));
            }
            const definitions = input.migrationDefinitions(resource);
            const persistence = makePersistence(resource);
            const sequence = defineMigrationSequence(definitions);
            const activate = Effect.flatMap(
              applyMigrationSequence({
                resource,
                persistence,
                sequence,
                authorization: input.authorizeMigrations(sequence),
              }),
              (migration) =>
                finishActivation({
                  resource,
                  migration,
                  clock: input.clock,
                  mintInstanceId: input.mintInstanceId ?? randomUUID,
                  exchangeLifecycle,
                }),
            );
            if (exchangeLifecycle === undefined) return activate;
            return Effect.flatMap(lineagePostureTablePresent(resource), (present) => {
              if (present || definitions.some(migrationDefinesLineagePosture)) return activate;
              return Effect.fail(new LineagePostureUnprepared({ factId: LINEAGE_POSTURE_FACT_ID }));
            });
          },
        ),
    );
    return Effect.flatMap(
      storage.acquireOccupancy({
        stateDirectory: input.stateDirectory,
        busyTimeoutMs: input.busyTimeoutMs,
      }),
      () =>
        Effect.flatMap(
          storage.inspectLegacyLayout({
            stateDirectory: input.stateDirectory,
            productDatabasePath: input.productDatabasePath,
          }),
          (legacyLayout) =>
            legacyLayout
              ? Effect.fail(
                  new LegacyStateLayout({
                    stateDirectory: input.stateDirectory,
                    freshStateProcedure: FRESH_ISOLATED_STATE_PROCEDURE,
                  }),
                )
              : Effect.flatMap(
                  exchangeLifecycle === undefined
                    ? Effect.void
                    : Effect.flatMap(
                        storage.inspectLineagePosture({
                          productDatabasePath: input.productDatabasePath,
                        }),
                        (inspection) =>
                          inspection !== 'fresh' && inspection !== exchangeLifecycle.lineagePosture
                            ? Effect.fail(
                                new LineagePostureMismatch({
                                  stateDirectory: input.stateDirectory,
                                  requested: exchangeLifecycle.lineagePosture,
                                  recorded: inspection,
                                }),
                              )
                            : Effect.void,
                      ),
                  () => openProductState,
                ),
        ),
    );
  });

export const observeLifecycleTime = (input: {
  readonly clock: TrustedClockResource;
}): Effect.Effect<TrustedTimeObservation, ResourceUnavailable> =>
  Effect.flatMap(input.clock.wallClockNow(), (wallClockMilliseconds) =>
    Effect.flatMap(input.clock.monotonicEpoch(), (monotonicEpoch) =>
      Effect.flatMap(input.clock.monotonicNow(), (monotonicMilliseconds) =>
        Effect.flatMap(input.clock.readCheckpoint(), (previous) => {
          const observation = observeTrustedTime({
            previous,
            wallClockMilliseconds,
            monotonicMilliseconds,
            monotonicEpoch,
          });
          return Effect.as(input.clock.writeCheckpoint(observation.checkpoint), observation);
        }),
      ),
    ),
  );

export const makeInstallationIdentityGenerationStore = (resource: SqliteProductDatabaseResource) =>
  ({
    readAll: () =>
      resource.read((context) =>
        Effect.sync(() =>
          readInstallationIdentityGenerations(context, {
            access: {
              queryRows: (transactionContext, sql, parameters) =>
                resource.readTransaction(transactionContext).queryRows(sql, parameters),
            },
          }),
        ),
      ),
    insertStaged: (generation) =>
      resource.write((context) =>
        Effect.sync(() => {
          const access: Pick<LifecyclePersistenceAccess, 'execute'> = {
            execute: (transactionContext, sql, parameters) =>
              resource.writeTransaction(transactionContext).execute(sql, parameters),
          };
          stageInstallationIdentityGeneration(context, { access, generation });
          clearInstallationIdentityStaging(context, { access });
        }),
      ),
    markPublished: (generation) =>
      resource.write((context) =>
        Effect.sync(() => {
          const access = {
            execute: (
              transactionContext: typeof context,
              sql: string,
              parameters?: readonly unknown[],
            ) => resource.writeTransaction(transactionContext).execute(sql, parameters),
            queryValue: (
              transactionContext: typeof context,
              sql: string,
              parameters?: readonly unknown[],
            ) => resource.writeTransaction(transactionContext).queryValue(sql, parameters),
          };
          markInstallationIdentityGenerationPublished(context, {
            access,
            generation,
          });
        }),
      ),
    readStaging: () =>
      resource.read((context) =>
        Effect.sync(() =>
          readInstallationIdentityStaging(context, {
            access: {
              queryRows: (transactionContext, sql, parameters) =>
                resource.readTransaction(transactionContext).queryRows(sql, parameters),
            },
          }),
        ),
      ),
    claimStaging: (mint) =>
      resource.write((context) =>
        Effect.sync(() =>
          claimInstallationIdentityStaging(context, {
            access: {
              queryRows: (transactionContext, sql, parameters) =>
                resource.writeTransaction(transactionContext).queryRows(sql, parameters),
              execute: (transactionContext, sql, parameters) =>
                resource.writeTransaction(transactionContext).execute(sql, parameters),
            },
            mint,
          }),
        ),
      ),
  }) satisfies InstallationIdentityGenerationStore;
