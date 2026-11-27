import type { TransactionContext } from '@stendar/control/resources';
import type { ConnectionId } from '@stendar/connections';
import {
  disconnectConnection,
  type ConnectionsPersistenceAccess,
} from '@stendar/connections/assembly';

declare const context: TransactionContext;
declare const access: ConnectionsPersistenceAccess;
declare const connectionId: ConnectionId;
const write = { access, connectionId, recordedAt: '2026-11-23T00:00:00.000Z' };

export const unchecked = disconnectConnection(context, write);
