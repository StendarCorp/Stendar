import {
  acceptsDeclineOf,
  connectionDisconnectContract,
  connectionListContract,
  connectionObserveContract,
  connectionReadContract,
  enrollmentRequestClaimContract,
  enrollmentRequestCreateContract,
  enrollmentRequestDeclineContract,
  enrollmentRequestFulfillContract,
  enrollmentRequestListContract,
  enrollmentRequestReadContract,
  enrollmentRequestWithdrawContract,
} from '@stendar/connections/assembly';
import { clientOperation } from '../operation.js';
import { isOneOf } from './comparisons.js';

interface RecordedRequest {
  readonly record: { readonly recordId: string };
  readonly version: { readonly value: number };
  readonly request: { readonly requestId: string; readonly version: number };
}

const recordsItsOwnRequest = ({ record, version, request }: RecordedRequest): boolean =>
  record.recordId === request.requestId && version.value === request.version;

export const connectionOperations = {
  createRequest: clientOperation(enrollmentRequestCreateContract, {
    accepted: (asked, output) =>
      recordsItsOwnRequest(output) &&
      output.request.kind === asked.kind &&
      output.request.connectorId === asked.connectorId &&
      output.request.rail === asked.rail &&
      output.request.label === (asked.label ?? null) &&
      output.request.targetConnectionId ===
        (asked.kind === 'credential_replacement' ? asked.targetConnectionId : null),
    rejected: 'names-no-subject',
  }),
  readRequest: clientOperation(enrollmentRequestReadContract, {
    visible: (asked, { request }) => request.requestId === asked.requestId,
    unknown: 'names-no-subject',
  }),
  listRequests: clientOperation(enrollmentRequestListContract, {
    listed: ({ states }, { items }) =>
      isOneOf(
        states,
        items.map(({ state }) => state),
      ),
    'invalid-request': 'asks-about-no-subject',
  }),
  withdrawRequest: clientOperation(enrollmentRequestWithdrawContract, {
    accepted: (asked, output) =>
      recordsItsOwnRequest(output) &&
      output.request.requestId === asked.requestId &&
      output.request.state === 'withdrawn',
    rejected: 'names-no-subject',
  }),
  claimRequest: clientOperation(enrollmentRequestClaimContract, {
    accepted: (asked, { record, claim }) =>
      record.recordId === asked.requestId && claim.requestId === asked.requestId,
    rejected: 'names-no-subject',
  }),
  declineRequest: clientOperation(enrollmentRequestDeclineContract, {
    accepted: (asked, output) => acceptsDeclineOf(asked.requestId, output),
    rejected: 'names-no-subject',
  }),
  fulfillRequest: clientOperation(enrollmentRequestFulfillContract, {
    accepted: 'names-another-subject',
    failed: (asked, { record, request }) =>
      record.recordId === asked.requestId && request.requestId === asked.requestId,
    rejected: 'names-no-subject',
  }),
  read: clientOperation(connectionReadContract, {
    visible: (asked, { connection }) => connection.connectionId === asked.connectionId,
    unknown: 'names-no-subject',
  }),
  list: clientOperation(connectionListContract, {
    listed: 'asks-about-no-subject',
    'invalid-request': 'asks-about-no-subject',
  }),
  observe: clientOperation(connectionObserveContract, {
    accepted: (asked, { record }) => record.recordId === asked.connectionId,
    rejected: 'names-no-subject',
  }),
  disconnect: clientOperation(connectionDisconnectContract, {
    accepted: (asked, { record, connection }) =>
      record.recordId === asked.connectionId &&
      connection.connectionId === asked.connectionId &&
      connection.state === 'disconnected',
    rejected: (_asked, output) =>
      !('actions' in output) || output.openActionCount >= output.actions.length,
  }),
} as const;
