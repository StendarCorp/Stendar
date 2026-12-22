import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import type { Scope } from 'effect/Scope';
import {
  FRESH_ISOLATED_STATE_PROCEDURE,
  LegacyStateLayout,
  LineagePostureMismatch,
  LineagePostureUnprepared,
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
  advanceExecutionGeneration,
  commitAdmissionEpoch,
  markInstallationIdentityGenerationPublished,
  makeLifecyclePersistence,
  claimInstallationIdentityStaging,
  clearInstallationIdentityStaging,
  readInstallationIdentityGenerations,
  readInstallationIdentityStaging,
  lineagePostureSelectStatement,
  parseLineagePosture,
  recordLineagePosture,
  refreshTrustedTimeOnContext,
  stageInstallationIdentityGeneration,
  type LifecyclePersistenceAccess,
} from '@stendar/control/lifecycle/assembly';
import {
  ResourceUnavailable,
  StorageTransactionError,
  type ProductDatabaseResource,
  type TrustedClockSource,
} from '@stendar/control/resources';
import { applyMigrationSequence, defineMigrationSequence } from '@stendar/control/lifecycle';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
  type SqliteReadAccess,
} from '../adapters/sqlite-product-database.js';
import {
  inspectProductDatabase,
  legacyFilesPresent,
  type InspectedProductDatabase,
} from '../adapters/product-database-identity.js';
import { acquireSqliteStateDirectoryOccupancy } from '../adapters/sqlite-state-occupancy.js';
import type { InstallationIdentityGenerationStore } from './installation-identity.js';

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

export interface StoredState {
  readonly legacyFiles: boolean;
  readonly database: InspectedProductDatabase;
}

export interface LifecycleActivationStorage {
  readonly acquireOccupancy: (input: {
    readonly stateDirectory: string;
    readonly busyTimeoutMs: number;
  }) => Effect.Effect<unknown, unknown, Scope>;
  readonly inspectStoredState: (input: {
    readonly stateDirectory: string;
    readonly productDatabasePath: string;
  }) => Effect.Effect<StoredState, OccupancyUnavailable, Scope>;
  readonly initializeProductDatabase: typeof initializeFreshSqliteProductDatabase;
  readonly openProductDatabase: typeof openSqliteProductDatabase;
}

export const sqliteLifecycleActivationStorage: LifecycleActivationStorage = {
  acquireOccupancy: acquireSqliteStateDirectoryOccupancy,
  inspectStoredState: (input) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => ({
          legacyFiles: legacyFilesPresent(input.stateDirectory),
          database: inspectProductDatabase(input.productDatabasePath),
        }),
        catch: (cause) => new OccupancyUnavailable({ stateDirectory: input.stateDirectory, cause }),
      }),
      ({ database }) => Effect.sync(database.release),
    ),
  initializeProductDatabase: initializeFreshSqliteProductDatabase,
  openProductDatabase: openSqliteProductDatabase,
};

const startRefusal = (
  { legacyFiles, database }: StoredState,
  {
    stateDirectory,
    requested,
  }: { readonly stateDirectory: string; readonly requested: LineagePosture | undefined },
): unknown => {
  const legacyLayout = new LegacyStateLayout({
    stateDirectory,
    freshStateProcedure: FRESH_ISOLATED_STATE_PROCEDURE,
  });
  switch (database.identity) {
    case 'unreadable':
      return new OccupancyUnavailable({
        stateDirectory,
        cause: new Error('the product database has no SQLite header'),
      });
    case 'unrecognized':
      return legacyLayout;
    case 'absent':
      return legacyFiles ? legacyLayout : undefined;
    case 'empty':
      return legacyFiles ? legacyLayout : new Error('product database is damaged');
    case 'ordinary':
    case 'verification_fixture':
      if (legacyFiles) return legacyLayout;
      return requested === undefined || requested === database.identity
        ? undefined
        : new LineagePostureMismatch({ stateDirectory, requested, recorded: database.identity });
  }
};

const recordedLineagePosture = (stored: SqliteReadAccess): LineagePosture | null => {
  const tableCount = stored.queryValue(
    "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = ?",
    [lineagePostureTableName],
  );
  const row = tableCount === 1 ? stored.queryRows(lineagePostureSelectStatement)[0] : undefined;
  return row === undefined ? null : parseLineagePosture(row.posture);
};

const recordRefusal = (
  stored: SqliteReadAccess,
  { stateDirectory, identity }: { readonly stateDirectory: string; readonly identity: unknown },
): LineagePostureMismatch | undefined => {
  const recorded = recordedLineagePosture(stored);
  if (recorded === null || recorded === identity) return undefined;
  return new LineagePostureMismatch({
    stateDirectory,
    requested: parseLineagePosture(identity),
    recorded,
  });
};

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
  readonly clock: TrustedClockSource;
  readonly exchangeLifecycle?: ExchangeLifecycleActivation | undefined;
}) =>
  input.resource.write((context) =>
    Effect.gen(function* () {
      const access: LifecyclePersistenceAccess = {
        queryValue: (transactionContext, sql, parameters) =>
          input.resource.writeTransaction(transactionContext).queryValue(sql, parameters),
        queryRows: (transactionContext, sql, parameters) =>
          input.resource.writeTransaction(transactionContext).queryRows(sql, parameters),
        execute: (transactionContext, sql, parameters) =>
          input.resource.writeTransaction(transactionContext).execute(sql, parameters),
      };
      const { observation, wallClockMilliseconds } = yield* refreshTrustedTimeOnContext(context, {
        access,
        clock: input.clock,
      }).pipe(
        Effect.mapError(
          (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
        ),
      );
      const activatedAt = new Date(wallClockMilliseconds).toISOString();
      return yield* Effect.try({
        try: () => {
          const capabilityActivations = input.exchangeLifecycle?.capabilityActivations;
          const admissionEpoch = commitAdmissionEpoch(context, {
            access,
            instanceId: input.instanceId,
            recordedAt: activatedAt,
            ...(capabilityActivations === undefined ? {} : { activations: capabilityActivations }),
          });
          const executionGeneration =
            capabilityActivations === undefined
              ? null
              : advanceExecutionGeneration(context, {
                  access,
                  ownerId: admissionEpoch.instanceId,
                  recordedAt: activatedAt,
                });
          if (input.exchangeLifecycle !== undefined) {
            recordLineagePosture(context, {
              access,
              posture: input.exchangeLifecycle.lineagePosture,
              recordedAt: activatedAt,
            });
          }
          return { admissionEpoch, executionGeneration, trustedTime: observation, activatedAt };
        },
        catch: (cause) =>
          cause instanceof LineagePostureUnprepared
            ? cause
            : new StorageTransactionError({ kind: 'operation-failed', cause }),
      });
    }),
  );

const finishActivation = (input: {
  readonly resource: SqliteProductDatabaseResource;
  readonly migration: MigrationApplicationResult;
  readonly clock: TrustedClockSource;
  readonly mintInstanceId: () => string;
  readonly exchangeLifecycle?: ExchangeLifecycleActivation | undefined;
}) =>
  Effect.suspend(() =>
    Effect.map(
      commitActivation({
        resource: input.resource,
        instanceId: input.mintInstanceId(),
        clock: input.clock,
        exchangeLifecycle: input.exchangeLifecycle,
      }),
      (activation) => ({ ...activation, migration: input.migration, resource: input.resource }),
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
  readonly clock: TrustedClockSource;
  readonly mintInstanceId?: () => string;
  readonly storage?: LifecycleActivationStorage;
  readonly exchangeLifecycle?: ExchangeLifecycleActivation | undefined;
}): Effect.Effect<LifecycleActivationResult, unknown, Scope> =>
  Effect.suspend(() => {
    const storage = input.storage ?? sqliteLifecycleActivationStorage;
    const { stateDirectory, productDatabasePath, busyTimeoutMs, exchangeLifecycle } = input;
    const requested = exchangeLifecycle?.lineagePosture;
    const admitStoredState = Effect.flatMap(
      storage.inspectStoredState({ stateDirectory, productDatabasePath }),
      (stored) => {
        const refusal = startRefusal(stored, { stateDirectory, requested });
        return refusal === undefined ? Effect.succeed(stored.database) : Effect.fail(refusal);
      },
    );
    const openProductState = (inspected: InspectedProductDatabase) =>
      Effect.flatMap(
        storage.openProductDatabase({
          databasePath: productDatabasePath,
          busyTimeoutMs,
          inspected,
          refusalFrom: (stored) =>
            recordRefusal(stored, { stateDirectory, identity: inspected.identity }),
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
              resource: { write: resource.migrationWrite },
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
          return Effect.flatMap(lineagePostureTablePresent(resource), (present) =>
            present || definitions.some(migrationDefinesLineagePosture)
              ? activate
              : Effect.fail(new LineagePostureUnprepared({ factId: LINEAGE_POSTURE_FACT_ID })),
          );
        },
      );
    const createProductState = Effect.andThen(
      storage.initializeProductDatabase({
        databasePath: productDatabasePath,
        busyTimeoutMs,
        ...(requested === undefined ? {} : { lineagePosture: requested }),
      }),
      Effect.flatMap(admitStoredState, openProductState),
    );
    return Effect.andThen(
      storage.acquireOccupancy({ stateDirectory, busyTimeoutMs }),
      Effect.flatMap(admitStoredState, (inspected) =>
        inspected.identity === 'absent' ? createProductState : openProductState(inspected),
      ),
    );
  });

export const observeLifecycleTime = (input: {
  readonly resource: Pick<ProductDatabaseResource, 'write'>;
  readonly access: Pick<LifecyclePersistenceAccess, 'execute' | 'queryRows'>;
  readonly clock: TrustedClockSource;
}): Effect.Effect<TrustedTimeObservation, ResourceUnavailable> =>
  input.resource
    .write((context) => Effect.orDie(refreshTrustedTimeOnContext(context, input)))
    .pipe(
      Effect.map(({ observation }) => observation),
      Effect.mapError(
        (cause) => new ResourceUnavailable({ resource: 'trusted-clock-checkpoint', cause }),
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
