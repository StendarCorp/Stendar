import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import { secretMaterialPaths, type OperationDefinition } from '@stendar/control/contracts';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
  type OperationDispatcher,
  type OperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type InvocationDispatchResult,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  createEnrollmentRequestOperations,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  requestOperationScopeSources,
  type ConnectionsPersistenceAccess,
  acceptsDeclineOf,
  type EnrollmentRequests,
  type RequestDecisionResult,
} from '@stendar/connections/assembly';
import { EnrollmentRequestSchema, type EnrollmentRequest } from '@stendar/connections';
import type { AuditRecord } from '@stendar/control/audit';
import type { ConnectionsTrustedNow } from '@stendar/connections';
import {
  openSqliteTestDatabase,
  type SqliteTestDatabase,
} from '../../../control/tests/support/sqlite-test-database.js';
import { matching } from '../../../tests/matchers.js';
import { humanId } from '@stendar/control/identity';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import {
  ownerDecidesEveryGrant,
  recordFixtureOwner,
} from '../../../control/tests/support/owner-decision.js';
import { columnsOf } from '../../../control/tests/support/stored-columns.js';
import { agreeing } from './support/agreeing-answers.js';

const directories: string[] = [];
const workspaceId = 'default';
const startMilliseconds = Date.parse('2026-10-25T12:00:00.000Z');
const requestScope = 'connections:request';
const sessionSentinel = 'session-sentinel-7f3a';
const connectorId = 'example-exchange';

const operationIds = {
  create: 'connections.enrollment-request.create',
  read: 'connections.enrollment-request.read',
  list: 'connections.enrollment-request.list',
  withdraw: 'connections.enrollment-request.withdraw',
  claim: 'connections.enrollment-request.claim',
  decline: 'connections.enrollment-request.decline',
} as const;

const human = (humanId: string, sessionId: string, workspace = workspaceId) =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: 'runtime-1',
    sessionId,
    authenticatedAt: '2026-10-25T11:59:00.000Z',
    authorityEpoch: 1,
    workspaceId: workspace,
    scopes: [requestScope],
  });

const agent = (principalId: string, scopes: readonly string[] = [requestScope]) =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind: 'agent',
    credentialId: `credential-${principalId}`,
    expiresAt: '2026-11-25T12:00:00.000Z',
    revocationVersion: 1,
    workspaceId,
    scopes,
  });

const humanA = human('human-1', sessionSentinel);
const ownerElsewhere = human('human-1', 'session-other-9c1d');
const agentA = agent('agent-a');
const agentB = agent('agent-b');
const unscopedAgent = agent('agent-unscoped', []);

const exampleDefinition: ConnectorDefinition = {
  connectorId,
  revision: 1,
  displayName: 'Example exchange',
  rails: [
    {
      rail: 'live_rail',
      hosts: [
        { host: 'api.example.test', pathPrefix: '/v1', role: 'brokerage', credentials: 'allowed' },
      ],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
  ],
  enrollmentVerification: { procedureId: 'key_permissions' },
  observationCapabilities: ['balance_snapshot'],
  liveCapabilityEvidence: [],
};

const guidedConnectorId = 'guided-exchange';
const guidedSetupGuideUrl = 'https://docs.example.test/guides/guided-exchange/';
const guidedDefinition: ConnectorDefinition = {
  ...exampleDefinition,
  connectorId: guidedConnectorId,
  displayName: 'Exchange with a published setup guide',
  setupGuideUrl: guidedSetupGuideUrl,
};

const longConnectorId = 'a'.repeat(64);
const longDefinition: ConnectorDefinition = {
  ...exampleDefinition,
  connectorId: longConnectorId,
  displayName: 'Exchange with the longest connector ID',
};

const trustedAt = (milliseconds: number): ConnectionsTrustedNow => ({
  kind: 'trusted',
  nowMilliseconds: milliseconds,
  recordedAt: new Date(milliseconds).toISOString(),
});

interface Harness {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
  readonly operations: readonly OperationDefinition[];
  readonly resource: SqliteTestDatabase;
  readonly access: ConnectionsPersistenceAccess;
  readonly clock: { trustedTime: ConnectionsTrustedNow; wallMilliseconds: number };
  readonly auditRecords: () => Promise<readonly AuditRecord[]>;
  readonly invoke: (
    principal: VerifiedPrincipalContext,
    operationId: string,
    input: Readonly<Record<string, unknown>>,
  ) => Promise<InvocationDispatchResult>;
}

const accessFor = (resource: SqliteTestDatabase): ConnectionsPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withHarness = async <A>(
  operation: (harness: Harness) => Promise<A>,
  owner = 'human-1',
  options: { readonly requests?: (real: EnrollmentRequests) => EnrollmentRequests } = {},
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-request-operations-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
        const access = accessFor(resource);
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
            for (const member of new Set(['human-1', 'human-2', owner])) {
              access.execute(
                context,
                "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, 'Avery', 'active', 1, '2026-09-23T00:00:00.000Z')",
                [member],
              );
            }
            recordFixtureOwner(context, { access, ownerId: humanId(owner) });
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        const clock = {
          trustedTime: trustedAt(startMilliseconds),
          wallMilliseconds: startMilliseconds,
        };
        const trustedTime = () => Effect.sync(() => clock.trustedTime);
        const appendAudit = (
          context: Parameters<typeof appendAuditRecord>[0],
          record: Parameters<typeof appendAuditRecord>[1]['record'],
        ) => {
          appendAuditRecord(context, { persistence, record });
        };
        const published = new Map<string, string>();
        const requests = makeEnrollmentRequests({
          resource,
          access,
          trustedTime,
          appendAudit,
          lineageRails: ['live_rail'],
          definitions: [exampleDefinition, longDefinition, guidedDefinition],
        });
        const operations = createEnrollmentRequestOperations({
          requests: options.requests?.(requests) ?? requests,
          claims: makeEnrollmentClaims({
            resource,
            access,
            trustedTime,
            appendAudit,
            admissionEpoch: 1,
          }),
          contractDigest: (operationId) => {
            const digest = published.get(operationId);
            if (digest === undefined) throw new Error(`unpublished contract ${operationId}`);
            return digest;
          },
          now: () => clock.wallMilliseconds,
        }) as readonly OperationDefinition[];
        const registry = makeOperationRegistry(operations, {
          mintCatalogRevision: () => 'catalog_connections_requests',
        });
        for (const entry of registry.snapshot.operations) {
          published.set(entry.operationId, entry.contractDigest);
        }
        const dispatcher = makeOperationDispatcher({
          grantAuthorization: ownerDecidesEveryGrant,
          registry,
          disclosureProfiles: Object.fromEntries(
            operations.map((definition) => [
              definition.contract.access.disclosureProfile,
              (output: unknown) => output,
            ]),
          ),
        });
        let traceNumber = 0;
        const invoke: Harness['invoke'] = async (principal, operationId, input) => {
          const contract = registry.describe(OperationIdSchema.parse(operationId)) ?? {
            operationId,
            contractVersion: 1,
            inputDigest: '0'.repeat(64),
            outputDigest: '0'.repeat(64),
            contractDigest: '0'.repeat(64),
          };
          traceNumber += 1;
          const result = await Effect.runPromise(
            dispatcher.dispatch({
              principal,
              operation: OperationReferenceSchema.parse({
                revision: 'operation-reference.v1',
                kind: 'operation-reference',
                operationId: contract.operationId,
                contractVersion: contract.contractVersion,
                inputDigest: contract.inputDigest,
                outputDigest: contract.outputDigest,
                contractDigest: contract.contractDigest,
              }),
              input,
              trace: TraceCorrelationSchema.parse({
                revision: 'trace-correlation.v1',
                kind: 'trace-correlation',
                traceId: `trace-connections-${traceNumber}`,
                requestId: `request-connections-${traceNumber}`,
              }),
            }),
          );
          return agreeing(operationId, result);
        };
        return yield* Effect.promise(() =>
          operation({
            registry,
            dispatcher,
            operations,
            resource,
            access,
            clock,
            invoke,
            auditRecords: () =>
              Effect.runPromise(persistence.readChain({ afterOrdinal: 0, limit: 100 })),
          }),
        );
      }),
    ),
  );
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const outputOf = (result: InvocationDispatchResult): unknown => {
  if (result.kind !== 'normalized-result') throw new Error(JSON.stringify(result));
  return result.output;
};

const RequestOutputSchema = z.looseObject({
  requestId: z.string(),
  state: z.string(),
  version: z.number(),
});

const recordOf = (requestId: string) => ({
  revision: 'durable-record-reference.v1',
  kind: 'durable-record-reference',
  recordType: 'connection-enrollment-request',
  recordId: requestId,
});

const AcceptedRequestSchema = z
  .object({
    kind: z.literal('accepted'),
    record: z.looseObject({ recordId: z.string() }),
    version: z
      .object({ revision: z.literal('record-version.v1'), kind: z.literal('record-version') })
      .extend({ value: z.number() })
      .strict(),
    request: RequestOutputSchema,
    replayed: z.boolean(),
  })
  .strict();

const ListedSchema = z
  .object({
    kind: z.literal('listed'),
    items: z.array(RequestOutputSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

const CreatedRequestSchema = AcceptedRequestSchema.extend({
  setupGuideUrl: z.string().nullable(),
}).strict();

const createInput = (key: string, overrides: Readonly<Record<string, unknown>> = {}) => ({
  idempotencyKey: key,
  callerRequestId: `call-${key}`,
  kind: 'new_connection',
  connectorId,
  rail: 'live_rail',
  label: 'Agent trading account',
  ...overrides,
});

const decisionInput = (key: string, requestId: string) => ({
  idempotencyKey: key,
  callerRequestId: `call-${key}`,
  requestId,
});

const createRequest = async (harness: Harness, principal: VerifiedPrincipalContext, key: string) =>
  CreatedRequestSchema.parse(
    outputOf(await harness.invoke(principal, operationIds.create, createInput(key))),
  ).request;

const readRequest = async (
  harness: Harness,
  principal: VerifiedPrincipalContext,
  requestId: string,
) =>
  RequestOutputSchema.parse(
    z
      .object({ kind: z.literal('visible'), request: z.unknown() })
      .strict()
      .parse(outputOf(await harness.invoke(principal, operationIds.read, { requestId }))).request,
  );

const isoTimestamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u;

const decodedCursorText = (cursor: string): string => {
  const text = Buffer.from(cursor.split('.')[0] ?? '', 'hex').toString('utf8');
  z.record(z.string(), z.unknown()).parse(JSON.parse(text));
  return text;
};

const rowTimestampsOf = (value: unknown, key = ''): string[] => {
  if (typeof value === 'string') {
    return isoTimestamp.test(value) ? [value, String(Date.parse(value))] : [];
  }
  if (typeof value === 'number') return key.endsWith('Milliseconds') ? [String(value)] : [];
  if (Array.isArray(value)) return value.flatMap((entry) => rowTimestampsOf(entry));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([name, entry]) => rowTimestampsOf(entry, name));
  }
  return [];
};

const listPage = async (
  harness: Harness,
  principal: VerifiedPrincipalContext,
  input: Readonly<Record<string, unknown>>,
) => ListedSchema.parse(outputOf(await harness.invoke(principal, operationIds.list, input)));

const issuedCursor = async (
  harness: Harness,
  principal: VerifiedPrincipalContext,
  input: Readonly<Record<string, unknown>>,
): Promise<string> => {
  const cursor = (await listPage(harness, principal, input)).nextCursor;
  if (cursor === null) throw new Error('expected a continuation cursor');
  return cursor;
};

const idsThroughLastPage = async (
  harness: Harness,
  principal: VerifiedPrincipalContext,
  firstPage: z.infer<typeof ListedSchema>,
  filter: Readonly<Record<string, unknown>>,
): Promise<string[]> => {
  const seen = firstPage.items.map((item) => item.requestId);
  let cursor = firstPage.nextCursor;
  while (cursor !== null && seen.length <= 50) {
    const page = await listPage(harness, principal, { ...filter, limit: 1, cursor });
    seen.push(...page.items.map((item) => item.requestId));
    cursor = page.nextCursor;
  }
  return seen;
};

const listIds = async (harness: Harness, principal: VerifiedPrincipalContext) =>
  ListedSchema.parse(outputOf(await harness.invoke(principal, operationIds.list, {}))).items.map(
    (item) => item.requestId,
  );

const requestRows = (harness: Harness): Promise<readonly unknown[]> =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() =>
        columnsOf(
          harness.access.queryRows(
            context,
            'SELECT * FROM stendar_connections_enrollment_requests',
          ),
        ),
      ),
    ),
  );

const insertConnection = (
  harness: Harness,
  input: {
    readonly connectionId: string;
    readonly workspaceId: string;
    readonly connectorId: string;
  },
): Promise<void> => {
  const portfolioUuid = '8f1b0c2e-3d4a-4b5c-9d6e-7f8a9b0c1d2e';
  const recordedAt = new Date(startMilliseconds).toISOString();
  const row: Readonly<Record<string, unknown>> = {
    connection_id: input.connectionId,
    workspace_id: input.workspaceId,
    connector_id: input.connectorId,
    connector_revision: 1,
    rail: 'live_rail',
    label: null,
    provider_account_ref: portfolioUuid,
    account_kind: 'DEFAULT',
    books_account_id: `example:live:${portfolioUuid}`,
    settlement_asset: 'USD',
    credential_handle: `pcr_${'d'.repeat(32)}`,
    credential_key_name: 'organizations/org-1/apiKeys/key-1',
    credential_fingerprint: 'e'.repeat(64),
    credential_algorithm: 'ecdsa-p256',
    can_view: 1,
    can_trade: 1,
    can_transfer: 0,
    permissions_observed_at: recordedAt,
    warnings_json: '["shared_key_risk"]',
    transfer_override: 0,
    state: 'active',
    blocked_reason: null,
    created_at: recordedAt,
    updated_at: recordedAt,
    version: 1,
  };
  const columns = Object.keys(row);
  return Effect.runPromise(
    harness.resource.write((context) =>
      Effect.sync(() => {
        harness.access.execute(
          context,
          `INSERT INTO stendar_connections_records (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
          Object.values(row),
        );
      }),
    ),
  );
};

const rejectionCode = (result: InvocationDispatchResult): string => {
  if (result.kind !== 'invocation-rejected') throw new Error(JSON.stringify(result));
  return result.code;
};

const durableLifecycle = {
  recovery: {
    kind: 'idempotency-binding',
    binding: 'principal-operation-key',
    mismatch: 'reject',
  },
  wait: {
    kind: 'bounded-record-observation',
    maximumDurationMs: 30_000,
    disconnectEffect: 'none',
  },
  pagination: { kind: 'not-applicable' },
  freshness: { kind: 'not-applicable' },
  cancellationRequest: { kind: 'not-applicable' },
};

const immediateLifecycle = {
  recovery: { kind: 'not-applicable' },
  wait: { kind: 'not-applicable' },
  pagination: { kind: 'not-applicable' },
  freshness: { kind: 'observed-at', staleAfter: 'not-applicable' },
  cancellationRequest: { kind: 'not-applicable' },
};

const durableExecution = {
  kind: 'durable',
  idempotencyKey: 'required',
  callerRequestId: 'required',
};

const expectedContracts = [
  {
    operationId: operationIds.create,
    audience: 'any',
    principalClass: 'verified',
    requiredScopes: [requestScope],
    execution: durableExecution,
    stateEffect: { kind: 'inert-create' },
    lifecycle: durableLifecycle,
  },
  {
    operationId: operationIds.read,
    audience: 'any',
    principalClass: 'verified',
    requiredScopes: [requestScope],
    execution: { kind: 'immediate' },
    stateEffect: { kind: 'read' },
    lifecycle: immediateLifecycle,
  },
  {
    operationId: operationIds.list,
    audience: 'any',
    principalClass: 'verified',
    requiredScopes: [requestScope],
    execution: { kind: 'immediate' },
    stateEffect: { kind: 'read' },
    lifecycle: {
      ...immediateLifecycle,
      pagination: { kind: 'opaque-cursor', scopedToPrincipal: true, expiring: true },
    },
  },
  {
    operationId: operationIds.withdraw,
    audience: 'any',
    principalClass: 'verified',
    requiredScopes: [requestScope],
    execution: durableExecution,
    stateEffect: { kind: 'mutation' },
    lifecycle: durableLifecycle,
  },
  {
    operationId: operationIds.claim,
    audience: 'human',
    principalClass: 'human-session',
    requiredScopes: [],
    execution: durableExecution,
    stateEffect: { kind: 'mutation' },
    lifecycle: durableLifecycle,
  },
  {
    operationId: operationIds.decline,
    audience: 'human',
    principalClass: 'human-session',
    requiredScopes: [],
    execution: durableExecution,
    stateEffect: { kind: 'human-decision' },
    lifecycle: durableLifecycle,
  },
] as const;

describe('connections enrollment request and claim operations', () => {
  it('registers each contract with the audience, scopes, execution, state effect, capability family, and lifecycle that ticket 619 fixes', async () => {
    await withHarness(async ({ dispatcher }) => {
      for (const expected of expectedContracts) {
        const described = dispatcher.describe(expected.operationId, humanA);
        expect(described, expected.operationId).toBeDefined();
        expect(described?.artifact, expected.operationId).toMatchObject({
          operationId: expected.operationId,
          owner: 'harness.connections',
          contractVersion: 1,
          capabilityFamily: 'provider-credentials',
          execution: expected.execution,
          stateEffect: expected.stateEffect,
          access: {
            audience: expected.audience,
            principalClass: expected.principalClass,
            requiredScopes: expected.requiredScopes,
            disclosureProfile: `${expected.operationId}.result`,
          },
          lifecycle: expected.lifecycle,
        });
      }
      expect(requestOperationScopeSources.map((contract) => contract.operationId).sort()).toEqual(
        Object.values(operationIds).sort(),
      );
    });
  });

  it('hides claim and decline from agent discovery and answers an agent call with OPERATION_UNKNOWN', async () => {
    await withHarness(async ({ dispatcher, invoke }) => {
      for (const operationId of [operationIds.claim, operationIds.decline]) {
        expect(dispatcher.describe(operationId, humanA), operationId).toBeDefined();
        expect(dispatcher.describe(operationId, agentA), operationId).toBeUndefined();
        const result = await invoke(agentA, operationId, {
          idempotencyKey: 'agent-key-1',
          callerRequestId: 'agent-call-1',
          requestId: `cer_${'a'.repeat(32)}`,
        });
        expect(rejectionCode(result), operationId).toBe('OPERATION_UNKNOWN');
      }
    });
  });

  it('rejects create, read, list, and withdraw with MISSING_SCOPE for an agent without connections:request', async () => {
    await withHarness(async ({ invoke }) => {
      const requestId = `cer_${'b'.repeat(32)}`;
      const calls = [
        [
          operationIds.create,
          {
            idempotencyKey: 'key-1',
            callerRequestId: 'call-1',
            kind: 'new_connection',
            connectorId,
            rail: 'live_rail',
          },
        ],
        [operationIds.read, { requestId }],
        [operationIds.list, {}],
        [operationIds.withdraw, { idempotencyKey: 'key-2', callerRequestId: 'call-2', requestId }],
      ] as const;
      for (const [operationId, input] of calls) {
        expect(rejectionCode(await invoke(unscopedAgent, operationId, input)), operationId).toBe(
          'MISSING_SCOPE',
        );
      }
    });
  });

  it('lets an agent with connections:request create, read, list, and withdraw its own request through the dispatcher', async () => {
    await withHarness(async (harness) => {
      const created = CreatedRequestSchema.parse(
        outputOf(await harness.invoke(agentA, operationIds.create, createInput('create-1'))),
      );
      const requestId = created.request.requestId;
      expect(created.record).toEqual(recordOf(requestId));
      expect(created.version.value).toBe(created.request.version);
      expect(created.replayed).toBe(false);
      expect(created.request).toMatchObject({
        workspaceId,
        kind: 'new_connection',
        connectorId,
        rail: 'live_rail',
        label: 'Agent trading account',
        targetConnectionId: null,
        requesterKind: 'agent',
        requesterId: 'agent-a',
        state: 'pending',
        expiresAt: new Date(startMilliseconds + 3_600_000).toISOString(),
      });

      expect(outputOf(await harness.invoke(agentA, operationIds.read, { requestId }))).toEqual({
        kind: 'visible',
        request: created.request,
      });
      expect(await listIds(harness, agentA)).toEqual([requestId]);

      const withdrawn = AcceptedRequestSchema.parse(
        outputOf(
          await harness.invoke(
            agentA,
            operationIds.withdraw,
            decisionInput('withdraw-1', requestId),
          ),
        ),
      );
      expect(withdrawn.record).toEqual(recordOf(requestId));
      expect(withdrawn.request.state).toBe('withdrawn');
      expect(withdrawn.version.value).toBe(withdrawn.request.version);
      expect(withdrawn.request.version).toBeGreaterThan(created.request.version);
      expect(withdrawn.replayed).toBe(false);
      expect((await readRequest(harness, agentA, requestId)).state).toBe('withdrawn');
    });
  });

  it('returns accepted with replayed true and the same record when a create repeats its idempotency key', async () => {
    await withHarness(async (harness) => {
      const first = CreatedRequestSchema.parse(
        outputOf(await harness.invoke(agentA, operationIds.create, createInput('replay-1'))),
      );
      const second = CreatedRequestSchema.parse(
        outputOf(await harness.invoke(agentA, operationIds.create, createInput('replay-1'))),
      );
      expect(second.replayed).toBe(true);
      expect(second.record).toEqual(first.record);
      expect(second.request).toEqual(first.request);
      expect(await listIds(harness, agentA)).toEqual([first.request.requestId]);
    });
  });

  it('names the setup guide URL of the connector definition in a created and a replayed request', async () => {
    await withHarness(async (harness) => {
      const input = createInput('guided-1', { connectorId: guidedConnectorId });
      const first = CreatedRequestSchema.parse(
        outputOf(await harness.invoke(agentA, operationIds.create, input)),
      );
      const second = CreatedRequestSchema.parse(
        outputOf(await harness.invoke(agentA, operationIds.create, input)),
      );

      expect(first.request.connectorId).toBe(guidedConnectorId);
      expect(first.setupGuideUrl).toBe(guidedSetupGuideUrl);
      expect(second.replayed).toBe(true);
      expect(second.setupGuideUrl).toBe(guidedSetupGuideUrl);
    });
  });

  it('names no setup guide URL for a request whose connector definition has none', async () => {
    await withHarness(async (harness) => {
      const created = CreatedRequestSchema.parse(
        outputOf(await harness.invoke(agentA, operationIds.create, createInput('unguided-1'))),
      );

      expect(created.request.connectorId).toBe(connectorId);
      expect(created.setupGuideUrl).toBeNull();
    });
  });

  it('rejects a create that reuses an idempotency key with a changed intent as idempotency_conflict and stores no second request', async () => {
    await withHarness(async (harness) => {
      const first = await createRequest(harness, agentA, 'conflict-1');
      expect(
        outputOf(
          await harness.invoke(
            agentA,
            operationIds.create,
            createInput('conflict-1', { label: 'A different label' }),
          ),
        ),
      ).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      expect(await listIds(harness, agentA)).toEqual([first.requestId]);
    });
  });

  it("answers unknown when an agent reads, lists, or withdraws another agent's request", async () => {
    await withHarness(async (harness) => {
      const request = await createRequest(harness, agentA, 'owner-1');
      expect(
        outputOf(await harness.invoke(agentB, operationIds.read, { requestId: request.requestId })),
      ).toEqual({ kind: 'unknown' });
      expect(await listIds(harness, agentB)).toEqual([]);
      expect(
        outputOf(
          await harness.invoke(
            agentB,
            operationIds.withdraw,
            decisionInput('steal-1', request.requestId),
          ),
        ),
      ).toEqual({ kind: 'rejected', reason: 'unknown' });
      expect(await listIds(harness, agentA)).toEqual([request.requestId]);
    });
  });

  it('passes the pending limit through unchanged as pending_limit_reached on the eleventh pending request', async () => {
    await withHarness(async (harness) => {
      for (let index = 0; index < 10; index += 1) {
        await createRequest(harness, agentA, `limit-${index}`);
      }
      expect(
        outputOf(await harness.invoke(agentA, operationIds.create, createInput('limit-10'))),
      ).toEqual({ kind: 'rejected', reason: 'pending_limit_reached' });
    });
  });

  it('rejects a create and a withdraw on uncertain trusted time as clock_uncertain with no clock object', async () => {
    await withHarness(async (harness) => {
      const request = await createRequest(harness, agentA, 'clock-0');
      harness.clock.trustedTime = {
        kind: 'clock_uncertain',
        recordedAt: '2026-10-25T12:00:01.000Z',
      };
      expect(
        outputOf(await harness.invoke(agentA, operationIds.create, createInput('clock-1'))),
      ).toEqual({ kind: 'rejected', reason: 'clock_uncertain' });
      expect(
        outputOf(
          await harness.invoke(
            agentA,
            operationIds.withdraw,
            decisionInput('clock-2', request.requestId),
          ),
        ),
      ).toEqual({ kind: 'rejected', reason: 'clock_uncertain' });
    });
  });

  it('rejects a secret-shaped label at path label with SECRET_MATERIAL_SHAPED for both request kinds, stores nothing, and keeps later reads disclosable', async () => {
    await withHarness(async (harness) => {
      const label = 'MarketDataSyncAgent2';
      const inputs = [
        createInput('secret-1', { label }),
        createInput('secret-2', {
          label,
          kind: 'credential_replacement',
          targetConnectionId: `con_${'c'.repeat(32)}`,
        }),
      ];
      for (const input of inputs) {
        const output = outputOf(await harness.invoke(agentA, operationIds.create, input));
        expect(output).toEqual({
          kind: 'rejected',
          reason: 'invalid-request',
          fieldIssues: [
            {
              revision: 'field-issue.v1',
              kind: 'field-issue',
              path: ['label'],
              code: 'SECRET_MATERIAL_SHAPED',
              message: matching.any(String),
            },
          ],
        });
        expect(JSON.stringify(output)).not.toContain(label);
      }
      expect(await requestRows(harness)).toEqual([]);
      expect(await listIds(harness, agentA)).toEqual([]);
      expect(await listIds(harness, humanA)).toEqual([]);
    });
  });

  it("lets a human claim a request through the dispatcher, and the claim output names the request's durable record at its current version", async () => {
    await withHarness(async (harness) => {
      const request = await createRequest(harness, agentA, 'claimable-1');
      const claimed = outputOf(
        await harness.invoke(
          humanA,
          operationIds.claim,
          decisionInput('claim-1', request.requestId),
        ),
      );
      const current = await readRequest(harness, humanA, request.requestId);
      expect(claimed).toEqual({
        kind: 'accepted',
        record: recordOf(request.requestId),
        version: { revision: 'record-version.v1', kind: 'record-version', value: current.version },
        claim: {
          claimId: current['activeClaimId'],
          requestId: request.requestId,
          state: 'active',
          expiresAt: new Date(startMilliseconds + 600_000).toISOString(),
        },
        replayed: false,
      });
      expect(current['activeClaimId']).toMatch(/^ccl_[0-9a-f]{32}$/u);
    });
  });

  it('returns the same claim and record with replayed true when a claim repeats its idempotency key', async () => {
    await withHarness(async (harness) => {
      const request = await createRequest(harness, agentA, 'claim-replay-1');
      const claimInput = decisionInput('claim-replay', request.requestId);
      const first = z
        .object({ replayed: z.literal(false) })
        .loose()
        .parse(outputOf(await harness.invoke(humanA, operationIds.claim, claimInput)));
      expect(outputOf(await harness.invoke(humanA, operationIds.claim, claimInput))).toEqual({
        ...first,
        replayed: true,
      });
    });
  });

  it('passes already_claimed through unchanged when another session of the owner claims an actively claimed request', async () => {
    await withHarness(async (harness) => {
      const request = await createRequest(harness, agentA, 'contested-1');
      outputOf(
        await harness.invoke(
          humanA,
          operationIds.claim,
          decisionInput('claim-a', request.requestId),
        ),
      );
      expect(
        outputOf(
          await harness.invoke(
            ownerElsewhere,
            operationIds.claim,
            decisionInput('claim-b', request.requestId),
          ),
        ),
      ).toEqual({ kind: 'rejected', reason: 'already_claimed' });
    });
  });

  it('lets a human decline a request through the dispatcher, and the requesting agent reads it as declined', async () => {
    await withHarness(async (harness) => {
      const request = await createRequest(harness, agentA, 'declinable-1');
      const declined = AcceptedRequestSchema.parse(
        outputOf(
          await harness.invoke(
            humanA,
            operationIds.decline,
            decisionInput('decline-1', request.requestId),
          ),
        ),
      );
      expect(declined.record).toEqual(recordOf(request.requestId));
      expect(declined.request.state).toBe('declined');
      expect(declined.version.value).toBe(declined.request.version);
      expect(declined.replayed).toBe(false);
      expect(
        outputOf(await harness.invoke(agentA, operationIds.read, { requestId: request.requestId })),
      ).toEqual({ kind: 'visible', request: declined.request });
    });
  });

  it('throws TypeError from the claim and decline handlers for a non-human principal and leaves the request unclaimed and pending', async () => {
    await withHarness(async (harness) => {
      const request = await createRequest(harness, agentA, 'agent-claim-1');
      for (const operationId of [operationIds.claim, operationIds.decline]) {
        const definition = harness.operations.find(
          (operation) => operation.contract.operationId === operationId,
        );
        if (definition === undefined) throw new Error(`missing operation ${operationId}`);
        await expect(
          definition.handler(decisionInput(`${operationId}-agent`, request.requestId), agentA),
          operationId,
        ).rejects.toThrow(TypeError);
      }
      expect(
        outputOf(await harness.invoke(agentA, operationIds.read, { requestId: request.requestId })),
      ).toEqual({ kind: 'visible', request });
    });
  });

  it("keeps session IDs, secret material, and other principals' requests out of every output", async () => {
    await withHarness(async (harness) => {
      const ownRequest = await createRequest(harness, agentA, 'flow-a');
      const otherRequest = await createRequest(harness, agentB, 'flow-b');
      const agentOutputs = [
        outputOf(await harness.invoke(agentA, operationIds.list, {})),
        outputOf(
          await harness.invoke(agentA, operationIds.read, { requestId: ownRequest.requestId }),
        ),
        outputOf(
          await harness.invoke(agentA, operationIds.read, { requestId: otherRequest.requestId }),
        ),
      ];
      const humanOutputs = [
        outputOf(
          await harness.invoke(
            humanA,
            operationIds.claim,
            decisionInput('flow-claim', ownRequest.requestId),
          ),
        ),
        outputOf(await harness.invoke(humanA, operationIds.list, {})),
        outputOf(
          await harness.invoke(humanA, operationIds.read, { requestId: ownRequest.requestId }),
        ),
        outputOf(
          await harness.invoke(
            humanA,
            operationIds.decline,
            decisionInput('flow-decline', otherRequest.requestId),
          ),
        ),
      ];
      agentOutputs.push(
        outputOf(await harness.invoke(agentA, operationIds.list, {})),
        outputOf(
          await harness.invoke(agentA, operationIds.read, { requestId: ownRequest.requestId }),
        ),
      );
      for (const output of [...agentOutputs, ...humanOutputs]) {
        expect(JSON.stringify(output)).not.toContain(sessionSentinel);
        expect(secretMaterialPaths(output)).toEqual([]);
      }
      for (const output of agentOutputs) {
        expect(JSON.stringify(output)).not.toContain(otherRequest.requestId);
      }
    });
  });

  it('pages a list oldest first with an opaque cursor that only the issuing principal can use before it expires', async () => {
    await withHarness(async (harness) => {
      const created: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        harness.clock.trustedTime = trustedAt(startMilliseconds + index * 1_000);
        created.push((await createRequest(harness, agentA, `page-${index}`)).requestId);
      }
      const first = ListedSchema.parse(
        outputOf(await harness.invoke(agentA, operationIds.list, { limit: 2 })),
      );
      expect(first.items.map((item) => item.requestId)).toEqual(created.slice(0, 2));
      const cursor = first.nextCursor;
      if (cursor === null) throw new Error('expected a continuation cursor');
      const second = ListedSchema.parse(
        outputOf(await harness.invoke(agentA, operationIds.list, { cursor, limit: 2 })),
      );
      expect(second.nextCursor).toBeNull();
      expect(second.items.map((item) => item.requestId)).toEqual(created.slice(2));
      const tampered = `${cursor.slice(0, -1)}${cursor.endsWith('0') ? '1' : '0'}`;
      for (const [principal, token] of [
        [agentB, cursor],
        [humanA, cursor],
        [agentA, tampered],
      ] as const) {
        expect(
          outputOf(await harness.invoke(principal, operationIds.list, { cursor: token })),
        ).toEqual({ kind: 'invalid-request' });
      }
      harness.clock.wallMilliseconds += 600_000;
      expect(outputOf(await harness.invoke(agentA, operationIds.list, { cursor }))).toEqual({
        kind: 'invalid-request',
      });
    });
  });

  it('rejects a list cursor reused with a different states filter as invalid-request and continues it under the filter that issued it', async () => {
    await withHarness(async (harness) => {
      const created: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        harness.clock.trustedTime = trustedAt(startMilliseconds + index * 1_000);
        created.push((await createRequest(harness, agentA, `filter-${index}`)).requestId);
      }
      const first = ListedSchema.parse(
        outputOf(
          await harness.invoke(agentA, operationIds.list, { states: ['pending'], limit: 1 }),
        ),
      );
      const cursor = first.nextCursor;
      if (cursor === null) throw new Error('expected a continuation cursor');
      for (const filter of [{}, { states: ['withdrawn'] }, { states: ['pending', 'withdrawn'] }]) {
        expect(
          outputOf(await harness.invoke(agentA, operationIds.list, { ...filter, cursor })),
          JSON.stringify(filter),
        ).toEqual({ kind: 'invalid-request' });
      }
      expect(
        ListedSchema.parse(
          outputOf(
            await harness.invoke(agentA, operationIds.list, { states: ['pending'], cursor }),
          ),
        ).items.map((item) => item.requestId),
      ).toEqual(created.slice(1));
    });
  });

  it('issues list cursors to the requesting agent and the human that hold no decodable createdAt or other timestamp of a listed request', async () => {
    await withHarness(async (harness) => {
      for (let index = 0; index < 2; index += 1) {
        harness.clock.trustedTime = trustedAt(startMilliseconds + index * 1_000);
        await createRequest(harness, agentA, `timestamps-${index}`);
      }
      const rowTimestamps = rowTimestampsOf((await listPage(harness, humanA, {})).items);
      expect(rowTimestamps.length).toBeGreaterThan(0);
      for (const principal of [agentA, humanA]) {
        const decoded = decodedCursorText(await issuedCursor(harness, principal, { limit: 1 }));
        expect(decoded, principal.kind).not.toMatch(isoTimestamp);
        for (const timestamp of rowTimestamps) {
          expect(decoded, timestamp).not.toContain(timestamp);
        }
      }
    });
  });

  it('answers a list with invalid-request for a cursor whose last listed request was removed from storage between pages, which no operation does, and lists the remaining requests from the start', async () => {
    await withHarness(async (harness) => {
      const created: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        harness.clock.trustedTime = trustedAt(startMilliseconds + index * 1_000);
        created.push((await createRequest(harness, agentA, `removed-${index}`)).requestId);
      }
      const issued = [
        [agentA, await issuedCursor(harness, agentA, { limit: 1 })],
        [humanA, await issuedCursor(harness, humanA, { limit: 1 })],
      ] as const;
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() => {
            harness.access.execute(
              context,
              'DELETE FROM stendar_connections_enrollment_requests WHERE request_id = ?',
              [created[0]],
            );
          }),
        ),
      );
      for (const [principal, cursor] of issued) {
        expect(
          outputOf(await harness.invoke(principal, operationIds.list, { limit: 1, cursor })),
          principal.kind,
        ).toEqual({ kind: 'invalid-request' });
        expect(await listIds(harness, principal)).toEqual(created.slice(1));
      }
    });
  });

  it('pages a list with limit 1 for the requesting agent and the human by request ID among requests created at the same moment, each once', async () => {
    await withHarness(async (harness) => {
      const sameMoment: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        sameMoment.push((await createRequest(harness, agentA, `tie-${index}`)).requestId);
      }
      for (const principal of [agentA, humanA]) {
        const firstPage = await listPage(harness, principal, { limit: 1 });
        expect(await idsThroughLastPage(harness, principal, firstPage, {}), principal.kind).toEqual(
          sameMoment.toSorted((left, right) => (left < right ? -1 : 1)),
        );
      }
    });
  });

  it('continues a pending list cursor for the requesting agent and the human after its last listed request was withdrawn between pages', async () => {
    await withHarness(async (harness) => {
      const created: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        harness.clock.trustedTime = trustedAt(startMilliseconds + index * 1_000);
        created.push((await createRequest(harness, agentA, `withdrawn-${index}`)).requestId);
      }
      const filter = { states: ['pending'] };
      const firstPages = [
        [agentA, await listPage(harness, agentA, { ...filter, limit: 1 })],
        [humanA, await listPage(harness, humanA, { ...filter, limit: 1 })],
      ] as const;
      expect(
        AcceptedRequestSchema.parse(
          outputOf(
            await harness.invoke(
              agentA,
              operationIds.withdraw,
              decisionInput('withdrawn-between-pages', created[0] ?? ''),
            ),
          ),
        ).request.state,
      ).toBe('withdrawn');
      for (const [principal, firstPage] of firstPages) {
        expect(
          await idsThroughLastPage(harness, principal, firstPage, filter),
          principal.kind,
        ).toEqual(created);
      }
    });
  });

  it('includes a request created between pages when the requesting agent and the human continue a list', async () => {
    await withHarness(async (harness) => {
      const created: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        harness.clock.trustedTime = trustedAt(startMilliseconds + index * 1_000);
        created.push((await createRequest(harness, agentA, `between-${index}`)).requestId);
      }
      const firstPages = [
        [agentA, await listPage(harness, agentA, { limit: 1 })],
        [humanA, await listPage(harness, humanA, { limit: 1 })],
      ] as const;
      harness.clock.trustedTime = trustedAt(startMilliseconds + 2_000);
      created.push((await createRequest(harness, agentA, 'between-2')).requestId);
      for (const [principal, firstPage] of firstPages) {
        expect(await idsThroughLastPage(harness, principal, firstPage, {}), principal.kind).toEqual(
          created,
        );
      }
    });
  });

  it('ends a page early when its requests would exceed the output bound and continues it with a cursor', async () => {
    await withHarness(
      async (harness) => {
        const largeWorkspace = `w${'2'.repeat(127)}`;
        const largeHuman = human(`h${'1'.repeat(127)}`, 'session-large-4b2e', largeWorkspace);
        const targetConnectionId = `con_${'c'.repeat(32)}`;
        await insertConnection(harness, {
          connectionId: targetConnectionId,
          workspaceId: largeWorkspace,
          connectorId: longConnectorId,
        });
        const created: string[] = [];
        for (let index = 0; index < 50; index += 1) {
          const requestId = CreatedRequestSchema.parse(
            outputOf(
              await harness.invoke(
                largeHuman,
                operationIds.create,
                createInput(`large-${index}`, {
                  kind: 'credential_replacement',
                  connectorId: longConnectorId,
                  targetConnectionId,
                  label: '\u0001'.repeat(80),
                }),
              ),
            ),
          ).request.requestId;
          outputOf(
            await harness.invoke(
              largeHuman,
              operationIds.claim,
              decisionInput(`large-claim-${index}`, requestId),
            ),
          );
          created.push(requestId);
        }
        const listed: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = ListedSchema.parse(
            outputOf(
              await harness.invoke(
                largeHuman,
                operationIds.list,
                cursor === undefined ? {} : { cursor },
              ),
            ),
          );
          pages += 1;
          listed.push(...page.items.map((item) => item.requestId));
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        expect(pages).toBeGreaterThan(1);
        expect(listed.sort()).toEqual([...created].sort());
      },
      `h${'1'.repeat(127)}`,
    );
  });
});

type DeclineSubstitute = (answer: RequestDecisionResult) => RequestDecisionResult;

const substitutingDecline =
  (substitute: { current: DeclineSubstitute | undefined }) =>
  (real: EnrollmentRequests): EnrollmentRequests => ({
    ...real,
    decline: (input) =>
      Effect.map(real.decline(input), (answer) => substitute.current?.(answer) ?? answer),
  });

const DisclosureFailureSchema = z
  .object({
    kind: z.literal('disclosure-failure'),
    code: z.literal('DISCLOSURE_FAILED'),
  })
  .loose();

describe('connections decline answers at the operation boundary', () => {
  const acceptedOnly =
    (change: (request: EnrollmentRequest) => EnrollmentRequest): DeclineSubstitute =>
    (answer) =>
      answer.kind === 'rejected' ? answer : { ...answer, request: change(answer.request) };
  const mismatches: ReadonlyArray<{
    readonly name: string;
    readonly substitute: (other: EnrollmentRequest) => DeclineSubstitute;
  }> = [
    {
      name: 'another request, declined',
      substitute: (other) =>
        acceptedOnly(() => ({
          ...other,
          state: 'declined',
          version: other.version + 1,
        })),
    },
    {
      name: 'the asked request, still pending',
      substitute: () => acceptedOnly((request) => ({ ...request, state: 'pending' })),
    },
    {
      name: 'the asked request, withdrawn instead',
      substitute: () => acceptedOnly((request) => ({ ...request, state: 'withdrawn' })),
    },
  ];

  for (const replayed of [false, true]) {
    for (const { name, substitute: mismatch } of mismatches) {
      it(`answers a committed decline whose program reports ${name}, replayed ${String(replayed)}, as a disclosure failure and never as an accepted decline`, async () => {
        const substitute: { current: DeclineSubstitute | undefined } = {
          current: undefined,
        };
        await withHarness(
          async (harness) => {
            const asked = await createRequest(harness, agentA, 'asked-1');
            const other = EnrollmentRequestSchema.parse(
              await createRequest(harness, agentA, 'other-1'),
            );
            const input = decisionInput('decline-mismatch', asked.requestId);
            if (replayed) {
              AcceptedRequestSchema.parse(
                outputOf(await harness.invoke(humanA, operationIds.decline, input)),
              );
            }
            substitute.current = mismatch(other);

            const answer = await harness.invoke(humanA, operationIds.decline, input);

            expect(DisclosureFailureSchema.safeParse(answer).success, JSON.stringify(answer)).toBe(
              true,
            );
            expect(await readRequest(harness, humanA, asked.requestId)).toMatchObject({
              state: 'declined',
              version: asked.version + 1,
            });
            expect(await readRequest(harness, humanA, other.requestId)).toEqual(other);
            const declines = (await harness.auditRecords()).filter(
              (record) => record.eventType === 'connections.enrollment-request.declined',
            );
            expect(declines).toHaveLength(1);
          },
          'human-1',
          { requests: substitutingDecline(substitute) },
        );
      });
    }

    it(`answers a valid decline as accepted for the asked request, replayed ${String(replayed)}`, async () => {
      await withHarness(async (harness) => {
        const asked = await createRequest(harness, agentA, 'asked-valid');
        const input = decisionInput('decline-valid', asked.requestId);
        const first = AcceptedRequestSchema.parse(
          outputOf(await harness.invoke(humanA, operationIds.decline, input)),
        );
        const answer = replayed
          ? AcceptedRequestSchema.parse(
              outputOf(await harness.invoke(humanA, operationIds.decline, input)),
            )
          : first;

        expect(answer).toEqual({ ...first, replayed });
        expect(answer.record).toEqual(recordOf(asked.requestId));
        expect(answer.request).toMatchObject({
          requestId: asked.requestId,
          state: 'declined',
          version: asked.version + 1,
        });
        expect(answer.version.value).toBe(answer.request.version);
      });
    });

    it(`passes a genuine refusal through as rejected, asked ${replayed ? 'again with the same identity' : 'once'}`, async () => {
      await withHarness(async (harness) => {
        const asked = await createRequest(harness, agentA, 'asked-refused');
        AcceptedRequestSchema.parse(
          outputOf(
            await harness.invoke(
              agentA,
              operationIds.withdraw,
              decisionInput('withdraw-first', asked.requestId),
            ),
          ),
        );
        const input = decisionInput('decline-refused', asked.requestId);
        if (replayed) await harness.invoke(humanA, operationIds.decline, input);

        expect(outputOf(await harness.invoke(humanA, operationIds.decline, input))).toEqual({
          kind: 'rejected',
          reason: 'not_pending',
        });
      });
    });
  }

  const outsideContract: ReadonlyArray<{
    readonly name: string;
    readonly substitute: (other: EnrollmentRequest) => DeclineSubstitute;
  }> = [
    {
      name: 'the asked request at version 0',
      substitute: () => acceptedOnly((request) => ({ ...request, version: 0 })),
    },
    {
      name: 'another request at version 0',
      substitute: (other) => acceptedOnly(() => ({ ...other, state: 'declined', version: 0 })),
    },
    {
      name: 'the asked request, still pending, at version 0',
      substitute: () => acceptedOnly((request) => ({ ...request, state: 'pending', version: 0 })),
    },
    {
      name: 'another request in a state decline never reports',
      substitute: (other) =>
        acceptedOnly(() => ({ ...other, state: 'gone' as EnrollmentRequest['state'] })),
    },
  ];

  for (const replayed of [false, true]) {
    for (const { name, substitute: outside } of outsideContract) {
      it(`keeps a committed decline whose program reports ${name}, replayed ${String(replayed)}, as OUTPUT_INVALID before the request check`, async () => {
        const substitute: { current: DeclineSubstitute | undefined } = { current: undefined };
        await withHarness(
          async (harness) => {
            const asked = await createRequest(harness, agentA, 'asked-schema');
            const other = EnrollmentRequestSchema.parse(
              await createRequest(harness, agentA, 'other-schema'),
            );
            const input = decisionInput('decline-schema', asked.requestId);
            if (replayed) {
              AcceptedRequestSchema.parse(
                outputOf(await harness.invoke(humanA, operationIds.decline, input)),
              );
            }
            substitute.current = outside(other);

            const answer = await harness.invoke(humanA, operationIds.decline, input);

            expect(answer).toMatchObject({ kind: 'invocation-rejected', code: 'OUTPUT_INVALID' });
            expect(await readRequest(harness, humanA, asked.requestId)).toMatchObject({
              state: 'declined',
              version: asked.version + 1,
            });
            expect(await readRequest(harness, humanA, other.requestId)).toEqual(other);
            const declines = (await harness.auditRecords()).filter(
              (record) => record.eventType === 'connections.enrollment-request.declined',
            );
            expect(declines).toHaveLength(1);
          },
          'human-1',
          { requests: substitutingDecline(substitute) },
        );
      });
    }
  }
});

describe('acceptsDeclineOf', () => {
  const askedId = `cer_${'a'.repeat(32)}`;
  const otherId = `cer_${'b'.repeat(32)}`;
  const answer = {
    record: { recordId: askedId },
    version: { value: 2 },
    request: { requestId: askedId, state: 'declined', version: 2 },
  };

  it('accepts an answer whose record, request, state, and version all describe the asked decline', () => {
    expect(acceptsDeclineOf(askedId, answer)).toBe(true);
  });

  it.each([
    { name: 'the record names another request', change: { record: { recordId: otherId } } },
    {
      name: 'the request is another request',
      change: { request: { ...answer.request, requestId: otherId } },
    },
    {
      name: 'record and request both name another request',
      change: {
        record: { recordId: otherId },
        request: { ...answer.request, requestId: otherId },
      },
    },
    {
      name: 'the request is pending',
      change: { request: { ...answer.request, state: 'pending' } },
    },
    {
      name: 'the request is withdrawn',
      change: { request: { ...answer.request, state: 'withdrawn' } },
    },
    { name: 'the answer version is not the request version', change: { version: { value: 3 } } },
    {
      name: 'the request version is not the answer version',
      change: { request: { ...answer.request, version: 1 } },
    },
  ])('refuses an answer where $name', ({ change }) => {
    expect(acceptsDeclineOf(askedId, { ...answer, ...change })).toBe(false);
  });
});
