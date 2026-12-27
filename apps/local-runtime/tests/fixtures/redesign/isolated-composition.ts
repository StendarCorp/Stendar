import fs from 'node:fs';
import { Effect, Exit, Scope, Semaphore } from 'effect';
import { z } from 'zod';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { makeOperationDispatcher } from '@stendar/control/contracts/assembly';
import {
  DurableRecordReferenceSchema,
  TraceCorrelationSchema,
  verifiedPrincipalId,
  type DurableRecordReference,
  type InvocationDispatchResult,
  type RecordVersion,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { CeremonyMethodSchema } from '@stendar/client-protocol';
import { defineCoordinatedTransition } from '@stendar/control/coordination';
import { makeCoordinator } from '@stendar/control/coordination/assembly';
import {
  type MigrationDefinition,
  type MigrationHistoryAuthorization,
  applyMigrationSequence,
  defineMigrationSequence,
} from '@stendar/control/lifecycle';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  makeLifecyclePersistence,
} from '@stendar/control/lifecycle/assembly';
import type { AuditReadResult, AuditVerificationResult } from '@stendar/control/audit';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
  makeAuditService,
} from '@stendar/control/audit/assembly';
import { StorageTransactionError, type TransactionContext } from '@stendar/control/resources';
import type {
  InvocationRequest,
  InvocationResult,
  QueryRequest,
  QueryResult,
  RecoveryRequest,
  RecoveryResult,
  WaitRequest,
  WaitResult,
} from '@stendar/client-protocol';
import { columnsOf } from '../../../../../control/tests/support/stored-columns.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../../src/adapters/sqlite-product-database.js';
import {
  FixtureDurableIntentSchema,
  fixtureContractArtifact,
  fixtureDurableOperation,
  fixtureOperation,
  fixtureOperationRegistry,
  fixturePrincipal,
} from './client-protocol-fixture.js';
import {
  startTlsLocalIpcTestListener,
  type TlsLocalIpcTestListener,
} from './tls-local-ipc-listener.js';

const fixtureRecordTable = 'stendar_fixture_durable_acceptances';
const fixtureAcceptanceProjection =
  'record_id, principal_key, operation_id, idempotency_key, binding_digest, version, value_json';
const fixturePersistenceDefinition = {
  factId: 'fixture.durable-acceptances',
  createStatement: `CREATE TABLE ${fixtureRecordTable} (record_id TEXT PRIMARY KEY, principal_key TEXT NOT NULL, operation_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, binding_digest TEXT NOT NULL, version INTEGER NOT NULL CHECK (version > 0), value_json TEXT NOT NULL, UNIQUE (principal_key, operation_id, idempotency_key))`,
} as const;

const FixtureAcceptanceRowSchema = z
  .object({
    record_id: z.string(),
    principal_key: z.string(),
    operation_id: z.string(),
    idempotency_key: z.string(),
    binding_digest: z.string(),
    version: z.number(),
    value_json: z.string(),
  })
  .strict()
  .readonly();

type FixtureAcceptanceRow = z.infer<typeof FixtureAcceptanceRowSchema>;

interface FixtureAcceptanceWrite {
  readonly resource: SqliteProductDatabaseResource;
  readonly row: FixtureAcceptanceRow;
}

const writeFixtureAcceptance = (
  context: TransactionContext,
  input: FixtureAcceptanceWrite,
): void => {
  input.resource
    .writeTransaction(context)
    .execute(
      `INSERT INTO ${fixtureRecordTable} (record_id, principal_key, operation_id, idempotency_key, binding_digest, version, value_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        input.row.record_id,
        input.row.principal_key,
        input.row.operation_id,
        input.row.idempotency_key,
        input.row.binding_digest,
        input.row.version,
        input.row.value_json,
      ],
    );
};

const trace = (requestId: string) =>
  TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: `trace_${canonicalJsonSha256(requestId)}`,
    requestId,
  });

const normalized = (requestId: string, output: unknown): InvocationDispatchResult => ({
  revision: 'normalized-invocation-result.v1',
  kind: 'normalized-result',
  output,
  trace: trace(requestId),
});

const rejected = (
  requestId: string,
  code: string,
  path: readonly string[],
  message: string,
): Extract<InvocationResult, { readonly kind: 'invocation-rejected' }> => ({
  revision: 'invocation-rejected.v1',
  kind: 'invocation-rejected',
  code,
  retryable: false,
  fieldIssues: [
    {
      revision: 'field-issue.v1',
      kind: 'field-issue',
      path: [...path],
      code,
      message,
    },
  ],
  nextActions: [],
  trace: trace(requestId),
});

const principalKey = (principal: VerifiedPrincipalContext): string =>
  canonicalJsonSha256({
    principalId: verifiedPrincipalId(principal),
    workspaceId: principal.workspaceId,
  });

const recordReference = (recordId: string): DurableRecordReference =>
  DurableRecordReferenceSchema.parse({
    revision: 'durable-record-reference.v1',
    kind: 'durable-record-reference',
    recordType: 'fixture-action',
    recordId,
  });

const recordVersion = (value: number): RecordVersion => ({
  revision: 'record-version.v1',
  kind: 'record-version',
  value,
});

const makeLifecyclePersistenceFor = (resource: SqliteProductDatabaseResource) =>
  makeLifecyclePersistence({
    read: resource.read,
    access: {
      queryValue: (context, sql, parameters) =>
        resource.readTransaction(context).queryValue(sql, parameters),
      queryRows: (context, sql, parameters) =>
        resource.readTransaction(context).queryRows(sql, parameters),
      execute: (context, sql, parameters) =>
        resource.writeTransaction(context).execute(sql, parameters),
    },
  });

const makeAuditPersistenceFor = (resource: SqliteProductDatabaseResource) =>
  makeAuditPersistence({
    resource,
    access: {
      queryRows: (context, sql, parameters) =>
        resource.readTransaction(context).queryRows(sql, parameters),
      execute: (context, sql, parameters) =>
        resource.writeTransaction(context).execute(sql, parameters),
    },
  });

const migrationSequenceFor = (resource: SqliteProductDatabaseResource) =>
  defineMigrationSequence(
    [
      ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
      ...AUDIT_PERSISTENCE_DEFINITIONS,
      fixturePersistenceDefinition,
    ].map(
      (definition, index): MigrationDefinition => ({
        kind: 'transactional',
        id: `m1-isolated-fixture-${String(index + 1)}`,
        compatibilityClass: 'backward_compatible',
        semantics: 'm1-isolated-fixture-v1',
        definition: {
          factId: definition.factId,
          createStatement: definition.createStatement,
        },
        apply: (context) =>
          Effect.try({
            try: () => {
              resource.writeTransaction(context).execute(definition.createStatement);
            },
            catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
          }),
      }),
    ),
  );

const authorizationFor = (
  sequence: ReturnType<typeof migrationSequenceFor>,
): MigrationHistoryAuthorization => ({
  rules: [null, ...sequence.heads].map((sourceHead, index) => ({
    sourceHead,
    targetHeads: sequence.heads.slice(index),
    compatibilityClasses: ['backward_compatible'],
    semantics: sequence.units.slice(index).map((unit) => unit.semantics),
  })),
});

const readAcceptanceByBinding = (
  resource: SqliteProductDatabaseResource,
  owner: string,
  operationId: string,
  idempotencyKey: string,
): Effect.Effect<FixtureAcceptanceRow | undefined, StorageTransactionError> =>
  resource.read((context) =>
    Effect.sync(
      () =>
        FixtureAcceptanceRowSchema.array().parse(
          columnsOf(
            resource
              .readTransaction(context)
              .queryRows(
                `SELECT ${fixtureAcceptanceProjection} FROM ${fixtureRecordTable} WHERE principal_key = ? AND operation_id = ? AND idempotency_key = ?`,
                [owner, operationId, idempotencyKey],
              ),
          ),
        )[0],
    ),
  );

const readAcceptanceByReference = (
  resource: SqliteProductDatabaseResource,
  owner: string,
  reference: DurableRecordReference,
): Effect.Effect<FixtureAcceptanceRow | undefined, StorageTransactionError> =>
  resource.read((context) =>
    Effect.sync(
      () =>
        FixtureAcceptanceRowSchema.array().parse(
          columnsOf(
            resource
              .readTransaction(context)
              .queryRows(
                `SELECT ${fixtureAcceptanceProjection} FROM ${fixtureRecordTable} WHERE principal_key = ? AND record_id = ?`,
                [owner, reference.recordId],
              ),
          ),
        )[0],
    ),
  );

const acceptedOutput = (row: Pick<FixtureAcceptanceRow, 'record_id' | 'version'>) => ({
  record: recordReference(row.record_id),
  version: recordVersion(row.version),
});

const isolatedWaitResult = (input: {
  readonly lastObservedVersion: RecordVersion;
  readonly row: Pick<FixtureAcceptanceRow, 'record_id' | 'version' | 'value_json'>;
  readonly continuationAfterMs: number;
}): WaitResult =>
  input.row.version > input.lastObservedVersion.value
    ? {
        kind: 'record-changed',
        ...acceptedOutput(input.row),
        value: JSON.parse(input.row.value_json) as unknown,
      }
    : {
        kind: 'record-unchanged',
        ...acceptedOutput(input.row),
        continuationAfterMs: input.continuationAfterMs,
      };

const createPersistentFixtureDispatcher = (input: {
  readonly resource: SqliteProductDatabaseResource;
}) => {
  const invocationPermit = Semaphore.makeUnsafe(1);
  const auditPersistence = makeAuditPersistenceFor(input.resource);
  const auditService = makeAuditService({
    resource: input.resource,
    persistence: auditPersistence,
  });
  const transition = defineCoordinatedTransition({
    id: 'audit.fixture-owner-transition',
    operations: [appendAuditRecord, writeFixtureAcceptance] as const,
  });
  const coordinator = makeCoordinator(input.resource);
  const handlerContexts = new Map<
    string,
    {
      readonly acceptDurable: (
        intent: z.output<typeof FixtureDurableIntentSchema>,
      ) => Promise<unknown>;
    }
  >();
  const observeFixtureRecord = (recordId: string) =>
    Effect.flatMap(
      input.resource.read((context) =>
        Effect.sync(
          () =>
            columnsOf(
              input.resource
                .readTransaction(context)
                .queryRows(`SELECT version FROM ${fixtureRecordTable} WHERE record_id = ?`, [
                  recordId,
                ]),
            )[0] as { readonly version: number } | undefined,
        ),
      ),
      (row) =>
        row === undefined
          ? Effect.die(new Error('fixture record does not exist'))
          : Effect.succeed(row.version),
    );
  const operationDispatcher = makeOperationDispatcher({
    registry: fixtureOperationRegistry,
    disclosureProfiles: {
      'fixture.account.summary': (output) => output,
      'fixture.action.acceptance': (output) => output,
    },
    waitPollIntervalMs: 2,
    handlerContext: (request) =>
      handlerContexts.get(request.trace.requestId) ?? {
        acceptDurable: async () => {
          throw new Error('durable handler context is unavailable');
        },
      },
  });

  const performInvoke = async (
    request: InvocationRequest,
    principal: VerifiedPrincipalContext,
  ): Promise<InvocationResult> => {
    const requestId = request.requestId ?? 'missing-request-id';
    if (request.operation.operationId !== fixtureDurableOperation.operationId) {
      return Effect.runPromise(
        operationDispatcher.dispatch({
          principal,
          operation: request.operation,
          input: request.input,
          trace: trace(requestId),
        }),
      );
    }
    if (request.idempotencyKey === undefined || request.requestId === undefined) {
      return rejected(
        requestId,
        'DURABLE_IDENTITY_REQUIRED',
        [request.idempotencyKey === undefined ? 'idempotencyKey' : 'requestId'],
        'durable invocation requires idempotency and request identities',
      );
    }
    const { idempotencyKey } = request;
    const intent = FixtureDurableIntentSchema.safeParse(request.input);
    if (!intent.success) {
      return rejected(requestId, 'INVALID_INTENT', ['input'], 'durable intent is invalid');
    }
    const owner = principalKey(principal);
    const bindingDigest = canonicalJsonSha256({
      principalId: verifiedPrincipalId(principal),
      workspaceId: principal.workspaceId,
      operation: request.operation,
      intent: intent.data,
      idempotencyKey: request.idempotencyKey,
    });
    const existing = await Effect.runPromise(
      readAcceptanceByBinding(
        input.resource,
        owner,
        request.operation.operationId,
        request.idempotencyKey,
      ),
    );
    if (existing !== undefined) {
      return existing.binding_digest === bindingDigest
        ? normalized(request.requestId, acceptedOutput(existing))
        : rejected(
            request.requestId,
            'IDEMPOTENCY_KEY_REUSED',
            ['idempotencyKey'],
            'idempotency key is bound to different intent',
          );
    }
    handlerContexts.set(request.requestId, {
      acceptDurable: async (acceptedIntent) => {
        const recordId = `record-${bindingDigest.slice(0, 32)}`;
        const value = { state: 'accepted', intent: acceptedIntent };
        const row: FixtureAcceptanceRow = {
          record_id: recordId,
          principal_key: owner,
          operation_id: request.operation.operationId,
          idempotency_key: idempotencyKey,
          binding_digest: bindingDigest,
          version: 1,
          value_json: JSON.stringify(value),
        };
        await Effect.runPromise(
          coordinator.execute(transition, [
            {
              persistence: auditPersistence,
              record: {
                id: `audit-${bindingDigest}`,
                recordedAt: '2026-09-19T00:00:00.000Z',
                scope: principal.workspaceId,
                eventType: 'fixture.action.accepted',
                actorId: null,
                evidence: {
                  recordId,
                  amount: acceptedIntent.amount,
                  idempotencyKey: request.idempotencyKey,
                },
              },
            },
            { resource: input.resource, row },
          ]),
        );
        return acceptedOutput(row);
      },
    });
    try {
      return await Effect.runPromise(
        operationDispatcher.dispatch({
          principal,
          operation: request.operation,
          input: request.input,
          trace: trace(request.requestId),
        }),
      );
    } finally {
      handlerContexts.delete(request.requestId);
    }
  };
  const invoke = (
    request: InvocationRequest,
    principal: VerifiedPrincipalContext,
  ): Promise<InvocationResult> =>
    Effect.runPromise(
      invocationPermit.withPermit(Effect.promise(() => performInvoke(request, principal))),
    );

  const recover = async (
    request: RecoveryRequest,
    principal: VerifiedPrincipalContext,
  ): Promise<RecoveryResult> => {
    const row = await Effect.runPromise(
      readAcceptanceByBinding(
        input.resource,
        principalKey(principal),
        request.operationId,
        request.idempotencyKey,
      ),
    );
    return row === undefined
      ? { kind: 'record-unknown' }
      : { kind: 'record-recovered', ...acceptedOutput(row) };
  };

  const wait = async (
    request: WaitRequest,
    principal: VerifiedPrincipalContext,
  ): Promise<WaitResult> => {
    const initial = await Effect.runPromise(
      readAcceptanceByReference(input.resource, principalKey(principal), request.record),
    );
    if (initial === undefined) {
      return rejected(request.requestId, 'RECORD_UNKNOWN', ['record'], 'record is unavailable');
    }
    const observed = await Effect.runPromise(
      operationDispatcher.waitForRecordVersion({
        record: request.record,
        lastObservedVersion: request.lastObservedVersion,
        durationMs: request.durationMs,
        observe: observeFixtureRecord(request.record.recordId),
      }),
    );
    const row = await Effect.runPromise(
      readAcceptanceByReference(input.resource, principalKey(principal), request.record),
    );
    if (row === undefined) {
      return rejected(request.requestId, 'RECORD_UNKNOWN', ['record'], 'record is unavailable');
    }
    return isolatedWaitResult({
      lastObservedVersion: request.lastObservedVersion,
      row,
      continuationAfterMs:
        observed.kind === 'record-unchanged' ? observed.continuationAfterMs : request.durationMs,
    });
  };

  return {
    auditService,
    invocationExecutionShape: operationDispatcher.invocationExecutionShape,
    invocationOutcome: operationDispatcher.invocationOutcome,
    invoke,
    query: async (request: QueryRequest): Promise<QueryResult> =>
      rejected(request.requestId, 'QUERY_KIND_UNKNOWN', ['queryKind'], 'query is unavailable'),
    recover,
    wait,
  };
};

export interface IsolatedRedesignComposition {
  readonly listener: TlsLocalIpcTestListener;
  readonly readFixtureRecords: () => Promise<readonly FixtureAcceptanceRow[]>;
  readonly readAudit: () => Promise<AuditReadResult>;
  readonly verifyAudit: () => Promise<AuditVerificationResult>;
  readonly close: () => Promise<void>;
}

export const startIsolatedRedesignComposition = async (input: {
  readonly databasePath: string;
}): Promise<IsolatedRedesignComposition> => {
  if (!fs.existsSync(input.databasePath)) {
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({
        databasePath: input.databasePath,
        busyTimeoutMs: 250,
      }),
    );
  }
  const scope = await Effect.runPromise(Scope.make());
  let listener: TlsLocalIpcTestListener | undefined;
  try {
    const opened = await Effect.runPromise(
      openSqliteProductDatabase({
        databasePath: input.databasePath,
        busyTimeoutMs: 250,
      }).pipe(Effect.provideService(Scope.Scope, scope)),
    );
    if (opened.kind !== 'healthy') {
      throw new Error('isolated composition requires a healthy product database');
    }
    const sequence = migrationSequenceFor(opened);
    await Effect.runPromise(
      applyMigrationSequence({
        resource: opened,
        persistence: makeLifecyclePersistenceFor(opened),
        sequence,
        authorization: authorizationFor(sequence),
      }),
    );
    const dispatcher = createPersistentFixtureDispatcher({ resource: opened });
    listener = await startTlsLocalIpcTestListener({
      authenticate: (credential) =>
        credential.kind === 'non-human-credential' && credential.secret === 'fixture-token'
          ? fixturePrincipal
          : undefined,
      protocolMajor: 1,
      catalogRevision: fixtureOperationRegistry.snapshot.catalogRevision,
      requestBytes: 2048,
      responseBytes: 2048,
      maximumWaitMs: 5000,
      facilities: ['describe', 'invoke', 'query', 'recover', 'wait'],
      ceremonyMethods: CeremonyMethodSchema.options,
      ceremony: async (request) => ({
        kind: 'ceremony-result',
        method: request.method,
        payload: request.payload,
      }),
      describe: (operationId) =>
        operationId === fixtureOperation.operationId
          ? { contract: fixtureOperation, artifact: fixtureContractArtifact }
          : undefined,
      invocationExecutionShape: dispatcher.invocationExecutionShape,
      invocationOutcome: dispatcher.invocationOutcome,
      invoke: dispatcher.invoke,
      query: dispatcher.query,
      recover: dispatcher.recover,
      wait: dispatcher.wait,
      requestTimeoutMs: 6000,
      handlerDeadlineMs: 12000,
      maximumRequestsPerWindow: 100,
      rateLimitWindowMs: 1000,
    });
    return {
      listener,
      readFixtureRecords: () =>
        Effect.runPromise(
          opened.read((context) =>
            Effect.sync(() =>
              FixtureAcceptanceRowSchema.array().parse(
                columnsOf(
                  opened
                    .readTransaction(context)
                    .queryRows(
                      `SELECT ${fixtureAcceptanceProjection} FROM ${fixtureRecordTable} ORDER BY record_id`,
                    ),
                ),
              ),
            ),
          ),
        ),
      readAudit: () =>
        Effect.runPromise(
          dispatcher.auditService.read({
            scope: fixturePrincipal.workspaceId,
            limit: 200,
          }),
        ),
      verifyAudit: () => Effect.runPromise(dispatcher.auditService.verify()),
      close: async () => {
        await listener?.close();
        listener = undefined;
        await Effect.runPromise(Scope.close(scope, Exit.void));
      },
    };
  } catch (cause) {
    await listener?.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw cause;
  }
};
