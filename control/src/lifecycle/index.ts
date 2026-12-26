import { Data, Effect } from 'effect';
import { z } from 'zod';

export {
  agentComputerStateDirectory,
  agentComputerStateLabel,
  encryptedCustodyFile,
  encryptedCustodyFilePath,
  encryptedCustodyFileVariable,
  installationLayoutEnvironmentKeys,
  installationProfileRecordPath,
  installationProfileRecordText,
  installationProfileRecordMaximumBytes,
  parseInstallationProfileRecord,
  parseSetupReleaseRecord,
  productDatabaseFile,
  recordedInstallationProfiles,
  resolveInstallationLayout,
  runtimeLockMarkerPath,
  setupReleaseRecordMaximumBytes,
  setupReleaseRecordPath,
  setupReleaseRecordText,
  SYSTEM_INSTALLATION,
  unreadableProfileRecordText,
  type InstallationBuild,
  type InstallationLayout,
  type InstallationLayoutRefusal,
  type InstallationProfile,
  type InstallationProfileRecord,
  type InstallationLayoutEnvironment,
  type RecordedInstallationProfile,
  type SetupReleaseRecord,
} from './installation-layout.js';

export const LIFECYCLE_STATUS_OPERATION = 'lifecycle.status' as const;
export const WORKFLOW_RUN_OPERATION = 'workflow.run' as const;
export const WALLET_CUSTODY_OPERATION = 'wallet.custody' as const;
export const GOVERNANCE_REVIEW_OPERATION = 'governance.review' as const;
export {
  AGENT_CREDENTIAL_FILE_MAXIMUM_BYTES,
  agentConfigDirectory,
  agentCredentialDirectory,
  agentCredentialFile,
  agentCredentialFileSecret,
  parseAgentCredentialName,
  systemAgentConfigDirectory,
  type AgentCredentialFile,
  type AgentCredentialName,
} from './agent-credential-file.js';
export {
  AGENT_REMOTE_DEFAULT_HOST,
  AGENT_REMOTE_DEFAULT_PORT,
  AGENT_REMOTE_MCP_PATH,
  AGENT_REMOTE_TOKEN_FILE_MAXIMUM_BYTES,
  AGENT_REMOTE_TOKEN_PATTERN,
  AGENT_REMOTE_TOKEN_PREFIX,
  agentRemoteTokenDigest,
  agentRemoteTokenFile,
  agentRemoteTokenName,
  checkAgentRemoteToken,
  formatAgentRemoteTokenRecord,
  newAgentRemoteToken,
  parseAgentRemoteTokenRecord,
  type AgentRemoteTokenCheck,
  type AgentRemoteTokenFile,
  type AgentRemoteTokenRecord,
} from './agent-remote-token-file.js';
export {
  parseAllowedHost,
  parseCloudflareAccessTarget,
  parseTailscaleLogin,
  type CloudflareAccessTarget,
} from './remote-endpoint-flags.js';
export {
  DISCLOSURE_DIAGNOSTICS_RETAINED_ENTRIES,
  disclosureDiagnosticsLockPath,
  disclosureDiagnosticsPath,
} from './disclosure-diagnostics.js';
import { canonicalJsonSha256 } from '../contracts/index.js';
import type { CapabilityFamilySchema } from '../contracts/operation-contract.js';
import type {
  MonotonicEpoch,
  ProductDatabaseResource,
  RuntimeInstanceId,
  StorageTransactionError,
  TrustedClockCheckpoint,
  TrustedClockStatus,
  TrustedClockResource,
  TrustedClockSource,
  TransactionContext,
} from '../resources/index.js';

declare const observedTrustedClockCheckpointBrand: unique symbol;
const observedTrustedClockCheckpoints = new WeakSet<TrustedClockCheckpoint>();

export type ObservedTrustedClockCheckpoint<Status extends TrustedClockStatus = TrustedClockStatus> =
  TrustedClockCheckpoint<Status> & {
    readonly [observedTrustedClockCheckpointBrand]: true;
  };

const observedTrustedClockCheckpoint = <Status extends TrustedClockStatus>(
  checkpoint: TrustedClockCheckpoint<Status>,
): ObservedTrustedClockCheckpoint<Status> => {
  const observed: TrustedClockCheckpoint<Status> = {
    wallClockMilliseconds: checkpoint.wallClockMilliseconds,
    monotonicMilliseconds: checkpoint.monotonicMilliseconds,
    monotonicEpoch: checkpoint.monotonicEpoch,
    status: checkpoint.status,
    lastTrustedWallClockMilliseconds: checkpoint.lastTrustedWallClockMilliseconds,
  };
  observedTrustedClockCheckpoints.add(observed);
  if (!isObservedTrustedClockCheckpoint(observed)) {
    throw new TypeError('the trusted clock checkpoint was not recorded as observed');
  }
  return observed;
};

export function isObservedTrustedClockCheckpoint<Status extends TrustedClockStatus>(
  checkpoint: TrustedClockCheckpoint<Status>,
): checkpoint is ObservedTrustedClockCheckpoint<Status> {
  return observedTrustedClockCheckpoints.has(checkpoint);
}

export type MigrationCompatibilityClass =
  | 'backward_compatible'
  | 'inverse_available'
  | 'forward_only';

declare const MigrationIdTypeId: unique symbol;
declare const MigrationUnitIdTypeId: unique symbol;
declare const MigrationHeadTypeId: unique symbol;
declare const MigrationDefinitionChecksumTypeId: unique symbol;
declare const MigrationSemanticsTypeId: unique symbol;
declare const InstallationIdTypeId: unique symbol;
declare const InstallationIdentityStagingIdTypeId: unique symbol;

export type MigrationId = string & { readonly [MigrationIdTypeId]: typeof MigrationIdTypeId };
export type MigrationUnitId = string & {
  readonly [MigrationUnitIdTypeId]: typeof MigrationUnitIdTypeId;
};
export type MigrationHead = string & {
  readonly [MigrationHeadTypeId]: typeof MigrationHeadTypeId;
};
export type MigrationDefinitionChecksum = string & {
  readonly [MigrationDefinitionChecksumTypeId]: typeof MigrationDefinitionChecksumTypeId;
};
export type MigrationSemantics = string & {
  readonly [MigrationSemanticsTypeId]: typeof MigrationSemanticsTypeId;
};

const isNonemptyText = (value: string): boolean => value.length > 0;

const isSha256Hex = (value: string): boolean => /^[0-9a-f]{64}$/u.test(value);

export const isMigrationId = (value: string): value is MigrationId => isNonemptyText(value);

export const isMigrationUnitId = (value: string): value is MigrationUnitId => isNonemptyText(value);

export const isMigrationSemantics = (value: string): value is MigrationSemantics =>
  isNonemptyText(value);

export const isMigrationHead = (value: string): value is MigrationHead => isSha256Hex(value);

export const isMigrationDefinitionChecksum = (
  value: string,
): value is MigrationDefinitionChecksum => isSha256Hex(value);

const migrationText = <A extends MigrationId | MigrationUnitId | MigrationSemantics>(
  value: string,
  isText: (value: string) => value is A,
  name: string,
): A => {
  if (!isText(value)) {
    throw new TypeError(`migration ${name} must be nonempty`);
  }
  return value;
};

const migrationDigest = <A extends MigrationHead | MigrationDefinitionChecksum>(
  value: string,
  isDigest: (value: string) => value is A,
  name: string,
): A => {
  if (!isDigest(value)) {
    throw new TypeError(`migration ${name} must be a SHA-256 hex digest`);
  }
  return value;
};
export type InstallationId = string & {
  readonly [InstallationIdTypeId]: typeof InstallationIdTypeId;
};
export type InstallationIdentityStagingId = string & {
  readonly [InstallationIdentityStagingIdTypeId]: typeof InstallationIdentityStagingIdTypeId;
};

const isPrintableIdentityValue = (value: string): boolean =>
  value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value);

const validatedIdentityValue = <A extends string>(
  value: string,
  isValue: (value: string) => value is A,
  name: string,
): A => {
  if (!isValue(value)) {
    throw new TypeError(`${name} must be a nonempty printable value of at most 128 characters`);
  }
  return value;
};

const isInstallationId = (value: string): value is InstallationId =>
  isPrintableIdentityValue(value);

const isInstallationIdentityStagingId = (value: string): value is InstallationIdentityStagingId =>
  isPrintableIdentityValue(value);

export const installationId = (value: string): InstallationId =>
  validatedIdentityValue(value, isInstallationId, 'installation ID');

export const installationIdentityStagingId = (value: string): InstallationIdentityStagingId =>
  validatedIdentityValue(
    value,
    isInstallationIdentityStagingId,
    'installation identity staging ID',
  );

export interface InstallationIdentityGeneration {
  readonly installationId: InstallationId;
  readonly stagingId: InstallationIdentityStagingId;
  readonly generation: number;
  readonly certificatePem: string;
  readonly publicKeyFingerprint: string;
  readonly notBefore: string;
  readonly notAfter: string;
  readonly state: 'staged' | 'published';
}

export type InstallationIdentityStagingRecord = Pick<
  InstallationIdentityGeneration,
  'installationId' | 'stagingId'
>;

export interface TransactionalMigrationDefinition {
  readonly kind: 'transactional';
  readonly id: string;
  readonly compatibilityClass: MigrationCompatibilityClass;
  readonly semantics: string;
  readonly definition: unknown;
  readonly apply: (context: TransactionContext) => Effect.Effect<void, StorageTransactionError>;
}

export interface MigrationPhaseDefinition {
  readonly id: string;
  readonly definition: unknown;
  readonly apply: (context: TransactionContext) => Effect.Effect<void, StorageTransactionError>;
}

export interface PhasedMigrationDefinition {
  readonly kind: 'phased';
  readonly id: string;
  readonly compatibilityClass: MigrationCompatibilityClass;
  readonly semantics: string;
  readonly definition: unknown;
  readonly phases: readonly MigrationPhaseDefinition[];
}

export type MigrationDefinition = TransactionalMigrationDefinition | PhasedMigrationDefinition;

export interface MigrationHistoryEntry {
  readonly ordinal: number;
  readonly migrationId: MigrationId;
  readonly unitId: MigrationUnitId;
  readonly definitionChecksum: MigrationDefinitionChecksum;
  readonly previousHead: MigrationHead | null;
  readonly cumulativeHead: MigrationHead;
  readonly compatibilityClass: MigrationCompatibilityClass;
  readonly semantics: MigrationSemantics;
}

export interface LifecyclePersistence {
  readonly readMigrationHistory: () => Effect.Effect<
    readonly MigrationHistoryEntry[],
    StorageTransactionError | MigrationHistoryBlocker
  >;
  readonly prepareMigrationHistory: (
    context: TransactionContext,
  ) => Effect.Effect<void, StorageTransactionError>;
  readonly appendMigrationHistory: (
    context: TransactionContext,
    entry: MigrationHistoryEntry,
  ) => Effect.Effect<void, StorageTransactionError>;
}

export interface MigrationHistoryAuthorizationRule {
  readonly sourceHead: MigrationHead | null;
  readonly targetHeads: readonly MigrationHead[];
  readonly compatibilityClasses: readonly MigrationCompatibilityClass[];
  readonly semantics: readonly MigrationSemantics[];
}

export interface MigrationHistoryAuthorization {
  readonly rules: readonly MigrationHistoryAuthorizationRule[];
}

interface DefinedMigrationUnit extends MigrationHistoryEntry {
  readonly apply: (context: TransactionContext) => Effect.Effect<void, StorageTransactionError>;
}

export interface DefinedMigrationSequence {
  readonly units: readonly DefinedMigrationUnit[];
  readonly heads: readonly MigrationHead[];
  readonly head: MigrationHead;
}

export type MigrationHistoryBlockerKind =
  | 'MigrationChecksumChanged'
  | 'UnknownMigration'
  | 'MissingMigrationHistory'
  | 'MigrationHistoryFork'
  | 'UnsupportedMigrationHead'
  | 'UnknownMigrationSemantics'
  | 'UnsupportedMigrationCompatibility';

export class MigrationHistoryBlocker extends Data.TaggedError('MigrationHistoryBlocker')<{
  readonly kind: MigrationHistoryBlockerKind;
  readonly unitId?: string;
  readonly head?: string;
}> {}

export class OccupancyHeld extends Data.TaggedError('OccupancyHeld')<{
  readonly stateDirectory: string;
}> {}

export class OccupancyUnavailable extends Data.TaggedError('OccupancyUnavailable')<{
  readonly stateDirectory: string;
  readonly cause: unknown;
}> {}

export class LegacyStateLayout extends Data.TaggedError('LegacyStateLayout')<{
  readonly stateDirectory: string;
  readonly freshStateProcedure: string;
}> {}

export const LINEAGE_POSTURES = ['ordinary', 'verification_fixture'] as const;

export type LineagePosture = (typeof LINEAGE_POSTURES)[number];

export class LineagePostureMismatch extends Data.TaggedError('LineagePostureMismatch')<{
  readonly stateDirectory: string;
  readonly requested: LineagePosture;
  readonly recorded: LineagePosture;
}> {}

export class LineagePostureUnprepared extends Data.TaggedError('LineagePostureUnprepared')<{
  readonly factId: 'lifecycle.lineage-posture';
}> {}

export const FRESH_ISOLATED_STATE_PROCEDURE =
  'start Stendar with a fresh isolated state directory and leave the existing directory unchanged';

export type LifecycleCapabilityActivation =
  | {
      readonly family: z.infer<typeof CapabilityFamilySchema>;
      readonly status: 'active';
      readonly restoringUnit: null;
    }
  | {
      readonly family: z.infer<typeof CapabilityFamilySchema>;
      readonly status: 'unavailable';
      readonly restoringUnit: string;
    };
export type LifecycleCapabilityFamily = LifecycleCapabilityActivation['family'];

export const LIFECYCLE_CAPABILITY_ACTIVATION = [
  { family: 'identity', status: 'active', restoringUnit: null },
  { family: 'authority', status: 'active', restoringUnit: null },
  { family: 'governance-acknowledgment', status: 'active', restoringUnit: null },
  { family: 'audit', status: 'active', restoringUnit: null },
  { family: 'lifecycle', status: 'active', restoringUnit: null },
  { family: 'discovery', status: 'active', restoringUnit: null },
  { family: 'actions', status: 'unavailable', restoringUnit: 'M3' },
  { family: 'workflows', status: 'unavailable', restoringUnit: 'M6' },
  { family: 'policy', status: 'unavailable', restoringUnit: 'M3' },
  { family: 'standing-authorizations', status: 'unavailable', restoringUnit: 'M3' },
  { family: 'books', status: 'unavailable', restoringUnit: 'M3' },
  { family: 'connector-sync', status: 'unavailable', restoringUnit: 'M4' },
  { family: 'provider-credentials', status: 'unavailable', restoringUnit: 'M4' },
  { family: 'agent-interfaces', status: 'active', restoringUnit: null },
  { family: 'access-review', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'holds', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'evidence-export-requests', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'wallets', status: 'unavailable', restoringUnit: 'M7' },
] as const satisfies readonly LifecycleCapabilityActivation[];

const EXCHANGE_LIFECYCLE_RESTORED_FAMILIES: ReadonlySet<LifecycleCapabilityFamily> = new Set([
  'actions',
  'policy',
  'standing-authorizations',
  'books',
]);

export const exchangeLifecycleCapabilityActivation = (input: {
  readonly executionBindingCount: number;
}): readonly LifecycleCapabilityActivation[] => {
  if (!Number.isSafeInteger(input.executionBindingCount) || input.executionBindingCount < 0) {
    throw new TypeError('execution binding count must be a nonnegative integer');
  }
  const exchangeExecution: LifecycleCapabilityActivation =
    input.executionBindingCount > 0
      ? { family: 'exchange-execution', status: 'active', restoringUnit: null }
      : { family: 'exchange-execution', status: 'unavailable', restoringUnit: 'M5' };
  return LIFECYCLE_CAPABILITY_ACTIVATION.flatMap((activation): LifecycleCapabilityActivation[] => {
    const current: LifecycleCapabilityActivation = EXCHANGE_LIFECYCLE_RESTORED_FAMILIES.has(
      activation.family,
    )
      ? { family: activation.family, status: 'active', restoringUnit: null }
      : activation;
    return activation.family === 'books' ? [current, exchangeExecution] : [current];
  });
};

export type EnrollmentState =
  | 'uninitialized'
  | 'enrollment_pending'
  | 'initialized'
  | 'recovery_required';

export interface AdmissionEpoch {
  readonly epoch: number;
  readonly instanceId: RuntimeInstanceId;
  readonly recordedAt: string;
}

export const TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS = 60_000;
export const TRUSTED_TIME_PROGRESS_TOLERANCE_MILLISECONDS = 1_000;

export type TrustedTimeStatus = TrustedClockStatus;
export const TRUSTED_TIME_UNCERTAINTIES = ['stabilizing', 'behind-last-trusted'] as const;

export type TrustedTimeUncertainty = (typeof TRUSTED_TIME_UNCERTAINTIES)[number];

export interface ClockUncertaintyReport {
  readonly state: TrustedTimeUncertainty;
  readonly retryAfterMilliseconds: number;
}

export const ClockUncertaintyReportSchema = z
  .object({
    state: z.enum(TRUSTED_TIME_UNCERTAINTIES),
    retryAfterMilliseconds: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<ClockUncertaintyReport>;

type TrustedTimeStates<
  Trusted extends TrustedClockCheckpoint<'trusted'>,
  Uncertain extends TrustedClockCheckpoint<'clock_uncertain'>,
> = {
  readonly wallClockMilliseconds: number;
} & (
  | {
      readonly status: 'trusted';
      readonly checkpoint: Trusted;
      readonly hostResumed: false;
      readonly timeDrivenAuthorityTransitionsAllowed: true;
      readonly sessionsAndChallengesValid: true;
      readonly uncertainty: null;
      readonly retryAfterMilliseconds: 0;
    }
  | {
      readonly status: 'trusted';
      readonly checkpoint: Trusted;
      readonly hostResumed: true;
      readonly timeDrivenAuthorityTransitionsAllowed: true;
      readonly sessionsAndChallengesValid: false;
      readonly uncertainty: null;
      readonly retryAfterMilliseconds: 0;
    }
  | {
      readonly status: 'clock_uncertain';
      readonly checkpoint: Uncertain;
      readonly hostResumed: false;
      readonly timeDrivenAuthorityTransitionsAllowed: false;
      readonly sessionsAndChallengesValid: false;
      readonly uncertainty: TrustedTimeUncertainty;
      readonly retryAfterMilliseconds: number;
    }
);

export type TrustedTimeObservation = TrustedTimeStates<
  TrustedClockCheckpoint<'trusted'>,
  TrustedClockCheckpoint<'clock_uncertain'>
>;

export type ObservedTrustedTime = TrustedTimeStates<
  ObservedTrustedClockCheckpoint<'trusted'>,
  ObservedTrustedClockCheckpoint<'clock_uncertain'>
>;

export type UncertainTrustedTime = Extract<
  TrustedTimeObservation,
  { readonly status: 'clock_uncertain' }
>;

type ObservedUncertainTrustedTime = Extract<
  ObservedTrustedTime,
  { readonly status: 'clock_uncertain' }
>;

export const recordedInstant = (observation: TrustedTimeObservation): string =>
  new Date(observation.wallClockMilliseconds).toISOString();

export const decisionMilliseconds = (observation: TrustedTimeObservation): number =>
  observation.checkpoint.wallClockMilliseconds;

export const trustedWallClockMilliseconds = (observation: TrustedTimeObservation): number | null =>
  observation.status === 'trusted' ? observation.checkpoint.wallClockMilliseconds : null;

const validClockReading = (value: number): boolean => Number.isFinite(value) && value >= 0;

const safeRetryAfterMilliseconds = (milliseconds: number): number => {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return 0;
  const rounded = Math.ceil(milliseconds);
  return Number.isSafeInteger(rounded) ? rounded : Number.MAX_SAFE_INTEGER;
};

const laterTrustedWall = (recorded: number, wall: number): number =>
  recorded > wall ? recorded : wall;

const uncertaintyFor = (wall: number, highWater: number): TrustedTimeUncertainty =>
  wall < highWater ? 'behind-last-trusted' : 'stabilizing';

const currentCheckpoint = <Status extends TrustedTimeStatus>(input: {
  readonly wallClockMilliseconds: number;
  readonly monotonicMilliseconds: number;
  readonly monotonicEpoch: MonotonicEpoch;
  readonly status: Status;
  readonly lastTrustedWallClockMilliseconds: number;
}): TrustedClockCheckpoint<Status> => ({
  wallClockMilliseconds: input.wallClockMilliseconds,
  monotonicMilliseconds: input.monotonicMilliseconds,
  monotonicEpoch: input.monotonicEpoch,
  status: input.status,
  lastTrustedWallClockMilliseconds: input.lastTrustedWallClockMilliseconds,
});

const uncertainObservation = (input: {
  readonly checkpoint: TrustedClockCheckpoint;
  readonly wallClockMilliseconds: number;
  readonly highWater: number;
  readonly monotonicProgress: number;
}): ObservedUncertainTrustedTime => ({
  wallClockMilliseconds: input.wallClockMilliseconds,
  status: 'clock_uncertain',
  checkpoint: observedTrustedClockCheckpoint(
    currentCheckpoint({
      wallClockMilliseconds: input.checkpoint.wallClockMilliseconds,
      monotonicMilliseconds: input.checkpoint.monotonicMilliseconds,
      monotonicEpoch: input.checkpoint.monotonicEpoch,
      status: 'clock_uncertain',
      lastTrustedWallClockMilliseconds: input.highWater,
    }),
  ),
  hostResumed: false,
  timeDrivenAuthorityTransitionsAllowed: false,
  sessionsAndChallengesValid: false,
  uncertainty: uncertaintyFor(input.wallClockMilliseconds, input.highWater),
  retryAfterMilliseconds: safeRetryAfterMilliseconds(
    Math.max(
      TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS - input.monotonicProgress,
      input.highWater - input.wallClockMilliseconds,
      0,
    ),
  ),
});

const trustedObservation = (input: {
  readonly wallClockMilliseconds: number;
  readonly monotonicMilliseconds: number;
  readonly monotonicEpoch: MonotonicEpoch;
  readonly highWater: number;
  readonly hostResumed: boolean;
}): ObservedTrustedTime => {
  const checkpoint = observedTrustedClockCheckpoint(
    currentCheckpoint({
      wallClockMilliseconds: input.wallClockMilliseconds,
      monotonicMilliseconds: input.monotonicMilliseconds,
      monotonicEpoch: input.monotonicEpoch,
      status: 'trusted',
      lastTrustedWallClockMilliseconds: input.highWater,
    }),
  );
  return input.hostResumed
    ? {
        wallClockMilliseconds: input.wallClockMilliseconds,
        status: 'trusted',
        checkpoint,
        hostResumed: true,
        timeDrivenAuthorityTransitionsAllowed: true,
        sessionsAndChallengesValid: false,
        uncertainty: null,
        retryAfterMilliseconds: 0,
      }
    : {
        wallClockMilliseconds: input.wallClockMilliseconds,
        status: 'trusted',
        checkpoint,
        hostResumed: false,
        timeDrivenAuthorityTransitionsAllowed: true,
        sessionsAndChallengesValid: true,
        uncertainty: null,
        retryAfterMilliseconds: 0,
      };
};

export const trustedTimeAfterFailedCheckpointRead = (reading: {
  readonly monotonicEpoch: MonotonicEpoch;
  readonly wallClockMilliseconds: number;
}): UncertainTrustedTime => ({
  wallClockMilliseconds: reading.wallClockMilliseconds,
  status: 'clock_uncertain',
  checkpoint: currentCheckpoint({
    wallClockMilliseconds: 0,
    monotonicMilliseconds: 0,
    monotonicEpoch: reading.monotonicEpoch,
    status: 'clock_uncertain',
    lastTrustedWallClockMilliseconds: 0,
  }),
  hostResumed: false,
  timeDrivenAuthorityTransitionsAllowed: false,
  sessionsAndChallengesValid: false,
  uncertainty: 'stabilizing',
  retryAfterMilliseconds: TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS,
});

export const readTimeAfterFailedCheckpointRead = (
  clock: TrustedClockSource,
): Effect.Effect<UncertainTrustedTime> =>
  Effect.map(
    Effect.all({
      monotonicEpoch: clock.monotonicEpoch(),
      wallClockMilliseconds: clock.wallClockNow(),
    }),
    trustedTimeAfterFailedCheckpointRead,
  );

export const observeTrustedTime = (input: {
  readonly previous: TrustedClockCheckpoint | null;
  readonly wallClockMilliseconds: number;
  readonly monotonicMilliseconds: number;
  readonly monotonicEpoch: MonotonicEpoch;
}): ObservedTrustedTime => {
  if (
    !validClockReading(input.wallClockMilliseconds) ||
    !validClockReading(input.monotonicMilliseconds)
  ) {
    throw new TypeError('trusted clock readings must be finite nonnegative numbers');
  }
  if (input.previous === null) {
    return trustedObservation({
      wallClockMilliseconds: input.wallClockMilliseconds,
      monotonicMilliseconds: input.monotonicMilliseconds,
      monotonicEpoch: input.monotonicEpoch,
      highWater: input.wallClockMilliseconds,
      hostResumed: false,
    });
  }
  if (
    !validClockReading(input.previous.wallClockMilliseconds) ||
    !validClockReading(input.previous.monotonicMilliseconds) ||
    !validClockReading(input.previous.lastTrustedWallClockMilliseconds) ||
    input.previous.monotonicEpoch.length === 0
  ) {
    throw new TypeError('trusted clock checkpoint must contain finite nonnegative numbers');
  }
  const highWater = input.previous.lastTrustedWallClockMilliseconds;
  if (input.previous.monotonicEpoch !== input.monotonicEpoch) {
    return uncertainObservation({
      checkpoint: currentCheckpoint({
        wallClockMilliseconds: input.wallClockMilliseconds,
        monotonicMilliseconds: input.monotonicMilliseconds,
        monotonicEpoch: input.monotonicEpoch,
        status: 'clock_uncertain',
        lastTrustedWallClockMilliseconds: highWater,
      }),
      wallClockMilliseconds: input.wallClockMilliseconds,
      highWater,
      monotonicProgress: 0,
    });
  }
  const wallProgress = input.wallClockMilliseconds - input.previous.wallClockMilliseconds;
  const monotonicProgress = input.monotonicMilliseconds - input.previous.monotonicMilliseconds;
  if (input.previous.status === 'clock_uncertain') {
    const consistent =
      monotonicProgress >= 0 &&
      Math.abs(wallProgress - monotonicProgress) <= TRUSTED_TIME_PROGRESS_TOLERANCE_MILLISECONDS;
    if (!consistent) {
      return uncertainObservation({
        checkpoint: currentCheckpoint({
          wallClockMilliseconds: input.wallClockMilliseconds,
          monotonicMilliseconds: input.monotonicMilliseconds,
          monotonicEpoch: input.monotonicEpoch,
          status: 'clock_uncertain',
          lastTrustedWallClockMilliseconds: highWater,
        }),
        wallClockMilliseconds: input.wallClockMilliseconds,
        highWater,
        monotonicProgress: 0,
      });
    }
    if (
      monotonicProgress >= TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS &&
      input.wallClockMilliseconds >= highWater
    ) {
      return trustedObservation({
        wallClockMilliseconds: input.wallClockMilliseconds,
        monotonicMilliseconds: input.monotonicMilliseconds,
        monotonicEpoch: input.monotonicEpoch,
        highWater: laterTrustedWall(highWater, input.wallClockMilliseconds),
        hostResumed: monotonicProgress > TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS,
      });
    }
    return uncertainObservation({
      checkpoint: input.previous,
      wallClockMilliseconds: input.wallClockMilliseconds,
      highWater,
      monotonicProgress,
    });
  }
  const hostResumed = monotonicProgress > TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS;
  const uncertain =
    wallProgress < 0 ||
    monotonicProgress < 0 ||
    Math.abs(wallProgress - monotonicProgress) > TRUSTED_TIME_PROGRESS_TOLERANCE_MILLISECONDS;
  if (uncertain) {
    return uncertainObservation({
      checkpoint: currentCheckpoint({
        wallClockMilliseconds: input.wallClockMilliseconds,
        monotonicMilliseconds: input.monotonicMilliseconds,
        monotonicEpoch: input.monotonicEpoch,
        status: 'clock_uncertain',
        lastTrustedWallClockMilliseconds: highWater,
      }),
      wallClockMilliseconds: input.wallClockMilliseconds,
      highWater,
      monotonicProgress: 0,
    });
  }
  return trustedObservation({
    wallClockMilliseconds: input.wallClockMilliseconds,
    monotonicMilliseconds: input.monotonicMilliseconds,
    monotonicEpoch: input.monotonicEpoch,
    highWater: laterTrustedWall(highWater, input.wallClockMilliseconds),
    hostResumed,
  });
};

export const clockUncertaintyReport = (
  observation: TrustedTimeObservation,
): ClockUncertaintyReport => {
  if (observation.uncertainty === null) {
    throw new TypeError('trusted time observation has no uncertainty');
  }
  return {
    state: observation.uncertainty,
    retryAfterMilliseconds: observation.retryAfterMilliseconds,
  };
};

export type StoredClockStatus = TrustedClockStatus | 'absent' | 'unreadable';

export interface TrustedTimeReading {
  readonly observation: TrustedTimeObservation;
  readonly storedStatus: StoredClockStatus;
}

export const readTrustedTimeWithStoredStatus = (
  clock: TrustedClockResource,
): Effect.Effect<TrustedTimeReading> => {
  const unreadable = (observation: UncertainTrustedTime): TrustedTimeReading => ({
    observation,
    storedStatus: 'unreadable',
  });
  const observe = (readCheckpoint: TrustedClockResource['readCheckpoint']) =>
    Effect.gen(function* () {
      const previous = yield* Effect.result(readCheckpoint());
      const wallClockMilliseconds = yield* clock.wallClockNow();
      const monotonicMilliseconds = yield* clock.monotonicNow();
      const monotonicEpoch = yield* clock.monotonicEpoch();
      if (previous._tag === 'Failure') {
        return unreadable(
          trustedTimeAfterFailedCheckpointRead({ monotonicEpoch, wallClockMilliseconds }),
        );
      }
      return {
        observation: observeTrustedTime({
          previous: previous.success,
          wallClockMilliseconds,
          monotonicMilliseconds,
          monotonicEpoch,
        }),
        storedStatus: previous.success?.status ?? ('absent' as const),
      };
    });
  return Effect.suspend(() => clock.withCheckpoint(observe)).pipe(
    Effect.catchTag('ResourceUnavailable', () =>
      Effect.map(readTimeAfterFailedCheckpointRead(clock), unreadable),
    ),
  );
};

export const readTrustedTime = (
  clock: TrustedClockResource,
): Effect.Effect<TrustedTimeObservation> =>
  Effect.map(readTrustedTimeWithStoredStatus(clock), ({ observation }) => observation);

export type MigrationApplicationResult =
  | {
      readonly kind: 'current';
      readonly head: MigrationHead;
    }
  | {
      readonly kind: 'applied';
      readonly appliedUnitIds: readonly MigrationUnitId[];
      readonly head: MigrationHead;
    };

const definedUnit = (
  definition: MigrationDefinition,
  phase: MigrationPhaseDefinition | undefined,
  ordinal: number,
  previousHead: MigrationHead | null,
): DefinedMigrationUnit => {
  const migrationId = migrationText(definition.id, isMigrationId, 'ID');
  const semantics = migrationText(definition.semantics, isMigrationSemantics, 'semantics');
  const unitId = migrationText(
    phase === undefined ? definition.id : `${definition.id}/${phase.id}`,
    isMigrationUnitId,
    'unit ID',
  );
  const checksumInput =
    phase === undefined
      ? {
          id: definition.id,
          kind: definition.kind,
          compatibilityClass: definition.compatibilityClass,
          semantics: definition.semantics,
          definition: definition.definition,
        }
      : {
          id: definition.id,
          kind: definition.kind,
          compatibilityClass: definition.compatibilityClass,
          semantics: definition.semantics,
          definition: definition.definition,
          phase: {
            id: phase.id,
            definition: phase.definition,
          },
        };
  let definitionChecksum: string;
  try {
    definitionChecksum = canonicalJsonSha256(checksumInput);
  } catch (cause) {
    throw new TypeError(`migration definition must be canonically serializable: ${unitId}`, {
      cause,
    });
  }
  const definitionHash = migrationDigest(
    definitionChecksum,
    isMigrationDefinitionChecksum,
    'definition checksum',
  );
  const cumulativeHead = migrationDigest(
    canonicalJsonSha256({
      previousHead,
      unitId,
      definitionChecksum: definitionHash,
    }),
    isMigrationHead,
    'head',
  );
  return {
    ordinal,
    migrationId,
    unitId,
    definitionChecksum: definitionHash,
    previousHead,
    cumulativeHead,
    compatibilityClass: definition.compatibilityClass,
    semantics,
    apply:
      phase === undefined && definition.kind === 'transactional' ? definition.apply : phase!.apply,
  };
};

export const defineMigrationSequence = (
  definitions: readonly MigrationDefinition[],
): DefinedMigrationSequence => {
  const units: DefinedMigrationUnit[] = [];
  const migrationIds = new Set<string>();
  const unitIds = new Set<string>();
  let previousHead: MigrationHead | null = null;
  for (const definition of definitions) {
    if (
      !definition.id ||
      definition.id.includes('/') ||
      migrationIds.has(definition.id) ||
      !definition.semantics
    ) {
      throw new TypeError(
        `migration ID must be nonempty, unique, contain no slash, and have nonempty semantics: ${definition.id}`,
      );
    }
    migrationIds.add(definition.id);
    const phases = definition.kind === 'transactional' ? [undefined] : definition.phases;
    if (phases.length === 0) {
      throw new TypeError(`phased migration must contain at least one phase: ${definition.id}`);
    }
    for (const phase of phases) {
      if (phase !== undefined && (!phase.id || phase.id.includes('/'))) {
        throw new TypeError(
          `migration phase ID must be nonempty and contain no slash: ${phase.id}`,
        );
      }
      const unit = definedUnit(definition, phase, units.length + 1, previousHead);
      if (unit.unitId.length === 0 || unitIds.has(unit.unitId)) {
        throw new TypeError(`migration unit ID must be nonempty and unique: ${unit.unitId}`);
      }
      unitIds.add(unit.unitId);
      units.push(unit);
      previousHead = unit.cumulativeHead;
    }
  }
  if (units.length === 0) {
    throw new TypeError('migration sequence must contain at least one migration');
  }
  return {
    units,
    heads: units.map((unit) => unit.cumulativeHead),
    head: units[units.length - 1]!.cumulativeHead,
  };
};

const blocker = (
  kind: MigrationHistoryBlockerKind,
  entry?: MigrationHistoryEntry,
): MigrationHistoryBlocker =>
  new MigrationHistoryBlocker({
    kind,
    ...(entry === undefined ? {} : { unitId: entry.unitId, head: entry.cumulativeHead }),
  });

const validateHistory = (
  history: readonly MigrationHistoryEntry[],
  sequence: DefinedMigrationSequence,
): Effect.Effect<void, MigrationHistoryBlocker> =>
  Effect.suspend(() => {
    for (let index = 0; index < history.length; index += 1) {
      const actual = history[index]!;
      const expected = sequence.units[index];
      if (actual.ordinal !== index + 1) {
        return Effect.fail(blocker('MissingMigrationHistory', actual));
      }
      if (expected === undefined || actual.unitId !== expected.unitId) {
        return Effect.fail(blocker('UnknownMigration', actual));
      }
      if (actual.migrationId !== expected.migrationId) {
        return Effect.fail(blocker('UnknownMigration', actual));
      }
      if (actual.definitionChecksum !== expected.definitionChecksum) {
        return Effect.fail(blocker('MigrationChecksumChanged', actual));
      }
      if (
        actual.previousHead !== expected.previousHead ||
        actual.cumulativeHead !== expected.cumulativeHead
      ) {
        return Effect.fail(blocker('MigrationHistoryFork', actual));
      }
      if (actual.compatibilityClass !== expected.compatibilityClass) {
        return Effect.fail(blocker('UnsupportedMigrationCompatibility', actual));
      }
      if (actual.semantics !== expected.semantics) {
        return Effect.fail(blocker('UnknownMigrationSemantics', actual));
      }
    }
    return Effect.void;
  });

const authorizeNextMigration = (
  history: readonly MigrationHistoryEntry[],
  pending: DefinedMigrationUnit,
  authorization: MigrationHistoryAuthorization,
): Effect.Effect<void, MigrationHistoryBlocker> =>
  Effect.suspend(() => {
    const current = history[history.length - 1];
    const rule = authorization.rules.find(
      (candidate) => candidate.sourceHead === (current?.cumulativeHead ?? null),
    );
    if (rule === undefined || !rule.targetHeads.includes(pending.cumulativeHead)) {
      return Effect.fail(blocker('UnsupportedMigrationHead', pending));
    }
    if (!rule.compatibilityClasses.includes(pending.compatibilityClass)) {
      return Effect.fail(blocker('UnsupportedMigrationCompatibility', pending));
    }
    if (!rule.semantics.includes(pending.semantics)) {
      return Effect.fail(blocker('UnknownMigrationSemantics', pending));
    }
    return Effect.void;
  });

const authorizeCurrentHead = (
  history: readonly MigrationHistoryEntry[],
  authorization: MigrationHistoryAuthorization,
): Effect.Effect<void, MigrationHistoryBlocker> =>
  Effect.suspend(() => {
    const current = history[history.length - 1];
    if (
      authorization.rules.some(
        (candidate) => candidate.sourceHead === (current?.cumulativeHead ?? null),
      )
    ) {
      return Effect.void;
    }
    return Effect.fail(
      new MigrationHistoryBlocker({
        kind: 'UnsupportedMigrationHead',
        ...(current === undefined ? {} : { head: current.cumulativeHead }),
      }),
    );
  });

export const applyMigrationSequence = ({
  resource,
  persistence,
  sequence,
  authorization,
}: {
  readonly resource: Pick<ProductDatabaseResource, 'write'>;
  readonly persistence: LifecyclePersistence;
  readonly sequence: DefinedMigrationSequence;
  readonly authorization: MigrationHistoryAuthorization;
}): Effect.Effect<MigrationApplicationResult, MigrationHistoryBlocker | StorageTransactionError> =>
  Effect.flatMap(persistence.readMigrationHistory(), (history) =>
    Effect.flatMap(validateHistory(history, sequence), () => {
      const pending = sequence.units.slice(history.length);
      return Effect.flatMap(authorizeCurrentHead(history, authorization), () => {
        if (pending.length === 0) {
          return Effect.succeed<MigrationApplicationResult>({
            kind: 'current',
            head: sequence.head,
          });
        }
        return Effect.map(
          Effect.forEach(
            pending,
            (unit, index) =>
              Effect.flatMap(persistence.readMigrationHistory(), (currentHistory) =>
                Effect.flatMap(validateHistory(currentHistory, sequence), () => {
                  if (currentHistory.length !== history.length + index) {
                    return Effect.fail(blocker('MigrationHistoryFork', currentHistory.at(-1)));
                  }
                  return Effect.flatMap(
                    authorizeNextMigration(currentHistory, unit, authorization),
                    () =>
                      resource.write((context) =>
                        Effect.flatMap(persistence.prepareMigrationHistory(context), () =>
                          Effect.flatMap(unit.apply(context), () =>
                            persistence.appendMigrationHistory(context, unit),
                          ),
                        ),
                      ),
                  );
                }),
              ),
            { concurrency: 1 },
          ),
          () =>
            ({
              kind: 'applied',
              appliedUnitIds: pending.map((unit) => unit.unitId),
              head: sequence.head,
            }) satisfies MigrationApplicationResult,
        );
      });
    }),
  );
