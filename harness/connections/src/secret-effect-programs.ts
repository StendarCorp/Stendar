import { Effect } from 'effect';
import type { AuditRecordInput } from '@stendar/control/audit';
import { DEFAULT_WORKSPACE_ID } from '@stendar/control/identity';
import {
  leaveSecretEffectForRecovery,
  secretEffectRecoveryStep,
  type ImportedSigningKey,
  type ProductDatabaseResource,
  type ProtectedSecretAlreadyExists,
  type ProtectedSecretHandleCustody,
  type ResourceUnavailable,
  type SecretEffectRecoveryStep,
  type StorageTransactionError,
  type TransactionContext,
  type UnsupportedKeyAlgorithm,
} from '@stendar/control/resources';
import {
  CONNECTIONS_AUDIT_EVENTS,
  CredentialHandleSchema,
  EnrollmentRequestIdSchema,
  SecretEffectIdSchema,
  type ConnectionsAuditAppend,
  type ConnectionsTrustedTime,
  type CredentialHandle,
  type SecretEffectId,
  type SecretEffectRecord,
} from './index.js';
import { generateCredentialHandle, generateSecretEffectId, randomHex } from './identifiers.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import { isCredentialHandleReferenced } from './records.js';
import {
  listUnfinishedSecretEffects,
  markSecretEffectApplied,
  markSecretEffectRemoved,
  recordSecretEffectIntent,
  requireSecretEffect,
} from './secret-effects.js';

export interface SecretEffectRecoveryReport {
  readonly applied: number;
  readonly removed: number;
  readonly failed: number;
}

export interface SecretEffects {
  readonly intendImport: (input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly actorId: string;
  }) => Effect.Effect<
    { readonly secretEffectId: SecretEffectId; readonly handle: CredentialHandle },
    StorageTransactionError
  >;
  readonly importKey: (input: {
    readonly handle: string;
    readonly privateKeyPem: string;
  }) => Effect.Effect<
    ImportedSigningKey,
    UnsupportedKeyAlgorithm | ProtectedSecretAlreadyExists | ResourceUnavailable
  >;
  readonly removeHandle: (input: {
    readonly secretEffectId: string;
  }) => Effect.Effect<void, ResourceUnavailable | StorageTransactionError>;
  readonly recoverAtStartup: () => Effect.Effect<
    SecretEffectRecoveryReport,
    ResourceUnavailable | StorageTransactionError
  >;
  readonly retryRemovals: () => Effect.Effect<void, ResourceUnavailable | StorageTransactionError>;
}

const providerCredentialPurpose = 'provider-credential';
const sweepRemovalFailureMessage = 'connections secret effect sweep removal failed';

const auditRecord = (input: {
  readonly record: SecretEffectRecord;
  readonly scope: string;
  readonly eventType: string;
  readonly recordedAt: string;
  readonly actorId: string | null;
  readonly step?: SecretEffectRecoveryStep;
}): AuditRecordInput => ({
  id: `aud_${randomHex()}`,
  recordedAt: input.recordedAt,
  scope: input.scope,
  eventType: input.eventType,
  actorId: input.actorId,
  evidence: {
    secretEffectId: input.record.secretEffectId,
    kind: input.record.kind,
    state: input.record.state,
    ...(input.step === undefined ? {} : { step: input.step }),
  },
});

type RecoveryOutcome = 'applied' | 'removed' | 'failed' | 'skipped';

const emptyReport: SecretEffectRecoveryReport = { applied: 0, removed: 0, failed: 0 };

const countOutcome = (
  report: SecretEffectRecoveryReport,
  outcome: RecoveryOutcome,
): SecretEffectRecoveryReport =>
  outcome === 'skipped' ? report : { ...report, [outcome]: report[outcome] + 1 };

const recoveryCommits = {
  mark_applied: { mark: markSecretEffectApplied, outcome: 'applied' },
  delete_then_mark_removed: { mark: markSecretEffectRemoved, outcome: 'removed' },
  mark_removed: { mark: markSecretEffectRemoved, outcome: 'removed' },
} as const satisfies Record<
  Exclude<SecretEffectRecoveryStep, 'none'>,
  { readonly mark: typeof markSecretEffectApplied; readonly outcome: RecoveryOutcome }
>;

const removableBeforeDeletion = (record: SecretEffectRecord): boolean =>
  (record.kind === 'import' && record.state === 'abandoned') ||
  (record.kind === 'delete' && record.state === 'intended');

export const makeSecretEffects = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly trustedTime: ConnectionsTrustedTime;
  readonly appendAudit: ConnectionsAuditAppend;
  readonly custody: ProtectedSecretHandleCustody;
}): SecretEffects => {
  const { resource, access, trustedTime, appendAudit, custody } = dependencies;

  const recordedAtIn = (context: TransactionContext) =>
    Effect.map(trustedTime(context), (now) => now.recordedAt);

  const intendImport: SecretEffects['intendImport'] = (input) =>
    resource.write((context) =>
      Effect.flatMap(recordedAtIn(context), (recordedAt) =>
        Effect.sync(() => {
          const record = recordSecretEffectIntent(context, {
            access,
            secretEffectId: generateSecretEffectId(),
            workspaceId: input.workspaceId,
            kind: 'import',
            credentialHandle: generateCredentialHandle(),
            requestId: EnrollmentRequestIdSchema.parse(input.requestId),
            connectionId: null,
            recordedAt,
          });
          appendAudit(
            context,
            auditRecord({
              record,
              scope: record.workspaceId,
              eventType: CONNECTIONS_AUDIT_EVENTS.secretEffectIntended,
              recordedAt,
              actorId: input.actorId,
            }),
          );
          return { secretEffectId: record.secretEffectId, handle: record.credentialHandle };
        }),
      ),
    );

  const importKey: SecretEffects['importKey'] = (input) =>
    Effect.suspend(() =>
      custody.importSigningKey({
        purpose: providerCredentialPurpose,
        handle: CredentialHandleSchema.parse(input.handle),
        privateKeyPem: input.privateKeyPem,
      }),
    );

  const readRecord = (context: TransactionContext, secretEffectId: SecretEffectId) =>
    requireSecretEffect(context, { access, secretEffectId });

  const removeHandle: SecretEffects['removeHandle'] = (input) =>
    Effect.suspend(() => {
      const secretEffectId = SecretEffectIdSchema.parse(input.secretEffectId);
      return Effect.flatMap(
        resource.read((context) => Effect.sync(() => readRecord(context, secretEffectId))),
        (record) => {
          if (record.state === 'removed') return Effect.void;
          if (!removableBeforeDeletion(record)) {
            return Effect.die(
              new TypeError(
                `secret effect ${record.kind} in ${record.state} has no handle to remove`,
              ),
            );
          }
          return Effect.andThen(
            custody.deleteHandle({
              purpose: providerCredentialPurpose,
              handle: record.credentialHandle,
            }),
            resource.write((context) =>
              Effect.flatMap(recordedAtIn(context), (recordedAt) =>
                Effect.sync(() => {
                  const current = readRecord(context, secretEffectId);
                  if (current.state === 'removed') return;
                  const removed = markSecretEffectRemoved(context, {
                    access,
                    secretEffectId,
                    recordedAt,
                  });
                  appendAudit(
                    context,
                    auditRecord({
                      record: removed,
                      scope: removed.workspaceId,
                      eventType: CONNECTIONS_AUDIT_EVENTS.secretEffectRemoved,
                      recordedAt,
                      actorId: null,
                    }),
                  );
                }),
              ),
            ),
          );
        },
      );
    });

  const commitRecoveryStep = (
    context: TransactionContext,
    record: SecretEffectRecord,
    step: Exclude<SecretEffectRecoveryStep, 'none'>,
  ): Effect.Effect<RecoveryOutcome> =>
    Effect.flatMap(recordedAtIn(context), (recordedAt) =>
      Effect.sync(() => {
        const { mark, outcome } = recoveryCommits[step];
        const moved = mark(context, {
          access,
          secretEffectId: record.secretEffectId,
          recordedAt,
        });
        appendAudit(
          context,
          auditRecord({
            record: moved,
            scope: DEFAULT_WORKSPACE_ID,
            eventType: CONNECTIONS_AUDIT_EVENTS.secretEffectRecovered,
            recordedAt,
            actorId: null,
            step,
          }),
        );
        return outcome;
      }),
    );

  const recoveryStepOf = (
    context: TransactionContext,
    record: SecretEffectRecord,
    handles: ReadonlyArray<string>,
  ): SecretEffectRecoveryStep =>
    secretEffectRecoveryStep({
      kind: record.kind,
      state: record.state,
      referencedByCommittedState: isCredentialHandleReferenced(context, {
        access,
        credentialHandle: record.credentialHandle,
      }),
      listedInCustody: handles.includes(record.credentialHandle),
    });

  const recoverRecord = (
    secretEffectId: SecretEffectId,
  ): Effect.Effect<RecoveryOutcome, StorageTransactionError> =>
    Effect.flatMap(custody.listHandles({ purpose: providerCredentialPurpose }), (handles) =>
      resource.write((context) =>
        Effect.suspend((): Effect.Effect<RecoveryOutcome, ResourceUnavailable> => {
          const record = readRecord(context, secretEffectId);
          const step = recoveryStepOf(context, record, handles);
          if (step === 'none') return Effect.succeed('skipped');
          if (step !== 'delete_then_mark_removed') return commitRecoveryStep(context, record, step);
          return Effect.andThen(
            custody.deleteHandle({
              purpose: providerCredentialPurpose,
              handle: record.credentialHandle,
            }),
            () => commitRecoveryStep(context, record, step),
          );
        }),
      ),
    ).pipe(Effect.catchTag('ResourceUnavailable', () => Effect.succeed<RecoveryOutcome>('failed')));

  const recoverAtStartup: SecretEffects['recoverAtStartup'] = () =>
    Effect.flatMap(
      resource.read((context) =>
        Effect.sync(() => listUnfinishedSecretEffects(context, { access })),
      ),
      (records) =>
        Effect.reduce(
          records,
          () => emptyReport,
          (report, record) =>
            Effect.map(recoverRecord(record.secretEffectId), (outcome) =>
              countOutcome(report, outcome),
            ),
        ),
    );

  const sweepRemoval = (record: SecretEffectRecord) =>
    leaveSecretEffectForRecovery(removeHandle({ secretEffectId: record.secretEffectId }), {
      message: sweepRemovalFailureMessage,
      annotations: {
        ...(record.connectionId === null ? {} : { connectionId: record.connectionId }),
        ...(record.requestId === null ? {} : { requestId: record.requestId }),
        secretEffectId: record.secretEffectId,
      },
    });

  const retryRemovals: SecretEffects['retryRemovals'] = () =>
    Effect.gen(function* () {
      const records = yield* resource.read((context) =>
        Effect.sync(() =>
          listUnfinishedSecretEffects(context, { access }).filter(removableBeforeDeletion),
        ),
      );
      if (records.length === 0) return;
      const handles = yield* custody.listHandles({ purpose: providerCredentialPurpose });
      const removable = yield* resource.read((context) =>
        Effect.sync(() =>
          records.filter((record) => recoveryStepOf(context, record, handles) !== 'none'),
        ),
      );
      yield* Effect.forEach(removable, sweepRemoval, { discard: true });
    });

  return {
    intendImport,
    importKey,
    removeHandle,
    recoverAtStartup,
    retryRemovals,
  };
};
