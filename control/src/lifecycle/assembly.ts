import { Effect } from 'effect';
import {
  type AdmissionEpoch,
  LIFECYCLE_CAPABILITY_ACTIVATION,
  type LifecyclePersistence,
  type LifecycleCapabilityActivation,
  type MigrationCompatibilityClass,
  type MigrationDefinitionChecksum,
  type MigrationHead,
  MigrationHistoryBlocker,
  type MigrationHistoryEntry,
  type MigrationId,
  type InstallationIdentityGeneration,
  type InstallationIdentityStagingRecord,
  LineagePostureUnprepared,
  LINEAGE_POSTURES,
  type LineagePosture,
  type MigrationSemantics,
  type MigrationUnitId,
  installationId,
  installationIdentityStagingId,
  isMigrationDefinitionChecksum,
  isMigrationHead,
  isMigrationId,
  isMigrationSemantics,
  isMigrationUnitId,
  observeTrustedTime,
  trustedTimeAfterFailedCheckpointRead,
  type TrustedTimeObservation,
} from './index.js';
import {
  StorageTransactionError,
  isObservedTrustedClockCheckpoint,
  monotonicEpoch,
  runtimeInstanceId,
  type ObservedTrustedClockCheckpoint,
  type RuntimeInstanceId,
  type TransactionContext,
  type TrustedClockCheckpoint,
  type TrustedClockResource,
} from '../resources/index.js';
import { CapabilityFamilySchema } from '../contracts/operation-contract.js';

export const LIFECYCLE_FACT_IDS = {
  migrationHistory: 'lifecycle.migration-history',
  admissionEpochs: 'lifecycle.admission-epochs',
  executionGenerations: 'lifecycle.execution-generations',
  activationRecords: 'lifecycle.activation-records',
  capabilityActivations: 'lifecycle.capability-activations',
  trustedTimeCheckpoints: 'lifecycle.trusted-time-checkpoints',
  installationIdentityGenerations: 'lifecycle.installation-identity-generations',
} as const;

export interface LifecyclePersistenceDefinition {
  readonly factId: (typeof LIFECYCLE_FACT_IDS)[keyof typeof LIFECYCLE_FACT_IDS];
  readonly tableName: string;
  readonly createStatement: string;
}

export const LIFECYCLE_PERSISTENCE_DEFINITIONS: readonly LifecyclePersistenceDefinition[] = [
  {
    factId: LIFECYCLE_FACT_IDS.migrationHistory,
    tableName: 'stendar_lifecycle_migration_history',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_lifecycle_migration_history (ordinal INTEGER PRIMARY KEY CHECK (ordinal > 0), migration_id TEXT NOT NULL, unit_id TEXT NOT NULL UNIQUE, definition_checksum TEXT NOT NULL, previous_head TEXT, cumulative_head TEXT NOT NULL UNIQUE, compatibility_class TEXT NOT NULL CHECK (compatibility_class IN ('backward_compatible', 'inverse_available', 'forward_only')), semantics TEXT NOT NULL, UNIQUE (ordinal, cumulative_head))",
  },
  {
    factId: LIFECYCLE_FACT_IDS.admissionEpochs,
    tableName: 'stendar_lifecycle_admission_epochs',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_lifecycle_admission_epochs (epoch INTEGER PRIMARY KEY CHECK (epoch > 0), instance_id TEXT NOT NULL UNIQUE, recorded_at TEXT NOT NULL)',
  },
  {
    factId: LIFECYCLE_FACT_IDS.executionGenerations,
    tableName: 'stendar_lifecycle_execution_generations',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_lifecycle_execution_generations (generation INTEGER PRIMARY KEY CHECK (generation > 0), owner_id TEXT NOT NULL, recorded_at TEXT NOT NULL)',
  },
  {
    factId: LIFECYCLE_FACT_IDS.activationRecords,
    tableName: 'stendar_lifecycle_activation_records',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_lifecycle_activation_records (attempt_id TEXT PRIMARY KEY, phase TEXT NOT NULL, phase_version INTEGER NOT NULL CHECK (phase_version > 0), admission_epoch INTEGER NOT NULL, hold_set_epoch INTEGER NOT NULL CHECK (hold_set_epoch > 0), execution_generation INTEGER NOT NULL, migration_ordinal INTEGER NOT NULL, migration_head TEXT NOT NULL, lineage_floor INTEGER NOT NULL CHECK (lineage_floor > 0), FOREIGN KEY (admission_epoch) REFERENCES stendar_lifecycle_admission_epochs (epoch), FOREIGN KEY (execution_generation) REFERENCES stendar_lifecycle_execution_generations (generation), FOREIGN KEY (migration_ordinal, migration_head) REFERENCES stendar_lifecycle_migration_history (ordinal, cumulative_head))',
  },
  {
    factId: LIFECYCLE_FACT_IDS.capabilityActivations,
    tableName: 'stendar_lifecycle_capability_activations',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_lifecycle_capability_activations (admission_epoch INTEGER NOT NULL, family TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active', 'unavailable')), restoring_unit TEXT, PRIMARY KEY (admission_epoch, family), FOREIGN KEY (admission_epoch) REFERENCES stendar_lifecycle_admission_epochs (epoch), CHECK ((status = 'active' AND restoring_unit IS NULL) OR (status = 'unavailable' AND restoring_unit IS NOT NULL)))",
  },
  {
    factId: LIFECYCLE_FACT_IDS.trustedTimeCheckpoints,
    tableName: 'stendar_lifecycle_trusted_time_checkpoints',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_lifecycle_trusted_time_checkpoints (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), wall_clock_milliseconds REAL NOT NULL CHECK (wall_clock_milliseconds >= 0), monotonic_milliseconds REAL NOT NULL CHECK (monotonic_milliseconds >= 0), monotonic_epoch TEXT NOT NULL CHECK (length(monotonic_epoch) > 0), status TEXT NOT NULL CHECK (status IN ('trusted', 'clock_uncertain')), last_trusted_wall_clock_milliseconds REAL NOT NULL CHECK (last_trusted_wall_clock_milliseconds >= 0), discontinuity_count INTEGER NOT NULL DEFAULT 0 CHECK (typeof(discontinuity_count) = 'integer' AND discontinuity_count >= 0))",
  },
  {
    factId: LIFECYCLE_FACT_IDS.installationIdentityGenerations,
    tableName: 'stendar_lifecycle_installation_identity_generations',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_lifecycle_installation_identity_generations (generation INTEGER PRIMARY KEY CHECK (generation > 0), installation_id TEXT NOT NULL, staging_id TEXT NOT NULL UNIQUE, certificate_pem TEXT NOT NULL, public_key_fingerprint TEXT NOT NULL, not_before TEXT NOT NULL, not_after TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('staged', 'published')), UNIQUE (installation_id, generation), UNIQUE (generation, state))",
  },
];

export const LINEAGE_POSTURE_FACT_ID = 'lifecycle.lineage-posture' as const;

const lineagePostureTableName = 'stendar_lifecycle_lineage_posture';

export const LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS = [
  {
    factId: LINEAGE_POSTURE_FACT_ID,
    tableName: lineagePostureTableName,
    createStatement: `CREATE TABLE IF NOT EXISTS ${lineagePostureTableName} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), posture TEXT NOT NULL CHECK (posture IN (${LINEAGE_POSTURES.map((posture) => `'${posture}'`).join(', ')})), recorded_at TEXT NOT NULL)`,
  },
] as const;

export const INSTALLATION_IDENTITY_STAGING_FACT_ID =
  'lifecycle.installation-identity-staging' as const;

const installationIdentityStagingTableName = 'stendar_lifecycle_installation_identity_staging';

export const INSTALLATION_IDENTITY_STAGING_PERSISTENCE_DEFINITIONS = [
  {
    factId: INSTALLATION_IDENTITY_STAGING_FACT_ID,
    tableName: installationIdentityStagingTableName,
    createStatement: `CREATE TABLE IF NOT EXISTS ${installationIdentityStagingTableName} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), installation_id TEXT NOT NULL, staging_id TEXT NOT NULL)`,
  },
] as const;

export const lineagePostureSelectStatement = `SELECT posture FROM ${lineagePostureTableName} WHERE singleton = 1`;

export const parseLineagePosture = (value: unknown): LineagePosture => {
  for (const posture of LINEAGE_POSTURES) {
    if (value === posture) return posture;
  }
  throw new TypeError('invalid lineage posture');
};

export const readLineagePosture = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'> },
): LineagePosture | null => {
  const row = input.access.queryRows(context, lineagePostureSelectStatement)[0];
  if (row === undefined) return null;
  return parseLineagePosture(row.posture);
};

export const recordLineagePosture = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'queryValue' | 'queryRows' | 'execute'>;
    readonly posture: LineagePosture;
    readonly recordedAt: string;
  },
): void => {
  parseLineagePosture(input.posture);
  if (input.recordedAt.length === 0) {
    throw new TypeError('lineage posture requires a recorded time');
  }
  const tableCount = input.access.queryValue(
    context,
    "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = ?",
    [lineagePostureTableName],
  );
  if (tableCount !== 1) {
    throw new LineagePostureUnprepared({ factId: LINEAGE_POSTURE_FACT_ID });
  }
  const recorded = readLineagePosture(context, input);
  if (recorded === null) {
    input.access.execute(
      context,
      `INSERT INTO ${lineagePostureTableName} (singleton, posture, recorded_at) VALUES (1, ?, ?)`,
      [input.posture, input.recordedAt],
    );
    return;
  }
  if (recorded !== input.posture) {
    throw new TypeError('stored lineage posture differs');
  }
};

export interface LifecyclePersistenceAccess {
  readonly queryValue: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => unknown;
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => readonly Readonly<Record<string, unknown>>[];
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

export interface EnrollmentBinding {
  readonly installationGeneration: number | null;
  readonly installationId: string | null;
  readonly lineageFloor: number | null;
  readonly admissionEpoch: number | null;
  readonly admissionInstanceId: string | null;
  readonly schemaHead: string | null;
  readonly installationGenerationCount: number;
  readonly migrationHistoryCount: number;
}

const bindingText = (value: unknown, present: boolean): string | null => {
  if (!present) return null;
  if (typeof value !== 'string') throw new TypeError('invalid enrollment binding');
  return value;
};

const bindingInteger = (value: unknown, present: boolean): number | null => {
  if (!present) return null;
  if (!Number.isSafeInteger(value)) throw new TypeError('invalid enrollment binding');
  return Number(value);
};

const countQuery = (
  context: TransactionContext,
  access: Pick<LifecyclePersistenceAccess, 'queryRows'>,
  sql: string,
): number => {
  const count = Number(access.queryRows(context, sql)[0]?.count);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new TypeError('invalid enrollment binding count');
  }
  return count;
};

export const readEnrollmentBinding = (
  context: TransactionContext,
  access: Pick<LifecyclePersistenceAccess, 'queryRows'>,
): EnrollmentBinding => {
  const generation = access.queryRows(
    context,
    'SELECT generation, installation_id FROM stendar_lifecycle_installation_identity_generations ORDER BY generation DESC LIMIT 1',
  )[0];
  const epoch = access.queryRows(
    context,
    'SELECT epoch, instance_id FROM stendar_lifecycle_admission_epochs ORDER BY epoch DESC LIMIT 1',
  )[0];
  const lineage = access.queryRows(
    context,
    'SELECT lineage_floor FROM stendar_lifecycle_activation_records ORDER BY lineage_floor DESC LIMIT 1',
  )[0];
  const head = access.queryRows(
    context,
    'SELECT cumulative_head FROM stendar_lifecycle_migration_history ORDER BY ordinal DESC LIMIT 1',
  )[0];
  const installationGeneration = bindingInteger(generation?.generation, generation !== undefined);
  const installationIdentity = bindingText(generation?.installation_id, generation !== undefined);
  const admissionEpoch = bindingInteger(epoch?.epoch, epoch !== undefined);
  const admissionInstance = bindingText(epoch?.instance_id, epoch !== undefined);
  const lineageFloor = bindingInteger(lineage?.lineage_floor, lineage !== undefined);
  const schemaHead = bindingText(head?.cumulative_head, head !== undefined);
  return {
    installationGeneration,
    installationId: installationIdentity,
    lineageFloor,
    admissionEpoch,
    admissionInstanceId: admissionInstance,
    schemaHead,
    installationGenerationCount: countQuery(
      context,
      access,
      'SELECT COUNT(*) AS count FROM stendar_lifecycle_installation_identity_generations',
    ),
    migrationHistoryCount: countQuery(
      context,
      access,
      'SELECT COUNT(*) AS count FROM stendar_lifecycle_migration_history',
    ),
  };
};

export const readInstallationIdentityGenerations = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'> },
): readonly InstallationIdentityGeneration[] =>
  input.access
    .queryRows(
      context,
      'SELECT generation, installation_id, staging_id, certificate_pem, public_key_fingerprint, not_before, not_after, state FROM stendar_lifecycle_installation_identity_generations ORDER BY generation',
    )
    .map((row) => {
      if (
        typeof row.generation !== 'number' ||
        !Number.isSafeInteger(row.generation) ||
        row.generation < 1 ||
        typeof row.installation_id !== 'string' ||
        typeof row.staging_id !== 'string' ||
        typeof row.certificate_pem !== 'string' ||
        typeof row.public_key_fingerprint !== 'string' ||
        typeof row.not_before !== 'string' ||
        typeof row.not_after !== 'string' ||
        (row.state !== 'staged' && row.state !== 'published')
      ) {
        throw new TypeError('invalid installation identity generation');
      }
      return {
        generation: row.generation,
        installationId: installationId(row.installation_id),
        stagingId: installationIdentityStagingId(row.staging_id),
        certificatePem: row.certificate_pem,
        publicKeyFingerprint: row.public_key_fingerprint,
        notBefore: row.not_before,
        notAfter: row.not_after,
        state: row.state,
      };
    });

export const readInstallationIdentityStaging = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'> },
): InstallationIdentityStagingRecord | null => {
  const row = input.access.queryRows(
    context,
    `SELECT installation_id, staging_id FROM ${installationIdentityStagingTableName} WHERE singleton = 1`,
  )[0];
  if (row === undefined) return null;
  if (typeof row.installation_id !== 'string' || typeof row.staging_id !== 'string') {
    throw new TypeError('invalid installation identity staging');
  }
  return {
    installationId: installationId(row.installation_id),
    stagingId: installationIdentityStagingId(row.staging_id),
  };
};

export const claimInstallationIdentityStaging = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'queryRows' | 'execute'>;
    readonly mint: () => InstallationIdentityStagingRecord;
  },
): InstallationIdentityStagingRecord => {
  const existing = readInstallationIdentityStaging(context, input);
  if (existing !== null) return existing;
  const staging = input.mint();
  input.access.execute(
    context,
    `INSERT INTO ${installationIdentityStagingTableName} (singleton, installation_id, staging_id) VALUES (1, ?, ?)`,
    [staging.installationId, staging.stagingId],
  );
  return staging;
};

export const clearInstallationIdentityStaging = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'execute'> },
): void => {
  input.access.execute(context, `DELETE FROM ${installationIdentityStagingTableName}`);
};

export const stageInstallationIdentityGeneration = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'execute'>;
    readonly generation: InstallationIdentityGeneration;
  },
): void => {
  input.access.execute(
    context,
    'INSERT INTO stendar_lifecycle_installation_identity_generations (generation, installation_id, staging_id, certificate_pem, public_key_fingerprint, not_before, not_after, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      input.generation.generation,
      input.generation.installationId,
      input.generation.stagingId,
      input.generation.certificatePem,
      input.generation.publicKeyFingerprint,
      input.generation.notBefore,
      input.generation.notAfter,
      input.generation.state,
    ],
  );
};

export const markInstallationIdentityGenerationPublished = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'execute' | 'queryValue'>;
    readonly generation: number;
  },
): void => {
  input.access.execute(
    context,
    "UPDATE stendar_lifecycle_installation_identity_generations SET state = 'published' WHERE generation = ? AND state = 'staged'",
    [input.generation],
  );
  if (input.access.queryValue(context, 'SELECT changes()') !== 1) {
    throw new TypeError('installation identity generation publish transition did not apply');
  }
};

export const commitAdmissionEpoch = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'queryValue' | 'execute'>;
    readonly instanceId: string;
    readonly recordedAt: string;
    readonly activations?: readonly LifecycleCapabilityActivation[];
  },
): AdmissionEpoch => {
  if (input.recordedAt.length === 0) {
    throw new TypeError('admission epoch requires an instance ID and recorded time');
  }
  const instanceId = runtimeInstanceId(input.instanceId);
  const activations = input.activations ?? LIFECYCLE_CAPABILITY_ACTIVATION;
  const families = new Set<string>();
  for (const activation of activations) {
    if (!CapabilityFamilySchema.safeParse(activation.family).success) {
      throw new TypeError(`invalid lifecycle capability family: ${activation.family}`);
    }
    if (families.has(activation.family)) {
      throw new TypeError(`duplicate lifecycle capability family: ${activation.family}`);
    }
    families.add(activation.family);
  }
  const currentEpoch = input.access.queryValue(
    context,
    'SELECT COALESCE(MAX(epoch), 0) FROM stendar_lifecycle_admission_epochs',
  );
  if (!Number.isSafeInteger(currentEpoch) || Number(currentEpoch) < 0) {
    throw new TypeError('invalid admission epoch history');
  }
  const epoch = Number(currentEpoch) + 1;
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new TypeError('invalid admission epoch history');
  }
  input.access.execute(
    context,
    'INSERT INTO stendar_lifecycle_admission_epochs (epoch, instance_id, recorded_at) VALUES (?, ?, ?)',
    [epoch, instanceId, input.recordedAt],
  );
  for (const activation of activations) {
    input.access.execute(
      context,
      'INSERT INTO stendar_lifecycle_capability_activations (admission_epoch, family, status, restoring_unit) VALUES (?, ?, ?, ?)',
      [epoch, activation.family, activation.status, activation.restoringUnit],
    );
  }
  return {
    epoch,
    instanceId,
    recordedAt: input.recordedAt,
  };
};

const executionGenerationValue = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('invalid execution generation history');
  }
  return value;
};

export const readCurrentExecutionGeneration = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'queryValue'> },
): number | null => {
  const current = input.access.queryValue(
    context,
    'SELECT MAX(generation) FROM stendar_lifecycle_execution_generations',
  );
  return current === null ? null : executionGenerationValue(current);
};

export const advanceExecutionGeneration = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'queryValue' | 'execute'>;
    readonly ownerId: RuntimeInstanceId;
    readonly recordedAt: string;
  },
): number => {
  if (input.recordedAt.length === 0) {
    throw new TypeError('execution generation requires a recorded time');
  }
  const generation = executionGenerationValue(
    (readCurrentExecutionGeneration(context, input) ?? 0) + 1,
  );
  input.access.execute(
    context,
    'INSERT INTO stendar_lifecycle_execution_generations (generation, owner_id, recorded_at) VALUES (?, ?, ?)',
    [generation, input.ownerId, input.recordedAt],
  );
  return generation;
};

const storedCheckpointSupersedes = (input: {
  readonly stored: TrustedClockCheckpoint;
  readonly incoming: ObservedTrustedClockCheckpoint;
}): boolean =>
  input.stored.status === 'trusted' &&
  input.incoming.status === 'trusted' &&
  observeTrustedTime({
    previous: input.incoming,
    wallClockMilliseconds: input.stored.wallClockMilliseconds,
    monotonicMilliseconds: input.stored.monotonicMilliseconds,
    monotonicEpoch: input.stored.monotonicEpoch,
  }).status === 'trusted';

const storedUncertaintyOutlastsIncoming = (input: {
  readonly stored: TrustedClockCheckpoint;
  readonly incoming: ObservedTrustedClockCheckpoint;
  readonly recorded: TrustedTimeObservation;
}): boolean =>
  input.stored.status === 'clock_uncertain' &&
  input.incoming.status === 'trusted' &&
  input.recorded.status === 'clock_uncertain';

const incomingIsLaterInStoredEpoch = (input: {
  readonly stored: TrustedClockCheckpoint;
  readonly incoming: ObservedTrustedClockCheckpoint;
}): boolean =>
  input.incoming.monotonicEpoch === input.stored.monotonicEpoch &&
  input.incoming.monotonicMilliseconds > input.stored.monotonicMilliseconds;

export const writeTrustedClockCheckpoint = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'execute' | 'queryRows'>;
    readonly checkpoint: ObservedTrustedClockCheckpoint;
  },
): void => {
  if (!isObservedTrustedClockCheckpoint(input.checkpoint)) {
    throw new TypeError('trusted clock checkpoint was not observed');
  }
  const previous = readTrustedClockCheckpoint(context, { access: input.access });
  if (
    previous !== null &&
    storedCheckpointSupersedes({ stored: previous, incoming: input.checkpoint })
  ) {
    return;
  }
  const recorded = observeTrustedTime({
    previous,
    wallClockMilliseconds: input.checkpoint.wallClockMilliseconds,
    monotonicMilliseconds: input.checkpoint.monotonicMilliseconds,
    monotonicEpoch: input.checkpoint.monotonicEpoch,
  });
  const persistedReading =
    previous !== null &&
    storedUncertaintyOutlastsIncoming({ stored: previous, incoming: input.checkpoint, recorded })
      ? incomingIsLaterInStoredEpoch({ stored: previous, incoming: input.checkpoint })
        ? recorded.checkpoint
        : previous
      : input.checkpoint;
  input.access.execute(
    context,
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds, discontinuity_count) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET wall_clock_milliseconds = excluded.wall_clock_milliseconds, monotonic_milliseconds = excluded.monotonic_milliseconds, monotonic_epoch = excluded.monotonic_epoch, status = excluded.status, last_trusted_wall_clock_milliseconds = MAX(stendar_lifecycle_trusted_time_checkpoints.last_trusted_wall_clock_milliseconds, excluded.last_trusted_wall_clock_milliseconds), discontinuity_count = stendar_lifecycle_trusted_time_checkpoints.discontinuity_count + excluded.discontinuity_count',
    [
      persistedReading.wallClockMilliseconds,
      persistedReading.monotonicMilliseconds,
      persistedReading.monotonicEpoch,
      persistedReading.status,
      input.checkpoint.lastTrustedWallClockMilliseconds,
      recorded.hostResumed || !recorded.sessionsAndChallengesValid ? 1 : 0,
    ],
  );
};

export const readTrustedClockCheckpoint = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'>;
  },
): TrustedClockCheckpoint | null => {
  const row = input.access.queryRows(
    context,
    'SELECT wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
  )[0];
  if (row === undefined) {
    return null;
  }
  if (
    typeof row.wall_clock_milliseconds !== 'number' ||
    !Number.isFinite(row.wall_clock_milliseconds) ||
    row.wall_clock_milliseconds < 0 ||
    typeof row.monotonic_milliseconds !== 'number' ||
    !Number.isFinite(row.monotonic_milliseconds) ||
    row.monotonic_milliseconds < 0 ||
    typeof row.last_trusted_wall_clock_milliseconds !== 'number' ||
    !Number.isFinite(row.last_trusted_wall_clock_milliseconds) ||
    row.last_trusted_wall_clock_milliseconds < 0 ||
    typeof row.monotonic_epoch !== 'string' ||
    row.monotonic_epoch.length === 0 ||
    (row.status !== 'trusted' && row.status !== 'clock_uncertain')
  ) {
    throw new TypeError('invalid trusted clock checkpoint');
  }
  return {
    wallClockMilliseconds: row.wall_clock_milliseconds,
    monotonicMilliseconds: row.monotonic_milliseconds,
    monotonicEpoch: monotonicEpoch(row.monotonic_epoch),
    status: row.status,
    lastTrustedWallClockMilliseconds: row.last_trusted_wall_clock_milliseconds,
  };
};

export const readTrustedClockDiscontinuityCount = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'>;
  },
): number | null => {
  const row = input.access.queryRows(
    context,
    'SELECT discontinuity_count FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
  )[0];
  if (row === undefined) return null;
  const count = row.discontinuity_count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new TypeError('invalid trusted clock discontinuity count');
  }
  return count;
};

export const readTrustedTimeOnContext = (
  context: TransactionContext,
  input: {
    readonly clock: Pick<TrustedClockResource, 'wallClockNow' | 'monotonicNow' | 'monotonicEpoch'>;
    readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'>;
  },
): Effect.Effect<TrustedTimeObservation> =>
  Effect.gen(function* () {
    const wallClockMilliseconds = yield* input.clock.wallClockNow();
    const monotonicMilliseconds = yield* input.clock.monotonicNow();
    const epoch = yield* input.clock.monotonicEpoch();
    return yield* Effect.try({
      try: () => readTrustedClockCheckpoint(context, { access: input.access }),
      catch: (cause) => cause,
    }).pipe(
      Effect.map((previous) =>
        observeTrustedTime({
          previous,
          wallClockMilliseconds,
          monotonicMilliseconds,
          monotonicEpoch: epoch,
        }),
      ),
      Effect.catch(() => Effect.succeed(trustedTimeAfterFailedCheckpointRead(epoch))),
    );
  });

export const prepareMigrationHistory = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'execute'> },
): void => {
  input.access.execute(context, migrationHistoryDefinition.createStatement);
};

export const makeTrustedClockCheckpointPersistence = (input: {
  readonly read: <A>(
    operation: (context: TransactionContext) => Effect.Effect<A, StorageTransactionError>,
  ) => Effect.Effect<A, StorageTransactionError>;
  readonly write: <A>(
    operation: (context: TransactionContext) => Effect.Effect<A, StorageTransactionError>,
  ) => Effect.Effect<A, StorageTransactionError>;
  readonly access: LifecyclePersistenceAccess;
}) => ({
  read: () =>
    input.read((context) =>
      Effect.try({
        try: () => readTrustedClockCheckpoint(context, { access: input.access }),
        catch: storageFailure,
      }),
    ),
  write: (checkpoint: ObservedTrustedClockCheckpoint) =>
    input.write((context) =>
      Effect.try({
        try: () => {
          writeTrustedClockCheckpoint(context, {
            access: input.access,
            checkpoint,
          });
        },
        catch: storageFailure,
      }),
    ),
});

const migrationHistoryDefinition = LIFECYCLE_PERSISTENCE_DEFINITIONS[0]!;
const migrationCompatibilityClasses = new Set<MigrationCompatibilityClass>([
  'backward_compatible',
  'inverse_available',
  'forward_only',
]);

const historyReadFailure = (cause: unknown): StorageTransactionError | MigrationHistoryBlocker =>
  cause instanceof StorageTransactionError || cause instanceof MigrationHistoryBlocker
    ? cause
    : new StorageTransactionError({ kind: 'operation-failed', cause });

const storageFailure = (cause: unknown): StorageTransactionError =>
  cause instanceof StorageTransactionError
    ? cause
    : new StorageTransactionError({ kind: 'operation-failed', cause });

export const makeLifecyclePersistence = ({
  read,
  access,
}: {
  readonly read: <A>(
    operation: (
      context: TransactionContext,
    ) => Effect.Effect<A, StorageTransactionError | MigrationHistoryBlocker>,
  ) => Effect.Effect<A, StorageTransactionError | MigrationHistoryBlocker>;
  readonly access: LifecyclePersistenceAccess;
}): LifecyclePersistence => ({
  readMigrationHistory: () =>
    read((context) =>
      Effect.try({
        try: () => {
          const exists = access.queryValue(
            context,
            "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = ?",
            [migrationHistoryDefinition.tableName],
          );
          if (exists !== 1) {
            const establishedTables = access.queryValue(
              context,
              "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            );
            if (establishedTables !== 0) {
              throw new MigrationHistoryBlocker({ kind: 'MissingMigrationHistory' });
            }
            return [];
          }
          return access
            .queryRows(
              context,
              `SELECT ordinal, migration_id, unit_id, definition_checksum, previous_head, cumulative_head, compatibility_class, semantics FROM ${migrationHistoryDefinition.tableName} ORDER BY ordinal`,
            )
            .map(parseMigrationHistoryRow);
        },
        catch: historyReadFailure,
      }),
    ),
  prepareMigrationHistory: (context) =>
    Effect.try({
      try: () => {
        access.execute(context, migrationHistoryDefinition.createStatement);
      },
      catch: storageFailure,
    }),
  appendMigrationHistory: (context, entry) =>
    Effect.try({
      try: () => {
        access.execute(
          context,
          `INSERT INTO ${migrationHistoryDefinition.tableName} (ordinal, migration_id, unit_id, definition_checksum, previous_head, cumulative_head, compatibility_class, semantics) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            entry.ordinal,
            entry.migrationId,
            entry.unitId,
            entry.definitionChecksum,
            entry.previousHead,
            entry.cumulativeHead,
            entry.compatibilityClass,
            entry.semantics,
          ],
        );
      },
      catch: storageFailure,
    }),
});

const nonemptyString = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`invalid lifecycle migration history ${field}`);
  }
  return value;
};

const historyText = <A extends MigrationId | MigrationUnitId | MigrationSemantics>(
  value: unknown,
  isText: (value: string) => value is A,
  field: string,
): A => {
  const candidate = nonemptyString(value, field);
  if (!isText(candidate)) {
    throw new TypeError(`invalid lifecycle migration history ${field}`);
  }
  return candidate;
};

const isMigrationCompatibilityClass = (value: unknown): value is MigrationCompatibilityClass =>
  [...migrationCompatibilityClasses].some((compatibilityClass) => compatibilityClass === value);

const migrationHead = (value: unknown, field: string): MigrationHead => {
  const candidate = nonemptyString(value, field);
  if (!isMigrationHead(candidate)) {
    throw new TypeError(`invalid lifecycle migration history ${field}`);
  }
  return candidate;
};

const definitionChecksum = (value: unknown): MigrationDefinitionChecksum => {
  const candidate = nonemptyString(value, 'definition_checksum');
  if (!isMigrationDefinitionChecksum(candidate)) {
    throw new TypeError('invalid lifecycle migration history definition_checksum');
  }
  return candidate;
};

export { lifecyclePlaceholderOperations, makeLifecycleStatusOperation } from './operations.js';
export {
  appendDisclosureDiagnostic,
  clearDisclosureDiagnostics,
  findDisclosureDiagnostic,
  replaceOwnerOnlyFile,
  withLocalDiagnosticsLock,
} from './disclosure-diagnostics-file.js';

export const parseMigrationHistoryRow = (
  row: Readonly<Record<string, unknown>>,
): MigrationHistoryEntry => {
  if (!Number.isSafeInteger(row.ordinal) || Number(row.ordinal) < 1) {
    throw new TypeError('invalid lifecycle migration history ordinal');
  }
  const compatibilityClass = row.compatibility_class;
  if (!isMigrationCompatibilityClass(compatibilityClass)) {
    throw new TypeError('invalid lifecycle migration history compatibility_class');
  }
  return {
    ordinal: Number(row.ordinal),
    migrationId: historyText(row.migration_id, isMigrationId, 'migration_id'),
    unitId: historyText(row.unit_id, isMigrationUnitId, 'unit_id'),
    definitionChecksum: definitionChecksum(row.definition_checksum),
    previousHead:
      row.previous_head === null ? null : migrationHead(row.previous_head, 'previous_head'),
    cumulativeHead: migrationHead(row.cumulative_head, 'cumulative_head'),
    compatibilityClass,
    semantics: historyText(row.semantics, isMigrationSemantics, 'semantics'),
  };
};
