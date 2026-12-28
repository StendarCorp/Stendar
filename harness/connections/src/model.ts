import { Data, type Effect } from 'effect';
import { z } from 'zod';
import type { AuditRecordInput } from '@stendar/control/audit';
import type { ObservationBatch } from '@stendar/control/books';
import { ConnectorDefinitionSchema } from '@stendar/control/connectors';
import {
  SECRET_EFFECT_KINDS,
  SECRET_EFFECT_STATES,
  type ProtectedSecretMissing,
  type ResourceUnavailable,
  type TransactionContext,
} from '@stendar/control/resources';

export const ENROLLMENT_REQUEST_VALIDITY_DEFAULT_MILLISECONDS = 3_600_000;
export const ENROLLMENT_REQUEST_VALIDITY_MINIMUM_MILLISECONDS = 60_000;
export const ENROLLMENT_REQUEST_VALIDITY_MAXIMUM_MILLISECONDS = 604_800_000;
export const ENROLLMENT_REQUEST_PENDING_LIMIT = 10;
export const ENROLLMENT_CLAIM_VALIDITY_MILLISECONDS = 600_000;
export const OBSERVATION_CLOCK_RETRY_MILLISECONDS = 60_000;
export const CONNECTIONS_FIBER_IDLE_POLL_MILLISECONDS = 1_000;
export const ENROLLMENT_REQUEST_KINDS = ['new_connection', 'credential_replacement'] as const;
export const ENROLLMENT_REQUEST_STATES = [
  'pending',
  'fulfilled',
  'declined',
  'withdrawn',
  'expired',
] as const;
export const ENROLLMENT_CLAIM_STATES = ['active', 'consumed', 'released', 'expired'] as const;
export const CONNECTION_RAILS = ['live_rail', 'verification_fixture'] as const;
export const CONNECTION_STATES = ['active', 'blocked', 'disconnected'] as const;
export const CONNECTION_BLOCKING_REASONS = [
  'credential_rejected',
  'account_binding_mismatch',
] as const;
export const SETTLEMENT_ASSETS = ['USD', 'USDC'] as const;
export const FULFILLMENT_FAILURES = [
  'credential_rejected',
  'credential_cannot_view',
  'unsupported_key_algorithm',
  'account_already_connected',
  'account_binding_mismatch',
  'provider_unreachable',
  'settlement_asset_unknown',
  'credential_can_transfer',
] as const;
export const CONNECTION_WARNINGS = [
  'key_can_transfer',
  'key_transfer_unknown',
  'shared_key_risk',
] as const;
export const OBSERVATION_FAILURES = [
  'snapshot_too_large',
  'provider_unreachable',
  'credential_rejected',
  'account_binding_mismatch',
  'clock_uncertain',
] as const;
export const OBSERVATION_HEALTH = ['unobserved', 'healthy', 'failing'] as const;
export const PRINCIPAL_KINDS = ['human', 'agent', 'automation'] as const;
export const CONNECTIONS_READ_OPERATION = 'connections.read' as const;
export const CONNECTIONS_LIST_OPERATION = 'connections.list' as const;
export const CONNECTIONS_OBSERVE_OPERATION = 'connections.observe' as const;
export const CONNECTIONS_DISCONNECT_OPERATION = 'connections.disconnect' as const;
export const ENROLLMENT_REQUEST_CREATE_OPERATION = 'connections.enrollment-request.create' as const;
export const ENROLLMENT_REQUEST_READ_OPERATION = 'connections.enrollment-request.read' as const;
export const ENROLLMENT_REQUEST_LIST_OPERATION = 'connections.enrollment-request.list' as const;
export const ENROLLMENT_REQUEST_WITHDRAW_OPERATION =
  'connections.enrollment-request.withdraw' as const;
export const ENROLLMENT_REQUEST_CLAIM_OPERATION = 'connections.enrollment-request.claim' as const;
export const ENROLLMENT_REQUEST_DECLINE_OPERATION =
  'connections.enrollment-request.decline' as const;
export const ENROLLMENT_REQUEST_FULFILL_OPERATION =
  'connections.enrollment-request.fulfill' as const;
export const CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE = 'connection-enrollment-request';
export const CONNECTION_RECORD_TYPE = 'connection';
export const CONNECTION_CREDENTIAL_ALGORITHM = 'ecdsa-p256';
export const ENROLLMENT_REQUEST_LABEL_MAXIMUM_CHARACTERS = 80;
export const CONNECTION_KEY_NAME_MAXIMUM_CHARACTERS = 256;

export const CONNECTIONS_AUDIT_EVENTS = {
  requestCreated: 'connections.enrollment-request.created',
  requestWithdrawn: 'connections.enrollment-request.withdrawn',
  requestDeclined: 'connections.enrollment-request.declined',
  requestExpired: 'connections.enrollment-request.expired',
  claimCreated: 'connections.enrollment-claim.created',
  claimReleased: 'connections.enrollment-claim.released',
  secretEffectIntended: 'connections.secret-effect.intended',
  secretEffectRemoved: 'connections.secret-effect.removed',
  secretEffectRecovered: 'connections.secret-effect.recovered',
  secretEffectsUnrecovered: 'connections.secret-effects.unrecovered',
  fulfillmentCommitted: 'connections.fulfillment.committed',
  fulfillmentFailed: 'connections.fulfillment.failed',
  credentialReplaced: 'connections.credential.replaced',
  connectionDisconnected: 'connections.connection.disconnected',
  connectionBlocked: 'connections.connection.blocked',
  permissionsRefreshed: 'connections.connection.permissions-refreshed',
  observationHealthChanged: 'connections.observation.health-changed',
} as const;

export const CONNECTIONS_ID_PREFIXES = {
  enrollmentRequest: 'cer',
  enrollmentClaim: 'ccl',
  connection: 'con',
  credentialHandle: 'pcr',
  secretEffect: 'sef',
} as const;

const prefixedId = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-9a-f]{32}$`, 'u'));

export const EnrollmentRequestIdSchema = prefixedId(
  CONNECTIONS_ID_PREFIXES.enrollmentRequest,
).brand<'EnrollmentRequestId'>();
export const EnrollmentClaimIdSchema = prefixedId(
  CONNECTIONS_ID_PREFIXES.enrollmentClaim,
).brand<'EnrollmentClaimId'>();
export const ConnectionIdSchema = prefixedId(
  CONNECTIONS_ID_PREFIXES.connection,
).brand<'ConnectionId'>();
export const CredentialHandleSchema = prefixedId(
  CONNECTIONS_ID_PREFIXES.credentialHandle,
).brand<'CredentialHandle'>();
export const SecretEffectIdSchema = prefixedId(
  CONNECTIONS_ID_PREFIXES.secretEffect,
).brand<'SecretEffectId'>();

export type EnrollmentRequestId = z.infer<typeof EnrollmentRequestIdSchema>;
export type EnrollmentClaimId = z.infer<typeof EnrollmentClaimIdSchema>;
export type ConnectionId = z.infer<typeof ConnectionIdSchema>;
export type CredentialHandle = z.infer<typeof CredentialHandleSchema>;
export type SecretEffectId = z.infer<typeof SecretEffectIdSchema>;

const safeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const timestamp = z.iso.datetime({ offset: true });
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonnegativeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const connectorId = ConnectorDefinitionSchema.shape.connectorId;
const label = z.string().min(1).max(ENROLLMENT_REQUEST_LABEL_MAXIMUM_CHARACTERS);
const warnings = z.array(z.enum(CONNECTION_WARNINGS)).max(CONNECTION_WARNINGS.length).readonly();

export const EnrollmentRequestSchema = z
  .object({
    requestId: EnrollmentRequestIdSchema,
    workspaceId: safeToken,
    kind: z.enum(ENROLLMENT_REQUEST_KINDS),
    connectorId,
    rail: z.enum(CONNECTION_RAILS),
    label: label.nullable(),
    targetConnectionId: ConnectionIdSchema.nullable(),
    requesterKind: z.enum(PRINCIPAL_KINDS),
    requesterId: safeToken,
    state: z.enum(ENROLLMENT_REQUEST_STATES),
    activeClaimId: EnrollmentClaimIdSchema.nullable(),
    lastFailureReason: z.enum(FULFILLMENT_FAILURES).nullable(),
    fulfilledConnectionId: ConnectionIdSchema.nullable(),
    createdAt: timestamp,
    expiresAt: timestamp,
    expiresAtMilliseconds: nonnegativeInteger,
    updatedAt: timestamp,
    version: positiveInteger,
  })
  .strict();

export type EnrollmentRequest = z.infer<typeof EnrollmentRequestSchema>;

export const EnrollmentClaimSchema = z
  .object({
    claimId: EnrollmentClaimIdSchema,
    requestId: EnrollmentRequestIdSchema,
    humanId: safeToken,
    sessionId: safeToken,
    admissionEpoch: positiveInteger,
    state: z.enum(ENROLLMENT_CLAIM_STATES),
    claimedAt: timestamp,
    expiresAtMilliseconds: nonnegativeInteger,
    endedAt: timestamp.nullable(),
  })
  .strict();

export type EnrollmentClaim = z.infer<typeof EnrollmentClaimSchema>;

export const ConnectionRecordSchema = z
  .object({
    connectionId: ConnectionIdSchema,
    workspaceId: safeToken,
    connectorId,
    connectorRevision: positiveInteger,
    rail: z.enum(CONNECTION_RAILS),
    label: label.nullable(),
    accountBinding: z
      .object({
        providerAccountRef: safeToken,
        accountKind: safeToken,
        booksAccountId: safeToken,
      })
      .strict(),
    settlementAsset: z.enum(SETTLEMENT_ASSETS),
    credential: z
      .object({
        handle: CredentialHandleSchema,
        keyName: z.string().min(1).max(CONNECTION_KEY_NAME_MAXIMUM_CHARACTERS),
        fingerprint: digest,
        algorithm: z.literal(CONNECTION_CREDENTIAL_ALGORITHM),
      })
      .strict(),
    permissions: z
      .object({
        canView: z.boolean(),
        canTrade: z.boolean(),
        canTransfer: z.boolean().nullable(),
        observedAt: timestamp,
      })
      .strict(),
    warnings: warnings.refine((codes) => new Set(codes).size === codes.length),
    transferOverride: z.boolean(),
    state: z.enum(CONNECTION_STATES),
    blockedReason: z.enum(CONNECTION_BLOCKING_REASONS).nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    version: positiveInteger,
  })
  .strict();

export type ConnectionRecord = z.infer<typeof ConnectionRecordSchema>;

export const SecretEffectRecordSchema = z
  .object({
    secretEffectId: SecretEffectIdSchema,
    workspaceId: safeToken,
    kind: z.enum(SECRET_EFFECT_KINDS),
    state: z.enum(SECRET_EFFECT_STATES),
    credentialHandle: CredentialHandleSchema,
    requestId: EnrollmentRequestIdSchema.nullable(),
    connectionId: ConnectionIdSchema.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    version: positiveInteger,
  })
  .strict();

export type SecretEffectRecord = z.infer<typeof SecretEffectRecordSchema>;

export const ObservationStatusSchema = z
  .object({
    connectionId: ConnectionIdSchema,
    health: z.enum(OBSERVATION_HEALTH),
    lastAttemptAt: timestamp.nullable(),
    lastSuccessAt: timestamp.nullable(),
    lastFailureAt: timestamp.nullable(),
    lastFailureReason: z.enum(OBSERVATION_FAILURES).nullable(),
    consecutiveFailures: nonnegativeInteger,
    nextRunAtMilliseconds: nonnegativeInteger.nullable(),
    refreshRequestedAtMilliseconds: nonnegativeInteger.nullable(),
    updatedAt: timestamp,
  })
  .strict();

export type ObservationStatus = z.infer<typeof ObservationStatusSchema>;

export const ConnectionAgentViewSchema = z
  .object({
    connectionId: ConnectionIdSchema,
    connectorId,
    connectorRevision: positiveInteger,
    rail: z.enum(CONNECTION_RAILS),
    state: z.enum(CONNECTION_STATES),
    blockedReason: z.enum(CONNECTION_BLOCKING_REASONS).nullable(),
    providerAccountRef: safeToken,
    accountKind: safeToken,
    accountId: safeToken,
    settlementAsset: z.enum(SETTLEMENT_ASSETS),
    canTrade: z.boolean(),
    version: positiveInteger,
  })
  .strict();

export type ConnectionAgentView = z.infer<typeof ConnectionAgentViewSchema>;

export const ConnectionHumanViewSchema = ConnectionRecordSchema.omit({ credential: true })
  .extend({
    credential: z.object({ algorithm: z.literal(CONNECTION_CREDENTIAL_ALGORITHM) }).strict(),
    observation: ObservationStatusSchema.nullable(),
  })
  .strict();

export const ConnectionHumanViewWireSchema = ConnectionHumanViewSchema.extend({
  warnings,
}).strict();

export type ConnectionHumanView = z.infer<typeof ConnectionHumanViewSchema>;

export interface CurrentConnection {
  readonly connectionId: ConnectionId;
  readonly connectorId: string;
  readonly rail: (typeof CONNECTION_RAILS)[number];
  readonly state: Exclude<(typeof CONNECTION_STATES)[number], 'disconnected'>;
  readonly blockedReason: (typeof CONNECTION_BLOCKING_REASONS)[number] | null;
  readonly canView: boolean;
  readonly canTrade: boolean;
  readonly canTransfer: boolean | null;
  readonly transferOverride: boolean;
  readonly observation: ObservationStatus | null;
}

export interface ConnectionListPosition {
  readonly createdAt: string;
  readonly connectionId: string;
}

export const toConnectionAgentView = (record: ConnectionRecord): ConnectionAgentView => ({
  connectionId: record.connectionId,
  connectorId: record.connectorId,
  connectorRevision: record.connectorRevision,
  rail: record.rail,
  state: record.state,
  blockedReason: record.blockedReason,
  providerAccountRef: record.accountBinding.providerAccountRef,
  accountKind: record.accountBinding.accountKind,
  accountId: record.accountBinding.booksAccountId,
  settlementAsset: record.settlementAsset,
  canTrade: record.permissions.canTrade,
  version: record.version,
});

export const ConnectionsIdempotencyTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('enrollment_request'), id: EnrollmentRequestIdSchema }).strict(),
  z.object({ kind: z.literal('claim'), id: EnrollmentClaimIdSchema }).strict(),
  z.object({ kind: z.literal('connection'), id: ConnectionIdSchema }).strict(),
]);

export type ConnectionsIdempotencyTarget = z.infer<typeof ConnectionsIdempotencyTargetSchema>;

export const ConnectionsIdempotencyBindingSchema = z
  .object({
    principal: z.object({ kind: z.enum(PRINCIPAL_KINDS), id: safeToken }).strict(),
    workspaceId: safeToken,
    operationId: safeToken,
    operationContractDigest: digest,
    idempotencyKey: safeToken,
    intentDigest: digest,
    target: ConnectionsIdempotencyTargetSchema,
    callerRequestId: safeToken,
    createdAt: timestamp,
  })
  .strict();

export class ConnectionsStoredFactError extends Data.TaggedError('ConnectionsStoredFactError')<{
  readonly fact:
    | 'enrollment_request'
    | 'enrollment_claim'
    | 'idempotency_binding'
    | 'connection'
    | 'secret_effect'
    | 'observation_status';
  readonly id: string;
}> {}

export type ConnectionsPrincipal =
  | {
      readonly kind: 'human';
      readonly humanId: string;
      readonly sessionId: string;
      readonly workspaceId: string;
    }
  | {
      readonly kind: 'agent' | 'automation';
      readonly principalId: string;
      readonly workspaceId: string;
    };

export type ConnectionsTrustedNow =
  | { readonly kind: 'trusted'; readonly nowMilliseconds: number; readonly recordedAt: string }
  | { readonly kind: 'clock_uncertain'; readonly recordedAt: string };
export type ConnectionsTrustedTime = (
  context: TransactionContext,
) => Effect.Effect<ConnectionsTrustedNow>;
export type ConnectionsAuditAppend = (
  context: TransactionContext,
  record: AuditRecordInput,
) => void;
export type ConnectionSigner = (
  payload: Uint8Array,
) => Effect.Effect<Uint8Array, ProtectedSecretMissing | ResourceUnavailable>;

type ConnectionPermissions = Omit<ConnectionRecord['permissions'], 'observedAt'>;

export type EnrollmentVerification =
  | {
      readonly kind: 'verified';
      readonly providerAccountRef: string;
      readonly accountKind: string;
      readonly booksAccountId: string;
      readonly settlementAsset: (typeof SETTLEMENT_ASSETS)[number];
      readonly permissions: ConnectionPermissions;
    }
  | {
      readonly kind: 'failed';
      readonly reason: Extract<
        (typeof FULFILLMENT_FAILURES)[number],
        | 'credential_rejected'
        | 'credential_cannot_view'
        | 'provider_unreachable'
        | 'settlement_asset_unknown'
      >;
    };

export interface ConnectionEnrollmentVerifier {
  readonly connectorId: string;
  readonly verify: (input: {
    readonly rail: (typeof CONNECTION_RAILS)[number];
    readonly keyName: string;
    readonly sign: ConnectionSigner;
    readonly confirmedSettlementAsset: (typeof SETTLEMENT_ASSETS)[number] | null;
  }) => Effect.Effect<EnrollmentVerification, ProtectedSecretMissing | ResourceUnavailable>;
}

export type ObservationRead =
  | {
      readonly kind: 'snapshot';
      readonly providerAccountRef: string;
      readonly permissions: ConnectionPermissions;
      readonly batch: ObservationBatch;
    }
  | {
      readonly kind: 'failed';
      readonly reason: Extract<
        (typeof OBSERVATION_FAILURES)[number],
        'snapshot_too_large' | 'provider_unreachable' | 'credential_rejected'
      >;
    };

export interface ConnectionObservationReader {
  readonly connectorId: string;
  readonly read: (input: {
    readonly connection: ConnectionRecord;
    readonly sign: ConnectionSigner;
    readonly observedAt: string;
  }) => Effect.Effect<ObservationRead, ProtectedSecretMissing | ResourceUnavailable>;
}
export type { FulfillInput, FulfillResult } from './fulfillment-programs.js';
