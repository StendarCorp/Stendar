import type { AnyClientOperation } from '../operation.js';
import { actionOperations } from './actions.js';
import { proposalOperations, settingsOperations } from './approvals.js';
import { auditOperations } from './audit.js';
import { booksOperations } from './books.js';
import { connectionOperations } from './connections.js';
import { controlChangeOperations, routeOperations } from './control-changes.js';
import { doctorOperations } from './doctor.js';
import { emergencyOperations } from './emergency.js';
import { exchangeOperations } from './exchange.js';
import { governanceOperations, lifecycleOperations } from './governance.js';
import { identityOperations, ownerOperations } from './identity.js';
import { messagingOperations, relayOperations } from './messaging.js';

export const operations = {
  actions: actionOperations,
  audit: auditOperations,
  books: booksOperations,
  connections: connectionOperations,
  controlChanges: controlChangeOperations,
  doctor: doctorOperations,
  emergency: emergencyOperations,
  exchange: exchangeOperations,
  governance: governanceOperations,
  identity: identityOperations,
  lifecycle: lifecycleOperations,
  messaging: messagingOperations,
  owner: ownerOperations,
  proposals: proposalOperations,
  relay: relayOperations,
  routes: routeOperations,
  settings: settingsOperations,
} as const;

export const clientOperations: readonly AnyClientOperation[] = Object.values(operations).flatMap(
  (family) => Object.values<AnyClientOperation>(family),
);

const byOperationId: ReadonlyMap<string, AnyClientOperation> = new Map(
  clientOperations.map((operation) => [operation.contract.operationId, operation]),
);

export const clientOperationFor = (operationId: string): AnyClientOperation | undefined =>
  byOperationId.get(operationId);
