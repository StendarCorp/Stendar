import { requireGrantEvidence } from '@stendar/control/contracts';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  outcomesByKind,
  defineOperation,
  grantsReversedBy,
  reversedBy,
} from '@stendar/control/contracts';
import {
  DurableRecordReferenceWireSchema,
  RecordVersionSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type { FulfillResult, Fulfillment } from '../fulfillment-programs.js';
import {
  CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE,
  CONNECTION_KEY_NAME_MAXIMUM_CHARACTERS,
  CONNECTION_RECORD_TYPE,
  ConnectionsIdempotencyBindingSchema,
  CONNECTIONS_DISCONNECT_OPERATION,
  ENROLLMENT_REQUEST_FULFILL_OPERATION,
  EnrollmentClaimIdSchema,
  EnrollmentRequestIdSchema,
  EnrollmentRequestSchema,
  FULFILLMENT_FAILURES,
  SETTLEMENT_ASSETS,
} from '../index.js';
import type { ConnectionReads } from '../read-programs.js';
import {
  accessFor,
  connectionView,
  connectionsPrincipal,
  contractBase,
  durableExecution,
  durableLifecycle,
} from './shared.js';

const privateKeyPemMaximumCharacters = 8_192;

type RejectionReason<Result> = Result extends {
  readonly kind: 'rejected';
  readonly reason: infer Reason;
}
  ? Reason
  : never;

const fulfillRejections = [
  'idempotency_conflict',
  'clock_uncertain',
  'unknown',
  'not_pending',
  'wrong_request_kind',
  'rail_not_allowed_in_lineage',
  'claim_unknown',
  'claim_expired',
  'claim_not_owned',
  'custody_unavailable',
] as const satisfies readonly RejectionReason<FulfillResult>[];

const fulfillInput = z
  .object({
    idempotencyKey: ConnectionsIdempotencyBindingSchema.shape.idempotencyKey,
    callerRequestId: ConnectionsIdempotencyBindingSchema.shape.callerRequestId,
    requestId: EnrollmentRequestIdSchema,
    claimId: EnrollmentClaimIdSchema,
    keyName: z.string().min(1).max(CONNECTION_KEY_NAME_MAXIMUM_CHARACTERS),
    privateKeyPem: z.string().min(1).max(privateKeyPemMaximumCharacters),
    confirmedSettlementAsset: z.enum(SETTLEMENT_ASSETS).optional(),
    acceptWithdrawalRisk: z.boolean().optional(),
  })
  .strict();

const referenceTo = <RecordType extends string>(recordType: RecordType) =>
  DurableRecordReferenceWireSchema.extend({ recordType: z.literal(recordType) }).strict();

export const enrollmentRequestFulfillContract = {
  ...contractBase(
    ENROLLMENT_REQUEST_FULFILL_OPERATION,
    'Fulfill a claimed new-connection enrollment request with a provider key that custody imports and the connector verifies before the connection becomes active, refusing a key that can transfer funds unless the human accepts the withdrawal risk, and marking the first live connection of the installation for the one-time risk notice',
    fulfillInput,
    z.union([
      z
        .object({
          kind: z.literal('accepted'),
          record: referenceTo(CONNECTION_RECORD_TYPE),
          version: RecordVersionSchema,
          connection: connectionView,
          replayed: z.boolean(),
          riskNotice: z.boolean(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('failed'),
          reason: z.enum(FULFILLMENT_FAILURES),
          record: referenceTo(CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE),
          request: EnrollmentRequestSchema,
        })
        .strict(),
      z.object({ kind: z.literal('rejected'), reason: z.enum(fulfillRejections) }).strict(),
    ]),
    ['operation-reference.v1', 'durable-record-reference.v1', 'record-version.v1'],
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    failed: 'refused' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'authority-change' as const },
  authorityEffect: grantsReversedBy(reversedBy(CONNECTIONS_DISCONNECT_OPERATION)),
  access: {
    ...accessFor(ENROLLMENT_REQUEST_FULFILL_OPERATION, 'human', 'human-session', []),
    secretInputFields: ['privateKeyPem'],
  },
  lifecycle: durableLifecycle('not-applicable'),
};

interface RequestedConnection {
  readonly workspaceId: string;
  readonly connectorId: string;
  readonly rail: string;
  readonly label: string | null;
}

export const fulfillsRequestedConnection = (
  requested: RequestedConnection,
  answer: z.output<typeof enrollmentRequestFulfillContract.output>,
): boolean => {
  if (answer.kind === 'rejected') return true;
  const answered: RequestedConnection =
    answer.kind === 'accepted' ? answer.connection : answer.request;
  return (
    answered.workspaceId === requested.workspaceId &&
    answered.connectorId === requested.connectorId &&
    answered.rail === requested.rail &&
    answered.label === requested.label
  );
};

export const fulfillmentOperationScopeSources = [enrollmentRequestFulfillContract] as const;

const recordOf = <RecordType extends string>(recordType: RecordType, recordId: string) => ({
  revision: 'durable-record-reference.v1' as const,
  kind: 'durable-record-reference' as const,
  recordType,
  recordId,
});

const versionEnvelope = (value: number) => ({
  revision: 'record-version.v1' as const,
  kind: 'record-version' as const,
  value,
});

export const createFulfillmentOperations = (dependencies: {
  readonly fulfillment: Fulfillment;
  readonly reads: ConnectionReads;
  readonly contractDigest: (operationId: string) => string;
}) => {
  const { fulfillment, reads, contractDigest } = dependencies;

  const fulfill = defineOperation({
    contract: enrollmentRequestFulfillContract,
    handler: async (input, context, grant) => {
      const principal = connectionsPrincipal(VerifiedPrincipalContextSchema.parse(context));
      if (principal.kind !== 'human') {
        throw new TypeError('enrollment request fulfillment is a human operation');
      }
      const result = await Effect.runPromise(
        fulfillment.fulfill({
          grant: requireGrantEvidence(grant),
          principal,
          requestId: input.requestId,
          claimId: input.claimId,
          keyName: input.keyName,
          privateKeyPem: input.privateKeyPem,
          idempotencyKey: input.idempotencyKey,
          callerRequestId: input.callerRequestId,
          operationContractDigest: contractDigest(ENROLLMENT_REQUEST_FULFILL_OPERATION),
          confirmedSettlementAsset: input.confirmedSettlementAsset ?? null,
          acceptWithdrawalRisk: input.acceptWithdrawalRisk === true,
        }),
      );
      if (result.kind === 'rejected') return { kind: 'rejected' as const, reason: result.reason };
      if (result.kind === 'failed') {
        return {
          kind: 'failed' as const,
          reason: result.reason,
          record: recordOf(CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE, result.request.requestId),
          request: result.request,
        };
      }
      const view = await Effect.runPromise(
        reads.read({ principal, connectionId: result.connection.connectionId }),
      );
      if (view.kind !== 'human') {
        throw new TypeError('the fulfilled connection is not visible to its human');
      }
      return {
        kind: 'accepted' as const,
        record: recordOf(CONNECTION_RECORD_TYPE, view.connection.connectionId),
        version: versionEnvelope(view.connection.version),
        connection: view.connection,
        replayed: result.kind === 'replayed',
        riskNotice: result.riskNotice,
      };
    },
  });

  return [fulfill];
};
