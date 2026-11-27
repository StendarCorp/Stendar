import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import {
  appendAuditRecord,
  makeAuditPersistence,
  type AuditPersistenceAccess,
} from '../audit/assembly.js';
import {
  CONNECTOR_REVISION_RECORDED_EVENT_TYPE,
  ConnectorRevisionDigestConflict,
  recordConnectorRevisions,
  type ConnectorsPersistenceAccess,
} from '../connectors/assembly.js';
import type { ConnectorDefinitionDescriptor } from '../connectors/index.js';
import { DEFAULT_WORKSPACE_ID } from '../identity/index.js';
import {
  readTrustedTimeOnContext,
  type LifecyclePersistenceAccess,
} from '../lifecycle/assembly.js';
import {
  StorageTransactionError,
  type ProductDatabaseResource,
  type TrustedClockResource,
} from '../resources/index.js';

export const makeConnectorRevisionRecording = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectorsPersistenceAccess &
    AuditPersistenceAccess &
    Pick<LifecyclePersistenceAccess, 'queryRows'>;
  readonly clock: TrustedClockResource;
}) => {
  const persistence = makeAuditPersistence({
    resource: dependencies.resource,
    access: dependencies.access,
  });
  return (
    descriptors: readonly ConnectorDefinitionDescriptor[],
  ): Effect.Effect<
    { readonly recorded: readonly ConnectorDefinitionDescriptor[] },
    ConnectorRevisionDigestConflict | StorageTransactionError
  > =>
    dependencies.resource.write((context) =>
      Effect.flatMap(
        readTrustedTimeOnContext(context, {
          clock: dependencies.clock,
          access: dependencies.access,
        }),
        (observation) =>
          Effect.try({
            try: () => {
              const recordedAt = new Date(
                observation.checkpoint.wallClockMilliseconds,
              ).toISOString();
              const result = recordConnectorRevisions(context, {
                access: dependencies.access,
                descriptors,
                recordedAt,
              });
              for (const descriptor of result.recorded) {
                appendAuditRecord(context, {
                  persistence,
                  record: {
                    id: `aud_${randomBytes(16).toString('hex')}`,
                    recordedAt,
                    scope: DEFAULT_WORKSPACE_ID,
                    eventType: CONNECTOR_REVISION_RECORDED_EVENT_TYPE,
                    actorId: null,
                    evidence: {
                      connectorId: descriptor.connectorId,
                      revision: descriptor.revision,
                      definitionDigest: descriptor.definitionDigest,
                    },
                  },
                });
              }
              return result;
            },
            catch: (cause) =>
              cause instanceof ConnectorRevisionDigestConflict ||
              cause instanceof StorageTransactionError
                ? cause
                : new StorageTransactionError({ kind: 'operation-failed', cause }),
          }),
      ),
    );
};
