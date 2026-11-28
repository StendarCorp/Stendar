import { Effect } from 'effect';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
  principalCanSeeOperation,
  type DisclosureProfileBuilder,
  type RecordVersionWaitResult,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  DurableRecordReferenceSchema,
  OperationIdSchema,
  RecordVersionSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import type { ProductDatabaseResource, StorageTransactionError } from '@stendar/control/resources';
import type { EnrollmentClaims } from '../claim-programs.js';
import type { makeDisconnection } from '../disconnection-programs.js';
import type { Fulfillment } from '../fulfillment-programs.js';
import type { ObservationRuns } from '../observation-programs.js';
import { CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE, CONNECTION_RECORD_TYPE } from '../index.js';
import type { ConnectionsPersistenceAccess } from '../persistence.js';
import type { ConnectionReads } from '../read-programs.js';
import {
  CONNECTIONS_RECORD_TYPES,
  isConnectionsRecordType,
  makeConnectionsRecovery,
  recoversOperation,
  type ConnectionsRecordType,
} from '../recovery.js';
import type { EnrollmentRequests } from '../request-programs.js';
import { createConnectionOperations } from './connections.js';
import { createFulfillmentOperations } from './fulfillment.js';
import { createEnrollmentRequestOperations, enrollmentRequestCreateContract } from './requests.js';
import {
  CONNECTIONS_READ_SCOPE,
  CONNECTIONS_REQUEST_SCOPE,
  connectionsPrincipal,
  recordOf,
  versionEnvelope,
} from './shared.js';

export interface ConnectionsOperationPrograms {
  readonly requests: EnrollmentRequests;
  readonly claims: EnrollmentClaims;
  readonly fulfillment: Fulfillment;
  readonly reads: ConnectionReads;
  readonly runs: ObservationRuns;
  readonly disconnection: ReturnType<typeof makeDisconnection>;
}

type UnknownRecord = { readonly kind: 'unknown' };

export interface ConnectionsOperationComposition {
  readonly definitions: readonly OperationDefinition[];
  readonly recover: (
    principal: unknown,
    operationId: string,
    idempotencyKey: string,
  ) => Effect.Effect<
    | UnknownRecord
    | {
        readonly kind: 'recovered';
        readonly record: ReturnType<typeof recordOf>;
        readonly version: ReturnType<typeof versionEnvelope>;
      },
    StorageTransactionError
  >;
  readonly wait: (
    principal: unknown,
    record: { readonly recordType: string; readonly recordId: string },
    lastObservedVersion: { readonly value: number },
    durationMs: number,
  ) => Effect.Effect<UnknownRecord | RecordVersionWaitResult, StorageTransactionError>;
}

const waitMaximumDurationMs = enrollmentRequestCreateContract.lifecycle.wait.maximumDurationMs;

const waitScopes: Readonly<Record<ConnectionsRecordType, string>> = {
  [CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE]: CONNECTIONS_REQUEST_SCOPE,
  [CONNECTION_RECORD_TYPE]: CONNECTIONS_READ_SCOPE,
};

const holdsScopes = (principal: VerifiedPrincipalContext, scopes: readonly string[]): boolean =>
  principal.kind === 'human-session' ||
  scopes.every((scope) => principal.scopes.some((candidate) => candidate === scope));

export const makeConnectionsOperationComposition = (dependencies: {
  readonly programs: ConnectionsOperationPrograms;
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly now: () => number;
}): ConnectionsOperationComposition => {
  const { programs, now } = dependencies;
  const publishedDigests = new Map<string, string>();
  const contractDigest = (operationId: string): string => {
    const published = publishedDigests.get(operationId);
    if (published === undefined || !/^[a-f0-9]{64}$/u.test(published)) {
      throw new Error(`connections contract digest is not published: ${operationId}`);
    }
    return published;
  };
  const definitions: readonly OperationDefinition[] = [
    ...createEnrollmentRequestOperations({
      requests: programs.requests,
      claims: programs.claims,
      contractDigest,
      now,
    }),
    ...createFulfillmentOperations({
      fulfillment: programs.fulfillment,
      reads: programs.reads,
      contractDigest,
    }),
    ...createConnectionOperations({
      reads: programs.reads,
      runs: programs.runs,
      disconnection: programs.disconnection,
      contractDigest,
      now,
    }),
  ];
  const registry = makeOperationRegistry(definitions, {
    mintCatalogRevision: () => 'catalog_connections-operations',
  });
  for (const definition of definitions) {
    const operationId = definition.contract.operationId;
    const published = registry.describe(OperationIdSchema.parse(operationId));
    if (published === undefined) {
      throw new Error(`connections contract is not registered: ${operationId}`);
    }
    publishedDigests.set(operationId, published.contractDigest);
    if (
      definition.contract.lifecycle.recovery.kind === 'idempotency-binding' &&
      !recoversOperation(operationId)
    ) {
      throw new Error(`connections recovery lists no binding targets for: ${operationId}`);
    }
  }
  const recovery = makeConnectionsRecovery({
    resource: dependencies.resource,
    access: dependencies.access,
    requests: programs.requests,
    reads: programs.reads,
  });

  const recover: ConnectionsOperationComposition['recover'] = (caller, operationId, key) =>
    Effect.gen(function* () {
      const unknown: UnknownRecord = { kind: 'unknown' };
      const principal = VerifiedPrincipalContextSchema.safeParse(caller);
      const parsedOperationId = OperationIdSchema.safeParse(operationId);
      if (!principal.success || !parsedOperationId.success) return unknown;
      const definition = registry.resolve(parsedOperationId.data);
      if (
        definition === undefined ||
        definition.contract.lifecycle.recovery.kind !== 'idempotency-binding' ||
        !principalCanSeeOperation(principal.data, definition.contract) ||
        !holdsScopes(principal.data, definition.contract.access.requiredScopes)
      ) {
        return unknown;
      }
      const recovered = yield* recovery.recover({
        principal: connectionsPrincipal(principal.data),
        operationId,
        idempotencyKey: key,
      });
      if (recovered.kind !== 'recovered') return unknown;
      return {
        kind: 'recovered' as const,
        record: recordOf(recovered.recordType, recovered.recordId),
        version: versionEnvelope(recovered.version),
      };
    });

  const disclosureProfiles: Record<string, DisclosureProfileBuilder> = {};
  for (const definition of definitions) {
    disclosureProfiles[definition.contract.access.disclosureProfile] = (output) => output;
  }
  const dispatcher = makeOperationDispatcher({
    registry,
    disclosureProfiles,
    waitPollIntervalMs: 5,
    recordVersionObservers: Object.fromEntries(
      CONNECTIONS_RECORD_TYPES.map((recordType) => [
        recordType,
        (record: { readonly recordType: string; readonly recordId: string }) =>
          Effect.runPromise(recovery.observeRecordVersion(record)),
      ]),
    ),
  });

  const wait: ConnectionsOperationComposition['wait'] = (
    caller,
    record,
    lastObservedVersion,
    durationMs,
  ) =>
    Effect.gen(function* () {
      const unknown: UnknownRecord = { kind: 'unknown' };
      const recordType = record.recordType;
      if (!isConnectionsRecordType(recordType)) return unknown;
      if (!Number.isSafeInteger(durationMs) || durationMs < 1) return unknown;
      const principal = VerifiedPrincipalContextSchema.safeParse(caller);
      if (!principal.success || !holdsScopes(principal.data, [waitScopes[recordType]])) {
        return unknown;
      }
      const visibleVersion = yield* recovery.visibleVersion({
        principal: connectionsPrincipal(principal.data),
        record: { recordType, recordId: record.recordId },
      });
      if (visibleVersion === null) return unknown;
      const parsedRecord = DurableRecordReferenceSchema.safeParse(
        recordOf(recordType, record.recordId),
      );
      const parsedVersion = RecordVersionSchema.safeParse(
        versionEnvelope(lastObservedVersion.value),
      );
      if (!parsedRecord.success || !parsedVersion.success) return unknown;
      return yield* dispatcher.waitForRecordVersion({
        record: parsedRecord.data,
        lastObservedVersion: parsedVersion.data,
        durationMs: Math.min(durationMs, waitMaximumDurationMs),
      });
    });

  return { definitions, recover, wait };
};
