import { lastAuditedInstant } from '../audit/assembly.js';
import { RefusedValueError } from '../contracts/index.js';
import { Effect } from 'effect';
import { z } from 'zod';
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
  attemptRead,
  countIs,
  damaged,
  type MonotonicEpoch,
  monotonicEpoch,
  runtimeInstanceId,
  StorageTransactionError,
  type RuntimeInstanceId,
  type StoredColumns,
  type StoredRow,
  type StoredRows,
  type TransactionContext,
  type TrustedClockCheckpoint,
  type TrustedClockSource,
} from '../resources/index.js';
import { CapabilityFamilySchema } from '../contracts/operation-contract.js';
import { writeTrustedClockCheckpoint } from './trusted-clock-checkpoint.js';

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
  throw new RefusedValueError('invalid lineage posture');
};

const lineagePostureOfRow = (row: StoredRow) =>
  row.decode('runtime', (row): LineagePosture => parseLineagePosture(row.posture));

export const readLineagePosture = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'> },
): LineagePosture | null => {
  const row = input.access.queryRows(context, lineagePostureSelectStatement).first;
  return row === undefined ? null : lineagePostureOfRow(row);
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
  const tables = input.access.queryValue(
    context,
    "SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name = ?",
    [lineagePostureTableName],
  );
  if (!countIs(tables, 1)) {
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
  ) => StoredRow;
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => StoredRows;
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

const bindingText = (value: unknown): string => {
  if (typeof value !== 'string') throw new RefusedValueError('invalid enrollment binding');
  return value;
};

const bindingInteger = (value: unknown): number => {
  if (!Number.isSafeInteger(value)) throw new RefusedValueError('invalid enrollment binding');
  return Number(value);
};

const countOfRow = (row: StoredRow) => row.column('count', 'count', z.number().int().nonnegative());

const generationBindingFromRow = (row: StoredRow) =>
  row.decode('runtime', (row) => ({
    generation: bindingInteger(row.generation),
    installationId: bindingText(row.installation_id),
  }));

const epochBindingFromRow = (row: StoredRow) =>
  row.decode('runtime', (row) => ({
    epoch: bindingInteger(row.epoch),
    instanceId: bindingText(row.instance_id),
  }));

const lineageFloorOfRow = (row: StoredRow) =>
  row.decode('runtime', (row) => bindingInteger(row.lineage_floor));

const cumulativeHeadOfRow = (row: StoredRow) =>
  row.decode('runtime', (row) => bindingText(row.cumulative_head));

const countQuery = (
  context: TransactionContext,
  access: Pick<LifecyclePersistenceAccess, 'queryRows'>,
  sql: string,
): number => countOfRow(access.queryRows(context, sql).only);

export const readEnrollmentBinding = (
  context: TransactionContext,
  access: Pick<LifecyclePersistenceAccess, 'queryRows'>,
): EnrollmentBinding => {
  const generationRow = access.queryRows(
    context,
    'SELECT generation, installation_id FROM stendar_lifecycle_installation_identity_generations ORDER BY generation DESC LIMIT 1',
  ).first;
  const epochRow = access.queryRows(
    context,
    'SELECT epoch, instance_id FROM stendar_lifecycle_admission_epochs ORDER BY epoch DESC LIMIT 1',
  ).first;
  const lineageRow = access.queryRows(
    context,
    'SELECT lineage_floor FROM stendar_lifecycle_activation_records ORDER BY lineage_floor DESC LIMIT 1',
  ).first;
  const headRow = access.queryRows(
    context,
    'SELECT cumulative_head FROM stendar_lifecycle_migration_history ORDER BY ordinal DESC LIMIT 1',
  ).first;
  const generation = generationRow === undefined ? null : generationBindingFromRow(generationRow);
  const epoch = epochRow === undefined ? null : epochBindingFromRow(epochRow);
  return {
    installationGeneration: generation?.generation ?? null,
    installationId: generation?.installationId ?? null,
    lineageFloor: lineageRow === undefined ? null : lineageFloorOfRow(lineageRow),
    admissionEpoch: epoch?.epoch ?? null,
    admissionInstanceId: epoch?.instanceId ?? null,
    schemaHead: headRow === undefined ? null : cumulativeHeadOfRow(headRow),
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

const identityGenerationFromRow = (row: StoredRow) =>
  row.decode('runtime', (row): InstallationIdentityGeneration => {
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
      throw new RefusedValueError('invalid installation identity generation');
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

export const readInstallationIdentityGenerations = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'> },
): readonly InstallationIdentityGeneration[] =>
  input.access
    .queryRows(
      context,
      'SELECT generation, installation_id, staging_id, certificate_pem, public_key_fingerprint, not_before, not_after, state FROM stendar_lifecycle_installation_identity_generations ORDER BY generation',
    )
    .map((row) => identityGenerationFromRow(row));

const identityStagingFromRow = (row: StoredRow) =>
  row.decode('runtime', (row): InstallationIdentityStagingRecord => {
    if (typeof row.installation_id !== 'string' || typeof row.staging_id !== 'string') {
      throw new RefusedValueError('invalid installation identity staging');
    }
    return {
      installationId: installationId(row.installation_id),
      stagingId: installationIdentityStagingId(row.staging_id),
    };
  });

export const readInstallationIdentityStaging = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'> },
): InstallationIdentityStagingRecord | null => {
  const row = input.access.queryRows(
    context,
    `SELECT installation_id, staging_id FROM ${installationIdentityStagingTableName} WHERE singleton = 1`,
  ).first;
  return row === undefined ? null : identityStagingFromRow(row);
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
  if (!countIs(input.access.queryValue(context, 'SELECT changes() AS count'), 1)) {
    throw new TypeError('installation identity generation publish transition did not apply');
  }
};

const latestEpochOfRow = (row: StoredRow) =>
  row.decode('runtime', (row): number => {
    if (!Number.isSafeInteger(row.epoch) || Number(row.epoch) < 0) {
      throw new RefusedValueError('invalid admission epoch history');
    }
    return Number(row.epoch);
  });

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
  const currentEpoch = latestEpochOfRow(
    input.access.queryValue(
      context,
      'SELECT COALESCE(MAX(epoch), 0) AS epoch FROM stendar_lifecycle_admission_epochs',
    ),
  );
  const epoch = currentEpoch + 1;
  if (!Number.isSafeInteger(epoch)) {
    throw damaged(context, 'runtime', new TypeError('invalid admission epoch history'));
  }
  input.access.execute(
    context,
    'INSERT INTO stendar_lifecycle_admission_epochs (epoch, instance_id, recorded_at) VALUES (?, ?, ?)',
    [epoch, instanceId, input.recordedAt],
  );
  for (const activation of activations) {
    input.access.execute(
      context,
      'INSERT INTO stendar_lifecycle_capability_activations (admission_epoch, family, status, restoring_unit) VALUES (?, ?, ?, ?) ON CONFLICT (admission_epoch, family) DO UPDATE SET status = excluded.status, restoring_unit = excluded.restoring_unit',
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
    throw new RefusedValueError('invalid execution generation history');
  }
  return value;
};

const latestGenerationOfRow = (row: StoredRow) =>
  row.decode('runtime', (row): number | null =>
    row.generation === null ? null : executionGenerationValue(row.generation),
  );

export const readCurrentExecutionGeneration = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'queryValue'> },
): number | null =>
  latestGenerationOfRow(
    input.access.queryValue(
      context,
      'SELECT MAX(generation) AS generation FROM stendar_lifecycle_execution_generations',
    ),
  );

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
  const generation = (readCurrentExecutionGeneration(context, input) ?? 0) + 1;
  if (!Number.isSafeInteger(generation)) {
    throw damaged(context, 'runtime', new TypeError('invalid execution generation history'));
  }
  input.access.execute(
    context,
    'INSERT INTO stendar_lifecycle_execution_generations (generation, owner_id, recorded_at) VALUES (?, ?, ?)',
    [generation, input.ownerId, input.recordedAt],
  );
  return generation;
};

const isInstant = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && Number.isFinite(new Date(value).getTime());

const trustedAfterItsLastTrustedTime = (row: StoredColumns): boolean =>
  row.status === 'trusted' &&
  isInstant(row.wall_clock_milliseconds) &&
  isInstant(row.last_trusted_wall_clock_milliseconds) &&
  row.wall_clock_milliseconds > row.last_trusted_wall_clock_milliseconds;

const clockCheckpointFromRow = (row: StoredRow) =>
  row.decode('clock', (row): TrustedClockCheckpoint => {
    if (
      !isInstant(row.wall_clock_milliseconds) ||
      typeof row.monotonic_milliseconds !== 'number' ||
      !Number.isFinite(row.monotonic_milliseconds) ||
      row.monotonic_milliseconds < 0 ||
      !isInstant(row.last_trusted_wall_clock_milliseconds) ||
      typeof row.monotonic_epoch !== 'string' ||
      row.monotonic_epoch.length === 0 ||
      (row.status !== 'trusted' && row.status !== 'clock_uncertain') ||
      trustedAfterItsLastTrustedTime(row)
    ) {
      throw new RefusedValueError('invalid trusted clock checkpoint');
    }
    return {
      wallClockMilliseconds: row.wall_clock_milliseconds,
      monotonicMilliseconds: row.monotonic_milliseconds,
      monotonicEpoch: monotonicEpoch(row.monotonic_epoch),
      status: row.status,
      lastTrustedWallClockMilliseconds: row.last_trusted_wall_clock_milliseconds,
    };
  });

export const readTrustedClockCheckpoint = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'>;
  },
): TrustedClockCheckpoint | null => {
  const row = input.access.queryRows(
    context,
    'SELECT wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints',
  ).atMostOne;
  return row === undefined ? null : clockCheckpointFromRow(row);
};

const discontinuityCountOfRow = (row: StoredRow) =>
  row.decode('clock', (row): number => {
    const count = row.discontinuity_count;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new RefusedValueError('invalid trusted clock discontinuity count');
    }
    return count;
  });

export const readTrustedClockDiscontinuityCount = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'queryRows'>;
  },
): number | null => {
  const row = input.access.queryRows(
    context,
    'SELECT discontinuity_count FROM stendar_lifecycle_trusted_time_checkpoints',
  ).atMostOne;
  return row === undefined ? null : discontinuityCountOfRow(row);
};

export const readTrustedTimeOnContext = (
  context: TransactionContext,
  input: {
    readonly clock: TrustedClockSource;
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

const lastTrustedInstantOfRow = (row: StoredRow) =>
  row.decode('clock', (row): number => {
    if (
      !isInstant(row.last_trusted_wall_clock_milliseconds) ||
      trustedAfterItsLastTrustedTime(row)
    ) {
      throw new RefusedValueError('invalid last trusted time');
    }
    return row.last_trusted_wall_clock_milliseconds;
  });

const recordedInstantOfRow = (row: StoredRow) =>
  row.decode('clock', (row): number => {
    if (!isInstant(row.wall_clock_milliseconds)) throw new RefusedValueError('invalid clock time');
    return row.wall_clock_milliseconds;
  });

const readable = <Fact>(read: () => Fact | undefined): Fact | undefined => {
  const attempted = attemptRead(read);
  return attempted.kind === 'read' ? attempted.fact : undefined;
};

const firstOf = <Fact>(rows: StoredRows, decode: (row: StoredRow) => Fact): Fact | undefined =>
  rows.first === undefined ? undefined : decode(rows.first);

const recoverTrustedClock = (
  context: TransactionContext,
  input: {
    readonly access: Pick<LifecyclePersistenceAccess, 'execute' | 'queryRows'>;
    readonly wallClockMilliseconds: number;
    readonly monotonicMilliseconds: number;
    readonly monotonicEpoch: MonotonicEpoch;
  },
): TrustedTimeObservation => {
  const { access, wallClockMilliseconds, monotonicMilliseconds, monotonicEpoch } = input;
  const lastTrustedWallClockMilliseconds =
    readable(() =>
      firstOf(
        access.queryRows(
          context,
          'SELECT status, wall_clock_milliseconds, last_trusted_wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints',
        ),
        lastTrustedInstantOfRow,
      ),
    ) ??
    Math.max(
      readable(() =>
        firstOf(
          access.queryRows(
            context,
            'SELECT wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints',
          ),
          recordedInstantOfRow,
        ),
      ) ?? wallClockMilliseconds,
      readable(() => lastAuditedInstant(context, { access })) ?? wallClockMilliseconds,
    );
  const discontinuities = readable(
    () => readTrustedClockDiscontinuityCount(context, { access }) ?? undefined,
  );
  access.execute(
    context,
    "UPDATE stendar_lifecycle_trusted_time_checkpoints SET wall_clock_milliseconds = ?, monotonic_milliseconds = ?, monotonic_epoch = ?, status = 'clock_uncertain', last_trusted_wall_clock_milliseconds = ?, discontinuity_count = ?",
    [
      wallClockMilliseconds,
      monotonicMilliseconds,
      monotonicEpoch,
      lastTrustedWallClockMilliseconds,
      discontinuities === undefined ? Math.trunc(wallClockMilliseconds) : discontinuities + 1,
    ],
  );
  return observeTrustedTime({
    previous: {
      wallClockMilliseconds,
      monotonicMilliseconds,
      monotonicEpoch,
      status: 'clock_uncertain',
      lastTrustedWallClockMilliseconds,
    },
    wallClockMilliseconds,
    monotonicMilliseconds,
    monotonicEpoch,
  });
};

export const refreshTrustedTimeOnContext = (
  context: TransactionContext,
  input: {
    readonly clock: TrustedClockSource;
    readonly access: Pick<LifecyclePersistenceAccess, 'execute' | 'queryRows'>;
  },
) =>
  Effect.gen(function* () {
    const wallClockMilliseconds = yield* input.clock.wallClockNow();
    const monotonicEpoch = yield* input.clock.monotonicEpoch();
    const monotonicMilliseconds = yield* input.clock.monotonicNow();
    return yield* Effect.try({
      try: () => {
        const stored = attemptRead(() => {
          readTrustedClockDiscontinuityCount(context, input);
          return readTrustedClockCheckpoint(context, input);
        });
        if (stored.kind === 'unreadable') {
          const observation = recoverTrustedClock(context, {
            access: input.access,
            wallClockMilliseconds,
            monotonicMilliseconds,
            monotonicEpoch,
          });
          return { observation, wallClockMilliseconds };
        }
        const previous = stored.fact;
        const observation = observeTrustedTime({
          previous,
          wallClockMilliseconds,
          monotonicMilliseconds,
          monotonicEpoch,
        });
        writeTrustedClockCheckpoint(context, {
          access: input.access,
          checkpoint: observation.checkpoint,
          previous,
        });
        return { observation, wallClockMilliseconds };
      },
      catch: (cause) => cause,
    });
  });

export const prepareMigrationHistory = (
  context: TransactionContext,
  input: { readonly access: Pick<LifecyclePersistenceAccess, 'execute'> },
): void => {
  input.access.execute(context, migrationHistoryDefinition.createStatement);
};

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
          const historyTables = access.queryValue(
            context,
            "SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name = ?",
            [migrationHistoryDefinition.tableName],
          );
          if (!countIs(historyTables, 1)) {
            const establishedTables = access.queryValue(
              context,
              "SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            );
            if (!countIs(establishedTables, 0)) {
              throw new MigrationHistoryBlocker({ kind: 'MissingMigrationHistory' });
            }
            return [];
          }
          return access
            .queryRows(
              context,
              `SELECT ordinal, migration_id, unit_id, definition_checksum, previous_head, cumulative_head, compatibility_class, semantics FROM ${migrationHistoryDefinition.tableName} ORDER BY ordinal`,
            )
            .map((row) => migrationHistoryEntryFromRow(row));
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
    throw new RefusedValueError(`invalid lifecycle migration history ${field}`);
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
    throw new RefusedValueError(`invalid lifecycle migration history ${field}`);
  }
  return candidate;
};

const isMigrationCompatibilityClass = (value: unknown): value is MigrationCompatibilityClass =>
  [...migrationCompatibilityClasses].some((compatibilityClass) => compatibilityClass === value);

const migrationHead = (value: unknown, field: string): MigrationHead => {
  const candidate = nonemptyString(value, field);
  if (!isMigrationHead(candidate)) {
    throw new RefusedValueError(`invalid lifecycle migration history ${field}`);
  }
  return candidate;
};

const definitionChecksum = (value: unknown): MigrationDefinitionChecksum => {
  const candidate = nonemptyString(value, 'definition_checksum');
  if (!isMigrationDefinitionChecksum(candidate)) {
    throw new RefusedValueError('invalid lifecycle migration history definition_checksum');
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

export const parseMigrationHistoryRow = (row: StoredColumns): MigrationHistoryEntry => {
  if (!Number.isSafeInteger(row.ordinal) || Number(row.ordinal) < 1) {
    throw new RefusedValueError('invalid lifecycle migration history ordinal');
  }
  const compatibilityClass = row.compatibility_class;
  if (!isMigrationCompatibilityClass(compatibilityClass)) {
    throw new RefusedValueError('invalid lifecycle migration history compatibility_class');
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

const migrationHistoryEntryFromRow = (row: StoredRow) =>
  row.decode('runtime', (columns) => parseMigrationHistoryRow(columns));
