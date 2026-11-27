import { Effect } from 'effect';
import {
  createBooksBalanceReader,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import { createBooksBalanceOperations } from '@stendar/control/books/operations';
import type { ProductDatabaseResource, TrustedClockResource } from '@stendar/control/resources';
import {
  connectionOperationScopeSources,
  fulfillmentOperationScopeSources,
  makeConnectionsOperationComposition,
  requestOperationScopeSources,
  type ConnectionsPersistenceAccess,
} from '@stendar/connections/assembly';
import type { ConnectionLifecyclePrograms } from './programs.js';

export const CONNECTION_LIFECYCLE_SCOPE_SOURCES = [
  ...requestOperationScopeSources,
  ...fulfillmentOperationScopeSources,
  ...connectionOperationScopeSources,
];

export const composeConnectionLifecycleOperations = (input: {
  readonly programs: ConnectionLifecyclePrograms;
  readonly resource: ProductDatabaseResource;
  readonly access: BooksPersistenceAccess & ConnectionsPersistenceAccess;
  readonly clock: TrustedClockResource;
}) => {
  const now = () => Effect.runSync(input.clock.wallClockNow());
  const connections = makeConnectionsOperationComposition({
    programs: input.programs,
    resource: input.resource,
    access: input.access,
    now,
  });
  return {
    definitions: [
      ...connections.definitions,
      ...createBooksBalanceOperations({
        reads: createBooksBalanceReader({ resource: input.resource, access: input.access }),
        now,
      }),
    ],
    recover: connections.recover,
    wait: connections.wait,
  };
};
