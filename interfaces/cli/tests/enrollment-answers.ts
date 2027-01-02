import type { EnrollmentRequest } from '@stendar/connections';

const requestRecordType = 'connection-enrollment-request';

const recordOf = (recordType: string, recordId: string) => ({
  revision: 'durable-record-reference.v1',
  kind: 'durable-record-reference',
  recordType,
  recordId,
});

const versionOf = (value: number) => ({
  revision: 'record-version.v1',
  kind: 'record-version',
  value,
});

export const enrollmentRequestRecord = (
  requestId: string,
  change: { readonly [Field in keyof EnrollmentRequest]?: unknown } = {},
) => ({
  requestId,
  workspaceId: 'workspace-1',
  kind: 'new_connection',
  connectorId: 'coinbase-advanced-trade',
  rail: 'live_rail',
  label: null,
  targetConnectionId: null,
  requesterKind: 'agent',
  requesterId: 'agent-1',
  state: 'pending',
  activeClaimId: null,
  lastFailureReason: null,
  fulfilledConnectionId: null,
  createdAt: '2026-11-07T10:00:00.000Z',
  expiresAt: '2026-11-07T11:00:00.000Z',
  expiresAtMilliseconds: Date.parse('2026-11-07T11:00:00.000Z'),
  updatedAt: '2026-11-07T10:00:00.000Z',
  version: 1,
  ...change,
});

export const enrollmentRequestVisible = (requestId: string) => ({
  kind: 'visible',
  request: enrollmentRequestRecord(requestId),
});

export const enrollmentRequestAccepted = (requestId: string) => ({
  kind: 'accepted',
  record: recordOf(requestRecordType, requestId),
  version: versionOf(1),
  request: enrollmentRequestRecord(requestId),
  replayed: false,
});

export const enrollmentRequestCreated = (requestId: string) => ({
  ...enrollmentRequestAccepted(requestId),
  setupGuideUrl: 'https://stendar.com/docs/connect-coinbase',
});

export const enrollmentRequestClaimed = (requestId: string, claimId: string) => ({
  kind: 'accepted',
  record: recordOf(requestRecordType, requestId),
  version: versionOf(2),
  claim: { claimId, requestId, state: 'active', expiresAt: '2026-11-07T10:10:00.000Z' },
  replayed: false,
});

export const connectionHumanView = (
  connectionId: string,
  warnings: readonly string[],
  settlementAsset: 'USD' | 'USDC' = 'USD',
) => ({
  connectionId,
  workspaceId: 'workspace-1',
  connectorId: 'coinbase-advanced-trade',
  connectorRevision: 1,
  rail: 'live_rail',
  label: null,
  accountBinding: {
    providerAccountRef: 'portfolio-1',
    accountKind: 'DEFAULT',
    booksAccountId: 'coinbase:live:portfolio-1',
  },
  settlementAsset,
  credential: { algorithm: 'ecdsa-p256' },
  permissions: {
    canView: true,
    canTrade: true,
    canTransfer: warnings.includes('key_can_transfer'),
    observedAt: '2026-11-07T10:00:01.000Z',
  },
  warnings,
  transferOverride: warnings.includes('key_can_transfer'),
  state: 'active',
  blockedReason: null,
  createdAt: '2026-11-07T10:00:01.000Z',
  updatedAt: '2026-11-07T10:00:01.000Z',
  version: 1,
  observation: null,
});

export const connectionFulfilled = (
  connectionId: string,
  warnings: readonly string[],
  {
    riskNotice = false,
    settlementAsset,
  }: { readonly riskNotice?: boolean; readonly settlementAsset?: 'USD' | 'USDC' } = {},
) => ({
  kind: 'accepted',
  record: recordOf('connection', connectionId),
  version: versionOf(1),
  connection: connectionHumanView(connectionId, warnings, settlementAsset),
  replayed: false,
  riskNotice,
});
