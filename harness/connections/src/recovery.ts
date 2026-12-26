import { Effect } from 'effect';
import {
  damaged,
  type ProductDatabaseResource,
  type StorageTransactionError,
} from '@stendar/control/resources';
import { readEnrollmentClaim } from './claims.js';
import { lookupConnectionsIdempotencyBinding } from './idempotency.js';
import {
  CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE,
  CONNECTION_RECORD_TYPE,
  CONNECTIONS_DISCONNECT_OPERATION,
  CONNECTIONS_OBSERVE_OPERATION,
  ConnectionIdSchema,
  ENROLLMENT_REQUEST_CLAIM_OPERATION,
  ENROLLMENT_REQUEST_FULFILL_OPERATION,
  ConnectionsStoredFactError,
  EnrollmentRequestIdSchema,
  type ConnectionsIdempotencyTarget,
  type ConnectionsPrincipal,
} from './index.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import type { ConnectionReads } from './read-programs.js';
import {
  enrollmentRequestOperationIds,
  requesterOf,
  type EnrollmentRequests,
} from './request-programs.js';
import { readEnrollmentRequest } from './requests.js';

export const CONNECTIONS_RECORD_TYPES = [
  CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE,
  CONNECTION_RECORD_TYPE,
] as const;

type TargetKind = ConnectionsIdempotencyTarget['kind'];

const targetKindsByOperation = new Map<string, readonly TargetKind[]>([
  ...enrollmentRequestOperationIds.map(
    (operationId) => [operationId, ['enrollment_request']] as const,
  ),
  [ENROLLMENT_REQUEST_CLAIM_OPERATION, ['claim']],
  [ENROLLMENT_REQUEST_FULFILL_OPERATION, ['enrollment_request', 'connection']],
  [CONNECTIONS_OBSERVE_OPERATION, ['connection']],
  [CONNECTIONS_DISCONNECT_OPERATION, ['connection']],
]);

export const recoversOperation = (operationId: string): boolean =>
  targetKindsByOperation.has(operationId);

export type ConnectionsRecordType = (typeof CONNECTIONS_RECORD_TYPES)[number];

export const isConnectionsRecordType = (recordType: string): recordType is ConnectionsRecordType =>
  CONNECTIONS_RECORD_TYPES.some((candidate) => candidate === recordType);

export interface ConnectionsRecordReference {
  readonly recordType: ConnectionsRecordType;
  readonly recordId: string;
}

export type ConnectionsRecoveryResult =
  | ({ readonly kind: 'recovered'; readonly version: number } & ConnectionsRecordReference)
  | { readonly kind: 'unknown' };

export interface ConnectionsRecovery {
  readonly recover: (input: {
    readonly principal: ConnectionsPrincipal;
    readonly operationId: string;
    readonly idempotencyKey: string;
  }) => Effect.Effect<ConnectionsRecoveryResult, StorageTransactionError>;
  readonly visibleVersion: (input: {
    readonly principal: ConnectionsPrincipal;
    readonly record: ConnectionsRecordReference;
  }) => Effect.Effect<number | null, StorageTransactionError>;
  readonly observeRecordVersion: (record: {
    readonly recordType: string;
    readonly recordId: string;
  }) => Effect.Effect<number, StorageTransactionError>;
}

export const makeConnectionsRecovery = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly requests: Pick<EnrollmentRequests, 'read'>;
  readonly reads: Pick<ConnectionReads, 'read' | 'currentVersion'>;
}): ConnectionsRecovery => {
  const { resource, access, requests, reads } = dependencies;

  const boundRecord = (input: Parameters<ConnectionsRecovery['recover']>[0]) =>
    resource.read((context) =>
      Effect.sync((): ConnectionsRecordReference | null => {
        const binding = lookupConnectionsIdempotencyBinding(context, {
          access,
          principal: requesterOf(input.principal),
          workspaceId: input.principal.workspaceId,
          operationId: input.operationId,
          idempotencyKey: input.idempotencyKey,
        });
        if (binding === null) return null;
        const target = binding.target;
        if (targetKindsByOperation.get(input.operationId)?.includes(target.kind) !== true) {
          throw damaged(
            context,
            'repeated request',
            new ConnectionsStoredFactError({
              fact: 'idempotency_binding',
              id: input.idempotencyKey,
            }),
          );
        }
        switch (target.kind) {
          case 'enrollment_request':
            return { recordType: CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE, recordId: target.id };
          case 'claim': {
            const claim = readEnrollmentClaim(context, { access, claimId: target.id });
            if (claim === null) {
              throw damaged(
                context,
                'repeated request',
                new ConnectionsStoredFactError({
                  fact: 'idempotency_binding',
                  id: input.idempotencyKey,
                }),
              );
            }
            return {
              recordType: CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE,
              recordId: claim.requestId,
            };
          }
          case 'connection':
            return { recordType: CONNECTION_RECORD_TYPE, recordId: target.id };
          default: {
            const unexpected: never = target;
            throw new TypeError(`unexpected idempotency target: ${JSON.stringify(unexpected)}`);
          }
        }
      }),
    );

  const visibleVersion: ConnectionsRecovery['visibleVersion'] = ({ principal, record }) =>
    record.recordType === CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE
      ? Effect.map(
          requests.read({ principal, requestId: record.recordId }),
          (request) => request?.version ?? null,
        )
      : Effect.map(reads.read({ principal, connectionId: record.recordId }), (connection) =>
          connection.kind === 'unknown' ? null : connection.connection.version,
        );

  const recover: ConnectionsRecovery['recover'] = (input) =>
    Effect.gen(function* () {
      const record = yield* boundRecord(input);
      if (record === null) return { kind: 'unknown' as const };
      const version = yield* visibleVersion({ principal: input.principal, record });
      return version === null
        ? { kind: 'unknown' as const }
        : { kind: 'recovered' as const, ...record, version };
    });

  const observeRecordVersion: ConnectionsRecovery['observeRecordVersion'] = (record) => {
    if (record.recordType === CONNECTION_RECORD_TYPE) {
      const connectionId = ConnectionIdSchema.safeParse(record.recordId);
      if (!connectionId.success) {
        return Effect.die(new TypeError('the connection record ID is not valid'));
      }
      return Effect.map(
        reads.currentVersion({ connectionId: connectionId.data }),
        (version) => version ?? 0,
      );
    }
    if (record.recordType !== CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE) {
      return Effect.die(new TypeError(`connections owns no record type ${record.recordType}`));
    }
    const requestId = EnrollmentRequestIdSchema.safeParse(record.recordId);
    if (!requestId.success) {
      return Effect.die(new TypeError('the enrollment request record ID is not valid'));
    }
    return resource.read((context) =>
      Effect.sync(
        () => readEnrollmentRequest(context, { access, requestId: requestId.data })?.version ?? 0,
      ),
    );
  };

  return { recover, visibleVersion, observeRecordVersion };
};
