import type { HumanId } from '@stendar/control/identity';
import type { IdentityPersistenceAccess } from '@stendar/control/identity/assembly';
import {
  OWNER_PERSISTENCE_DEFINITIONS,
  establishOwner,
} from '@stendar/control/identity/owner/assembly';
import type { TransactionContext } from '@stendar/control/resources';
import type { GrantAuthorization } from '@stendar/control/contracts/assembly';

export const ownerDecidesEveryGrant: GrantAuthorization = (request) =>
  Promise.resolve({
    kind: 'owner-decision',
    operationId: request.operationId,
    inputDigest: request.inputDigest,
  });

export const recordFixtureOwner = (
  context: TransactionContext,
  input: { readonly access: IdentityPersistenceAccess; readonly ownerId: HumanId },
) => {
  for (const definition of OWNER_PERSISTENCE_DEFINITIONS) {
    if (!definition.createStatement.startsWith('INSERT')) {
      input.access.execute(context, definition.createStatement);
    }
  }
  return establishOwner(context, {
    access: input.access,
    ownerId: input.ownerId,
    establishedBy: 'enrollment',
    establishedAt: '2026-09-23T00:00:00.000Z',
  });
};
