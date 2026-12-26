import { Effect } from 'effect';
import {
  messagingChannelCancelContract,
  messagingChannelConfirmContract,
  messagingChannelConnectContract,
  messagingChannelCredentialReplaceContract,
  messagingChannelDisconnectContract,
  messagingChannelsReadContract,
  messagingDecisionSettingsChangeContract,
  messagingDecisionSettingsReduceContract,
  relayDeviceRenameContract,
  relayDeviceRevokeContract,
  relayDisableContract,
  relayEnableContract,
  relayPairingCancelContract,
  relayPairingReadContract,
  relayPairingStartContract,
  relayStatusReadContract,
} from '@stendar/control/authority/messaging/operations';
import {
  controlChangeCreateContract,
  controlChangeCredentialReceiptContract,
  controlChangeRequestContracts,
  controlChangeSameTermsContract,
  grantsReadContract,
  issuanceSecretRevealContract,
  routesHistoryContract,
  routesListContract,
  routesReplaceContract,
} from '@stendar/control/authority/operations';
import { booksBalanceOperationScopeSources } from '@stendar/control/books/operations';
import { defineOperation, type OperationContract } from '@stendar/control/contracts';
import { makeOperationRegistry } from '@stendar/control/contracts/assembly';
import { OperationReferenceSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import { governanceOperationScopeSources } from '@stendar/control/governance/operations';
import { identityOperationScopeSources } from '@stendar/control/identity/operations';
import { ownerAssociationOperationScopeSources } from '@stendar/control/identity/owner/operations';
import { lifecyclePlaceholderOperations } from '@stendar/control/lifecycle/assembly';
import { lifecycleStatusContract } from '@stendar/control/lifecycle/operations';
import { makeDoctorPartSources } from '../../../src/composition/daemon.js';
import { auditOperationScopeSources } from '../../../src/composition/identity-governance-operations.js';
import { CONNECTION_LIFECYCLE_SCOPE_SOURCES } from '../../../src/connections/operations.js';
import { EXCHANGE_LIFECYCLE_SCOPE_SOURCES } from '../../../src/exchange-lifecycle/operations.js';

const unanswered = (): Promise<never> =>
  Promise.reject(new Error('a published operation fixture answers no invocation'));

const unread = (part: string) => () => Effect.die(`a published operation fixture reads no ${part}`);

const doctorContract = makeDoctorReadOperation({
  clock: {
    monotonicEpoch: unread('clock'),
    monotonicNow: unread('clock'),
    wallClockNow: unread('clock'),
    withCheckpoint: unread('clock'),
    readCheckpoint: unread('clock'),
  },
  sources: makeDoctorPartSources({
    systemInstall: false,
    readAgentCardApprovals: unread('agent card approvals'),
    readEnrollmentState: unread('enrollment'),
    readOwnership: unread('owner'),
    activations: [],
    readCurrentConnections: unread('connection'),
    countWaitingConnectionRequests: unread('request'),
    readMessagingChannels: unread('channel'),
    readRelayStatus: unread('relay'),
    readEmergencyStops: unread('emergency stops'),
    countAwaitingReconciliation: unread('actions'),
    readClosedLimits: unread('amounts under limits'),
    countWaitingForHuman: unread('control changes'),
    readRoutes: unread('approval routes'),
    readRestartHold: unread('restart hold'),
  }),
}).contract;

const contracts: readonly OperationContract[] = [
  controlChangeCreateContract,
  controlChangeCredentialReceiptContract,
  controlChangeSameTermsContract,
  controlChangeRequestContracts.read,
  controlChangeRequestContracts.list,
  controlChangeRequestContracts.withdraw,
  controlChangeRequestContracts.begin,
  controlChangeRequestContracts.accept,
  controlChangeRequestContracts.decline,
  controlChangeRequestContracts.retry,
  routesListContract,
  routesReplaceContract,
  routesHistoryContract,
  grantsReadContract,
  issuanceSecretRevealContract,
  messagingChannelConnectContract,
  messagingChannelConfirmContract,
  messagingChannelCancelContract,
  messagingChannelCredentialReplaceContract,
  messagingChannelDisconnectContract,
  messagingChannelsReadContract,
  messagingDecisionSettingsChangeContract,
  messagingDecisionSettingsReduceContract,
  relayEnableContract,
  relayDisableContract,
  relayStatusReadContract,
  relayPairingStartContract,
  relayPairingReadContract,
  relayPairingCancelContract,
  relayDeviceRenameContract,
  relayDeviceRevokeContract,
  lifecycleStatusContract,
  doctorContract,
  ...lifecyclePlaceholderOperations.map((operation) => operation.contract),
  ...identityOperationScopeSources,
  ...ownerAssociationOperationScopeSources,
  ...governanceOperationScopeSources,
  ...auditOperationScopeSources(),
  ...booksBalanceOperationScopeSources,
  ...EXCHANGE_LIFECYCLE_SCOPE_SOURCES,
  ...CONNECTION_LIFECYCLE_SCOPE_SOURCES,
];

const registry = makeOperationRegistry(
  contracts.map((contract) => defineOperation({ contract, handler: unanswered })),
);

export const publishedOperationIds: readonly string[] = registry.snapshot.operations.map(
  (operation) => operation.operationId,
);

export const publishedOperation = (operationId: string) => {
  const published = registry.describe(operationId);
  if (published === undefined) {
    throw new Error(`${operationId} is not a published operation contract`);
  }
  return {
    contract: OperationReferenceSchema.parse({
      revision: 'operation-reference.v1',
      kind: 'operation-reference',
      operationId: published.operationId,
      contractVersion: published.contractVersion,
      inputDigest: published.inputDigest,
      outputDigest: published.outputDigest,
      contractDigest: published.contractDigest,
    }),
    artifact: structuredClone(published.artifact),
  };
};

export const publishedExecution = (operationId: string) =>
  registry.resolve(operationId)?.contract.execution.kind;
