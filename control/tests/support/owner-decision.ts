import { humanId, type HumanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  type IdentityPersistenceAccess,
} from '@stendar/control/identity/assembly';
import {
  OWNER_PERSISTENCE_DEFINITIONS,
  establishOwner,
} from '@stendar/control/identity/owner/assembly';
import type { TransactionContext } from '@stendar/control/resources';
import type { GrantAuthorization } from '@stendar/control/contracts/assembly';
import type { OperationGrantEvidence } from '@stendar/control/contracts';
import { HumanSessionPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';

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

export const ownerGrant = (
  ownerId: HumanId | string,
  operationId: string,
  options: { readonly authorityEpoch?: number } = {},
): OperationGrantEvidence => ({
  principal: HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: String(ownerId),
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: 'fixture-runtime',
    sessionId: 'fixture-owner-session',
    authenticatedAt: '2026-09-23T00:00:00.000Z',
    authorityEpoch: options.authorityEpoch ?? 1,
    workspaceId: 'default',
    scopes: [],
  }),
  operationId,
  inputDigest: '0'.repeat(64),
});

interface FixtureDatabase {
  readonly readTransaction: (context: TransactionContext) => {
    readonly queryRows: (
      sql: string,
      parameters?: readonly unknown[],
    ) => readonly Readonly<Record<string, unknown>>[];
  };
  readonly writeTransaction: (context: TransactionContext) => {
    readonly execute: (sql: string, parameters?: readonly unknown[]) => unknown;
  };
}

export const recordFixtureOwnerOn = (
  resource: FixtureDatabase,
  context: TransactionContext,
  ownerId: HumanId | string,
) =>
  recordFixtureOwner(context, {
    access: {
      queryRows: (transaction, sql, parameters) =>
        resource.readTransaction(transaction).queryRows(sql, parameters),
      execute: (transaction, sql, parameters) => {
        resource.writeTransaction(transaction).execute(sql, parameters);
      },
    },
    ownerId: humanId(String(ownerId)),
  });

export const recordFixtureOwnerWithMember = (
  resource: FixtureDatabase,
  context: TransactionContext,
  ownerId: HumanId | string,
) => {
  for (const definition of IDENTITY_PERSISTENCE_DEFINITIONS) {
    resource.writeTransaction(context).execute(definition.createStatement);
  }
  resource
    .writeTransaction(context)
    .execute(
      "INSERT OR IGNORE INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, 'Owner', 'active', 1, '2026-09-23T00:00:00.000Z')",
      [String(ownerId)],
    );
  const recorded = resource
    .readTransaction(context)
    .queryRows(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stendar_identity_owner' AND EXISTS (SELECT 1 FROM pragma_table_info('stendar_identity_owner'))",
    );
  if (
    recorded.length > 0 &&
    resource.readTransaction(context).queryRows('SELECT 1 FROM stendar_identity_owner').length > 0
  ) {
    return;
  }
  recordFixtureOwnerOn(resource, context, ownerId);
};
