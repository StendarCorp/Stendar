import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import { compareObservationInstants } from '../contracts/index.js';
import {
  appendAuditRecord,
  makeAuditPersistence,
  type AuditPersistenceAccess,
} from '../audit/assembly.js';
import { publishObservations, type BooksPersistenceAccess } from '../books/assembly.js';
import {
  BooksPublicationInputError,
  ObservationBatchSchema,
  type ObservationBatch,
  type ObservationPublication,
} from '../books/index.js';
import type { WorkspaceId } from '../identity/index.js';
import {
  readTrustedTimeOnContext,
  type LifecyclePersistenceAccess,
} from '../lifecycle/assembly.js';
import {
  StorageTransactionError,
  type ProductDatabaseResource,
  type TransactionContext,
  type TrustedClockResource,
} from '../resources/index.js';

export const CONNECTION_OBSERVATION_PUBLISHED_EVENT_TYPE = 'books.connection-observation.published';

export interface ConnectionObservationPublicationInput {
  readonly workspaceId: WorkspaceId;
  readonly connectionId: string;
  readonly connectorId: string;
  readonly batch: ObservationBatch;
  readonly isBindingCurrent: (context: TransactionContext) => boolean;
}

export type ConnectionObservationPublicationResult =
  | {
      readonly kind: 'published';
      readonly publication: ObservationPublication;
      readonly auditRecordId: string;
    }
  | { readonly kind: 'unchanged'; readonly publication: ObservationPublication }
  | { readonly kind: 'clock_uncertain' }
  | { readonly kind: 'binding_inactive' };

export type ConnectionObservationPublisher = (
  input: ConnectionObservationPublicationInput,
) => Effect.Effect<
  ConnectionObservationPublicationResult,
  BooksPublicationInputError | StorageTransactionError
>;

type ObservationOutcomeKind = ObservationPublication['balances'][number]['kind'];

const factsAndMarkers = (batch: ObservationBatch) => [
  ...batch.accounts,
  ...batch.instruments,
  ...batch.cash,
  ...batch.holdings,
  ...(batch.balances ?? []),
  ...(batch.completeBalanceSnapshots ?? []),
];

const parseConnectionBatch = (batch: ObservationBatch, connectionId: string): ObservationBatch => {
  const parsed = ObservationBatchSchema.safeParse(batch);
  if (
    !parsed.success ||
    !factsAndMarkers(parsed.data).every((fact) => fact.provenance.bindingId === connectionId)
  ) {
    throw new BooksPublicationInputError({ reason: 'invalid_batch' });
  }
  return parsed.data;
};

const latestObservedAt = (batch: ObservationBatch): string | undefined =>
  factsAndMarkers(batch)
    .map((fact) => fact.provenance.observedAt)
    .reduce<string | undefined>(
      (latest, observedAt) =>
        latest === undefined || compareObservationInstants(observedAt, latest) === 1
          ? observedAt
          : latest,
      undefined,
    );

const outcomeCounts = (publication: ObservationPublication) => {
  const kinds: readonly ObservationOutcomeKind[] = [
    ...publication.accounts,
    ...publication.instruments,
    ...publication.cash,
    ...publication.holdings,
    ...publication.balances,
    ...publication.snapshotZeroBalances,
  ].map((outcome) => outcome.kind);
  const countOf = (kind: ObservationOutcomeKind) => kinds.filter((each) => each === kind).length;
  return {
    recorded: countOf('recorded'),
    duplicates: countOf('duplicate'),
    stale: countOf('stale'),
    contradictions: countOf('contradiction'),
  };
};

export const makeConnectionObservationPublication = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: BooksPersistenceAccess &
    AuditPersistenceAccess &
    Pick<LifecyclePersistenceAccess, 'queryRows'>;
  readonly clock: TrustedClockResource;
}): ConnectionObservationPublisher => {
  const persistence = makeAuditPersistence({
    resource: dependencies.resource,
    access: dependencies.access,
  });
  return (input) =>
    dependencies.resource.write((context) =>
      Effect.flatMap(
        readTrustedTimeOnContext(context, {
          clock: dependencies.clock,
          access: dependencies.access,
        }),
        (observation) =>
          Effect.try({
            try: (): ConnectionObservationPublicationResult => {
              if (
                observation.status !== 'trusted' ||
                !observation.timeDrivenAuthorityTransitionsAllowed
              ) {
                return { kind: 'clock_uncertain' };
              }
              if (!input.isBindingCurrent(context)) return { kind: 'binding_inactive' };
              const batch = parseConnectionBatch(input.batch, input.connectionId);
              const recordedAt = new Date(
                observation.checkpoint.wallClockMilliseconds,
              ).toISOString();
              const publication = publishObservations(context, {
                access: dependencies.access,
                batch,
                recordedAt,
              });
              const counts = outcomeCounts(publication);
              if (counts.recorded === 0 && publication.contradictionIds.length === 0) {
                return { kind: 'unchanged', publication };
              }
              const auditRecordId = `aud_${randomBytes(16).toString('hex')}`;
              appendAuditRecord(context, {
                persistence,
                record: {
                  id: auditRecordId,
                  recordedAt,
                  scope: input.workspaceId,
                  eventType: CONNECTION_OBSERVATION_PUBLISHED_EVENT_TYPE,
                  actorId: null,
                  evidence: {
                    connectionId: input.connectionId,
                    connectorId: input.connectorId,
                    executionPosture: factsAndMarkers(batch)[0]?.executionPosture,
                    observedAt: latestObservedAt(batch),
                    ...counts,
                  },
                },
              });
              return { kind: 'published', publication, auditRecordId };
            },
            catch: (cause) =>
              cause instanceof BooksPublicationInputError ||
              cause instanceof StorageTransactionError
                ? cause
                : new StorageTransactionError({ kind: 'operation-failed', cause }),
          }),
      ),
    );
};
