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
  observesItself,
  recordsOneConnection,
  recordsOneFailure,
  recordsOneRequest,
  statesOneExpiry,
} from '@stendar/connections/assembly';
import { clientOperation } from '../operation.js';
import { isOneOf } from './comparisons.js';
import { page } from './reasons.js';

export const connectionOperations = {
  createRequest: clientOperation(enrollmentRequestCreateContract, {
    accepted: {
      asked: {
        kind: (kind, { request }) => request.kind === kind,
        connectorId: (connectorId, { request }) => request.connectorId === connectorId,
        rail: (rail, { request }) => request.rail === rail,
        label: (label, { request }) => request.label === (label ?? null),
        targetConnectionId: (connectionId, { request }) =>
          request.targetConnectionId === (connectionId ?? null),
        validityMilliseconds: (validity, { request }) =>
          validity === undefined ||
          request.expiresAtMilliseconds - Date.parse(request.createdAt) === validity,
      },
      itself: recordsOneRequest,
    },
    rejected: 'names-no-subject',
  }),
  readRequest: clientOperation(enrollmentRequestReadContract, {
    visible: {
      asked: { requestId: (requestId, { request }) => request.requestId === requestId },
      itself: ({ request }) => statesOneExpiry(request),
    },
    unknown: 'names-no-subject',
  }),
  listRequests: clientOperation(enrollmentRequestListContract, {
    listed: {
      asked: {
        ...page,
        states: (states, { items }) =>
          isOneOf(
            states,
            items.map(({ state }) => state),
          ),
      },
      itself: ({ items }) => items.every(statesOneExpiry),
    },
    'invalid-request': 'names-no-subject',
  }),
  withdrawRequest: clientOperation(enrollmentRequestWithdrawContract, {
    accepted: {
      asked: { requestId: (requestId, { request }) => request.requestId === requestId },
      itself: (output) => recordsOneRequest(output) && output.request.state === 'withdrawn',
    },
    rejected: 'names-no-subject',
  }),
  claimRequest: clientOperation(enrollmentRequestClaimContract, {
    accepted: {
      asked: {
        requestId: (requestId, { record, claim }) =>
          record.recordId === requestId && claim.requestId === requestId,
      },
      itself: 'states-no-fact-twice',
    },
    rejected: 'names-no-subject',
  }),
  declineRequest: clientOperation(enrollmentRequestDeclineContract, {
    accepted: {
      asked: { requestId: acceptsDeclineOf },
      itself: ({ request }) => statesOneExpiry(request),
    },
    rejected: 'names-no-subject',
  }),
  fulfillRequest: clientOperation(enrollmentRequestFulfillContract, {
    accepted: {
      asked: {
        requestId: 'not-repeated',
        claimId: 'not-repeated',
        keyName: 'not-repeated',
        privateKeyPem: 'not-repeated',
        confirmedSettlementAsset: (asset, { connection }) =>
          asset === undefined || connection.settlementAsset === asset,
        acceptWithdrawalRisk: (accepted, { connection }) =>
          accepted === true || !connection.transferOverride,
      },
      itself: recordsOneConnection,
    },
    failed: {
      asked: {
        requestId: (requestId, { record, request }) =>
          record.recordId === requestId && request.requestId === requestId,
        claimId: 'not-repeated',
        keyName: 'not-repeated',
        privateKeyPem: 'not-repeated',
        confirmedSettlementAsset: 'not-repeated',
        acceptWithdrawalRisk: 'not-repeated',
      },
      itself: recordsOneFailure,
    },
    rejected: 'names-no-subject',
  }),
  read: clientOperation(connectionReadContract, {
    visible: {
      asked: {
        connectionId: (connectionId, { connection }) => connection.connectionId === connectionId,
      },
      itself: ({ connection }) => observesItself(connection),
    },
    unknown: 'names-no-subject',
  }),
  list: clientOperation(connectionListContract, {
    listed: { asked: page, itself: ({ items }) => items.every(observesItself) },
    'invalid-request': 'names-no-subject',
  }),
  observe: clientOperation(connectionObserveContract, {
    accepted: {
      asked: { connectionId: (connectionId, { record }) => record.recordId === connectionId },
      itself: 'states-no-fact-twice',
    },
    rejected: 'names-no-subject',
  }),
  disconnect: clientOperation(connectionDisconnectContract, {
    accepted: {
      asked: {
        connectionId: (connectionId, { connection }) => connection.connectionId === connectionId,
        acknowledgeOutstanding: 'not-repeated',
      },
      itself: (output) =>
        recordsOneConnection(output) && output.connection.state === 'disconnected',
    },
    rejected: {
      asked: { connectionId: 'not-repeated', acknowledgeOutstanding: 'guards-the-change' },
      itself: (output) => !('actions' in output) || output.openActionCount >= output.actions.length,
    },
  }),
} as const;
