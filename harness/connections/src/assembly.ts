import { Effect } from 'effect';
import type { ProductDatabaseResource, StorageTransactionError } from '@stendar/control/resources';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import { listConnectionsForBinding, type ConnectionListing } from './records.js';

export {
  CONNECTIONS_FACT_IDS,
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  type ConnectionsPersistenceAccess,
  type ConnectionsPersistenceDefinition,
} from './persistence.js';
export {
  attachEnrollmentClaim,
  countPendingEnrollmentRequests,
  createEnrollmentRequest,
  detachEnrollmentClaim,
  declineEnrollmentRequest,
  expireEnrollmentRequest,
  listEnrollmentRequests,
  markEnrollmentRequestFulfilled,
  readEnrollmentRequest,
  recordEnrollmentFailure,
  withdrawEnrollmentRequest,
  type EnrollmentRequestPagePosition,
  type EnrollmentRequestRequester,
} from './requests.js';
export {
  makeEnrollmentRequests,
  type CreateEnrollmentRequestInput,
  type CreateEnrollmentRequestResult,
  type EnrollmentRequestPage,
  type EnrollmentRequests,
  type ListEnrollmentRequestsInput,
  type RequestDecisionInput,
  type RequestDecisionResult,
} from './request-programs.js';
export {
  consumeEnrollmentClaim,
  createEnrollmentClaim,
  readEnrollmentClaim,
  releaseEnrollmentClaim,
} from './claims.js';
export {
  makeEnrollmentClaims,
  validateEnrollmentClaim,
  type ClaimInput,
  type ClaimResult,
  type EnrollmentClaims,
} from './claim-programs.js';
export {
  classifyConnectionsIdempotency,
  insertConnectionsIdempotencyBinding,
  lookupConnectionsIdempotencyBinding,
  type ConnectionsIdempotencyBinding,
  type ConnectionsIdempotencyClassification,
} from './idempotency.js';
export {
  blockConnection,
  createConnection,
  disconnectConnection,
  readConnection,
  refreshConnectionPermissions,
  type ConnectionListing,
  type NewConnection,
} from './records.js';
export { makeConnectionReads, type ConnectionReads } from './read-programs.js';
export {
  makeDisconnection,
  type DisconnectInput,
  type DisconnectionObligations,
  type DisconnectResult,
  type OpenAction,
} from './disconnection-programs.js';
export {
  listUnfinishedSecretEffects,
  markSecretEffectAbandoned,
  markSecretEffectApplied,
  markSecretEffectRemoved,
  readSecretEffect,
  recordSecretEffectIntent,
} from './secret-effects.js';
export {
  makeSecretEffects,
  type SecretEffectRecoveryReport,
  unrecoveredSecretEffectParts,
  type SecretEffectUnrecovered,
  type SecretEffects,
} from './secret-effect-programs.js';
export {
  initializeObservationStatus,
  listDueObservations,
  readObservationStatus,
  recordObservationStatus,
  requestObservationRefresh,
} from './observation-status.js';
export {
  makeObservationRuns,
  type ObservationRunOutcome,
  type ObservationRuns,
  type RefreshInput,
  type RefreshResult,
} from './observation-programs.js';
export { makeConnectionsFiber } from './fiber.js';
export {
  makeFulfillment,
  type FulfillInput,
  type FulfillResult,
  type Fulfillment,
} from './fulfillment-programs.js';
export {
  CONNECTIONS_READ_SCOPE,
  CONNECTIONS_REQUEST_SCOPE,
  connectionsPrincipal,
  observesItself,
  recordsOneConnection,
  recordsOneFailure,
  recordsOneRequest,
  statesOneExpiry,
} from './operations/shared.js';
export {
  acceptsDeclineOf,
  createEnrollmentRequestOperations,
  enrollmentRequestClaimContract,
  enrollmentRequestCreateContract,
  enrollmentRequestDeclineContract,
  enrollmentRequestListContract,
  enrollmentRequestReadContract,
  enrollmentRequestWithdrawContract,
  requestOperationScopeSources,
} from './operations/requests.js';
export {
  createFulfillmentOperations,
  enrollmentRequestFulfillContract,
  fulfillmentOperationScopeSources,
  fulfillsRequestedConnection,
} from './operations/fulfillment.js';
export {
  connectionDisconnectContract,
  connectionListContract,
  connectionObserveContract,
  connectionOperationScopeSources,
  connectionReadContract,
  createConnectionOperations,
} from './operations/connections.js';
export {
  makeConnectionsOperationComposition,
  type ConnectionsOperationComposition,
  type ConnectionsOperationPrograms,
} from './operations/composition.js';
export {
  CONNECTIONS_RECORD_TYPES,
  isConnectionsRecordType,
  makeConnectionsRecovery,
  type ConnectionsRecordReference,
  type ConnectionsRecordType,
  type ConnectionsRecovery,
  type ConnectionsRecoveryResult,
} from './recovery.js';
export {
  generateConnectionId,
  generateCredentialHandle,
  generateEnrollmentClaimId,
  generateEnrollmentRequestId,
  generateSecretEffectId,
} from './identifiers.js';

export interface ConnectionBindingSource {
  readonly listConnectionRecords: () => Effect.Effect<ConnectionListing, StorageTransactionError>;
}

export const makeConnectionBindingSource = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
}): ConnectionBindingSource => ({
  listConnectionRecords: () =>
    input.resource.read((context) =>
      Effect.sync(() => listConnectionsForBinding(context, input.access)),
    ),
});
