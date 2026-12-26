import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import {
  appendAuditRecord,
  auditRecordNames,
  makeAuditPersistence,
  type AuditPersistenceAccess,
} from '../audit/assembly.js';
import type { IdentityPersistenceAccess } from '../identity/assembly.js';
import { DEFAULT_WORKSPACE_ID } from '../identity/index.js';
import {
  OWNER_ESTABLISHED_EVENT_TYPE,
  OWNER_FACT_ID,
  readOwnership,
} from '../identity/owner/assembly.js';
import {
  readTrustedTimeOnContext,
  type LifecyclePersistenceAccess,
} from '../lifecycle/assembly.js';
import { recordedInstant } from '../lifecycle/index.js';
import {
  StorageTransactionError,
  type ProductDatabaseResource,
  type TrustedClockResource,
} from '../resources/index.js';

export type UpgradeOwnerRecord =
  | { readonly kind: 'recorded'; readonly ownerId: string }
  | { readonly kind: 'already-recorded' }
  | { readonly kind: 'not-set-by-upgrade' };

export const makeUpgradeOwnerRecording = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess &
    AuditPersistenceAccess &
    Pick<LifecyclePersistenceAccess, 'queryRows'>;
  readonly clock: TrustedClockResource;
}): Effect.Effect<UpgradeOwnerRecord, StorageTransactionError> => {
  const persistence = makeAuditPersistence({
    resource: dependencies.resource,
    access: dependencies.access,
  });
  return dependencies.resource.write((context) =>
    Effect.flatMap(
      readTrustedTimeOnContext(context, {
        clock: dependencies.clock,
        access: dependencies.access,
      }),
      (observation) =>
        Effect.try({
          try: (): UpgradeOwnerRecord => {
            const ownership = readOwnership(context, dependencies.access);
            if (ownership.kind !== 'confirmed' || ownership.establishedBy !== 'upgrade') {
              return { kind: 'not-set-by-upgrade' };
            }
            const ownerId = String(ownership.ownerId);
            if (
              auditRecordNames(context, {
                access: dependencies.access,
                eventType: OWNER_ESTABLISHED_EVENT_TYPE,
                evidenceField: 'ownerId',
                value: ownerId,
              })
            ) {
              return { kind: 'already-recorded' };
            }
            appendAuditRecord(context, {
              persistence,
              record: {
                id: `aud_${randomBytes(16).toString('hex')}`,
                recordedAt: recordedInstant(observation),
                scope: DEFAULT_WORKSPACE_ID,
                eventType: OWNER_ESTABLISHED_EVENT_TYPE,
                actorId: null,
                evidence: {
                  fact: OWNER_FACT_ID,
                  ownerId,
                  ownerAssociationId: ownership.association.id,
                  establishedBy: 'upgrade',
                },
              },
            });
            return { kind: 'recorded', ownerId };
          },
          catch: (cause) =>
            cause instanceof StorageTransactionError
              ? cause
              : new StorageTransactionError({ kind: 'operation-failed', cause }),
        }),
    ),
  );
};
