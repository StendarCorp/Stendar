import { Effect } from 'effect';
import { z } from 'zod';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  canonicalJsonSha256,
  defineOperation,
  type OperationDefinition,
} from '@stendar/control/contracts';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  DurableRecordReferenceSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  verifiedPrincipalId,
  type DurableRecordReference,
  type InvocationDispatcher,
  type InvocationDispatchResult,
  type OperationReference,
  type RecordVersion,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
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

export const fixturePrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'fixture-principal',
  principalKind: 'agent',
  credentialId: 'fixture-credential',
  expiresAt: '2027-09-20T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'fixture-workspace',
  scopes: ['fixture.read', 'fixture.create'],
});

export const otherFixturePrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'other-principal',
  principalKind: 'agent',
  credentialId: 'other-credential',
  expiresAt: '2027-09-20T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'fixture-workspace',
  scopes: ['fixture.read', 'fixture.create'],
});

export const FixtureDurableIntentSchema = z
  .object({
    amount: z.number().int().positive(),
  })
  .strict();

export const FixtureDurableAcceptanceSchema = z
  .object({
    record: z.object({
      revision: z.literal('durable-record-reference.v1'),
      kind: z.literal('durable-record-reference'),
      recordType: z.string().brand<'DurableRecordType'>(),
      recordId: z.string().brand<'DurableRecordId'>(),
    }),
    version: z.object({
      revision: z.literal('record-version.v1'),
      kind: z.literal('record-version'),
      value: z.number().int().positive(),
    }),
  })
  .strict();

interface FixtureHandlerContext {
  readonly acceptDurable: (
    intent: z.infer<typeof FixtureDurableIntentSchema>,
  ) => Promise<z.infer<typeof FixtureDurableAcceptanceSchema>>;
}

export const fixtureHandlerUnder = (contract: OperationDefinition['contract']) =>
  defineOperation({
    contract,
    handler: async () => ({ account: 'fixture-account' }),
  });

const fixtureReadDefinition = defineOperation({
  contract: {
    operationId: OperationIdSchema.parse('fixture.account.read'),
    owner: 'control.fixture',
    contractVersion: 1,
    input: z.object({}).strict(),
    output: z.object({ account: z.string() }).strict(),
    sharedEnvelopeRevisions: ['operation-reference.v1'],
    compatibility: { kind: 'exact' },
    execution: { kind: 'immediate' },
    stateEffect: { kind: 'read' },
    authorityEffect: { kind: 'neither' },
    access: {
      audience: 'any',
      principalClass: 'verified',
      requiredScopes: ['fixture.read'],
      presence: 'none',
      disclosureProfile: 'fixture.account.summary',
      sizeBounds: { inputBytes: 2048, outputBytes: 2048 },
    },
    lifecycle: {
      recovery: { kind: 'not-applicable' },
      wait: { kind: 'not-applicable' },
      pagination: { kind: 'opaque-cursor', scopedToPrincipal: true, expiring: true },
      freshness: { kind: 'observed-at', staleAfter: 'not-applicable' },
      cancellationRequest: { kind: 'not-applicable' },
      stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
    },
  },
  handler: async (_input, _context: FixtureHandlerContext) => ({
    account: 'fixture-account',
  }),
});

const fixtureDurableDefinition = defineOperation({
  contract: {
    operationId: OperationIdSchema.parse('fixture.action.create'),
    owner: 'control.fixture',
    contractVersion: 1,
    input: FixtureDurableIntentSchema,
    output: FixtureDurableAcceptanceSchema,
    sharedEnvelopeRevisions: [
      'operation-reference.v1',
      'durable-record-reference.v1',
      'record-version.v1',
    ],
    compatibility: { kind: 'exact' },
    execution: {
      kind: 'durable',
      idempotencyKey: 'required',
      callerRequestId: 'required',
    },
    stateEffect: { kind: 'inert-create' },
    authorityEffect: { kind: 'neither' },
    access: {
      audience: 'non-human',
      principalClass: 'agent-or-automation',
      requiredScopes: ['fixture.create'],
      presence: 'none',
      disclosureProfile: 'fixture.action.acceptance',
      sizeBounds: { inputBytes: 2048, outputBytes: 2048 },
    },
    lifecycle: {
      recovery: {
        kind: 'idempotency-binding',
        binding: 'principal-operation-key',
        mismatch: 'reject',
      },
      wait: {
        kind: 'bounded-record-observation',
        maximumDurationMs: 5000,
        disconnectEffect: 'none',
      },
      pagination: { kind: 'not-applicable' },
      freshness: { kind: 'not-applicable' },
      cancellationRequest: {
        kind: 'request-only',
        providerConfirmationRequired: true,
      },
      stableInvocationRejectionCodes: [
        'DURABLE_IDENTITY_REQUIRED',
        'IDEMPOTENCY_KEY_REUSED',
        'INVALID_INTENT',
        ...DISPATCHER_INVOCATION_REJECTION_CODES,
      ],
    },
  },
  handler: async (intent, context: FixtureHandlerContext) => context.acceptDurable(intent),
});

export const fixtureOperationDefinitions = [
  fixtureReadDefinition,
  fixtureDurableDefinition,
] as const;

export const fixtureOperationRegistry = makeOperationRegistry(fixtureOperationDefinitions, {
  mintCatalogRevision: () => 'catalog_m2_fixture_registry',
});

const operationReferenceFor = (operationId: string): OperationReference => {
  const operation = fixtureOperationRegistry.snapshot.operations.find(
    (entry) => entry.operationId === operationId,
  );
  if (operation === undefined) {
    throw new Error(`fixture registry omitted ${operationId}`);
  }
  return OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId: operation.operationId,
    contractVersion: operation.contractVersion,
    inputDigest: operation.inputDigest,
    outputDigest: operation.outputDigest,
    contractDigest: operation.contractDigest,
  });
};

export const fixtureOperation = operationReferenceFor('fixture.account.read');

export const hiddenFixtureOperationId = OperationIdSchema.parse('fixture.hidden.read');

export const fixtureDurableOperation = operationReferenceFor('fixture.action.create');

export const fixtureContractArtifact = fixtureOperationRegistry.describe(
  fixtureOperation.operationId,
)?.artifact;

if (fixtureContractArtifact === undefined) {
  throw new Error('fixture registry omitted the read contract artifact');
}

export const FixtureQueryPageSchema = z
  .object({
    accounts: z.array(z.string()),
    nextCursor: z.string(),
  })
  .strict();

const FixtureQueryArgumentsSchema = z
  .object({
    limit: z.number().int().min(1).max(2).default(1),
  })
  .strict();

export const fixtureDispatcher: InvocationDispatcher = {
  dispatch: ({ trace }) =>
    Effect.succeed({
      revision: 'normalized-invocation-result.v1',
      kind: 'normalized-result',
      output: {},
      trace,
    }),
};

interface FixtureRecord {
  readonly reference: DurableRecordReference;
  readonly principal: string;
  version: RecordVersion;
  value: unknown;
}

const trace = (requestId: string) =>
  TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: `trace_${canonicalJsonSha256(requestId)}`,
    requestId,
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

const normalized = (requestId: string, output: unknown): InvocationDispatchResult => ({
  revision: 'normalized-invocation-result.v1',
  kind: 'normalized-result',
  output,
  trace: trace(requestId),
});

const principalKey = (principal: VerifiedPrincipalContext): string =>
  canonicalJsonSha256({
    principalId: verifiedPrincipalId(principal),
    workspaceId: principal.workspaceId,
  });

const operationMatches = (actual: OperationReference, expected: OperationReference): boolean =>
  actual.operationId === expected.operationId &&
  actual.contractVersion === expected.contractVersion &&
  actual.inputDigest === expected.inputDigest &&
  actual.outputDigest === expected.outputDigest &&
  actual.contractDigest === expected.contractDigest;

export const createFixtureProtocolDispatcher = () => {
  const records = new Map<string, FixtureRecord>();
  const idempotency = new Map<
    string,
    {
      readonly bindingDigest: string;
      readonly recordId: string;
    }
  >();
  const cursors = new Map<
    string,
    {
      readonly principal: string;
      readonly expiresAt: number;
    }
  >();
  const maximumCursors = 32;
  let nextRecord = 1;
  let nextCursor = 1;
  const deniedPrincipals = new Set<string>();
  const handlerContexts = new Map<string, FixtureHandlerContext>();

  const lookupRecord = (reference: DurableRecordReference): FixtureRecord | undefined =>
    records.get(reference.recordId);

  const dispatcher = makeOperationDispatcher({
    registry: fixtureOperationRegistry,
    disclosureProfiles: {
      'fixture.account.summary': (output) => output,
      'fixture.action.acceptance': (output) => output,
    },
    handlerContext: (request) => {
      const context = handlerContexts.get(request.trace.requestId);
      return (
        context ?? {
          acceptDurable: async () => {
            throw new Error('durable handler context is unavailable');
          },
        }
      );
    },
  });

  const invoke = async (
    request: InvocationRequest,
    principal: VerifiedPrincipalContext,
  ): Promise<InvocationResult> => {
    const requestId = request.requestId ?? 'missing-request-id';
    if (!operationMatches(request.operation, fixtureDurableOperation)) {
      return Effect.runPromise(
        dispatcher.dispatch({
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
    const intent = FixtureDurableIntentSchema.safeParse(request.input);
    if (!intent.success) {
      return rejected(
        request.requestId,
        'INVALID_INTENT',
        ['input'],
        'durable intent does not match the accepted contract',
      );
    }
    const owner = principalKey(principal);
    const idempotencyKey = `${owner}:${request.operation.operationId}:${request.idempotencyKey}`;
    const bindingDigest = canonicalJsonSha256({
      principalId: verifiedPrincipalId(principal),
      workspaceId: principal.workspaceId,
      operation: request.operation,
      intent: intent.data,
    });
    const existing = idempotency.get(idempotencyKey);
    if (existing !== undefined) {
      if (existing.bindingDigest !== bindingDigest) {
        return rejected(
          request.requestId,
          'IDEMPOTENCY_KEY_REUSED',
          ['idempotencyKey'],
          'idempotency key is already bound to different intent',
        );
      }
      const record = records.get(existing.recordId);
      if (record === undefined) {
        throw new Error('fixture idempotency binding lost its durable record');
      }
      return normalized(request.requestId, {
        record: record.reference,
        version: record.version,
      });
    }
    handlerContexts.set(request.requestId, {
      acceptDurable: async (acceptedIntent) => {
        const recordId = `record-${nextRecord}`;
        nextRecord += 1;
        const record: FixtureRecord = {
          reference: DurableRecordReferenceSchema.parse({
            revision: 'durable-record-reference.v1',
            kind: 'durable-record-reference',
            recordType: 'fixture-action',
            recordId,
          }),
          principal: owner,
          version: {
            revision: 'record-version.v1',
            kind: 'record-version',
            value: 1,
          },
          value: {
            state: 'accepted',
            intent: acceptedIntent,
          },
        };
        records.set(recordId, record);
        idempotency.set(idempotencyKey, { bindingDigest, recordId });
        return { record: record.reference, version: record.version };
      },
    });
    try {
      return await Effect.runPromise(
        dispatcher.dispatch({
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

  const query = async (
    request: QueryRequest,
    principal: VerifiedPrincipalContext,
  ): Promise<QueryResult> => {
    if (request.queryKind !== fixtureOperation.operationId) {
      return rejected(
        request.requestId,
        'QUERY_KIND_UNKNOWN',
        ['queryKind'],
        'query kind is not available',
      );
    }
    if (
      request.contractVersion !== fixtureOperation.contractVersion ||
      request.contractDigest !== fixtureOperation.contractDigest
    ) {
      return rejected(
        request.requestId,
        'QUERY_CONTRACT_MISMATCH',
        ['contractDigest'],
        'query contract does not match the accepted contract',
      );
    }
    const parsedArguments = FixtureQueryArgumentsSchema.safeParse(request.arguments);
    if (!parsedArguments.success) {
      return rejected(
        request.requestId,
        'QUERY_ARGUMENTS_INVALID',
        ['arguments'],
        'query arguments do not match the accepted contract',
      );
    }
    if (request.cursor !== undefined) {
      const cursor = cursors.get(request.cursor);
      if (
        cursor === undefined ||
        cursor.principal !== principalKey(principal) ||
        cursor.expiresAt <= Date.now()
      ) {
        return rejected(
          request.requestId,
          'CURSOR_INVALID',
          ['cursor'],
          'cursor is unavailable for this principal',
        );
      }
    }
    const now = Date.now();
    for (const [token, cursor] of cursors) {
      if (cursor.expiresAt <= now) {
        cursors.delete(token);
      }
    }
    while (cursors.size >= maximumCursors) {
      const oldest = cursors.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      cursors.delete(oldest);
    }
    const cursor = `cursor-${nextCursor}`;
    nextCursor += 1;
    cursors.set(cursor, {
      principal: principalKey(principal),
      expiresAt: Date.now() + 60_000,
    });
    return normalized(request.requestId, {
      accounts: ['fixture-account'].slice(0, parsedArguments.data.limit),
      nextCursor: cursor,
    });
  };

  const recover = async (
    request: RecoveryRequest,
    principal: VerifiedPrincipalContext,
  ): Promise<RecoveryResult> => {
    const binding = idempotency.get(
      `${principalKey(principal)}:${request.operationId}:${request.idempotencyKey}`,
    );
    const record = binding === undefined ? undefined : records.get(binding.recordId);
    return record === undefined
      ? {
          kind: 'record-unknown',
        }
      : {
          kind: 'record-recovered',
          record: record.reference,
          version: record.version,
        };
  };

  const wait = async (
    request: WaitRequest,
    principal: VerifiedPrincipalContext,
    signal: AbortSignal,
  ): Promise<WaitResult> => {
    const record = lookupRecord(request.record);
    const owner = principalKey(principal);
    if (record === undefined || record.principal !== owner || deniedPrincipals.has(owner)) {
      return rejected(request.requestId, 'RECORD_UNKNOWN', ['record'], 'record is not available');
    }
    if (record.version.value > request.lastObservedVersion.value) {
      return {
        kind: 'record-changed',
        record: record.reference,
        version: record.version,
        value: record.value,
      };
    }
    if (deniedPrincipals.has(owner)) {
      return rejected(request.requestId, 'RECORD_UNKNOWN', ['record'], 'record is not available');
    }
    await new Promise<void>((resolve) => {
      const interval = setInterval(() => {
        if (record.version.value > request.lastObservedVersion.value) {
          clearInterval(interval);
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        }
      }, 2);
      const finish = (): void => {
        clearInterval(interval);
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, request.durationMs);
      signal.addEventListener('abort', finish, { once: true });
    });
    if (deniedPrincipals.has(owner)) {
      return rejected(request.requestId, 'RECORD_UNKNOWN', ['record'], 'record is not available');
    }
    if (record.version.value > request.lastObservedVersion.value) {
      return {
        kind: 'record-changed',
        record: record.reference,
        version: record.version,
        value: record.value,
      };
    }
    return {
      kind: 'record-unchanged',
      record: record.reference,
      version: record.version,
      continuationAfterMs: request.durationMs,
    };
  };

  return {
    invocationExecutionShape: (
      operation: OperationReference,
      principal: VerifiedPrincipalContext = fixturePrincipal,
    ) => dispatcher.invocationExecutionShape(operation, principal),
    invoke,
    query,
    recover,
    wait,
    advance: (reference: DurableRecordReference, value: unknown): RecordVersion => {
      const record = lookupRecord(reference);
      if (record === undefined) {
        throw new Error('fixture record does not exist');
      }
      record.version = {
        revision: 'record-version.v1',
        kind: 'record-version',
        value: record.version.value + 1,
      };
      record.value = value;
      return record.version;
    },
    recordCount: (): number => records.size,
    version: (reference: DurableRecordReference): RecordVersion | undefined =>
      lookupRecord(reference)?.version,
    denyRecordAccess: (principal: VerifiedPrincipalContext): void => {
      deniedPrincipals.add(principalKey(principal));
    },
  };
};
