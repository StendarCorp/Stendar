import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import type { Socket } from 'node:net';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { Cause, Data, Deferred, Effect, Fiber, Logger, References } from 'effect';
import type { Scope } from 'effect/Scope';
import { z } from 'zod';
import {
  ConnectionIdSchema,
  EnrollmentRequestIdSchema,
  SecretEffectIdSchema,
} from '@stendar/connections';
import {
  isConnectionsRecordType,
  makeConnectionBindingSource,
  type ConnectionsOperationComposition,
} from '@stendar/connections/assembly';
import {
  ConsoleLogger,
  type Logger as RuntimeLogger,
  type PathPlaceholder,
} from '@stendar/core/logger';
import { descriptorDiagnosticWriter, writeDiagnosticLine } from '@stendar/core/logger-node';
import {
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type DisclosureDiagnostic,
  type OperationReference,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  OperationContractBoundarySchema,
  operationOrigin,
  recoversByIdempotencyKey,
} from '@stendar/control/contracts';
import {
  DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION,
  describeScopedOperation,
  disclosureDiagnosticLogger,
  listScopedOperations,
  makeOperationRegistry,
  principalCanSeeOperation,
  reportedDisclosureDiagnostic,
  type OperationDispatcher,
  type OperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import type { PublishedOperationContract } from '@stendar/control/contracts/assembly';
import {
  RecoveryResultSchema,
  WaitResultSchema,
  type RecoveryRequest,
} from '@stendar/client-protocol';
import {
  exchangeDecisionMaterial,
  exchangeExecutionPort,
  makeExchangeLiveControlFacts,
} from '@stendar/feature-exchange/assembly';
import {
  appendAuditRecord,
  createFilesystemAuditExportDirectory,
  makeAuditExportOperation,
  makeAuditPersistence,
  makeAuditReadOperation,
  makeAuditService,
  makeAuditVerifyOperation,
} from '@stendar/control/audit/assembly';
import { AUDIT_PERSISTENCE_DEFINITIONS } from '@stendar/control/audit/assembly';
import { AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import {
  createAuthorityOwner,
  readApprovalsAdministrator,
} from '@stendar/control/authority/assembly';
import { AUTHORITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_PENDING_INDEX_PERSISTENCE_DEFINITION,
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
import { EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/emergency/assembly';
import { PROPOSAL_REAL_INSTANT_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/proposals/assembly';
import {
  MESSAGING_CHANNEL_RECORD_TYPE,
  MessagingChannelIdSchema,
  MessagingSecretEffectIdSchema,
} from '@stendar/control/authority/messaging';
import {
  MESSAGING_PERSISTENCE_DEFINITIONS,
  PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
  RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/messaging/assembly';
import {
  makeMessagingOperationComposition,
  makeRelayOperationRegistry,
  messagingStatusScopeSources,
  type StatusReaders,
} from '@stendar/control/authority/messaging/operations';
import { makeMessagingChannelPrograms } from '@stendar/control/coordination/messaging-channel';
import { makePairedPhonePrograms } from '@stendar/control/coordination/paired-phone';
import { makeMessagingDeliveryPrograms } from '@stendar/control/coordination/messaging-delivery';
import {
  makeAuthorityOperationComposition,
  type AuthorityOperationComposition,
} from '@stendar/control/authority/operations';
import { ActionIdSchema, CancellationRequestIdSchema } from '@stendar/control/actions';
import type { ActionsOperationComposition } from '@stendar/control/actions/operations';
import { GOVERNANCE_PERSISTENCE_DEFINITIONS } from '@stendar/control/governance/assembly';
import { humanId } from '@stendar/control/identity';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import {
  OWNER_PERSISTENCE_DEFINITIONS,
  decideAsOwner,
  ownerSelectionCandidacy,
  readOwnership,
  type Ownership,
} from '@stendar/control/identity/owner/assembly';
import {
  makeOwnerSelectionProofs,
  type OwnerSelectionProofFiles,
} from './owner-selection-proof.js';
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import { CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/credential-associations';
import type { OwnerViewOperation } from '@stendar/control/identity/owner/credential-association-programs';
import { createOwnerAssociationOperations } from '@stendar/control/identity/owner/operations';
import { makeOwnerCredentialAssociations } from '@stendar/control/coordination/owner-credential-associations';
import { makeUpgradeOwnerRecording } from '@stendar/control/coordination/owner-upgrade-record';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  NON_HUMAN_PRINCIPAL_NAME_INDEX_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  credentialId,
  principalId,
} from '@stendar/control/identity/credentials/assembly';
import { ENROLLMENT_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/enrollment/assembly';
import { RECOVERY_CODE_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/recovery/assembly';
import { AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION } from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  exchangeLifecycleCapabilityActivation,
  LegacyStateLayout,
  LineagePostureMismatch,
  MigrationHistoryBlocker,
  LIFECYCLE_STATUS_OPERATION,
  OccupancyHeld,
  type OccupancyLost,
  readTrustedTime,
  runtimeLockMarkerPath,
  SYSTEM_INSTALLATION,
  trustedTimeAfterFailedCheckpointRead,
  type EnrollmentState,
  productDatabaseFile,
  type InstallationLayoutRefusal,
  type InstallationProfile,
  type LifecycleCapabilityActivation,
  type LineagePosture,
  type MigrationDefinition,
  type MigrationHistoryAuthorization,
  type TrustedTimeObservation,
} from '@stendar/control/lifecycle';
import {
  appendDisclosureDiagnostic,
  INSTALLATION_IDENTITY_STAGING_PERSISTENCE_DEFINITIONS,
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  lifecyclePlaceholderOperations,
  makeLifecycleStatusOperation,
  readTrustedClockCheckpoint,
} from '@stendar/control/lifecycle/assembly';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import {
  closedLogAnnotations,
  identifierLogAnnotation,
  listedLogAnnotation,
  LOG_ERROR_TAGS,
  annotateLog,
  logErrorTag,
  REGISTERED_SWEEPS,
  ResourceUnavailable,
  type ClosedLogAnnotation,
  type LogErrorTag,
  monotonicEpoch,
  type ProtectedBearerReadPort,
  type ProviderHttpTransport,
  type TrustedClockCheckpoint,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  replaceStateFileSync,
  requireReplaced,
  writeAllSync,
} from '@stendar/control/resources/state-file';
import {
  createTlsLocalIpcClientProtocolListener,
  LocalIpcSocketOccupied,
  InsecureLocalIpcDirectory,
  InsecureLocalIpcSocket,
  LocalIpcStartupOccupied,
  prepareLocalIpcDirectory,
  type ClientProtocolListenerOptions,
  type LocalIpcSocketAccess,
} from '../adapters/client-protocol-listener.js';
import { loadPeerUidReader } from '../adapters/peer-uid.js';
import { createCallRecorder } from '../adapters/call-record.js';
import {
  admitOnceClockStabilizes,
  serveInheritedEnrollmentAdmission,
  type EnrollmentAdmissionDecision,
} from '../adapters/enrollment-admission.js';
import {
  createFilesystemInstallationTrustPublisher,
  installationTrustRecordText,
  mirrorClientRecord,
} from '../adapters/installation-trust-publisher.js';
import { createNodePassphraseDerivationResource } from '../adapters/passphrase-derivation.js';
import {
  messagingCredentialCustody,
  relayCredentialCustody,
} from '@stendar/control/resources/protected-secret-custody';
import { webSocketRelayTransport, type RelayTransport } from '../adapters/relay-websocket.js';
import { makeRelayLinks } from './relay-links.js';
import { makeProviderHttpTransport } from '../adapters/provider-http-transport.js';
import { makePhonePush } from './phone-push.js';
import {
  ownerDirectoryMode,
  ownerFileMode,
  SqliteFileRefused,
} from '../adapters/owner-restricted-sqlite.js';
import {
  acquireSqliteStateDirectoryOccupancy,
  type StateDirectoryOccupancy,
} from '../adapters/sqlite-state-occupancy.js';
import {
  packagedText,
  programFilesRoot,
  programLayout,
  type ProgramLayout,
} from '@stendar/control/resources/packaged';
import {
  RegistrationInventorySchema,
  compareRegistrationSnapshot,
  repositoryPathOfModule,
  type CompositionRegistrationSnapshotEntry,
  type RegistrationHandler,
  type RegistrationInventory,
} from './registration-comparison.js';
import {
  acquireEncryptedSecretFileOccupancy,
  configuredProtectedSecretCustody,
  CustodyFileMissing,
  CustodyUnavailable,
  EncryptedSecretFileOccupied,
  installationCustodyScope,
  UnlockPassphraseRejected,
} from '../adapters/configured-protected-secret-custody.js';
import {
  createDaemonLogBound,
  daemonStartedFrame,
  daemonStartupFailureFrame,
  recordOwnDaemonRun,
  type StartedDaemonState,
  enrollmentAdmissionClockWaitMilliseconds,
  enrollmentClientPath,
  type DaemonStartupFailureReason,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import type { SqliteProductDatabaseResource } from '../adapters/sqlite-product-database.js';
import { systemClockReadings, type ClockReadings } from '../adapters/trusted-clock.js';
import {
  activateLifecycle,
  makeInstallationIdentityGenerationStore,
  observeLifecycleTime,
} from './lifecycle-activation.js';
import { makeDoctorPartSources } from './doctor-part-sources.js';
import type { DoctorOwnership } from './doctor-owner-part.js';
import { reconcileInstallationIdentity } from './installation-identity.js';
import {
  createIdentityGovernanceSurface,
  makeAuthenticatedOperationDispatcher,
} from './identity-governance-operations.js';
import { prepareEvidenceSigningLineage } from './evidence-signing-lineage.js';
import { proposalNoticeShowsEveryTermsLine } from '@stendar/messaging';
import {
  makeTelegramBotCheck,
  makeTelegramButtonClear,
  runMessagingDelivery,
} from './messaging-delivery.js';
import {
  CARD_APPROVAL_PERSISTENCE_DEFINITIONS,
  COINBASE_EXCHANGE_PERSISTENCE_DEFINITIONS,
  EXCHANGE_LIFECYCLE_PERSISTENCE_DEFINITIONS,
  acquireExecutionBindings,
  checkExecutionBindingPostures,
  coinbaseExchangeCapabilityActivation,
  executionBindingAssembledRecord,
  makeConnectionExecutionPortCatalog,
  controlChangeActiveGrantReaders,
  m5AcceptanceAppliers,
  m5DecisionBaselines,
  m5ProposalCompleters,
  type ExchangeLifecycleInput,
  type ExecutionBindingAssembly,
} from '../exchange-lifecycle/assembly.js';
import {
  EXCHANGE_LIFECYCLE_OWNED_FIBERS,
  makeExchangeLifecycleCoordination,
} from '../exchange-lifecycle/coordination.js';
import {
  BUILT_IN_CONNECTOR_DEFINITIONS,
  CONNECTION_LIFECYCLE_OWNED_FIBERS,
  CONNECTION_LIFECYCLE_PERSISTENCE_DEFINITIONS,
  checkVerificationTransportPosture,
  connectionLifecycleCapabilityActivation,
  connectionLineageRails,
  connectionsAuditAppend,
  connectionsTrustedTime,
  providerHostRules,
} from '../connections/assembly.js';
import {
  recordBuiltInConnectorRevisions,
  recoverConnectionSecretEffects,
} from '../connections/startup.js';
import {
  CONNECTION_LIFECYCLE_SCOPE_SOURCES,
  composeConnectionLifecycleOperations,
} from '../connections/operations.js';
import {
  connectionTransportFor,
  makeConnectionLifecyclePrograms,
  makeDisconnectionObligations,
} from '../connections/programs.js';
import {
  coinbaseBindingClientFor,
  coinbaseEnrollmentVerifier,
  coinbaseObservationReader,
} from '../connections/coinbase.js';
import {
  EXCHANGE_LIFECYCLE_SCOPE_SOURCES,
  composeExchangeLifecycleOperations,
} from '../exchange-lifecycle/operations.js';

export {
  RegistrationInventorySchema,
  compareRegistrationSnapshot,
  repositoryPathOfModule,
  type CompositionRegistrationSnapshotEntry,
  type RegistrationHandler,
  type RegistrationInventory,
} from './registration-comparison.js';
export { makeDoctorPartSources };

export const PRODUCTION_SHUTDOWN_BOUND_MS = 2_000;
export const DAEMON_CLIENT_PROTOCOL_LIMITS = {
  requestBytes: 16_384,
  responseBytes: 65_536,
  maximumWaitMs: 1_000,
  requestTimeoutMs: 5_000,
  handlerDeadlineMs: 60_000,
  maximumRequestsPerWindow: 100,
  rateLimitWindowMs: 1_000,
} as const satisfies Pick<
  ClientProtocolListenerOptions,
  | 'requestBytes'
  | 'responseBytes'
  | 'maximumWaitMs'
  | 'requestTimeoutMs'
  | 'handlerDeadlineMs'
  | 'maximumRequestsPerWindow'
  | 'rateLimitWindowMs'
>;
const sqliteBusyTimeoutMs = 2_000;
const trustedTimeTickIntervalMs = 10_000;
const DAEMON_OWNED_FIBERS = [
  'trusted-time-tick',
  ...EXCHANGE_LIFECYCLE_OWNED_FIBERS,
  'messaging-delivery',
  'relay-links',
  'phone-push',
] as const;
const fixtureRoot = 'apps/local-runtime/tests/fixtures';
const compositionModuleId = 'local-runtime-composition';
const exchangeLifecycleModuleId = 'local-runtime-exchange-lifecycle';
const connectionLifecycleModuleId = 'local-runtime-connections';
const verificationVenueModuleId = 'package-verification-venue';
const startupNonce = (env: NodeJS.ProcessEnv): string | undefined => {
  const value = env.STENDAR_LOCAL_RUNTIME_STARTUP_NONCE;
  return typeof value === 'string' && value.length >= 16 && value.length <= 128 ? value : undefined;
};

export class UndeclaredRegistration extends Data.TaggedError('UndeclaredRegistration')<{
  readonly namespace: string;
}> {}

export class FixtureCompositionRejected extends Data.TaggedError('FixtureCompositionRejected')<{
  readonly entry: string;
}> {}

export class DaemonPathsInvalid extends Data.TaggedError('DaemonPathsInvalid')<{
  readonly reason: string;
  readonly cause: unknown;
}> {}

export class DaemonStartupFailed extends Data.TaggedError('DaemonStartupFailed')<{
  readonly reason: string;
  readonly cause: unknown;
}> {}

export interface DaemonLayout {
  readonly kind: 'located';
  readonly profile: InstallationProfile;
  readonly trustRecordPath: string;
  readonly publishedTrustRecordPath: string;
  readonly socketPath: string;
  readonly stateDirectory: string;
  readonly configDirectory: string;
  readonly homeDirectory: string;
  readonly productDatabasePath: string;
  readonly ipcDirectory: string;
  readonly auditCursorPath: string;
  readonly lockMarkerPath: string;
}

export const resolveDaemonLayout = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): DaemonLayout | InstallationLayoutRefusal => {
  const located = resolveRunningInstallationLayout(input);
  if (located.kind !== 'located') return located;
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix;
  return {
    kind: 'located',
    profile: located.profile,
    trustRecordPath: located.trustRecordPath,
    publishedTrustRecordPath: located.publishedTrustRecordPath,
    socketPath: located.socketPath,
    stateDirectory: located.stateDirectory,
    configDirectory: located.configDirectory,
    homeDirectory: located.homeDirectory,
    productDatabasePath: pathApi.join(located.stateDirectory, productDatabaseFile),
    ipcDirectory: pathApi.dirname(located.socketPath),
    auditCursorPath: pathApi.join(located.stateDirectory, 'audit-cursor.key'),
    lockMarkerPath: runtimeLockMarkerPath(located.socketPath),
  };
};

const runtimePackageName = 'local-runtime';

const runtimePackageIn = (
  checkoutRoot: string,
  packages: RegistrationInventory['packages'],
): { readonly name: string; readonly root: string } => {
  const directory = packages.find((entry) => entry.name === runtimePackageName)?.directory;
  if (directory === undefined) {
    throw new Error(
      `the registration inventory of this build names no ${runtimePackageName} package, so the daemon cannot tell which repository file registered an operation; run the local-runtime build to generate it`,
    );
  }
  return { name: runtimePackageName, root: path.join(checkoutRoot, directory) };
};

const readRegistrationInventorySync = (): RegistrationInventory => {
  const inventory = packagedText('registration-inventory');
  if (inventory === undefined) {
    throw new Error(
      'the registration inventory is missing from this build; run the local-runtime build to generate it',
    );
  }
  return RegistrationInventorySchema.parse(JSON.parse(inventory));
};

const loadRegistrationInventory = (
  supplied: unknown,
): Effect.Effect<RegistrationInventory, DaemonStartupFailed> =>
  Effect.try({
    try: () =>
      supplied === undefined
        ? readRegistrationInventorySync()
        : RegistrationInventorySchema.parse(supplied),
    catch: (cause) => new DaemonStartupFailed({ reason: 'registration-inventory', cause }),
  });

const testOnlyRoots = (inventory: RegistrationInventory): readonly string[] =>
  inventory.modules.flatMap((entry) => (entry.testOnly ? entry.roots : []));

const toolingRoots = (inventory: RegistrationInventory): readonly string[] =>
  inventory.modules.flatMap((entry) => (entry.tooling ? entry.roots : []));

const underRoot = (repositoryPath: string, root: string): boolean =>
  repositoryPath === root || repositoryPath.startsWith(`${root}/`);

const normalizeRepositoryPath = (value: string): string => value.split('\\').join('/');

export const entrypointGraphViolations = (input: {
  readonly inputs: readonly string[];
  readonly toolingRoots: readonly string[];
  readonly fixtureRoot: string;
}): readonly string[] =>
  input.inputs.filter((entry) => {
    const normalized = normalizeRepositoryPath(entry);
    return [input.fixtureRoot, ...input.toolingRoots].some((root) => underRoot(normalized, root));
  });

const M2_PERSISTENCE_DEFINITIONS = [
  ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
  ...IDENTITY_PERSISTENCE_DEFINITIONS,
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  ...ENROLLMENT_PERSISTENCE_DEFINITIONS,
  ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
  ...RECOVERY_CODE_PERSISTENCE_DEFINITIONS,
  ...AUTHORITY_PERSISTENCE_DEFINITIONS,
  ...GOVERNANCE_PERSISTENCE_DEFINITIONS,
  ...AUDIT_PERSISTENCE_DEFINITIONS,
];

export const PRODUCTION_PERSISTENCE_DEFINITIONS = [
  ...M2_PERSISTENCE_DEFINITIONS,
  ...EXCHANGE_LIFECYCLE_PERSISTENCE_DEFINITIONS,
  ...INSTALLATION_IDENTITY_STAGING_PERSISTENCE_DEFINITIONS,
  ...MESSAGING_PERSISTENCE_DEFINITIONS,
  ...CONNECTION_LIFECYCLE_PERSISTENCE_DEFINITIONS,
  ...COINBASE_EXCHANGE_PERSISTENCE_DEFINITIONS,
  ...CARD_APPROVAL_PERSISTENCE_DEFINITIONS,
  ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  ...RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
  ...PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
  ...CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  ...NON_HUMAN_PRINCIPAL_NAME_INDEX_PERSISTENCE_DEFINITIONS,
  ...AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS,
  ...EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_PENDING_INDEX_PERSISTENCE_DEFINITION,
  ...OWNER_PERSISTENCE_DEFINITIONS,
  ...CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  ...ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS,
  ...PROPOSAL_REAL_INSTANT_PERSISTENCE_DEFINITIONS,
];

type PersistenceDefinition =
  | { readonly factId: string; readonly createStatement: string }
  | { readonly factId: string; readonly statements: readonly [string, ...string[]] };

const migrationUnit = (definition: PersistenceDefinition) =>
  'createStatement' in definition
    ? {
        payload: { createStatement: definition.createStatement, factId: definition.factId },
        statements: [definition.createStatement],
      }
    : {
        payload: { factId: definition.factId, statements: definition.statements },
        statements: definition.statements,
      };

export const productionMigrationDefinitions = (
  definitions: readonly PersistenceDefinition[],
  resource: SqliteProductDatabaseResource,
): ReturnType<Parameters<typeof activateLifecycle>[0]['migrationDefinitions']> =>
  definitions.map((definition, index): MigrationDefinition => {
    const unit = migrationUnit(definition);
    return {
      kind: 'transactional',
      id: `production-composition-${String(index + 1)}`,
      compatibilityClass: 'backward_compatible',
      semantics: 'production-composition-v1',
      definition: unit.payload,
      apply: (context) =>
        Effect.try({
          try: () => {
            const access = resource.writeTransaction(context);
            for (const statement of unit.statements) {
              access.execute(statement);
            }
          },
          catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
        }),
    };
  });

export const authorizeMigrations = (
  sequence: Parameters<Parameters<typeof activateLifecycle>[0]['authorizeMigrations']>[0],
): MigrationHistoryAuthorization => ({
  rules: [null, ...sequence.heads].map((sourceHead, index) => ({
    sourceHead,
    targetHeads: sequence.heads.slice(index),
    compatibilityClasses: ['backward_compatible' as const],
    semantics: sequence.units.slice(index).map((unit) => unit.semantics),
  })),
});

const cursorKey = (auditCursorPath: string): Effect.Effect<Uint8Array, DaemonStartupFailed> =>
  Effect.try({
    try: () => {
      if (existsSync(auditCursorPath)) {
        const key = Buffer.from(readFileSync(auditCursorPath, 'utf8').trim(), 'hex');
        if (key.byteLength >= 32) return new Uint8Array(key);
      }
      const key = randomBytes(32);
      mkdirSync(path.dirname(auditCursorPath), { recursive: true, mode: ownerDirectoryMode });
      requireReplaced(
        replaceStateFileSync({
          path: auditCursorPath,
          contents: Buffer.from(key).toString('hex'),
          mode: ownerFileMode,
        }),
      );
      return key;
    },
    catch: (cause) => new DaemonStartupFailed({ reason: 'audit-cursor', cause }),
  });

const databaseAccess = (
  resource: Pick<SqliteProductDatabaseResource, 'readTransaction' | 'writeTransaction'>,
) => ({
  queryRows: (
    context: Parameters<SqliteProductDatabaseResource['readTransaction']>[0],
    sql: string,
    parameters?: readonly unknown[],
  ) => resource.readTransaction(context).queryRows(sql, parameters),
  queryValue: (
    context: Parameters<SqliteProductDatabaseResource['readTransaction']>[0],
    sql: string,
    parameters?: readonly unknown[],
  ) => resource.readTransaction(context).queryValue(sql, parameters),
  execute: (
    context: Parameters<SqliteProductDatabaseResource['writeTransaction']>[0],
    sql: string,
    parameters?: readonly unknown[],
  ) => resource.writeTransaction(context).execute(sql, parameters),
});

const uncertainCheckpoint = (epoch: ReturnType<typeof monotonicEpoch>): TrustedClockCheckpoint => ({
  wallClockMilliseconds: 0,
  monotonicMilliseconds: 0,
  monotonicEpoch: epoch,
  status: 'clock_uncertain',
  lastTrustedWallClockMilliseconds: 0,
});

type ClockDatabase = Pick<
  SqliteProductDatabaseResource,
  'read' | 'write' | 'readTransaction' | 'writeTransaction'
>;

export const createDaemonTrustedClocks = (
  holder: { current: ClockDatabase | undefined },
  readings: ClockReadings = systemClockReadings(),
) => {
  const epoch = monotonicEpoch(readings.monotonicEpoch ?? randomUUID());
  const withStoredCheckpoint = <A>(
    observe: (
      readCheckpoint: () => Effect.Effect<TrustedClockCheckpoint | null>,
    ) => Effect.Effect<A>,
  ) => {
    const resource = holder.current;
    if (resource === undefined) return observe(() => Effect.succeed(null));
    const access = databaseAccess(resource);
    return resource
      .read((context) =>
        observe(() => Effect.sync(() => readTrustedClockCheckpoint(context, { access }))),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ResourceUnavailable({
              resource: 'trusted-clock-checkpoint',
              cause,
            }),
        ),
      );
  };
  const readStored = () => withStoredCheckpoint((readCheckpoint) => readCheckpoint());
  const readUncertain = () => Effect.succeed(uncertainCheckpoint(epoch));
  const stored = {
    monotonicEpoch: () => Effect.succeed(epoch),
    monotonicNow: () => Effect.sync(() => Math.round(readings.monotonicNow())),
    wallClockNow: () => Effect.sync(() => readings.wallClockNow()),
    readCheckpoint: readStored,
    withCheckpoint: withStoredCheckpoint,
  } satisfies TrustedClockResource;
  const disclosed = {
    ...stored,
    readCheckpoint: () => readStored().pipe(Effect.orElseSucceed(() => uncertainCheckpoint(epoch))),
    withCheckpoint: (observe) =>
      withStoredCheckpoint(observe).pipe(
        Effect.catchTag('ResourceUnavailable', () => observe(readUncertain)),
      ),
  } satisfies TrustedClockResource;
  return { stored, disclosed };
};

export const createProductionStatusReads = (input: {
  readonly clock: TrustedClockResource;
  readonly readEnrollmentState: () => Effect.Effect<{ readonly kind: EnrollmentState }, unknown>;
}) => ({
  readClock: () =>
    Effect.runPromise(readTrustedTime(input.clock)).then((observation) => observation.status),
  readEnrollment: () => Effect.runPromise(input.readEnrollmentState()).then((state) => state.kind),
});

const traceFor = (requestId: string | undefined) =>
  TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: `trace-${randomUUID()}`,
    requestId:
      requestId !== undefined && requestId.length > 0 ? requestId : `request-${randomUUID()}`,
  });

const operationReference = (published: PublishedOperationContract): OperationReference =>
  OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId: published.operationId,
    contractVersion: published.contractVersion,
    inputDigest: published.inputDigest,
    outputDigest: published.outputDigest,
    contractDigest: published.contractDigest,
  });

export const daemonQueryFacility = (input: {
  readonly dispatcher: Pick<OperationDispatcher, 'query'>;
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}): Pick<ClientProtocolListenerOptions, 'query'> => ({
  query: async (request, principal) =>
    input.run(
      input.dispatcher.query({
        principal,
        queryKind: request.queryKind,
        contractVersion: request.contractVersion,
        contractDigest: request.contractDigest,
        arguments: request.arguments,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        trace: traceFor(request.requestId),
      }),
    ),
});

export const durableRecordFacilities = (input: {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
  readonly actions: Pick<ActionsOperationComposition, 'recover' | 'wait'>;
  readonly authority: Pick<AuthorityOperationComposition, 'recover' | 'wait'>;
  readonly connections: Pick<ConnectionsOperationComposition, 'recover' | 'wait'>;
}): Pick<ClientProtocolListenerOptions, 'recover' | 'wait'> => {
  const recoverableBy = (
    operationId: RecoveryRequest['operationId'],
    principal: VerifiedPrincipalContext,
  ) => {
    const definition = input.registry.resolve(operationId);
    return (
      definition !== undefined &&
      input.dispatcher.describe(operationId, principal) !== undefined &&
      recoversByIdempotencyKey(definition.contract.lifecycle) &&
      definition.contract.access.requiredScopes.every((scope) =>
        principal.scopes.some((candidate) => candidate === scope),
      )
    );
  };
  const recoverByOperation = (request: RecoveryRequest, principal: VerifiedPrincipalContext) => {
    if (!recoverableBy(request.operationId, principal)) {
      return Effect.succeed({ kind: 'unknown' as const });
    }
    if (request.operationId.startsWith('action.')) {
      return input.actions.recover(principal, request.operationId, request.idempotencyKey);
    }
    return request.operationId.startsWith('connections.')
      ? input.connections.recover(principal, request.operationId, request.idempotencyKey)
      : input.authority.recover(principal, request.idempotencyKey);
  };
  return {
    recover: async (request, principal) => {
      const recovered = await Effect.runPromise(recoverByOperation(request, principal));
      if (recovered.kind !== 'recovered') {
        return RecoveryResultSchema.parse({ kind: 'record-unknown' });
      }
      return RecoveryResultSchema.parse({
        kind: 'record-recovered',
        record: recovered.record,
        version: recovered.version,
      });
    },
    wait: async (request, principal) => {
      if (!input.dispatcher.admits(principal)) {
        return WaitResultSchema.parse({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'OPERATION_UNKNOWN',
          retryable: false,
          fieldIssues: [
            {
              revision: 'field-issue.v1',
              kind: 'field-issue',
              path: ['record'],
              code: 'OPERATION_UNKNOWN',
              message: 'record is not available',
            },
          ],
          nextActions: [],
          trace: traceFor(request.requestId),
        });
      }
      const record = {
        recordType: request.record.recordType,
        recordId: request.record.recordId,
      };
      const lastObservedVersion = { value: request.lastObservedVersion.value };
      const waited = await Effect.runPromise(
        record.recordType === 'action'
          ? input.actions.wait(principal, record, lastObservedVersion, request.durationMs)
          : isConnectionsRecordType(record.recordType)
            ? input.connections.wait(principal, record, lastObservedVersion, request.durationMs)
            : input.authority.wait(principal, record, lastObservedVersion, request.durationMs),
      );
      if (waited.kind !== 'record-changed') {
        return WaitResultSchema.parse({
          kind: 'record-unchanged',
          record: request.record,
          version: request.lastObservedVersion,
          continuationAfterMs: waited.kind === 'record-unchanged' ? waited.continuationAfterMs : 0,
        });
      }
      return WaitResultSchema.parse({
        kind: 'record-changed',
        record: waited.record,
        version: waited.version,
        value: null,
      });
    },
  };
};

interface RegistrationScope {
  readonly includedModuleIds: readonly string[];
}

const registrationScopeFor = (lineagePosture: LineagePosture): RegistrationScope => {
  switch (lineagePosture) {
    case 'ordinary':
      return {
        includedModuleIds: [
          compositionModuleId,
          exchangeLifecycleModuleId,
          connectionLifecycleModuleId,
        ],
      };
    case 'verification_fixture':
      return {
        includedModuleIds: [
          compositionModuleId,
          exchangeLifecycleModuleId,
          connectionLifecycleModuleId,
          verificationVenueModuleId,
        ],
      };
    default: {
      const unexpected: never = lineagePosture;
      throw new TypeError(`unexpected lineage posture: ${String(unexpected)}`);
    }
  }
};

const admittedToolingOwnerModuleIds = (lineagePosture: LineagePosture): readonly string[] =>
  lineagePosture === 'verification_fixture' ? [verificationVenueModuleId] : [];

const fixtureHandlerRejection = (
  entry: CompositionRegistrationSnapshotEntry,
  roots: {
    readonly testOnly: readonly string[];
    readonly tooling: readonly string[];
    readonly admittedToolingOwnerModuleIds: readonly string[];
  },
): FixtureCompositionRejected | undefined => {
  if (entry.handler.kind === 'packaged') return undefined;
  const handlerPath = normalizeRepositoryPath(entry.handler.repositoryPath);
  if (
    underRoot(handlerPath, fixtureRoot) ||
    roots.testOnly.some((root) => underRoot(handlerPath, root)) ||
    (!roots.admittedToolingOwnerModuleIds.includes(entry.ownerModuleId) &&
      roots.tooling.some((root) => underRoot(handlerPath, root)))
  ) {
    return new FixtureCompositionRejected({ entry: handlerPath });
  }
  return undefined;
};

const capturedRegistration = ({
  definition,
  origin,
  declaredRegistrations,
  packages,
  layout,
}: {
  readonly definition: OperationDefinition;
  readonly origin: string;
  readonly declaredRegistrations: RegistrationInventory['registrations'];
  readonly packages: RegistrationInventory['packages'];
  readonly layout: ProgramLayout;
}): CompositionRegistrationSnapshotEntry => {
  const namespace = definition.contract.operationId;
  const handler: RegistrationHandler =
    layout.kind === 'release'
      ? { kind: 'packaged' }
      : {
          kind: 'module',
          repositoryPath:
            repositoryPathOfModule({
              modulePath: origin,
              packages,
              runtimePackage: runtimePackageIn(layout.root, packages),
            }) ?? origin,
        };
  const registration = declaredRegistrations.find((entry) => entry.namespace === namespace);
  if (registration === undefined) {
    return {
      namespace,
      ownerModuleId: compositionModuleId,
      sourcePath: namespace,
      targetInterface: namespace,
      handler,
      registeredByModuleId: compositionModuleId,
      capturedModuleIds: [compositionModuleId],
    };
  }
  return {
    namespace: registration.namespace,
    ownerModuleId: registration.ownerModuleId,
    sourcePath: registration.sourcePath,
    targetInterface: registration.targetInterface,
    handler,
    registeredByModuleId: registration.registeredByModuleId,
    capturedModuleIds: [registration.ownerModuleId],
  };
};

export const checkCompositionRegistrations = (input: {
  readonly inventory: RegistrationInventory;
  readonly definitions: readonly OperationDefinition[];
  readonly additionalSnapshotEntries: readonly CompositionRegistrationSnapshotEntry[];
  readonly lineagePosture: LineagePosture;
  readonly layout: ProgramLayout;
}): Effect.Effect<void, FixtureCompositionRejected | UndeclaredRegistration> =>
  Effect.gen(function* () {
    const { includedModuleIds } = registrationScopeFor(input.lineagePosture);
    const declaredRegistrations = input.inventory.registrations.filter((registration) =>
      includedModuleIds.includes(registration.registeredByModuleId),
    );
    const captured: CompositionRegistrationSnapshotEntry[] = [];
    for (const definition of input.definitions) {
      const origin = operationOrigin(definition);
      if (origin === undefined) {
        return yield* Effect.fail(
          new FixtureCompositionRejected({ entry: definition.contract.operationId }),
        );
      }
      captured.push(
        capturedRegistration({
          definition,
          origin,
          declaredRegistrations,
          packages: input.inventory.packages,
          layout: input.layout,
        }),
      );
    }
    const rejectedRoots = {
      testOnly: testOnlyRoots(input.inventory),
      tooling: toolingRoots(input.inventory),
      admittedToolingOwnerModuleIds: admittedToolingOwnerModuleIds(input.lineagePosture),
    };
    const snapshot = [...captured, ...input.additionalSnapshotEntries];
    for (const entry of snapshot) {
      const rejectedFixture = fixtureHandlerRejection(entry, rejectedRoots);
      if (rejectedFixture !== undefined) return yield* Effect.fail(rejectedFixture);
    }
    const failures = compareRegistrationSnapshot({
      inventory: { ...input.inventory, registrations: declaredRegistrations },
      snapshot,
    });
    const rejected =
      failures.find(
        (failure) =>
          failure.code === 'undeclared-registration' ||
          failure.code === 'missing-declared-registration',
      ) ?? failures[0];
    if (rejected !== undefined) {
      return yield* Effect.fail(
        new UndeclaredRegistration({
          namespace: rejected.message.split(':')[0] ?? rejected.message,
        }),
      );
    }
  });

const registeredOperations = (registry: OperationRegistry): readonly OperationDefinition[] =>
  registry.snapshot.operations.flatMap((operation) => {
    const resolved = registry.resolve(operation.operationId);
    return resolved === undefined ? [] : [resolved];
  });

const isOperationDefinition = (value: unknown): value is OperationDefinition => {
  if (typeof value !== 'object' || value === null) return false;
  if (!('handler' in value) || typeof value.handler !== 'function') return false;
  if (!('contract' in value)) return false;
  return OperationContractBoundarySchema.safeParse(value.contract).success;
};

export interface ProductionDaemonInput {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform;
  readonly registrationInventory?: unknown;
  readonly additionalSnapshotEntries?: readonly CompositionRegistrationSnapshotEntry[];
  readonly shutdownBoundMs?: number;
  readonly logger?: RuntimeLogger;
  readonly lineagePosture?: LineagePosture;
  readonly executionBindings?: readonly ExecutionBindingAssembly[];
  readonly clock?: ClockReadings | undefined;
  readonly whenStarted?: DaemonStartupReport['started'];
  readonly whenOccupancyLost?: ((cause: OccupancyLost) => void) | undefined;
  readonly protectedSecretCustody?: typeof configuredProtectedSecretCustody;
  readonly messagingTransport?: MessagingTransportAssembly;
  readonly relayTransport?: RelayTransport;
  readonly ownerSelectionProofFiles?: OwnerSelectionProofFiles;
  readonly verificationTransports?: ReadonlyMap<string, ProviderHttpTransport>;
  readonly enrollmentAdmission?: Socket;
  readonly layout?: DaemonLayout;
}

export interface MessagingTransportAssembly {
  readonly acquire: (input: {
    readonly stateDirectory: string;
    readonly bearerReader: ProtectedBearerReadPort;
  }) => Effect.Effect<ProviderHttpTransport, unknown, Scope>;
}

const productionMessagingTransport: MessagingTransportAssembly = {
  acquire: ({ bearerReader }) =>
    Effect.succeed(makeProviderHttpTransport({ hostRules: [], bearerReader })),
};

const inheritedDescriptor = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.length === 0 || !/^[0-9]+$/u.test(raw)) return undefined;
  const descriptor = Number(raw);
  return Number.isSafeInteger(descriptor) && descriptor >= 3 ? descriptor : undefined;
};

const enrollmentAdmissionDescriptor = (env: NodeJS.ProcessEnv): number | undefined =>
  inheritedDescriptor(env.STENDAR_ENROLLMENT_ADMISSION_FD);

const storedEnrollmentClientText = (configDirectory: string): string | undefined => {
  try {
    return readFileSync(enrollmentClientPath(configDirectory), 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  }
};

const mirrorClientRecords = (input: {
  readonly layout: DaemonLayout;
  readonly trustText: string;
}): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    yield* mirrorClientRecord({ text: input.trustText, path: input.layout.trustRecordPath });
    const enrollment = yield* Effect.try(() =>
      storedEnrollmentClientText(input.layout.configDirectory),
    );
    if (enrollment === undefined) return;
    yield* mirrorClientRecord({
      text: enrollment,
      path: enrollmentClientPath(path.dirname(input.layout.trustRecordPath)),
    });
  });

const serviceCredentialDescriptor = (env: NodeJS.ProcessEnv, name: string): number | undefined => {
  const directory = env.CREDENTIALS_DIRECTORY;
  if (directory === undefined || !path.isAbsolute(directory)) return undefined;
  try {
    return openSync(path.join(directory, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  }
};

export const unlockPassphraseDescriptor = (
  env: NodeJS.ProcessEnv,
  profile: InstallationProfile,
): number | undefined =>
  inheritedDescriptor(env.STENDAR_UNLOCK_PASSPHRASE_FD) ??
  (profile === 'system'
    ? (serviceCredentialDescriptor(env, SYSTEM_INSTALLATION.unlockKeyCredential) ??
      serviceCredentialDescriptor(env, SYSTEM_INSTALLATION.unlockCredential))
    : undefined);

const serviceCredentialPresent = (env: NodeJS.ProcessEnv, name: string): boolean => {
  const directory = env.CREDENTIALS_DIRECTORY;
  if (directory === undefined || !path.isAbsolute(directory)) return false;
  try {
    lstatSync(path.join(directory, name));
    return true;
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return false;
    throw cause;
  }
};

export const startsLocked = (env: NodeJS.ProcessEnv, profile: InstallationProfile): boolean =>
  profile === 'system'
    ? inheritedDescriptor(env.STENDAR_UNLOCK_PASSPHRASE_FD) === undefined &&
      !serviceCredentialPresent(env, SYSTEM_INSTALLATION.unlockKeyCredential) &&
      !serviceCredentialPresent(env, SYSTEM_INSTALLATION.unlockCredential)
    : env.STENDAR_START_LOCKED === '1';

const socketAccessOf = (profile: InstallationProfile): LocalIpcSocketAccess =>
  profile === 'system' ? 'owner-and-group' : 'owner';

const lockMarkerModes = {
  owner: 0o600,
  'owner-and-group': 0o640,
} as const satisfies Record<LocalIpcSocketAccess, number>;

const unlockCommandOf = (profile: InstallationProfile): string =>
  profile === 'system' ? 'sudo stendar daemon unlock' : 'stendar daemon unlock';
const longestTimerMs = 2_147_483_647;

const keepProcessAlive: Effect.Effect<void, never, Scope> = Effect.asVoid(
  Effect.acquireRelease(
    Effect.sync(() => setInterval(() => undefined, longestTimerMs)),
    (timer) => Effect.sync(() => clearInterval(timer)),
  ),
);

export const holdLockedRuntime = (input: {
  readonly markerPath: string;
  readonly profile: InstallationProfile;
  readonly occupancy: Pick<StateDirectoryOccupancy, 'isHeld'>;
  readonly whenLocked?: (() => void) | undefined;
}): Effect.Effect<never, unknown, Scope> => {
  const { markerPath, profile, occupancy, whenLocked } = input;
  return Effect.acquireRelease(
    Effect.tryPromise(() =>
      prepareLocalIpcDirectory(path.dirname(markerPath), socketAccessOf(profile)),
    ).pipe(
      Effect.andThen(
        Effect.try(() => {
          requireReplaced(
            replaceStateFileSync({
              path: markerPath,
              contents: `${JSON.stringify({ version: 'runtime-lock.v1' })}\n`,
              mode: lockMarkerModes[socketAccessOf(profile)],
            }),
          );
        }),
      ),
    ),
    () =>
      Effect.sync(() => {
        if (occupancy.isHeld()) rmSync(markerPath, { force: true });
      }),
  ).pipe(
    Effect.tap(() => Effect.log(`runtime locked until ${unlockCommandOf(profile)}`)),
    Effect.tap(() => Effect.sync(() => whenLocked?.())),
    Effect.andThen(keepProcessAlive),
    Effect.andThen(Effect.never),
  );
};

const maximumStartupFailureCauseDepth = 16;

const startupFailureReasonOf = (cause: unknown): DaemonStartupFailureReason | undefined => {
  if (cause instanceof UnlockPassphraseRejected) return 'unlock_passphrase_rejected';
  if (cause instanceof CustodyFileMissing) return 'custody_file_missing';
  if (cause instanceof CustodyUnavailable) return 'custody_unavailable';
  if (cause instanceof OccupancyHeld || cause instanceof EncryptedSecretFileOccupied) {
    return 'installation_occupied';
  }
  if (cause instanceof LegacyStateLayout) return 'legacy_state_layout';
  if (cause instanceof MigrationHistoryBlocker) return 'migration_blocked';
  if (cause instanceof LineagePostureMismatch) return 'lineage_mismatch';
  if (cause instanceof SqliteFileRefused) return 'database_files_refused';
  if (cause instanceof LocalIpcSocketOccupied || cause instanceof LocalIpcStartupOccupied) {
    return 'socket_in_use';
  }
  if (cause instanceof InsecureLocalIpcDirectory || cause instanceof InsecureLocalIpcSocket) {
    return 'socket_not_private';
  }
  return undefined;
};

export const daemonStartupFailureReason = (
  cause: unknown,
): DaemonStartupFailureReason | undefined => {
  let current: unknown = cause;
  for (let depth = 0; depth < maximumStartupFailureCauseDepth; depth += 1) {
    const reason = startupFailureReasonOf(current);
    if (reason !== undefined) return reason;
    if (typeof current !== 'object' || current === null || !('cause' in current)) return undefined;
    current = current.cause;
  }
  return undefined;
};

export interface DaemonStartupReport {
  readonly started: (state: StartedDaemonState) => void;
  readonly failed: (cause: unknown) => void;
}

export const daemonStartupReport = (env: NodeJS.ProcessEnv): DaemonStartupReport => {
  let descriptor = inheritedDescriptor(env.STENDAR_STARTUP_FAILURE_FD);
  const attempt = (operation: () => void): void => {
    try {
      operation();
    } catch (cause) {
      if (!(cause instanceof Error && 'code' in cause)) throw cause;
    }
  };
  const report = (frame: Buffer | undefined): void => {
    const open = descriptor;
    if (open === undefined) return;
    descriptor = undefined;
    if (frame !== undefined) attempt(() => writeAllSync(open, frame));
    attempt(() => closeSync(open));
  };
  return {
    started: (state) => report(daemonStartedFrame(state)),
    failed: (cause) => {
      const reason = daemonStartupFailureReason(cause);
      report(reason === undefined ? undefined : daemonStartupFailureFrame(reason));
    },
  };
};

export const createRuntimeLogger = (
  write: (level: 'debug' | 'info' | 'warn' | 'error', payload: string) => void,
): RuntimeLogger => new ConsoleLogger({}, { write });

const realDirectory = (directory: string): string => {
  try {
    return realpathSync(directory);
  } catch {
    return directory;
  }
};

const directoryPlaceholders = (
  directories: readonly (readonly [string | undefined, string])[],
): readonly PathPlaceholder[] =>
  directories.flatMap(([configured, placeholder]) => {
    if (configured === undefined) return [];
    const directory = path.resolve(configured);
    if (path.dirname(directory) === directory) return [];
    return [...new Set([directory, realDirectory(directory)])].map((prefix) => ({
      prefix,
      placeholder,
    }));
  });

export const createDaemonLogger = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly descriptor: number;
  readonly now?: () => number;
}): RuntimeLogger => {
  const layout = resolveDaemonLayout({ platform: input.platform, env: input.env });
  const located = layout.kind === 'located' ? layout : undefined;
  const writer = descriptorDiagnosticWriter(input.descriptor);
  const bound =
    located === undefined
      ? undefined
      : createDaemonLogBound({
          stateDirectory: located.stateDirectory,
          descriptor: input.descriptor,
          ...(input.now === undefined ? {} : { now: input.now }),
        });
  return new ConsoleLogger(
    {},
    {
      pathPlaceholders: directoryPlaceholders([
        [located?.stateDirectory, '<state>'],
        [located?.configDirectory, '<config>'],
        [programFilesRoot(programLayout), '<release>'],
        [located?.homeDirectory, '<home>'],
      ]),
      write: (_level, payload) => {
        bound?.(Buffer.byteLength(payload) + 1);
        writeDiagnosticLine(payload, writer);
      },
    },
  );
};

const FORWARDED_LOG_ANNOTATIONS = closedLogAnnotations({
  actionId: identifierLogAnnotation(ActionIdSchema),
  cancellationRequestId: identifierLogAnnotation(CancellationRequestIdSchema),
  connectionId: identifierLogAnnotation(ConnectionIdSchema),
  secretEffectId: identifierLogAnnotation(
    z.union([SecretEffectIdSchema, MessagingSecretEffectIdSchema]),
  ),
  channelId: identifierLogAnnotation(MessagingChannelIdSchema),
  requestId: identifierLogAnnotation(EnrollmentRequestIdSchema),
  error: listedLogAnnotation(LOG_ERROR_TAGS),
  sweep: listedLogAnnotation(REGISTERED_SWEEPS),
});

const forwardedLogAnnotations = (
  annotations: Readonly<Record<string, unknown>>,
): { readonly forwarded: Record<string, string>; readonly withheld: string[] } => {
  const forwarded: Record<string, string> = {};
  const withheld: string[] = [];
  const closedAnnotations: Readonly<Record<string, ClosedLogAnnotation<string>>> =
    FORWARDED_LOG_ANNOTATIONS;
  for (const [key, closed] of Object.entries(closedAnnotations)) {
    if (annotations[key] === undefined) continue;
    const read = closed.read(annotations[key]);
    if (read.kind === 'forwarded') forwarded[key] = read.value;
    else withheld.push(key);
  }
  return { forwarded, withheld };
};

const nestedCause = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'cause' in error ? error.cause : undefined;

interface ErrorClassNames {
  readonly error?: LogErrorTag;
  readonly errorCause?: LogErrorTag;
}

const errorClassNames = (error: unknown): ErrorClassNames => {
  const cause = nestedCause(error);
  return {
    error: logErrorTag(error),
    ...(cause instanceof Error ? { errorCause: logErrorTag(cause) } : {}),
  };
};

const redactedCauseClassification = (cause: Cause.Cause<unknown>): ErrorClassNames => {
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) return errorClassNames(reason.error);
    if (Cause.isDieReason(reason)) return errorClassNames(reason.defect);
  }
  return {};
};

const effectLogger = (logger: RuntimeLogger) =>
  Logger.make(({ logLevel, message, cause, fiber }) => {
    const text = (Array.isArray(message) ? message : [message])
      .map((entry) => String(entry))
      .join(' ');
    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    const diagnostic = reportedDisclosureDiagnostic(annotations);
    const { forwarded, withheld } = forwardedLogAnnotations(annotations);
    if (diagnostic.kind === 'invalid') withheld.push(DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION);
    const context = {
      ...('error' in forwarded ? {} : redactedCauseClassification(cause)),
      ...forwarded,
      ...(diagnostic.kind === 'diagnostic' ? { diagnostic: diagnostic.diagnostic } : {}),
      ...(withheld.length === 0 ? {} : { withheldAnnotations: withheld.join(',') }),
    };
    const level = String(logLevel).toLowerCase();
    if (level === 'error' || level === 'fatal') logger.error(text, context);
    else if (level === 'warn' || level === 'warning') logger.warn(text, context);
    else if (level === 'debug' || level === 'trace') logger.debug(text, context);
    else logger.info(text, context);
  });

export const daemonLogLayer = (
  logger: RuntimeLogger,
  recordDiagnostic: (diagnostic: DisclosureDiagnostic) => void,
) => Logger.layer([effectLogger(logger), disclosureDiagnosticLogger(recordDiagnostic)]);

const diagnosticRecorder =
  (logger: RuntimeLogger, stateDirectory: string | undefined) =>
  (diagnostic: DisclosureDiagnostic): void => {
    if (stateDirectory === undefined) return;
    try {
      appendDisclosureDiagnostic({ stateDirectory, diagnostic });
    } catch (cause) {
      logger.warn('disclosure diagnostic was not recorded', {
        diagnosticReference: diagnostic.diagnosticReference,
        code:
          cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
            ? cause.code
            : 'unknown',
      });
    }
  };

const callRecorderWarningOncePerCode = (
  logger: RuntimeLogger | undefined,
  stateDirectory: string,
) => {
  const reportedCodes = new Set<string>();
  return createCallRecorder({
    stateDirectory,
    onWriteFailure: (code) => {
      if (reportedCodes.has(code)) return;
      reportedCodes.add(code);
      logger?.warn('the call record was not written', { code });
    },
  });
};

const heldDaemon = (
  input: ProductionDaemonInput,
  whenOccupied: (occupancy: StateDirectoryOccupancy) => Effect.Effect<void, never, Scope>,
): Effect.Effect<void, unknown, Scope> =>
  Effect.gen(function* () {
    const exchangeLifecycle: ExchangeLifecycleInput = {
      lineagePosture: input.lineagePosture ?? 'ordinary',
      executionBindings: input.executionBindings ?? [],
    };
    const verificationTransports = input.verificationTransports ?? new Map();
    const layout =
      input.layout ??
      resolveDaemonLayout({
        platform: input.platform ?? process.platform,
        env: input.env ?? process.env,
      });
    if (layout.kind !== 'located') {
      return yield* Effect.fail(new DaemonPathsInvalid({ reason: layout.kind, cause: null }));
    }
    if (startsLocked(input.env ?? process.env, layout.profile)) {
      const occupancy = yield* acquireSqliteStateDirectoryOccupancy({
        stateDirectory: layout.stateDirectory,
        busyTimeoutMs: sqliteBusyTimeoutMs,
      });
      yield* whenOccupied(occupancy);
      return yield* holdLockedRuntime({
        markerPath: layout.lockMarkerPath,
        profile: layout.profile,
        occupancy,
        whenLocked: () => input.whenStarted?.('locked'),
      });
    }
    const inventory = yield* loadRegistrationInventory(input.registrationInventory);
    yield* Effect.try({
      try: () => {
        checkExecutionBindingPostures(exchangeLifecycle);
      },
      catch: (cause) => cause,
    });
    yield* checkVerificationTransportPosture({
      verificationTransports,
      lineagePosture: exchangeLifecycle.lineagePosture,
    });
    const capabilityActivations: readonly LifecycleCapabilityActivation[] =
      connectionLifecycleCapabilityActivation(
        coinbaseExchangeCapabilityActivation(
          exchangeLifecycleCapabilityActivation({
            executionBindingCount: exchangeLifecycle.executionBindings.length,
          }),
        ),
      );
    const holder: { current: SqliteProductDatabaseResource | undefined } = { current: undefined };
    const clocks = createDaemonTrustedClocks(holder, input.clock);
    const publishObservation: {
      current: (observation: TrustedTimeObservation) => Effect.Effect<void>;
    } = { current: () => Effect.void };
    const activated = yield* activateLifecycle({
      stateDirectory: layout.stateDirectory,
      productDatabasePath: layout.productDatabasePath,
      busyTimeoutMs: sqliteBusyTimeoutMs,
      whenOccupied: (occupancy) =>
        Effect.try(() => rmSync(layout.lockMarkerPath, { force: true })).pipe(
          Effect.andThen(whenOccupied(occupancy)),
        ),
      migrationDefinitions: (resource) =>
        productionMigrationDefinitions(PRODUCTION_PERSISTENCE_DEFINITIONS, resource),
      authorizeMigrations,
      clock: clocks.stored,
      exchangeLifecycle: {
        lineagePosture: exchangeLifecycle.lineagePosture,
        capabilityActivations,
      },
    });
    if (activated.resource.kind !== 'healthy') {
      return yield* Effect.fail(new Error('product database is damaged'));
    }
    holder.current = activated.resource;
    yield* Effect.try({
      try: () => {
        mkdirSync(layout.configDirectory, { recursive: true, mode: ownerDirectoryMode });
      },
      catch: (cause) => new DaemonStartupFailed({ reason: 'config-directory', cause }),
    });
    const resource = activated.resource;
    const access = databaseAccess(resource);
    const refreshTrustedTime = (): Effect.Effect<TrustedTimeObservation> =>
      Effect.gen(function* () {
        const observation = yield* observeLifecycleTime({
          resource,
          access,
          clock: clocks.stored,
        }).pipe(
          Effect.catchTag('ResourceUnavailable', () =>
            Effect.map(clocks.stored.monotonicEpoch(), (epoch) =>
              trustedTimeAfterFailedCheckpointRead(epoch),
            ),
          ),
        );
        yield* publishObservation.current(observation);
        return observation;
      });
    const generations = makeInstallationIdentityGenerationStore(resource);
    const effectiveEnv = input.env ?? process.env;
    const custodyStartupFailure = (cause: unknown) =>
      new DaemonStartupFailed({ reason: 'protected-secret-custody', cause });
    const installationScope = yield* Effect.try({
      try: () => installationCustodyScope(layout.stateDirectory),
      catch: custodyStartupFailure,
    });
    const publishedIdentity = (yield* generations.readAll()).some(
      (generation) => generation.state === 'published',
    );
    const configured = yield* (input.protectedSecretCustody ?? configuredProtectedSecretCustody)({
      env: effectiveEnv,
      configDirectory: layout.configDirectory,
      stateDirectory: layout.stateDirectory,
      unlockPassphraseDescriptor: unlockPassphraseDescriptor(effectiveEnv, layout.profile),
      installationScope,
      encryptedFileExpected: publishedIdentity,
    }).pipe(Effect.mapError(custodyStartupFailure));
    if (configured.kind === 'encrypted-file') {
      yield* acquireEncryptedSecretFileOccupancy({
        secretFilePath: configured.filePath,
        busyTimeoutMs: sqliteBusyTimeoutMs,
      }).pipe(Effect.mapError(custodyStartupFailure));
    }
    const custody = configured.custody;
    const installationIdentity = yield* reconcileInstallationIdentity({
      mintInstallationId: () => randomUUID(),
      custody,
      generations,
      trust: createFilesystemInstallationTrustPublisher(layout.publishedTrustRecordPath),
      now: new Date(),
      randomSerial: () => randomBytes(8),
      mintStagingId: () => `staging-${randomUUID()}`,
    });
    if (layout.trustRecordPath !== layout.publishedTrustRecordPath) {
      yield* mirrorClientRecords({
        layout,
        trustText: installationTrustRecordText(installationIdentity.trust),
      }).pipe(
        Effect.mapError(
          (cause) => new DaemonStartupFailed({ reason: 'client-record-mirror', cause }),
        ),
      );
    }
    const persistence = makeAuditPersistence({ resource, access });
    yield* recordBuiltInConnectorRevisions({ resource, access, clock: clocks.disclosed });
    yield* makeUpgradeOwnerRecording({ resource, access, clock: clocks.disclosed });
    yield* recoverConnectionSecretEffects({
      resource,
      access,
      trustedTime: connectionsTrustedTime({ clock: clocks.disclosed, access }),
      appendAudit: connectionsAuditAppend(persistence),
      custody,
    });
    const admission = yield* acquireAuthenticationAdmissionController();
    const derivation = createNodePassphraseDerivationResource();
    const audit = makeAuditService({
      resource,
      persistence,
      custody,
      exportDirectory: createFilesystemAuditExportDirectory(layout.stateDirectory),
    });
    const bindings = yield* acquireExecutionBindings({
      assemblies: exchangeLifecycle.executionBindings,
      stateDirectory: layout.stateDirectory,
    });
    for (const assembly of exchangeLifecycle.executionBindings) {
      const binding = bindings.get(assembly.bindingId);
      if (binding === undefined) continue;
      yield* audit.appendInformational(
        executionBindingAssembledRecord({
          binding,
          configurationDigest: assembly.configurationDigest,
          recordedAt: new Date().toISOString(),
        }),
      );
    }
    const append = (
      context: Parameters<typeof appendAuditRecord>[0],
      record: Parameters<typeof appendAuditRecord>[1]['record'],
    ) => {
      appendAuditRecord(context, { persistence, record });
    };
    const ownerSelectionProofs = makeOwnerSelectionProofs({
      stateDirectory: layout.stateDirectory,
      ...(input.ownerSelectionProofFiles === undefined
        ? {}
        : { files: input.ownerSelectionProofFiles }),
    });
    const observeOwnerSelectionProof = (ownership: Ownership) =>
      ownerSelectionProofs.observeOwnership(
        ownership.kind === 'unresolved' ? 'unresolved' : 'resolved',
      );
    yield* resource
      .read((context) => Effect.sync(() => readOwnership(context, access)))
      .pipe(
        Effect.flatMap((ownership) =>
          Effect.try({
            try: () => observeOwnerSelectionProof(ownership),
            catch: (cause) =>
              new DaemonStartupFailed({
                reason: 'owner-selection-proof',
                cause,
              }),
          }),
        ),
      );
    const controlChangeInput = {
      resource,
      access,
      clock: clocks.disclosed,
      runtimeInstanceId: activated.admissionEpoch.instanceId,
      appendAudit: append,
      activeGrants: controlChangeActiveGrantReaders,
      proposalCompleters: m5ProposalCompleters,
    };
    const controlChanges = createControlChangeOwner(controlChangeInput);
    const sessionsForAuthority = yield* createIdentityGovernanceSurface({
      resource,
      access,
      derivation,
      clock: clocks.stored,
      admission,
      runtimeInstanceId: String(activated.admissionEpoch.instanceId),
      admissionEpoch: {
        epoch: activated.admissionEpoch.epoch,
        instanceId: String(activated.admissionEpoch.instanceId),
      },
      now: () => new Date().toISOString(),
      prepareEvidenceSigningLineage: () =>
        Effect.runPromise(prepareEvidenceSigningLineage({ custody, now: () => new Date() })),
      ...(configured.kind === 'encrypted-file'
        ? { matchesUnlockPassphrase: configured.matchesUnlockPassphrase }
        : {}),
      ownerSelectionProofs,
      authorityScopeSources: [
        ...EXCHANGE_LIFECYCLE_SCOPE_SOURCES,
        ...CONNECTION_LIFECYCLE_SCOPE_SOURCES,
        ...messagingStatusScopeSources,
      ],
    });
    publishObservation.current = (observation) =>
      sessionsForAuthority.sessions.applyLifecycleObservation(observation);
    const statusReads = createProductionStatusReads({
      clock: clocks.stored,
      readEnrollmentState: () => sessionsForAuthority.enrollment.readState(),
    });
    const readLiveClock = statusReads.readClock;
    const decisions = createDecisionOwner({
      resource,
      sessions: sessionsForAuthority.sessions,
      access,
      credentials: sessionsForAuthority.credentials,
      clock: clocks.disclosed,
      runtimeInstanceId: String(activated.admissionEpoch.instanceId),
      appendAudit: append,
      acceptanceAppliers: m5AcceptanceAppliers(append),
      decisionBaselines: m5DecisionBaselines,
      activeGrants: controlChangeActiveGrantReaders,
    });
    const authority = createAuthorityOwner({ resource, access });
    const authorityComposition = makeAuthorityOperationComposition({
      controlChanges,
      decisions,
      authority,
      sessions: sessionsForAuthority.sessions,
      access,
      appendRouteAudit: append,
      now: () => Date.now(),
      monotonicNow: () => Effect.runPromise(clocks.disclosed.monotonicNow()),
      readClock: readLiveClock,
      appendIssuanceAudit: (record) => Effect.runPromise(audit.appendInformational(record)),
    });
    const coinbaseConnection = {
      transportFor: connectionTransportFor({
        networkTransport: makeProviderHttpTransport({
          hostRules: providerHostRules(BUILT_IN_CONNECTOR_DEFINITIONS),
          bearerReader: custody,
          onDiagnostic: (diagnostic) => {
            input.logger?.info('provider transport request', { ...diagnostic });
          },
        }),
        verificationTransports,
      }),
      nowMilliseconds: () => clocks.disclosed.wallClockNow(),
    };
    const portCatalog = makeConnectionExecutionPortCatalog({
      staticBindings: bindings,
      lineageRails: connectionLineageRails(exchangeLifecycle.lineagePosture),
      listConnectionRecords: makeConnectionBindingSource({ resource, access })
        .listConnectionRecords,
      clientFor: coinbaseBindingClientFor({ ...coinbaseConnection, custody }),
      nowMilliseconds: coinbaseConnection.nowMilliseconds,
    });
    const coordination = makeExchangeLifecycleCoordination({
      resource,
      access,
      clock: clocks.disclosed,
      sessions: sessionsForAuthority.sessions,
      runtimeInstanceId: String(activated.admissionEpoch.instanceId),
      materialBuilders: { exchange: exchangeDecisionMaterial },
      ports: [...bindings.values()].map(exchangeExecutionPort),
      portCatalog,
      liveControls: {
        factsFor: makeExchangeLiveControlFacts({
          owningWorkspaceOf: portCatalog.owningWorkspaceOf,
        }),
      },
    });
    const messagingTransport = yield* (
      input.messagingTransport ?? productionMessagingTransport
    ).acquire({ stateDirectory: layout.stateDirectory, bearerReader: custody });
    const messagingPrograms = makeMessagingChannelPrograms({
      resource,
      access,
      clock: clocks.disclosed,
      custody: messagingCredentialCustody(custody),
      checkBot: makeTelegramBotCheck({ transport: messagingTransport }),
      clearButtons: makeTelegramButtonClear({ transport: messagingTransport }),
      sessions: sessionsForAuthority.sessions,
      runtimeInstanceId: String(activated.admissionEpoch.instanceId),
    });
    const statusReaders: StatusReaders = {
      decidingHumanOf: async (principal) => {
        const listed = await Effect.runPromise(
          resource.read((context) =>
            Effect.sync(() =>
              sessionsForAuthority.credentials.listPrincipals(context, {
                kind: 'principal',
                principalId: principalId(principal.principalId),
                credentialId: credentialId(principal.credentialId),
              }),
            ),
          ),
        );
        const decided = listed.principals.find((entry) => entry.id === principal.principalId);
        if (decided === undefined) {
          throw new Error('a verified credential has no principal record');
        }
        return humanId(decided.decidingHumanId);
      },
    };
    const messagingComposition = makeMessagingOperationComposition(
      messagingPrograms,
      statusReaders,
    );
    const pairedPhonePrograms = makePairedPhonePrograms({
      resource,
      access,
      clock: clocks.disclosed,
      custody: relayCredentialCustody(custody),
    });
    const relayContext = yield* Effect.context();
    const relayLinks = makeRelayLinks({
      programs: { ...pairedPhonePrograms, ...coordination.pairedPhoneDecisions },
      transport: input.relayTransport ?? webSocketRelayTransport,
      loadStaticKey: () => custody.relayStaticKey(),
      loadPushServerKey: () => Effect.map(custody.webPushKey(), (key) => key.publicKey),
      now: () => Effect.runSyncWith(relayContext)(clocks.disclosed.wallClockNow()),
      monotonicNow: () => Effect.runSyncWith(relayContext)(clocks.disclosed.monotonicNow()),
      logWarning: (message) => {
        Effect.runForkWith(relayContext)(Effect.logWarning(message));
      },
    });
    const relayRegistry = makeRelayOperationRegistry(relayLinks, statusReaders);
    const phonePush = makePhonePush({
      programs: pairedPhonePrograms,
      transport: messagingTransport,
      loadKey: () => custody.webPushKey(),
      now: () => Effect.runSyncWith(relayContext)(clocks.disclosed.wallClockNow()),
      logWarning: (message) => {
        Effect.runForkWith(relayContext)(Effect.logWarning(message));
      },
    });
    const messagingDeliveries = makeMessagingDeliveryPrograms({
      resource,
      access,
      clock: clocks.disclosed,
      runtimeInstanceId: String(activated.admissionEpoch.instanceId),
      showsEveryTermsLine: proposalNoticeShowsEveryTermsLine,
    });
    const retireReferencesAfterDiscontinuity = messagingDeliveries
      .retireAfterDiscontinuity()
      .pipe(
        Effect.catchTag('StorageTransactionError', (error) =>
          Effect.logWarning(
            `messaging decision references were not retired after a trusted-time discontinuity (${error._tag}); the retirement stays owed and the next tick retries`,
          ),
        ),
      );
    const exchangeOperations = composeExchangeLifecycleOperations({
      coordination,
      resource,
      access,
      clock: clocks.disclosed,
      resolveBinding: portCatalog.resolveBinding,
    });
    const connectionPrograms = makeConnectionLifecyclePrograms({
      resource,
      access,
      clock: clocks.disclosed,
      auditPersistence: persistence,
      custody,
      admissionEpoch: activated.admissionEpoch.epoch,
      lineagePosture: exchangeLifecycle.lineagePosture,
      verifiers: [coinbaseEnrollmentVerifier(coinbaseConnection)],
      readers: [coinbaseObservationReader(coinbaseConnection)],
      obligations: makeDisconnectionObligations({ resource, access, clock: clocks.disclosed }),
    });
    const connectionOperations = composeConnectionLifecycleOperations({
      programs: connectionPrograms,
      resource,
      access,
      clock: clocks.disclosed,
    });
    const auditCursor = yield* cursorKey(layout.auditCursorPath);
    const auditOperations = [
      makeAuditReadOperation({
        service: audit,
        cursorKey: auditCursor,
        now: () => Date.now(),
      }),
      makeAuditVerifyOperation({ service: audit }),
      makeAuditExportOperation({
        service: audit,
        now: () => Date.now(),
        stateLineage: installationIdentity.installationId,
      }),
    ];
    let ownerViewOperations: readonly OwnerViewOperation[] = [];
    const ownerAssociations = makeOwnerCredentialAssociations({
      resource,
      access,
      clock: clocks.disclosed,
      ownerViewOperations: () => ownerViewOperations,
    });
    const ownerAssociationOperation =
      <Input, Result>(program: (input: Input) => Effect.Effect<Result, unknown>) =>
      (input: Input) =>
        Effect.runPromise(program(input));
    const candidates: readonly unknown[] = [
      ...registeredOperations(sessionsForAuthority.registry),
      ...createOwnerAssociationOperations({
        create: ownerAssociationOperation(ownerAssociations.create),
        list: ownerAssociationOperation(ownerAssociations.list),
        restrict: ownerAssociationOperation(ownerAssociations.restrict),
        revoke: ownerAssociationOperation(ownerAssociations.revoke),
        previewOffer: ownerAssociationOperation(ownerAssociations.previewOffer),
        createOffer: ownerAssociationOperation(ownerAssociations.createOffer),
        readOffer: ownerAssociationOperation(ownerAssociations.readOffer),
        listOffers: ownerAssociationOperation(ownerAssociations.listOffers),
        withdrawOffer: ownerAssociationOperation(ownerAssociations.withdrawOffer),
        inspectOffer: ownerAssociationOperation(ownerAssociations.inspectOffer),
        acceptOffer: ownerAssociationOperation(ownerAssociations.acceptOffer),
        now: () => Date.now(),
      }),
      ...registeredOperations(authorityComposition.registry),
      ...registeredOperations(messagingComposition.registry),
      ...registeredOperations(relayRegistry),
      ...auditOperations,
      ...exchangeOperations.definitions,
      ...connectionOperations.definitions,
      ...lifecyclePlaceholderOperations,
    ];
    const definitions: OperationDefinition[] = [];
    for (const candidate of candidates) {
      if (!isOperationDefinition(candidate)) {
        return yield* Effect.fail(
          new DaemonStartupFailed({ reason: 'operation-definition', cause: null }),
        );
      }
      definitions.push(candidate);
    }
    const status = makeLifecycleStatusOperation({
      readEnrollment: statusReads.readEnrollment,
      readClock: readLiveClock,
      occupancyHeld: () => true,
      activations: capabilityActivations,
    });
    if (!isOperationDefinition(status)) {
      return yield* Effect.fail(
        new DaemonStartupFailed({ reason: 'operation-definition', cause: null }),
      );
    }
    const doctor = makeDoctorReadOperation({
      clock: clocks.stored,
      sources: makeDoctorPartSources({
        readEnrollmentState: () => sessionsForAuthority.enrollment.readState(),
        readOwnership: () =>
          resource
            .read((context) =>
              Effect.sync((): DoctorOwnership => {
                const ownership = readOwnership(context, access);
                if (ownership.kind !== 'unresolved' || ownership.reason !== 'no-owner-recorded') {
                  return ownership;
                }
                const administrator = readApprovalsAdministrator(context, access);
                if (administrator.kind === 'none') {
                  return { kind: 'unresolved', reason: 'approvals-administrator-missing' };
                }
                if (administrator.kind === 'split') {
                  return { kind: 'unresolved', reason: 'approvals-administrator-split' };
                }
                return ownerSelectionCandidacy(context, access, humanId(administrator.memberId))
                  .kind === 'eligible'
                  ? ownership
                  : { kind: 'unresolved', reason: 'approvals-administrator-not-eligible' };
              }),
            )
            .pipe(
              Effect.tap((ownership) =>
                ownerSelectionProofs.observeOwnershipForReport(
                  ownership.kind === 'unresolved' ? 'unresolved' : 'resolved',
                ) === 'kept'
                  ? Effect.void
                  : Effect.sync(() => {
                      Effect.runForkWith(relayContext)(
                        Effect.logWarning('the owner selection proof could not be written'),
                      );
                    }),
              ),
            ),
        activations: capabilityActivations,
        readCurrentConnections: connectionPrograms.reads.listCurrent,
        countWaitingConnectionRequests: connectionPrograms.requests.countWaiting,
        readMessagingChannels: messagingPrograms.read,
        readRelayStatus: relayLinks.status,
        systemInstall: layout.profile === 'system',
        readAgentCardApprovals: coordination.financialAuthority.listAgentCardApprovalsAt,
        readEmergencyStops: coordination.financialAuthority.listEmergency,
        readRestartHold: coordination.restartHold.read,
        countAwaitingReconciliation: exchangeOperations.countAwaitingReconciliation,
        countWaitingForHuman: controlChanges.countWaitingForHuman,
        readRoutes: authority.listRoutes,
      }),
    });
    if (!isOperationDefinition(doctor)) {
      return yield* Effect.fail(
        new DaemonStartupFailed({ reason: 'operation-definition', cause: null }),
      );
    }
    const registeredDefinitions = [
      ...definitions.filter(
        (definition) => definition.contract.operationId !== LIFECYCLE_STATUS_OPERATION,
      ),
      status,
      doctor,
    ];
    yield* checkCompositionRegistrations({
      inventory,
      definitions: registeredDefinitions,
      additionalSnapshotEntries: input.additionalSnapshotEntries ?? [],
      lineagePosture: exchangeLifecycle.lineagePosture,
      layout: programLayout,
    });
    const registry = makeOperationRegistry(registeredDefinitions, {
      mintCatalogRevision: () => 'catalog_production_composition',
    });
    ownerViewOperations = registeredDefinitions
      .filter((definition) => definition.contract.access.ownerView === 'workspace')
      .map((definition) => ({
        operationId: definition.contract.operationId,
        requiredScopes: definition.contract.access.requiredScopes,
      }));
    const disclosureProfiles = Object.fromEntries(
      registry.snapshot.operations.flatMap((operation) => {
        const resolved = registry.resolve(operation.operationId);
        return resolved === undefined
          ? []
          : [[resolved.contract.access.disclosureProfile, (output: unknown) => output]];
      }),
    );
    const runWithDaemonLogging = Effect.runPromiseWith(yield* Effect.context());
    const dispatcher = makeAuthenticatedOperationDispatcher({
      registry,
      disclosureProfiles,
      capabilityActivations,
      grantAuthorization: (request) =>
        Effect.runPromise(
          resource.read((context) =>
            Effect.sync(() => decideAsOwner(context, { access, ...request })),
          ),
        ),
      ownerRepresentation: ownerAssociations.representation,
    });
    const { executionGeneration } = activated;
    if (executionGeneration === null) {
      return yield* Effect.fail(
        new DaemonStartupFailed({ reason: 'execution-generation', cause: null }),
      );
    }
    const classification = yield* coordination.classifyAtStartup({ executionGeneration });
    const observations = yield* coordination.observeBindingsAtStartup();
    const messagingRecovery = yield* messagingPrograms.recoverAtStartup();
    yield* Effect.log(`messaging secret effects recovered ${JSON.stringify(messagingRecovery)}`);
    const relayRecovery = yield* pairedPhonePrograms.recoverAtStartup();
    yield* Effect.log(`relay secret effects recovered ${JSON.stringify(relayRecovery)}`);
    const ownedPrograms: Record<(typeof DAEMON_OWNED_FIBERS)[number], Effect.Effect<never>> = {
      'trusted-time-tick': Effect.forever(
        Effect.sleep(trustedTimeTickIntervalMs).pipe(
          Effect.andThen(refreshTrustedTime()),
          Effect.andThen(retireReferencesAfterDiscontinuity),
        ),
      ),
      'action-worker': coordination.runActionWorker({
        admissionEpoch: activated.admissionEpoch.epoch,
        executionGeneration,
        instanceId: String(activated.admissionEpoch.instanceId),
        activatedAt: activated.activatedAt,
      }),
      'reconciliation-loop': coordination.runReconciliationLoop({
        executionGeneration,
        expireOnce: coordination.expireOnce,
      }),
      'messaging-delivery': runMessagingDelivery({
        programs: messagingPrograms,
        deliveries: messagingDeliveries,
        transport: messagingTransport,
      }),
      'relay-links': relayLinks.supervise.pipe(
        Effect.tap((opened) =>
          Effect.log(`relay links started ${JSON.stringify({ phones: opened })}`),
        ),
        Effect.catchTag('StorageTransactionError', (error) =>
          Effect.logWarning(
            `the relay links did not start (${error._tag} ${error.kind}); relay enable starts them again`,
          ),
        ),
        Effect.andThen(Effect.never),
        Effect.scoped,
      ),
      'phone-push': phonePush.run,
    };
    const ownedFibers: Fiber.Fiber<never>[] = [];
    for (const name of DAEMON_OWNED_FIBERS) {
      ownedFibers.push(yield* Effect.forkScoped(ownedPrograms[name]));
    }
    const connectionOwnedPrograms: Record<
      (typeof CONNECTION_LIFECYCLE_OWNED_FIBERS)[number],
      Effect.Effect<never>
    > = { connections: connectionPrograms.fiber };
    yield* Effect.log(
      `exchange lifecycle started ${JSON.stringify({
        classification,
        observations: observations.map(({ bindingId, kind }) => ({ bindingId, kind })),
        ownedFibers: EXCHANGE_LIFECYCLE_OWNED_FIBERS,
        connectionFibers: CONNECTION_LIFECYCLE_OWNED_FIBERS,
      })}`,
    );
    const listenerSecureContext = yield* custody.installationIdentitySecureContext({
      certificatePem: installationIdentity.trust.certificatePem,
    });
    const daemonStartupNonce = startupNonce(input.env ?? process.env);
    const peerUidReader = layout.profile === 'system' ? loadPeerUidReader() : undefined;
    const callRecord = yield* Effect.acquireRelease(
      Effect.sync(() => callRecorderWarningOncePerCode(input.logger, layout.stateDirectory)),
      (recorder) =>
        Effect.sync(() => {
          recorder.close();
        }),
    );
    const openListener = () =>
      createTlsLocalIpcClientProtocolListener({
        authenticate: async (credential, request) => {
          await Effect.runPromise(refreshTrustedTime());
          return sessionsForAuthority.authenticate(credential, request);
        },
        protocolMajor: 1,
        catalogRevision: registry.snapshot.catalogRevision,
        ...DAEMON_CLIENT_PROTOCOL_LIMITS,
        facilities: ['describe', 'invoke', 'query', 'recover', 'wait', 'ceremony'],
        ceremonyMethods: sessionsForAuthority.ceremonyMethods,
        operations: (principal) =>
          listScopedOperations(registry, principal, capabilityActivations).map((operation) => ({
            operationId: operation.operationId,
            availability: operation.availability,
            restoringUnit: operation.restoringUnit,
            blocker: operation.blocker,
          })),
        ceremony: async (request, principal) => {
          await Effect.runPromise(refreshTrustedTime());
          return {
            kind: 'ceremony-result' as const,
            method: request.method,
            payload: (
              await sessionsForAuthority.ceremony(
                principal === undefined ? request : { ...request, caller: principal },
              )
            ).payload,
          };
        },
        describe: (operationId, principal) => {
          const described = describeScopedOperation(
            registry,
            operationId,
            principal,
            capabilityActivations,
          );
          if (described === undefined) return undefined;
          return {
            contract: operationReference(described.published),
            artifact: described.published.artifact,
            availability: described.availability,
            restoringUnit: described.restoringUnit,
            blocker: described.blocker,
          };
        },
        invocationExecutionShape: (operation, principal) => {
          const resolved = registry.resolve(operation.operationId);
          if (
            principal.kind === 'non-human-credential' &&
            (resolved === undefined || !principalCanSeeOperation(principal, resolved.contract))
          ) {
            return 'unresolved';
          }
          if (resolved === undefined) return undefined;
          if (resolved.contract.execution.kind === 'durable') return 'durable';
          if (resolved.contract.execution.kind === 'immediate') return 'immediate';
          return 'contract-mismatch';
        },
        invocationOutcome: dispatcher.invocationOutcome,
        invoke: async (request, principal) => {
          return runWithDaemonLogging(
            dispatcher.dispatch({
              principal,
              operation: request.operation,
              input: request.input,
              trace: traceFor(request.requestId),
            }),
          );
        },
        ...daemonQueryFacility({ dispatcher, run: runWithDaemonLogging }),
        ...durableRecordFacilities({
          registry,
          dispatcher,
          actions: exchangeOperations,
          authority: {
            recover: authorityComposition.recover,
            wait: (principal, record, lastObservedVersion, durationMs) =>
              record.recordType === MESSAGING_CHANNEL_RECORD_TYPE
                ? messagingComposition.wait(principal, record, lastObservedVersion, durationMs)
                : authorityComposition.wait(principal, record, lastObservedVersion, durationMs),
          },
          connections: connectionOperations,
        }),
        recordCall: callRecord.record,
        shutdownBoundMs: input.shutdownBoundMs ?? PRODUCTION_SHUTDOWN_BOUND_MS,
        ...(daemonStartupNonce === undefined ? {} : { startupNonce: daemonStartupNonce }),
        socketPath: layout.socketPath,
        socketAccess: socketAccessOf(layout.profile),
        secureContext: listenerSecureContext,
        ...(peerUidReader === undefined ? {} : { peerUidReader }),
      });
    const admissionDecision = (
      clientPublicKey: Uint8Array,
    ): Effect.Effect<EnrollmentAdmissionDecision, StorageTransactionError> =>
      sessionsForAuthority.enrollment.admit({ clientPublicKey }).pipe(
        Effect.map((admitted): EnrollmentAdmissionDecision => {
          if (admitted.kind === 'admitted') {
            return { kind: 'admitted', attemptId: String(admitted.attemptId) };
          }
          if (admitted.kind === 'initialized') return admitted;
          return admitted.reason === 'clock-uncertain'
            ? { kind: 'rejected', reason: admitted.reason, clock: admitted.clock }
            : { kind: 'rejected', reason: admitted.reason };
        }),
      );
    const admitClient = async (
      clientPublicKey: Uint8Array,
    ): Promise<EnrollmentAdmissionDecision> => {
      const decision = await Effect.runPromise(
        admitOnceClockStabilizes({
          admit: admissionDecision(clientPublicKey),
          waitMs: enrollmentAdmissionClockWaitMilliseconds,
        }),
      );
      if (decision.kind === 'admitted') {
        input.logger?.info('inherited enrollment admission admitted');
      }
      return decision;
    };
    const descriptor =
      input.enrollmentAdmission ?? enrollmentAdmissionDescriptor(input.env ?? process.env);
    const inheritedAdmission =
      descriptor === undefined
        ? Effect.never
        : Effect.tryPromise({
            try: () =>
              serveInheritedEnrollmentAdmission({
                descriptor,
                admit: admitClient,
              }),
            catch: (cause) => cause,
          }).pipe(Effect.flatMap(() => Effect.never));
    yield* Effect.all(
      [
        Effect.acquireRelease(
          Effect.tryPromise({
            try: () => openListener(),
            catch: (cause) =>
              new DaemonStartupFailed({ reason: 'client-protocol-listener', cause }),
          }),
          (listener) =>
            Effect.tryPromise({ try: () => listener.close(), catch: (cause) => cause }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning(
                  `the client protocol listener did not close (${cause instanceof Error ? cause.name : 'unknown failure'})`,
                ),
              ),
            ),
        ).pipe(
          Effect.tap((listener) => Effect.log(`runtime ready ${listener.socketPath}`)),
          Effect.tap(() => Effect.sync(() => input.whenStarted?.('ready'))),
          Effect.andThen(
            Effect.forEach(CONNECTION_LIFECYCLE_OWNED_FIBERS, (name) =>
              Effect.forkScoped(connectionOwnedPrograms[name]),
            ),
          ),
          Effect.flatMap((fibers) =>
            Effect.forEach(fibers, Fiber.join, { concurrency: 'unbounded', discard: true }),
          ),
        ),
        inheritedAdmission,
        ...ownedFibers.map(Fiber.join),
      ],
      { concurrency: 'unbounded' },
    );
  });

const recordAgainInterval = '1 second';

export const keepRunRecorded = ({
  record,
  retaken,
}: {
  readonly record: Effect.Effect<void, unknown>;
  readonly retaken: Effect.Effect<void>;
}): Effect.Effect<void, never, Scope> => {
  const recordAgain: Effect.Effect<void> = Effect.raceFirst(
    Effect.sleep(recordAgainInterval),
    retaken,
  ).pipe(
    Effect.andThen(record),
    Effect.catch(() => Effect.suspend(() => recordAgain)),
  );
  const recordAfterRetakes = retaken.pipe(
    Effect.andThen(record),
    Effect.catch(() => recordAgain),
    Effect.forever,
  );
  return record.pipe(
    Effect.as(Effect.void),
    Effect.catch((cause) =>
      Effect.logWarning('the daemon run record was not written').pipe(
        annotateLog({ error: logErrorTag(cause) }),
        Effect.as(recordAgain),
      ),
    ),
    Effect.flatMap((missing) => Effect.forkScoped(Effect.andThen(missing, recordAfterRetakes))),
    Effect.asVoid,
  );
};

export const productionDaemon = (
  input: ProductionDaemonInput = {},
): Effect.Effect<void, unknown, Scope> =>
  Effect.gen(function* () {
    const lost = yield* Deferred.make<never, OccupancyLost>();
    const startedAt = new Date();
    const whenOccupied = (occupancy: StateDirectoryOccupancy) =>
      keepRunRecorded({
        record: Effect.try({
          try: () => recordOwnDaemonRun(occupancy, startedAt),
          catch: (cause) => cause,
        }),
        retaken: occupancy.retaken,
      }).pipe(
        Effect.andThen(
          occupancy.lost.pipe(
            Effect.tapError((cause) => Effect.sync(() => input.whenOccupancyLost?.(cause))),
            Effect.catch((cause) => Deferred.fail(lost, cause)),
            Effect.forkScoped,
          ),
        ),
        Effect.asVoid,
      );
    yield* Effect.raceFirst(heldDaemon(input, whenOccupied), Deferred.await(lost));
  });

export const productionDaemonProgram = (input: ProductionDaemonInput = {}) => {
  setFlagsFromString('--optimize-for-size');
  const logger =
    input.logger ??
    createDaemonLogger({
      env: input.env ?? process.env,
      platform: input.platform ?? process.platform,
      descriptor: process.stderr.fd,
    });
  const layout =
    input.layout ??
    resolveDaemonLayout({
      platform: input.platform ?? process.platform,
      env: input.env ?? process.env,
    });
  const recordDiagnostic = diagnosticRecorder(
    logger,
    layout.kind === 'located' ? layout.stateDirectory : undefined,
  );
  return productionDaemon({ ...input, logger }).pipe(
    Effect.provide(daemonLogLayer(logger, recordDiagnostic)),
  );
};

export const loadToolingRoots = (): readonly string[] =>
  toolingRoots(readRegistrationInventorySync());
