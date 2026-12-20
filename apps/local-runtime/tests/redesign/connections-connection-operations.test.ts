import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createActionRecord, storePlan } from '@stendar/control/actions/assembly';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import { CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/capability-controls/assembly';
import type { ObservationBatch } from '@stendar/control/books';
import {
  BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  BOOKS_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/books/assembly';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import {
  EffectFactsSchema,
  canonicalJsonSha256,
  parseDecimal,
  type OperationDefinition,
} from '@stendar/control/contracts';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
  type OperationDispatcher,
} from '@stendar/control/contracts/assembly';
import {
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type InvocationDispatchResult,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeConnectionObservationPublication } from '@stendar/control/coordination/connection-observation';
import type { ProtectedSecretHandleCustody, TransactionContext } from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  connectionOperationScopeSources,
  createConnection,
  createConnectionOperations,
  createEnrollmentRequestOperations,
  createFulfillmentOperations,
  generateConnectionId,
  generateCredentialHandle,
  initializeObservationStatus,
  makeConnectionReads,
  makeDisconnection,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  makeFulfillment,
  makeObservationRuns,
  makeSecretEffects,
  type ObservationRuns,
} from '@stendar/connections/assembly';
import {
  ConnectionAgentViewSchema,
  ConnectionHumanViewSchema,
  ConnectionHumanViewWireSchema,
  ConnectionRecordSchema,
  type ConnectionEnrollmentVerifier,
  type ConnectionObservationReader,
  type ConnectionsTrustedNow,
  type EnrollmentVerification,
  type ObservationRead,
} from '@stendar/connections';
import { encryptedFileProtectedSecretCustody } from '../../src/adapters/configured-protected-secret-custody.js';
import { makeDisconnectionObligations } from '../../src/connections/programs.js';
import {
  alteredInTransit,
  outputsOfEveryPage,
  withQueryRoute,
} from './client-protocol-query-route.js';
import {
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { Secret } from '@stendar/control/resources';
import { matching } from '../../../../tests/matchers.js';
import { ownerDecidesEveryGrant } from '../../../../control/tests/support/owner-decision.js';

const directories: string[] = [];
const passphrase = 'connections-connection-operations-passphrase';
const workspaceId = 'default';
const otherWorkspaceId = 'workspace-other';
const requestScope = 'connections:request';
const readScope = 'connections:read';
const connectorId = 'example-exchange';
const connectorRevision = 2;
const purpose = 'provider-credential';
const keyNamePrefix = 'organizations/org-621/apiKeys/key-';
const requestLabel = 'Treasury account';
const startRecordedAt = new Date(financialStart).toISOString();
const signedProbe = new TextEncoder().encode('connection operations signer probe');
const observedBalance = '73519.004812';
const observedAsset = 'BTC';
const outputBudget = 65_536;

const operationIds = {
  read: 'connections.read',
  list: 'connections.list',
  observe: 'connections.observe',
  disconnect: 'connections.disconnect',
} as const;

const requestOperationIds = {
  create: 'connections.enrollment-request.create',
  claim: 'connections.enrollment-request.claim',
  fulfill: 'connections.enrollment-request.fulfill',
} as const;

const humanIn = (workspace: string, humanId: string, sessionId: string) =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: 'runtime-1',
    sessionId,
    authenticatedAt: startRecordedAt,
    authorityEpoch: 1,
    workspaceId: workspace,
    scopes: [requestScope, readScope],
  });

const nonHuman = (
  principalKind: 'agent' | 'automation',
  principalId: string,
  scopes: readonly string[],
  workspace: string = workspaceId,
) =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind,
    credentialId: `credential-${principalId}`,
    expiresAt: '2026-11-30T12:00:00.000Z',
    revocationVersion: 1,
    workspaceId: workspace,
    scopes,
  });

const human = humanIn(workspaceId, 'human-1', 'session-621');
// Only the installation's owner can grant a connection, so the connections that
// another workspace holds are made by the owner's session in that workspace.
const ownerInOtherWorkspace = humanIn(otherWorkspaceId, 'human-1', 'session-621-other');
const otherHuman = humanIn(workspaceId, 'human-3', 'session-621-third');
const agent = nonHuman('agent', 'agent-1', [requestScope, readScope]);
const otherAgent = nonHuman('agent', 'agent-2', [readScope]);
const automation = nonHuman('automation', 'automation-1', [readScope]);
const agentWithoutRead = nonHuman('agent', 'agent-3', [requestScope]);
const agentWithHumanId = nonHuman('agent', 'human-1', [readScope]);

const definition: ConnectorDefinition = {
  connectorId,
  revision: connectorRevision,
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

const durableExecution = {
  kind: 'durable',
  idempotencyKey: 'required',
  callerRequestId: 'required',
};

const durableLifecycle = {
  recovery: { kind: 'idempotency-binding', binding: 'principal-operation-key', mismatch: 'reject' },
  wait: { kind: 'bounded-record-observation', maximumDurationMs: 30_000, disconnectEffect: 'none' },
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

const expectedContracts = [
  {
    operationId: operationIds.read,
    audience: 'any',
    principalClass: 'verified',
    requiredScopes: [readScope],
    execution: { kind: 'immediate' },
    stateEffect: { kind: 'read' },
    authorityEffect: { kind: 'neither' },
    lifecycle: immediateLifecycle,
  },
  {
    operationId: operationIds.list,
    audience: 'any',
    principalClass: 'verified',
    requiredScopes: [readScope],
    execution: { kind: 'immediate' },
    stateEffect: { kind: 'read' },
    authorityEffect: { kind: 'neither' },
    lifecycle: {
      ...immediateLifecycle,
      pagination: { kind: 'opaque-cursor', scopedToPrincipal: true, expiring: true },
    },
  },
  {
    operationId: operationIds.observe,
    audience: 'human',
    principalClass: 'human-session',
    requiredScopes: [],
    execution: durableExecution,
    stateEffect: { kind: 'mutation' },
    authorityEffect: { kind: 'neither' },
    lifecycle: durableLifecycle,
  },
  {
    operationId: operationIds.disconnect,
    audience: 'human',
    principalClass: 'human-session',
    requiredScopes: [],
    execution: durableExecution,
    stateEffect: { kind: 'mutation' },
    authorityEffect: { kind: 'reduces' },
    lifecycle: durableLifecycle,
  },
] as const;

interface Harness {
  readonly financial: FinancialHarness;
  readonly dispatcher: OperationDispatcher;
  readonly operations: readonly OperationDefinition[];
  readonly custody: ProtectedSecretHandleCustody;
  readonly runs: ObservationRuns;
  readonly nextPortfolio: (portfolioUuid: string) => void;
  readonly invoke: (
    principal: VerifiedPrincipalContext,
    operationId: string,
    input: unknown,
  ) => Promise<InvocationDispatchResult>;
}

afterEach(() => {
  removeFinancialDatabases();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const balanceBatch = (input: {
  readonly connectionId: string;
  readonly booksAccountId: string;
  readonly observedAt: string;
}): ObservationBatch => {
  const provenance = {
    bindingId: input.connectionId,
    sourceSequence: null,
    observedAt: input.observedAt,
  };
  return {
    accounts: [],
    instruments: [],
    cash: [],
    holdings: [],
    balances: [
      {
        accountId: input.booksAccountId,
        asset: observedAsset,
        available: parseDecimal(observedBalance),
        held: parseDecimal('0'),
        executionPosture: 'live_rail',
        provenance,
      },
    ],
    completeBalanceSnapshots: [
      { accountId: input.booksAccountId, executionPosture: 'live_rail', provenance },
    ],
  };
};

const withHarness = (
  operation: (harness: Harness) => Promise<void>,
  options: { readonly obligations?: boolean } = {},
) =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const entry of [
        ...BOOKS_PERSISTENCE_DEFINITIONS,
        ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
        ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
        ...(options.obligations === true ? CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS : []),
      ]) {
        financial.access.execute(context, entry.createStatement);
      }
    });
    const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-connection-operations-'));
    directories.push(directory);
    const configured = encryptedFileProtectedSecretCustody({
      filePath: join(directory, 'secrets.enc.json'),
      passphrase: Secret.fromText(passphrase),
      installationScope: 'installation-connections-connection-operations',
    });
    if (configured.kind !== 'encrypted-file') throw new Error('expected encrypted-file custody');
    const custody = configured.custody;
    const { resource, access } = financial;
    const persistence = makeAuditPersistence({ resource, access });
    const ports = {
      resource,
      access,
      trustedTime: () =>
        Effect.sync(
          (): ConnectionsTrustedNow => ({
            kind: 'trusted',
            nowMilliseconds: financial.readings.wallClockMilliseconds,
            recordedAt: new Date(financial.readings.wallClockMilliseconds).toISOString(),
          }),
        ),
      appendAudit: (
        context: TransactionContext,
        record: Parameters<typeof appendAuditRecord>[1]['record'],
      ) => {
        appendAuditRecord(context, { persistence, record });
      },
    };
    let portfolio = '0f8fad5b-d9cb-469f-a165-708677289501';
    const verifier: ConnectionEnrollmentVerifier = {
      connectorId,
      verify: (input) =>
        Effect.map(
          input.sign(signedProbe),
          (): EnrollmentVerification => ({
            kind: 'verified',
            providerAccountRef: portfolio,
            accountKind: 'DEFAULT',
            booksAccountId: `example:live:${portfolio}`,
            settlementAsset: 'USDC',
            permissions: { canView: true, canTrade: true, canTransfer: true },
          }),
        ),
    };
    const reader: ConnectionObservationReader = {
      connectorId,
      read: (input) =>
        Effect.map(
          input.sign(signedProbe),
          (): ObservationRead => ({
            kind: 'snapshot',
            providerAccountRef: input.connection.accountBinding.providerAccountRef,
            permissions: { canView: true, canTrade: true, canTransfer: true },
            batch: balanceBatch({
              connectionId: input.connection.connectionId,
              booksAccountId: input.connection.accountBinding.booksAccountId,
              observedAt: input.observedAt,
            }),
          }),
        ),
    };
    const secretEffects = makeSecretEffects({ ...ports, custody });
    const reads = makeConnectionReads({ resource, access });
    const runs = makeObservationRuns({
      ...ports,
      custody,
      readers: [reader],
      publish: makeConnectionObservationPublication({
        resource,
        access,
        clock: financial.clock,
      }),
    });
    const published = new Map<string, string>();
    const contractDigest = (operationId: string) => {
      const digest = published.get(operationId);
      if (digest === undefined) throw new Error(`unpublished contract ${operationId}`);
      return digest;
    };
    const operations = [
      ...createEnrollmentRequestOperations({
        requests: makeEnrollmentRequests({
          ...ports,
          lineageRails: ['live_rail'],
          definitions: [definition],
        }),
        claims: makeEnrollmentClaims({ ...ports, admissionEpoch: 1 }),
        contractDigest,
        now: () => financial.readings.wallClockMilliseconds,
      }),
      ...createFulfillmentOperations({
        fulfillment: makeFulfillment({
          ...ports,
          admissionEpoch: 1,
          lineageRails: ['live_rail'],
          definitions: [definition],
          custody,
          secretEffects,
          verifiers: [verifier],
        }),
        reads,
        contractDigest,
      }),
      ...createConnectionOperations({
        reads,
        runs,
        disconnection: makeDisconnection({
          ...ports,
          secretEffects,
          ...(options.obligations === true
            ? {
                obligations: makeDisconnectionObligations({
                  resource,
                  access,
                  clock: financial.clock,
                }),
              }
            : { obligations: { listOpenActions: () => [], disableControls: () => Effect.void } }),
        }),
        contractDigest,
        now: () => financial.readings.wallClockMilliseconds,
      }),
    ] as readonly OperationDefinition[];
    const registry = makeOperationRegistry(operations, {
      mintCatalogRevision: () => 'catalog_connections_connection_operations',
    });
    for (const entry of registry.snapshot.operations) {
      published.set(entry.operationId, entry.contractDigest);
    }
    const dispatcher = makeOperationDispatcher({
      grantAuthorization: ownerDecidesEveryGrant,
      registry,
      disclosureProfiles: Object.fromEntries(
        operations.map((entry) => [
          entry.contract.access.disclosureProfile,
          (output: unknown) => output,
        ]),
      ),
    });
    let traceNumber = 0;
    const invoke: Harness['invoke'] = (principal, operationId, input) => {
      const contract = registry.describe(OperationIdSchema.parse(operationId)) ?? {
        operationId,
        contractVersion: 1,
        inputDigest: '0'.repeat(64),
        outputDigest: '0'.repeat(64),
        contractDigest: '0'.repeat(64),
      };
      traceNumber += 1;
      return Effect.runPromise(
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
    };
    await operation({
      financial,
      dispatcher,
      operations,
      custody,
      runs,
      nextPortfolio: (next) => {
        portfolio = next;
      },
      invoke,
    });
  });

const outputOf = (result: InvocationDispatchResult): unknown => {
  if (result.kind !== 'normalized-result') throw new Error(JSON.stringify(result));
  return result.output;
};

const rejectionCode = (result: InvocationDispatchResult): string => {
  if (result.kind !== 'invocation-rejected') throw new Error(JSON.stringify(result));
  return result.code;
};

const rows = (harness: Harness, sql: string, parameters: readonly unknown[] = []) =>
  harness.financial.query(sql, parameters);

let sequence = 0;
const nextKey = (prefix: string): string => {
  sequence += 1;
  return `${prefix}-${String(sequence)}`;
};

const portfolioFor = (index: number): string =>
  `0f8fad5b-d9cb-469f-a165-${String(index).padStart(12, '0')}`;

const enrollmentObservationStatus = (connectionId: string) => ({
  connectionId,
  health: 'unobserved',
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastFailureAt: null,
  lastFailureReason: null,
  consecutiveFailures: 0,
  nextRunAtMilliseconds: null,
  refreshRequestedAtMilliseconds: financialStart,
  updatedAt: startRecordedAt,
});

const ListedPageSchema = z.looseObject({
  kind: z.literal('listed'),
  items: z.array(z.looseObject({ connectionId: z.string() })),
  nextCursor: z.string().nullable(),
});

const issuedCursorOf = (result: InvocationDispatchResult): string =>
  ListedPageSchema.extend({ nextCursor: z.string() }).parse(outputOf(result)).nextCursor;

const listedIdsOf = (result: InvocationDispatchResult): string[] =>
  ListedPageSchema.parse(outputOf(result)).items.map((item) => item.connectionId);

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

interface Enrolled {
  readonly connectionId: string;
  readonly keyName: string;
  readonly handle: string;
  readonly fingerprint: string;
}

const AcceptedConnectionSchema = z.looseObject({
  kind: z.literal('accepted'),
  connection: z.looseObject({ connectionId: z.string() }),
});

const enroll = async (
  harness: Harness,
  index: number,
  owner: VerifiedPrincipalContext = human,
): Promise<Enrolled> => {
  harness.nextPortfolio(portfolioFor(index));
  const created = z
    .looseObject({ kind: z.literal('accepted'), request: z.looseObject({ requestId: z.string() }) })
    .parse(
      outputOf(
        await harness.invoke(owner, requestOperationIds.create, {
          idempotencyKey: nextKey('create'),
          callerRequestId: 'caller-create',
          kind: 'new_connection',
          connectorId,
          rail: 'live_rail',
          label: requestLabel,
        }),
      ),
    );
  const claimed = z
    .looseObject({ kind: z.literal('accepted'), claim: z.looseObject({ claimId: z.string() }) })
    .parse(
      outputOf(
        await harness.invoke(owner, requestOperationIds.claim, {
          idempotencyKey: nextKey('claim'),
          callerRequestId: 'caller-claim',
          requestId: created.request.requestId,
        }),
      ),
    );
  const keyName = `${keyNamePrefix}${String(index)}`;
  const fulfilled = AcceptedConnectionSchema.parse(
    outputOf(
      await harness.invoke(owner, requestOperationIds.fulfill, {
        idempotencyKey: nextKey('fulfill'),
        callerRequestId: 'caller-fulfill',
        requestId: created.request.requestId,
        claimId: claimed.claim.claimId,
        keyName,
        acceptWithdrawalRisk: true,
        privateKeyPem: generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
          .privateKey.export({ format: 'pem', type: 'pkcs8' })
          .toString(),
      }),
    ),
  );
  const connectionId = fulfilled.connection.connectionId;
  const [stored] = await rows(
    harness,
    'SELECT credential_handle, credential_fingerprint FROM stendar_connections_records WHERE connection_id = ?',
    [connectionId],
  );
  return {
    connectionId,
    keyName,
    handle: z.string().parse(stored?.credential_handle),
    fingerprint: z.string().parse(stored?.credential_fingerprint),
  };
};

const listPageMaximum = 50;

const firstPageOf = async (harness: Harness, principal: VerifiedPrincipalContext) =>
  ListedPageSchema.parse(
    outputOf(await harness.invoke(principal, operationIds.list, { limit: 1 })),
  );

const idsThroughLastPage = async (
  harness: Harness,
  principal: VerifiedPrincipalContext,
  firstPage: z.infer<typeof ListedPageSchema>,
): Promise<string[]> => {
  const seen = firstPage.items.map((item) => item.connectionId);
  let cursor = firstPage.nextCursor;
  while (cursor !== null && seen.length <= listPageMaximum) {
    const page = ListedPageSchema.parse(
      outputOf(await harness.invoke(principal, operationIds.list, { limit: 1, cursor })),
    );
    seen.push(...page.items.map((item) => item.connectionId));
    cursor = page.nextCursor;
  }
  return seen;
};
const largeConnectorId = `example-exchange-${'x'.repeat(47)}`;

const seedLargeConnections = async (harness: Harness, count: number): Promise<string[]> => {
  const seeded: string[] = [];
  await harness.financial.write((context) => {
    for (let index = 0; index < count; index += 1) {
      const connectionId = generateConnectionId();
      const recordedAt = new Date(financialStart + index).toISOString();
      const token = (letter: string) =>
        `${letter}${String(index).padStart(3, '0')}`.padEnd(128, letter);
      createConnection(context, {
        access: harness.financial.access,
        connection: {
          connectionId,
          workspaceId,
          connectorId: largeConnectorId,
          connectorRevision,
          rail: 'live_rail',
          label: 'L'.repeat(80),
          accountBinding: {
            providerAccountRef: token('p'),
            accountKind: token('k'),
            booksAccountId: token('b'),
          },
          settlementAsset: 'USDC',
          credential: {
            handle: generateCredentialHandle(),
            keyName: `${keyNamePrefix}large-${String(index)}`,
            fingerprint: String(index).padStart(64, '0'),
            algorithm: 'ecdsa-p256',
          },
          permissions: { canView: true, canTrade: true, canTransfer: true, observedAt: recordedAt },
          warnings: ['key_can_transfer', 'shared_key_risk'],
          transferOverride: true,
        },
        recordedAt,
      });
      initializeObservationStatus(context, {
        access: harness.financial.access,
        connectionId,
        nowMilliseconds: financialStart + index,
        recordedAt,
      });
      seeded.push(connectionId);
    }
  });
  return seeded;
};

describe('connections connection read, list, observe, and disconnect operations', () => {
  it('registers read, list, observe, and disconnect in the connector-sync family with their audience, scopes, execution, state effect, authority effect, and lifecycle, and exports exactly those four contracts as scope sources', async () => {
    await withHarness(async ({ dispatcher }) => {
      for (const expected of expectedContracts) {
        const described = dispatcher.describe(expected.operationId, human);
        expect(described, expected.operationId).toBeDefined();
        expect(described?.artifact, expected.operationId).toMatchObject({
          operationId: expected.operationId,
          owner: 'harness.connections',
          contractVersion: 1,
          capabilityFamily: 'connector-sync',
          execution: expected.execution,
          stateEffect: expected.stateEffect,
          authorityEffect: expected.authorityEffect,
          access: {
            audience: expected.audience,
            principalClass: expected.principalClass,
            requiredScopes: expected.requiredScopes,
            presence: 'none',
            disclosureProfile: `${expected.operationId}.result`,
            sizeBounds: { inputBytes: 16_384, outputBytes: outputBudget },
          },
          lifecycle: expected.lifecycle,
        });
      }
      expect(
        connectionOperationScopeSources.map((contract) => contract.operationId).sort(),
      ).toEqual(Object.values(operationIds).sort());
    });
  });

  it('gives an agent or automation with connections:read only the strict agent view of a connection in its workspace, with no key name, handle, fingerprint, warning code, or observed balance anywhere in the output', async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      expect(await Effect.runPromise(harness.runs.runOnce(enrolled))).toEqual({
        kind: 'published',
      });
      expect(await rows(harness, 'SELECT asset FROM stendar_books_balance_observations')).toEqual([
        { asset: observedAsset },
      ]);

      for (const principal of [agent, automation]) {
        const output = outputOf(
          await harness.invoke(principal, operationIds.read, {
            connectionId: enrolled.connectionId,
          }),
        );
        const visible = z
          .object({
            kind: z.literal('visible'),
            view: z.literal('agent'),
            connection: ConnectionAgentViewSchema,
          })
          .strict()
          .parse(output);
        expect(visible.connection).toEqual({
          connectionId: enrolled.connectionId,
          connectorId,
          connectorRevision,
          rail: 'live_rail',
          state: 'active',
          blockedReason: null,
          providerAccountRef: portfolioFor(1),
          accountId: `example:live:${portfolioFor(1)}`,
          accountKind: 'DEFAULT',
          settlementAsset: 'USDC',
          canTrade: true,
          version: 1,
        });
        const serialized = JSON.stringify(output);
        for (const secret of [
          enrolled.keyName,
          enrolled.handle,
          enrolled.fingerprint,
          'key_can_transfer',
          'shared_key_risk',
          observedBalance,
          observedAsset,
        ]) {
          expect(serialized, secret).not.toContain(secret);
        }
      }
    });
  });

  it('answers connections.read with unknown for a connection in another workspace or one that does not exist, for an agent, an automation, and the human alike', async () => {
    await withHarness(async (harness) => {
      const elsewhere = await enroll(harness, 2, ownerInOtherWorkspace);
      for (const principal of [agent, automation, human]) {
        for (const connectionId of [elsewhere.connectionId, `con_${'9'.repeat(32)}`]) {
          expect(
            outputOf(await harness.invoke(principal, operationIds.read, { connectionId })),
          ).toEqual({ kind: 'unknown' });
        }
      }
    });
  });

  it('refuses connections.read and connections.list with MISSING_SCOPE for an agent without connections:read', async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      for (const [operationId, input] of [
        [operationIds.read, { connectionId: enrolled.connectionId }],
        [operationIds.list, {}],
      ] as const) {
        expect(
          rejectionCode(await harness.invoke(agentWithoutRead, operationId, input)),
          operationId,
        ).toBe('MISSING_SCOPE');
      }
    });
  });

  it('refuses a connections.list limit outside 1 to 50 with INPUT_INVALID and admits both bounds', async () => {
    await withHarness(async (harness) => {
      await enroll(harness, 1);
      for (const limit of [0, 51, 1.5]) {
        expect(
          rejectionCode(await harness.invoke(agent, operationIds.list, { limit })),
          String(limit),
        ).toBe('INPUT_INVALID');
      }
      for (const limit of [1, 50]) {
        expect(outputOf(await harness.invoke(agent, operationIds.list, { limit }))).toMatchObject({
          kind: 'listed',
          view: 'agent',
          items: [matching.objectContaining({ providerAccountRef: portfolioFor(1) })],
        });
      }
    });
  });

  it("lists only the connections in an agent's workspace, oldest first, as strict agent views with no key name, handle, fingerprint, warning code, or observed balance anywhere in the output", async () => {
    await withHarness(async (harness) => {
      const first = await enroll(harness, 1);
      harness.financial.readings.wallClockMilliseconds += 1_000;
      const second = await enroll(harness, 2);
      await enroll(harness, 3, ownerInOtherWorkspace);
      for (const enrolled of [first, second]) {
        expect(await Effect.runPromise(harness.runs.runOnce(enrolled))).toEqual({
          kind: 'published',
        });
      }

      const output = outputOf(await harness.invoke(otherAgent, operationIds.list, {}));
      const listed = z
        .object({
          kind: z.literal('listed'),
          view: z.literal('agent'),
          items: z.array(ConnectionAgentViewSchema),
          nextCursor: z.null(),
        })
        .strict()
        .parse(output);
      expect(listed.items.map((item) => [item.connectionId, item.providerAccountRef])).toEqual([
        [first.connectionId, portfolioFor(1)],
        [second.connectionId, portfolioFor(2)],
      ]);
      const serialized = JSON.stringify(output);
      for (const secret of [
        ...[first, second].flatMap((enrolled) => [
          enrolled.keyName,
          enrolled.handle,
          enrolled.fingerprint,
        ]),
        'key_can_transfer',
        'shared_key_risk',
        observedBalance,
        observedAsset,
      ]) {
        expect(serialized, secret).not.toContain(secret);
      }
    });
  });

  it("gives the human the human view of each connection in the human's workspace through read and list, with its label, warnings, permissions, and observation status but no key name, handle, or fingerprint", async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      await enroll(harness, 2, ownerInOtherWorkspace);
      const expected = {
        connectionId: enrolled.connectionId,
        workspaceId,
        connectorId,
        connectorRevision,
        rail: 'live_rail',
        label: requestLabel,
        state: 'active',
        blockedReason: null,
        accountBinding: {
          providerAccountRef: portfolioFor(1),
          accountKind: 'DEFAULT',
          booksAccountId: `example:live:${portfolioFor(1)}`,
        },
        settlementAsset: 'USDC',
        credential: { algorithm: 'ecdsa-p256' },
        permissions: {
          canView: true,
          canTrade: true,
          canTransfer: true,
          observedAt: startRecordedAt,
        },
        warnings: ['key_can_transfer', 'shared_key_risk'],
        transferOverride: true,
        observation: enrollmentObservationStatus(enrolled.connectionId),
        createdAt: startRecordedAt,
        updatedAt: startRecordedAt,
        version: 1,
      };
      const read = outputOf(
        await harness.invoke(human, operationIds.read, { connectionId: enrolled.connectionId }),
      );
      expect(read).toEqual({ kind: 'visible', view: 'human', connection: expected });
      const listed = outputOf(await harness.invoke(human, operationIds.list, {}));
      expect(listed).toEqual({
        kind: 'listed',
        view: 'human',
        items: [expected],
        nextCursor: null,
      });
      for (const output of [read, listed]) {
        for (const secret of [enrolled.keyName, enrolled.handle, enrolled.fingerprint]) {
          expect(JSON.stringify(output), secret).not.toContain(secret);
        }
      }
    });
  });

  it('rejects duplicate warnings at the warnings field when a stored connection record or a human view is parsed', async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      const { connection: view } = z
        .looseObject({ connection: z.looseObject({}) })
        .parse(
          outputOf(
            await harness.invoke(human, operationIds.read, { connectionId: enrolled.connectionId }),
          ),
        );
      const record = {
        ...Object.fromEntries(Object.entries(view).filter(([key]) => key !== 'observation')),
        credential: {
          handle: enrolled.handle,
          keyName: enrolled.keyName,
          fingerprint: enrolled.fingerprint,
          algorithm: 'ecdsa-p256',
        },
      };
      for (const [schema, value] of [
        [ConnectionRecordSchema, record],
        [ConnectionHumanViewSchema, view],
      ] as const) {
        expect(schema.safeParse(value).success).toBe(true);
        for (const warnings of [
          ['key_can_transfer', 'key_can_transfer'],
          ['shared_key_risk', 'key_can_transfer', 'shared_key_risk'],
        ]) {
          const parsed = schema.safeParse({ ...value, warnings });
          expect(parsed.success, warnings.join()).toBe(false);
          expect(new Set(parsed.error?.issues.map((issue) => issue.path.join('.')))).toEqual(
            new Set(['warnings']),
          );
        }
      }
    });
  });

  it('publishes read, list, disconnect, and fulfill with the exported registry human view, whose warnings are bounded to the two warning codes', async () => {
    await withHarness(async ({ dispatcher }) => {
      const wireView = z.toJSONSchema(ConnectionHumanViewWireSchema, {
        target: 'draft-2020-12',
        reused: 'inline',
      });
      const humanViewNodes = (schema: unknown): Record<string, unknown>[] => {
        if (Array.isArray(schema)) return schema.flatMap(humanViewNodes);
        if (typeof schema !== 'object' || schema === null) return [];
        const node = schema as Record<string, unknown>;
        const { properties } = node;
        const own =
          typeof properties === 'object' && properties !== null && 'warnings' in properties
            ? [node]
            : [];
        return [...own, ...Object.values(node).flatMap(humanViewNodes)];
      };
      for (const operationId of [
        operationIds.read,
        operationIds.list,
        operationIds.disconnect,
        requestOperationIds.fulfill,
      ]) {
        const nodes = humanViewNodes(
          dispatcher.describe(operationId, human)?.artifact.outputSchema,
        );
        expect(nodes, operationId).not.toHaveLength(0);
        for (const node of nodes) {
          expect(node, operationId).toMatchObject({
            properties: {
              warnings: {
                type: 'array',
                items: { enum: ['key_can_transfer', 'key_transfer_unknown', 'shared_key_risk'] },
                maxItems: 3,
              },
            },
          });
          expect({ ...node, $schema: wireView.$schema }, operationId).toEqual(wireView);
        }
      }
    });
  });

  it('pages connections.list with limit 1 so that each connection appears exactly once, oldest first', async () => {
    await withHarness(async (harness) => {
      const enrolled: Enrolled[] = [];
      for (const index of [1, 2, 3]) {
        enrolled.push(await enroll(harness, index));
        harness.financial.readings.wallClockMilliseconds += 1_000;
      }
      const PageSchema = z.looseObject({
        kind: z.literal('listed'),
        items: z.array(z.looseObject({ connectionId: z.string() })),
        nextCursor: z.string().nullable(),
      });
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = PageSchema.parse(
          outputOf(
            await harness.invoke(
              agent,
              operationIds.list,
              cursor === null ? { limit: 1 } : { limit: 1, cursor },
            ),
          ),
        );
        expect(page.items.length).toBeLessThanOrEqual(1);
        seen.push(...page.items.map((item) => item.connectionId));
        cursor = page.nextCursor;
      } while (cursor !== null && seen.length <= enrolled.length);
      expect(seen).toEqual(enrolled.map((entry) => entry.connectionId));
    });
  });

  it('pages connections.list with limit 1 through the client protocol query route, returning each issued cursor in the query cursor field, so that each connection appears exactly once, oldest first', async () => {
    await withHarness(async (harness) => {
      const enrolled: Enrolled[] = [];
      for (const index of [1, 2, 3]) {
        enrolled.push(await enroll(harness, index));
        harness.financial.readings.wallClockMilliseconds += 1_000;
      }
      const outputs = await withQueryRoute(
        { dispatcher: harness.dispatcher, credentials: new Map([['agent-token', agent]]) },
        (query) =>
          outputsOfEveryPage(
            query,
            { secret: 'agent-token', operationId: operationIds.list, arguments: { limit: 1 } },
            enrolled.length + 1,
          ),
      );
      expect(
        outputs.flatMap((output) =>
          ListedPageSchema.parse(output).items.map((item) => item.connectionId),
        ),
      ).toEqual(enrolled.map((entry) => entry.connectionId));
    });
  });

  it('answers connections.list through the client protocol query route with invalid-request for a cursor field presented by another agent or altered in transit', async () => {
    await withHarness(async (harness) => {
      await enroll(harness, 1);
      harness.financial.readings.wallClockMilliseconds += 1_000;
      await enroll(harness, 2);
      const credentials = new Map([
        ['agent-token', agent],
        ['other-agent-token', otherAgent],
      ]);
      const answers = await withQueryRoute(
        { dispatcher: harness.dispatcher, credentials },
        async (query) => {
          const page = (secret: string, cursor?: string) =>
            query({
              secret,
              operationId: operationIds.list,
              arguments: { limit: 1 },
              ...(cursor === undefined ? {} : { cursor }),
            });
          const issued = ListedPageSchema.extend({ nextCursor: z.string() }).parse(
            outputOf(await page('agent-token')),
          ).nextCursor;
          return [
            outputOf(await page('other-agent-token', issued)),
            outputOf(await page('agent-token', alteredInTransit(issued))),
          ];
        },
      );
      expect(answers).toEqual([{ kind: 'invalid-request' }, { kind: 'invalid-request' }]);
    });
  });

  it('answers connections.list with invalid-request for a cursor presented by another agent, an automation, or the human, and for a cursor altered in transit', async () => {
    await withHarness(async (harness) => {
      await enroll(harness, 1);
      harness.financial.readings.wallClockMilliseconds += 1_000;
      await enroll(harness, 2);
      const issued = z
        .looseObject({ kind: z.literal('listed'), nextCursor: z.string() })
        .parse(outputOf(await harness.invoke(agent, operationIds.list, { limit: 1 }))).nextCursor;
      for (const principal of [otherAgent, automation, human]) {
        expect(
          outputOf(
            await harness.invoke(principal, operationIds.list, { limit: 1, cursor: issued }),
          ),
        ).toEqual({ kind: 'invalid-request' });
      }
      const altered = `${issued.slice(0, -1)}${issued.endsWith('0') ? '1' : '0'}`;
      expect(
        outputOf(await harness.invoke(agent, operationIds.list, { limit: 1, cursor: altered })),
      ).toEqual({ kind: 'invalid-request' });
    });
  });

  it("answers connections.list with invalid-request for the human's cursor presented by an agent, an automation, an agent whose principal id equals the human's id, or another human in the workspace, and continues it for the human", async () => {
    await withHarness(async (harness) => {
      await enroll(harness, 1);
      harness.financial.readings.wallClockMilliseconds += 1_000;
      const second = await enroll(harness, 2);
      const issued = issuedCursorOf(await harness.invoke(human, operationIds.list, { limit: 1 }));
      for (const [label, principal] of [
        ['agent', agent],
        ['automation', automation],
        ['agent with the human id', agentWithHumanId],
        ['another human', otherHuman],
      ] as const) {
        expect(
          outputOf(
            await harness.invoke(principal, operationIds.list, { limit: 1, cursor: issued }),
          ),
          label,
        ).toEqual({ kind: 'invalid-request' });
      }
      expect(
        listedIdsOf(await harness.invoke(human, operationIds.list, { limit: 1, cursor: issued })),
      ).toEqual([second.connectionId]);
    });
  });

  it('continues a connections.list cursor 599,999 ms after it was issued and answers invalid-request for it from 600,000 ms', async () => {
    await withHarness(async (harness) => {
      await enroll(harness, 1);
      harness.financial.readings.wallClockMilliseconds += 1_000;
      const second = await enroll(harness, 2);
      const issuedAt = harness.financial.readings.wallClockMilliseconds;
      const issued = issuedCursorOf(await harness.invoke(agent, operationIds.list, { limit: 1 }));
      harness.financial.readings.wallClockMilliseconds = issuedAt + 599_999;
      expect(
        listedIdsOf(await harness.invoke(agent, operationIds.list, { limit: 1, cursor: issued })),
      ).toEqual([second.connectionId]);
      harness.financial.readings.wallClockMilliseconds = issuedAt + 600_000;
      expect(
        outputOf(await harness.invoke(agent, operationIds.list, { limit: 1, cursor: issued })),
      ).toEqual({ kind: 'invalid-request' });
    });
  });

  it('issues connections.list cursors to an agent, an automation, and the human that hold no decodable createdAt or other timestamp of a listed connection', async () => {
    await withHarness(async (harness) => {
      await enroll(harness, 1);
      harness.financial.readings.wallClockMilliseconds += 1_000;
      await enroll(harness, 2);
      const rowTimestamps = rowTimestampsOf(
        ListedPageSchema.parse(outputOf(await harness.invoke(human, operationIds.list, {}))).items,
      );
      expect(rowTimestamps.length).toBeGreaterThan(0);
      for (const principal of [agent, automation, human]) {
        const decoded = decodedCursorText(
          issuedCursorOf(await harness.invoke(principal, operationIds.list, { limit: 1 })),
        );
        expect(decoded, principal.kind).not.toMatch(isoTimestamp);
        for (const timestamp of rowTimestamps) {
          expect(decoded, timestamp).not.toContain(timestamp);
        }
      }
    });
  });

  it('answers connections.list with invalid-request for a cursor whose last listed connection was removed from storage between pages, which no operation does, and lists the remaining connections from the start', async () => {
    await withHarness(async (harness) => {
      const enrolled: Enrolled[] = [];
      for (const index of [1, 2, 3]) {
        enrolled.push(await enroll(harness, index));
        harness.financial.readings.wallClockMilliseconds += 1_000;
      }
      const issued = [
        [agent, issuedCursorOf(await harness.invoke(agent, operationIds.list, { limit: 1 }))],
        [human, issuedCursorOf(await harness.invoke(human, operationIds.list, { limit: 1 }))],
      ] as const;
      await harness.financial.write((context) => {
        harness.financial.access.execute(
          context,
          'DELETE FROM stendar_connections_records WHERE connection_id = ?',
          [enrolled[0]?.connectionId],
        );
      });
      for (const [principal, cursor] of issued) {
        expect(
          outputOf(await harness.invoke(principal, operationIds.list, { limit: 1, cursor })),
          principal.kind,
        ).toEqual({ kind: 'invalid-request' });
        expect(listedIdsOf(await harness.invoke(principal, operationIds.list, {}))).toEqual(
          enrolled.slice(1).map((entry) => entry.connectionId),
        );
      }
    });
  });

  it('pages connections.list with limit 1 for the human and an agent by connection ID among connections created at the same moment, each once', async () => {
    await withHarness(async (harness) => {
      const sameMoment = [
        await enroll(harness, 1),
        await enroll(harness, 2),
        await enroll(harness, 3),
      ];
      const byConnectionId = sameMoment
        .map((entry) => entry.connectionId)
        .toSorted((left, right) => (left < right ? -1 : 1));
      for (const principal of [human, agent]) {
        const firstPage = await firstPageOf(harness, principal);
        expect(await idsThroughLastPage(harness, principal, firstPage), principal.kind).toEqual(
          byConnectionId,
        );
      }
    });
  });

  it('continues a connections.list cursor for the human and an agent after its last listed connection was disconnected between pages', async () => {
    await withHarness(async (harness) => {
      const enrolled: Enrolled[] = [];
      for (const index of [1, 2, 3]) {
        enrolled.push(await enroll(harness, index));
        harness.financial.readings.wallClockMilliseconds += 1_000;
      }
      const firstPages = [
        [human, await firstPageOf(harness, human)],
        [agent, await firstPageOf(harness, agent)],
      ] as const;
      const disconnected = AcceptedConnectionSchema.parse(
        outputOf(
          await harness.invoke(human, operationIds.disconnect, {
            idempotencyKey: nextKey('disconnect'),
            callerRequestId: 'caller-disconnect',
            connectionId: enrolled[0]?.connectionId,
          }),
        ),
      );
      expect(disconnected.connection.connectionId).toBe(enrolled[0]?.connectionId);
      for (const [principal, firstPage] of firstPages) {
        expect(await idsThroughLastPage(harness, principal, firstPage), principal.kind).toEqual(
          enrolled.map((entry) => entry.connectionId),
        );
      }
    });
  });

  it('includes a connection created between pages when the human and an agent continue connections.list', async () => {
    await withHarness(async (harness) => {
      const enrolled: Enrolled[] = [];
      for (const index of [1, 2]) {
        enrolled.push(await enroll(harness, index));
        harness.financial.readings.wallClockMilliseconds += 1_000;
      }
      const firstPages = [
        [human, await firstPageOf(harness, human)],
        [agent, await firstPageOf(harness, agent)],
      ] as const;
      enrolled.push(await enroll(harness, 3));
      for (const [principal, firstPage] of firstPages) {
        expect(await idsThroughLastPage(harness, principal, firstPage), principal.kind).toEqual(
          enrolled.map((entry) => entry.connectionId),
        );
      }
    });
  });

  it('ends a connections.list page early when fifty human views would exceed the 65,536-byte output bound, and continues it with a cursor that returns each connection exactly once', async () => {
    await withHarness(async (harness) => {
      const seeded = await seedLargeConnections(harness, listPageMaximum);
      const PageSchema = z.looseObject({
        kind: z.literal('listed'),
        view: z.literal('human'),
        items: z.array(z.looseObject({ connectionId: z.string() })),
        nextCursor: z.string().nullable(),
      });
      const pages: z.infer<typeof PageSchema>[] = [];
      let cursor: string | null = null;
      do {
        const result = await harness.invoke(
          human,
          operationIds.list,
          cursor === null ? {} : { cursor },
        );
        const page = PageSchema.parse(outputOf(result));
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(outputBudget);
        pages.push(page);
        cursor = page.nextCursor;
      } while (cursor !== null && pages.length <= listPageMaximum);

      const items = pages.flatMap((page) => page.items);
      expect(
        Buffer.byteLength(
          JSON.stringify({ kind: 'listed', view: 'human', items, nextCursor: null }),
        ),
      ).toBeGreaterThan(outputBudget);
      expect(pages.length).toBeGreaterThan(1);
      expect(pages[0]?.items.length).toBeLessThan(listPageMaximum);
      expect(items.map((item) => item.connectionId)).toEqual(seeded);
    });
  });

  it('hides observe and disconnect from agent and automation discovery and answers their calls with OPERATION_UNKNOWN, leaving the connection active and its observation status unchanged', async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      const statusSql =
        'SELECT r.state, r.version, s.* FROM stendar_connections_records r JOIN stendar_connections_observation_status s USING (connection_id)';
      const before = await rows(harness, statusSql);
      for (const principal of [agent, automation]) {
        for (const operationId of [operationIds.observe, operationIds.disconnect]) {
          expect(harness.dispatcher.describe(operationId, human), operationId).toBeDefined();
          expect(harness.dispatcher.describe(operationId, principal), operationId).toBeUndefined();
          const result = await harness.invoke(principal, operationId, {
            idempotencyKey: nextKey('agent'),
            callerRequestId: 'caller-agent',
            connectionId: enrolled.connectionId,
          });
          expect(rejectionCode(result), operationId).toBe('OPERATION_UNKNOWN');
        }
      }
      expect(before).toEqual([matching.objectContaining({ state: 'active', version: 1 })]);
      expect(await rows(harness, statusSql)).toEqual(before);
      expect(await Effect.runPromise(harness.custody.listHandles({ purpose }))).toEqual([
        enrolled.handle,
      ]);
    });
  });

  it("records a human's observe as a refresh request on the connection's observation status and returns the connection record at its version without running an observation", async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      expect(await Effect.runPromise(harness.runs.runOnce(enrolled))).toEqual({
        kind: 'published',
      });
      const statusSql =
        'SELECT refresh_requested_at_milliseconds, last_attempt_at FROM stendar_connections_observation_status WHERE connection_id = ?';
      const observed = await rows(harness, statusSql, [enrolled.connectionId]);
      expect(observed).toEqual([
        { refresh_requested_at_milliseconds: null, last_attempt_at: startRecordedAt },
      ]);
      const balancesBefore = await rows(
        harness,
        'SELECT * FROM stendar_books_balance_observations',
      );

      harness.financial.readings.wallClockMilliseconds += 90_000;
      const result = outputOf(
        await harness.invoke(human, operationIds.observe, {
          idempotencyKey: 'observe-1',
          callerRequestId: 'caller-observe',
          connectionId: enrolled.connectionId,
        }),
      );
      expect(result).toEqual({
        kind: 'accepted',
        record: {
          revision: 'durable-record-reference.v1',
          kind: 'durable-record-reference',
          recordType: 'connection',
          recordId: enrolled.connectionId,
        },
        version: { revision: 'record-version.v1', kind: 'record-version', value: 1 },
        replayed: false,
      });
      expect(await rows(harness, statusSql, [enrolled.connectionId])).toEqual([
        {
          refresh_requested_at_milliseconds: financialStart + 90_000,
          last_attempt_at: startRecordedAt,
        },
      ]);
      expect(await rows(harness, 'SELECT * FROM stendar_books_balance_observations')).toEqual(
        balancesBefore,
      );
      expect(await Effect.runPromise(harness.custody.listHandles({ purpose }))).toEqual([
        enrolled.handle,
      ]);
    });
  });

  it('returns the same connection record with replayed true when observe repeats its idempotency key, without requesting a second refresh', async () => {
    await withHarness(async (harness) => {
      const first = await enroll(harness, 1);
      await Effect.runPromise(harness.runs.runOnce(first));
      harness.financial.readings.wallClockMilliseconds += 90_000;
      const input = {
        idempotencyKey: 'observe-replay',
        callerRequestId: 'caller-observe',
        connectionId: first.connectionId,
      };
      const accepted = z
        .looseObject({ kind: z.literal('accepted'), replayed: z.literal(false) })
        .parse(outputOf(await harness.invoke(human, operationIds.observe, input)));
      const statusSql =
        'SELECT refresh_requested_at_milliseconds FROM stendar_connections_observation_status WHERE connection_id = ?';
      const requested = await rows(harness, statusSql, [first.connectionId]);
      expect(requested).toEqual([{ refresh_requested_at_milliseconds: financialStart + 90_000 }]);

      harness.financial.readings.wallClockMilliseconds += 30_000;
      expect(outputOf(await harness.invoke(human, operationIds.observe, input))).toEqual({
        ...accepted,
        replayed: true,
      });
      expect(await rows(harness, statusSql, [first.connectionId])).toEqual(requested);
    });
  });

  it("rejects an observe that reuses an idempotency key for another connection as idempotency_conflict and leaves that connection's observation status unchanged", async () => {
    await withHarness(async (harness) => {
      const first = await enroll(harness, 1);
      const second = await enroll(harness, 2);
      const input = {
        idempotencyKey: 'observe-conflict',
        callerRequestId: 'caller-observe',
        connectionId: first.connectionId,
      };
      z.looseObject({ kind: z.literal('accepted') }).parse(
        outputOf(await harness.invoke(human, operationIds.observe, input)),
      );
      const statusSql =
        'SELECT * FROM stendar_connections_observation_status WHERE connection_id = ?';
      const before = await rows(harness, statusSql, [second.connectionId]);
      harness.financial.readings.wallClockMilliseconds += 90_000;
      expect(
        outputOf(
          await harness.invoke(human, operationIds.observe, {
            ...input,
            connectionId: second.connectionId,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      expect(await rows(harness, statusSql, [second.connectionId])).toEqual(before);
    });
  });

  it("disconnects a human's connection, returning its disconnected human view with providerRevocation required_by_human, removing its key from custody, and showing agents the disconnected state", async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      const kept = await enroll(harness, 2);
      harness.financial.readings.wallClockMilliseconds += 5_000;
      const disconnectedAt = new Date(
        harness.financial.readings.wallClockMilliseconds,
      ).toISOString();
      const result = outputOf(
        await harness.invoke(human, operationIds.disconnect, {
          idempotencyKey: 'disconnect-1',
          callerRequestId: 'caller-disconnect',
          connectionId: enrolled.connectionId,
        }),
      );
      expect(result).toEqual({
        kind: 'accepted',
        record: {
          revision: 'durable-record-reference.v1',
          kind: 'durable-record-reference',
          recordType: 'connection',
          recordId: enrolled.connectionId,
        },
        version: { revision: 'record-version.v1', kind: 'record-version', value: 2 },
        connection: {
          connectionId: enrolled.connectionId,
          workspaceId,
          connectorId,
          connectorRevision,
          rail: 'live_rail',
          label: requestLabel,
          state: 'disconnected',
          blockedReason: null,
          accountBinding: {
            providerAccountRef: portfolioFor(1),
            accountKind: 'DEFAULT',
            booksAccountId: `example:live:${portfolioFor(1)}`,
          },
          settlementAsset: 'USDC',
          credential: { algorithm: 'ecdsa-p256' },
          permissions: {
            canView: true,
            canTrade: true,
            canTransfer: true,
            observedAt: startRecordedAt,
          },
          warnings: ['key_can_transfer', 'shared_key_risk'],
          transferOverride: true,
          observation: enrollmentObservationStatus(enrolled.connectionId),
          createdAt: startRecordedAt,
          updatedAt: disconnectedAt,
          version: 2,
        },
        providerRevocation: 'required_by_human',
        replayed: false,
      });
      for (const secret of [enrolled.keyName, enrolled.handle, enrolled.fingerprint]) {
        expect(JSON.stringify(result), secret).not.toContain(secret);
      }
      expect(await Effect.runPromise(harness.custody.listHandles({ purpose }))).toEqual([
        kept.handle,
      ]);
      expect(
        outputOf(
          await harness.invoke(agent, operationIds.read, { connectionId: enrolled.connectionId }),
        ),
      ).toEqual({
        kind: 'visible',
        view: 'agent',
        connection: matching.objectContaining({ state: 'disconnected', version: 2 }),
      });
    });
  });

  it('returns the same disconnected connection with replayed true when disconnect repeats its idempotency key', async () => {
    await withHarness(async (harness) => {
      const first = await enroll(harness, 1);
      const input = {
        idempotencyKey: 'disconnect-replay',
        callerRequestId: 'caller-disconnect',
        connectionId: first.connectionId,
      };
      const accepted = z
        .looseObject({ kind: z.literal('accepted'), replayed: z.literal(false) })
        .parse(outputOf(await harness.invoke(human, operationIds.disconnect, input)));
      harness.financial.readings.wallClockMilliseconds += 30_000;
      expect(outputOf(await harness.invoke(human, operationIds.disconnect, input))).toEqual({
        ...accepted,
        replayed: true,
      });
    });
  });

  it('rejects a disconnect that reuses an idempotency key for another connection as idempotency_conflict and leaves that connection active with its key in custody', async () => {
    await withHarness(async (harness) => {
      const first = await enroll(harness, 1);
      const second = await enroll(harness, 2);
      const input = {
        idempotencyKey: 'disconnect-conflict',
        callerRequestId: 'caller-disconnect',
        connectionId: first.connectionId,
      };
      z.looseObject({ kind: z.literal('accepted') }).parse(
        outputOf(await harness.invoke(human, operationIds.disconnect, input)),
      );
      expect(
        outputOf(
          await harness.invoke(human, operationIds.disconnect, {
            ...input,
            connectionId: second.connectionId,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      const stateSql =
        'SELECT state, version FROM stendar_connections_records WHERE connection_id = ?';
      expect(await rows(harness, stateSql, [first.connectionId])).toEqual([
        { state: 'disconnected', version: 2 },
      ]);
      expect(await rows(harness, stateSql, [second.connectionId])).toEqual([
        { state: 'active', version: 1 },
      ]);
      expect(await Effect.runPromise(harness.custody.listHandles({ purpose }))).toEqual([
        second.handle,
      ]);
    });
  });

  it("passes the programs' rejections through unchanged: already_disconnected and not_active for a disconnected connection, and unknown for a connection in another workspace or one that does not exist", async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      const elsewhere = await enroll(harness, 2, ownerInOtherWorkspace);
      const call = (operationId: string, connectionId: string) =>
        harness.invoke(human, operationId, {
          idempotencyKey: nextKey(operationId),
          callerRequestId: 'caller-rejections',
          connectionId,
        });
      z.looseObject({ kind: z.literal('accepted') }).parse(
        outputOf(await call(operationIds.disconnect, enrolled.connectionId)),
      );
      expect(outputOf(await call(operationIds.disconnect, enrolled.connectionId))).toEqual({
        kind: 'rejected',
        reason: 'already_disconnected',
      });
      expect(outputOf(await call(operationIds.observe, enrolled.connectionId))).toEqual({
        kind: 'rejected',
        reason: 'not_active',
      });
      for (const operationId of [operationIds.observe, operationIds.disconnect]) {
        for (const connectionId of [elsewhere.connectionId, `con_${'9'.repeat(32)}`]) {
          expect(outputOf(await call(operationId, connectionId)), operationId).toEqual({
            kind: 'rejected',
            reason: 'unknown',
          });
        }
      }
      expect(
        await rows(
          harness,
          'SELECT state FROM stendar_connections_records WHERE connection_id = ?',
          [elsewhere.connectionId],
        ),
      ).toEqual([{ state: 'active' }]);
    });
  });

  it('throws TypeError from the observe and disconnect handlers for an agent or automation principal and leaves the connection, its observation status, and its key unchanged', async () => {
    await withHarness(async (harness) => {
      const enrolled = await enroll(harness, 1);
      const statusSql =
        'SELECT r.state, r.version, s.* FROM stendar_connections_records r JOIN stendar_connections_observation_status s USING (connection_id)';
      const before = await rows(harness, statusSql);
      for (const operationId of [operationIds.observe, operationIds.disconnect]) {
        const definition = harness.operations.find(
          (entry) => entry.contract.operationId === operationId,
        );
        if (definition === undefined) throw new Error(`${operationId} is not registered`);
        for (const principal of [agent, automation]) {
          const thrown = await definition
            .handler(
              {
                idempotencyKey: nextKey('direct'),
                callerRequestId: 'caller-direct',
                connectionId: enrolled.connectionId,
              },
              principal,
            )
            .then(
              () => null,
              (error: unknown) => error,
            );
          expect(thrown, operationId).toBeInstanceOf(TypeError);
        }
      }
      expect(await rows(harness, statusSql)).toEqual(before);
      expect(await Effect.runPromise(harness.custody.listHandles({ purpose }))).toEqual([
        enrolled.handle,
      ]);
    });
  });
});

const actionProposer = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: `ncr_${'d'.repeat(32)}`,
  expiresAt: '2026-11-30T12:00:00.000Z',
  revocationVersion: 1,
  workspaceId,
  scopes: ['actions:propose'],
});

const scheduledActionOn = (harness: Harness, bindingId: string, ordinal = 1) =>
  harness.financial.write((context) => {
    const envelope = { side: 'buy', quantity: String(ordinal), accountId: 'example-account' };
    const plan = storePlan(context, {
      access: harness.financial.access,
      plan: {
        principal: { kind: 'agent', id: 'agent-1' },
        workspaceId,
        effectType: 'exchange',
        envelope,
        digest: canonicalJsonSha256(envelope),
        effectFacts: EffectFactsSchema.parse({
          effectType: 'exchange',
          workspaceId,
          accountId: 'example-account',
          instrumentIds: ['BTC-USD'],
          side: 'buy',
          executionPosture: 'live_rail',
          bindingId,
          bindingRevision: 1,
          capabilityDigest: 'b'.repeat(64),
          recoveryStrength: 'none',
          worstCaseNotional: '10',
          count: 1,
        }),
        preview: { summary: 'Buy BTC' },
        executionPosture: 'live_rail',
        validUntil: new Date(financialStart + 900_000).toISOString(),
      },
      recordedAt: startRecordedAt,
    });
    return createActionRecord(context, {
      access: harness.financial.access,
      plan,
      principal: actionProposer,
      callerRequestId: `caller-open-action-${String(ordinal)}`,
      coverageCutoff: 0,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'human_approval' },
      },
      recordedAt: new Date(financialStart + ordinal * 1_000).toISOString(),
    });
  });

const acknowledgmentShape = matching.stringMatching(/^[0-9a-f]{64}$/u);

const disconnectWith = (
  harness: Harness,
  connectionId: string,
  acknowledgment: Readonly<Record<string, unknown>>,
) =>
  harness.invoke(human, operationIds.disconnect, {
    idempotencyKey: nextKey('disconnect-obligations'),
    callerRequestId: 'caller-obligations',
    connectionId,
    ...acknowledgment,
  });

describe('connections.disconnect with disconnection obligations', () => {
  it('returns the outstanding_obligations rejection with the open action ID and state and the acknowledgment of that set through the contract when the human omits acknowledgeOutstanding', async () => {
    await withHarness(
      async (harness) => {
        const enrolled = await enroll(harness, 1);
        const open = await scheduledActionOn(harness, enrolled.connectionId);

        const omitted = outputOf(await disconnectWith(harness, enrolled.connectionId, {}));

        expect(omitted).toEqual({
          kind: 'rejected',
          reason: 'outstanding_obligations',
          actions: [{ actionId: open.record.id, state: 'scheduled' }],
          openActionCount: 1,
          acknowledgment: acknowledgmentShape,
        });
      },
      { obligations: true },
    );
  });

  it('lists only the oldest 500 open actions in the outstanding_obligations rejection and reports the count of every open action, so the human knows the list was cut', async () => {
    await withHarness(
      async (harness) => {
        const enrolled = await enroll(harness, 1);
        const open = [];
        for (let ordinal = 1; ordinal <= 501; ordinal += 1) {
          open.push(await scheduledActionOn(harness, enrolled.connectionId, ordinal));
        }

        const rejected = outputOf(await disconnectWith(harness, enrolled.connectionId, {}));

        expect(rejected).toEqual({
          kind: 'rejected',
          reason: 'outstanding_obligations',
          actions: open.slice(0, 500).map((action) => ({
            actionId: action.record.id,
            state: 'scheduled',
          })),
          openActionCount: 501,
          acknowledgment: acknowledgmentShape,
        });
      },
      { obligations: true },
    );
  });

  it('disconnects a connection with an open action through the contract when the human sends the acknowledgment of the open actions shown', async () => {
    await withHarness(
      async (harness) => {
        const enrolled = await enroll(harness, 1);
        await scheduledActionOn(harness, enrolled.connectionId);
        const shown = z
          .object({ acknowledgment: z.string() })
          .parse(outputOf(await disconnectWith(harness, enrolled.connectionId, {})));

        const acknowledged = outputOf(
          await disconnectWith(harness, enrolled.connectionId, {
            acknowledgeOutstanding: shown.acknowledgment,
          }),
        );

        expect(acknowledged).toMatchObject({
          kind: 'accepted',
          connection: { connectionId: enrolled.connectionId, state: 'disconnected' },
          replayed: false,
        });
      },
      { obligations: true },
    );
  });

  it.each([
    { name: 'the former boolean true', acknowledgeOutstanding: true },
    { name: 'a word', acknowledgeOutstanding: 'yes' },
    { name: 'an uppercase digest', acknowledgeOutstanding: 'A'.repeat(64) },
  ])(
    'rejects an acknowledgeOutstanding that is $name rather than a lowercase SHA-256 acknowledgment at the input boundary and leaves the connection active',
    async ({ acknowledgeOutstanding }) => {
      await withHarness(
        async (harness) => {
          const enrolled = await enroll(harness, 1);

          const result = await harness.invoke(human, operationIds.disconnect, {
            idempotencyKey: nextKey('disconnect-malformed'),
            callerRequestId: 'caller-malformed',
            connectionId: enrolled.connectionId,
            acknowledgeOutstanding,
          });

          expect(rejectionCode(result)).toBe('INPUT_INVALID');
          expect(
            await rows(
              harness,
              'SELECT state FROM stendar_connections_records WHERE connection_id = ?',
              [enrolled.connectionId],
            ),
          ).toEqual([{ state: 'active' }]);
        },
        { obligations: true },
      );
    },
  );
});
