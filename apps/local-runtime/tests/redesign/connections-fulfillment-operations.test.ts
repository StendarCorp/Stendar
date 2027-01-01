import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { daemonLogs } from './daemon-logs.js';
import { z } from 'zod';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import type { OperationDefinition } from '@stendar/control/contracts';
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
  type DisclosureDiagnostic,
  type InvocationDispatchResult,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  type ProtectedSecretHandleCustody,
  ResourceUnavailable,
  Secret,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  createEnrollmentRequestOperations,
  createFulfillmentOperations,
  makeConnectionReads,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  makeFulfillment,
  makeSecretEffects,
  type ConnectionsPersistenceAccess,
} from '@stendar/connections/assembly';
import type {
  ConnectionEnrollmentVerifier,
  ConnectionsTrustedNow,
  EnrollmentVerification,
} from '@stendar/connections';
import { encryptedFileProtectedSecretCustody } from '../../src/adapters/configured-protected-secret-custody.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';
import { humanId } from '@stendar/control/identity';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import { decideAsOwner } from '@stendar/control/identity/owner/assembly';
import { recordFixtureOwner } from '../../../../control/tests/support/owner-decision.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

type Row = Readonly<Record<string, unknown>>;
type CustodyCall = keyof ProtectedSecretHandleCustody;

const directories: string[] = [];
const passphrase = 'connections-fulfillment-operations-passphrase';
const workspaceId = 'default';
const startRecordedAt = '2026-10-30T12:00:00.000Z';
const startMilliseconds = Date.parse(startRecordedAt);
const requestScope = 'connections:request';
const connectorId = 'example-exchange';
const connectorRevision = 3;
const purpose = 'provider-credential';
const keyName = 'organizations/org-620/apiKeys/key-620';
const portfolioUuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
const booksAccountId = `example:live:${portfolioUuid}`;
const requestLabel = 'Agent trading account';
const signedPayload = new TextEncoder().encode('fulfillment operation signer probe');
const secretKeyLength = 8_192;
const keyNameLength = 256;

const operationIds = {
  create: 'connections.enrollment-request.create',
  read: 'connections.enrollment-request.read',
  claim: 'connections.enrollment-request.claim',
  fulfill: 'connections.enrollment-request.fulfill',
} as const;

const human = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-620',
  authenticatedAt: '2026-10-30T11:59:00.000Z',
  authorityEpoch: 1,
  workspaceId,
  scopes: [requestScope],
});

const nonHuman = (principalKind: 'agent' | 'automation') =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: `${principalKind}-1`,
    principalKind,
    credentialId: `credential-${principalKind}-1`,
    expiresAt: '2026-11-30T12:00:00.000Z',
    revocationVersion: 1,
    workspaceId,
    scopes: [requestScope, 'connections:read'],
  });

const agent = nonHuman('agent');
const automation = nonHuman('automation');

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

const viewAndTrade: Extract<EnrollmentVerification, { kind: 'verified' }> = {
  kind: 'verified',
  providerAccountRef: portfolioUuid,
  accountKind: 'DEFAULT',
  booksAccountId,
  settlementAsset: 'USDC',
  permissions: { canView: true, canTrade: true, canTransfer: false },
};

const transferCapable: Extract<EnrollmentVerification, { kind: 'verified' }> = {
  ...viewAndTrade,
  permissions: { canView: true, canTrade: true, canTransfer: true },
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

interface VerifierCall {
  readonly keyName: string;
  readonly confirmedSettlementAsset: string | null;
}

interface Harness {
  readonly dispatcher: OperationDispatcher;
  readonly operations: readonly OperationDefinition[];
  readonly resource: SqliteProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly custody: ProtectedSecretHandleCustody;
  readonly unavailableCustody: Set<CustodyCall>;
  readonly secretEffects: ReturnType<typeof makeSecretEffects>;
  readonly verifierCalls: VerifierCall[];
  readonly setVerifierOutcome: (outcome: EnrollmentVerification) => void;
  readonly duringVerification: (step: Effect.Effect<void>) => void;
  readonly logLines: string[];
  readonly diagnostics: readonly DisclosureDiagnostic[];
  readonly invoke: (
    principal: VerifiedPrincipalContext,
    operationId: string,
    input: unknown,
  ) => Promise<InvocationDispatchResult>;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const persistenceAccessFor = (
  resource: SqliteProductDatabaseResource,
): ConnectionsPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const custodyOutage = () =>
  new ResourceUnavailable({
    resource: 'protected-secret-custody',
    cause: new Error('injected custody outage'),
  });

const withUnavailableCalls = (
  custody: ProtectedSecretHandleCustody,
  unavailable: ReadonlySet<CustodyCall>,
): ProtectedSecretHandleCustody => {
  const guarded = <A, E>(
    call: CustodyCall,
    operation: () => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ResourceUnavailable> =>
    Effect.suspend(
      (): Effect.Effect<A, E | ResourceUnavailable> =>
        unavailable.has(call) ? Effect.fail(custodyOutage()) : operation(),
    );
  return {
    importBearer: (input) => guarded('importBearer', () => custody.importBearer(input)),
    importSigningKey: (input) => guarded('importSigningKey', () => custody.importSigningKey(input)),
    signWithHandle: (input) => guarded('signWithHandle', () => custody.signWithHandle(input)),
    deleteHandle: (input) => guarded('deleteHandle', () => custody.deleteHandle(input)),
    listHandles: (input) => guarded('listHandles', () => custody.listHandles(input)),
  };
};

const withHarness = async <A>(operation: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-fulfillment-operations-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  const configured = encryptedFileProtectedSecretCustody({
    filePath: join(directory, 'secrets.enc.json'),
    passphrase: Secret.fromText(passphrase),
    installationScope: 'installation-connections-fulfillment-operations',
  });
  if (configured.kind !== 'encrypted-file') throw new Error('expected encrypted-file custody');
  const unavailableCustody = new Set<CustodyCall>();
  const custody = withUnavailableCalls(configured.custody, unavailableCustody);
  let outcome: EnrollmentVerification = viewAndTrade;
  let verificationStep: Effect.Effect<void> = Effect.void;
  const verifierCalls: VerifierCall[] = [];
  const verifier: ConnectionEnrollmentVerifier = {
    connectorId,
    verify: (input) => {
      verifierCalls.push({
        keyName: input.keyName,
        confirmedSettlementAsset: input.confirmedSettlementAsset,
      });
      return Effect.as(Effect.andThen(input.sign(signedPayload), verificationStep), outcome);
    },
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        const access = persistenceAccessFor(resource);
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const entry of [
              ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, entry.createStatement);
            }
            access.execute(
              context,
              "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-09-23T00:00:00.000Z')",
            );
            recordFixtureOwner(context, { access, ownerId: humanId('human-1') });
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        const ports = {
          resource,
          access,
          trustedTime: () =>
            Effect.succeed<ConnectionsTrustedNow>({
              kind: 'trusted',
              nowMilliseconds: startMilliseconds,
              recordedAt: startRecordedAt,
            }),
          appendAudit: (
            context: TransactionContext,
            record: Parameters<typeof appendAuditRecord>[1]['record'],
          ) => {
            appendAuditRecord(context, { persistence, record });
          },
        };
        const published = new Map<string, string>();
        const contractDigest = (operationId: string) => {
          const digest = published.get(operationId);
          if (digest === undefined) throw new Error(`unpublished contract ${operationId}`);
          return digest;
        };
        const secretEffects = makeSecretEffects({ ...ports, custody });
        const operations = [
          ...createEnrollmentRequestOperations({
            requests: makeEnrollmentRequests({
              ...ports,
              lineageRails: ['live_rail'],
              definitions: [definition],
            }),
            claims: makeEnrollmentClaims({ ...ports, admissionEpoch: 1 }),
            contractDigest,
            now: () => startMilliseconds,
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
            reads: makeConnectionReads({ resource, access }),
            contractDigest,
          }),
        ] as readonly OperationDefinition[];
        const registry = makeOperationRegistry(operations, {
          mintCatalogRevision: () => 'catalog_connections_fulfillment',
        });
        for (const entry of registry.snapshot.operations) {
          published.set(entry.operationId, entry.contractDigest);
        }
        const dispatcher = makeOperationDispatcher({
          grantAuthorization: (request) =>
            Effect.runPromise(
              resource.read((context) =>
                Effect.sync(() => decideAsOwner(context, { access, ...request })),
              ),
            ),
          registry,
          disclosureProfiles: Object.fromEntries(
            operations.map((entry) => [
              entry.contract.access.disclosureProfile,
              (output: unknown) => output,
            ]),
          ),
        });
        const logLines: string[] = [];
        const diagnostics: DisclosureDiagnostic[] = [];
        const recorder = daemonLogs([], diagnostics, logLines).layer;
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
            dispatcher
              .dispatch({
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
                  traceId: `trace-fulfillment-${traceNumber}`,
                  requestId: `request-fulfillment-${traceNumber}`,
                }),
              })
              .pipe(Effect.provide(recorder)),
          );
        };
        return yield* Effect.promise(() =>
          operation({
            dispatcher,
            operations,
            resource,
            access,
            custody: configured.custody,
            unavailableCustody,
            secretEffects,
            verifierCalls,
            setVerifierOutcome: (next) => {
              outcome = next;
            },
            duringVerification: (step) => {
              verificationStep = step;
            },
            logLines,
            diagnostics,
            invoke,
          }),
        );
      }),
    ),
  );
};

const generatedP256Key = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    pem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    fingerprint: createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex'),
  };
};

const generatedEd25519Pem = (): string =>
  generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

const keyRunLength = 8;

const sharesPartOfKey = (text: string, pem: string): boolean =>
  text.includes('-----BEGIN') ||
  pem
    .split('\n')
    .filter((line) => line.length > 0 && !line.startsWith('-----'))
    .some((line) =>
      Array.from({ length: Math.max(line.length - keyRunLength + 1, 0) }, (_, start) =>
        line.slice(start, start + keyRunLength),
      ).some((run) => text.includes(run)),
    );

const outputOf = (result: InvocationDispatchResult): unknown => {
  if (result.kind !== 'normalized-result') throw new Error(JSON.stringify(result));
  return result.output;
};

const rejectionCode = (result: InvocationDispatchResult): string => {
  if (result.kind !== 'invocation-rejected') throw new Error(JSON.stringify(result));
  return result.code;
};

const read = <A>(harness: Harness, run: (context: TransactionContext) => A): Promise<A> =>
  Effect.runPromise(harness.resource.read((context) => Effect.sync(() => run(context))));

const rows = (harness: Harness, table: string): Promise<readonly Row[]> =>
  read(harness, (context) =>
    columnsOf(harness.access.queryRows(context, `SELECT * FROM ${table}`)),
  );

const executeInOwnWrite = (harness: Harness, sql: string): Promise<void> =>
  Effect.runPromise(
    harness.resource.write((context) =>
      Effect.sync(() => harness.resource.writeTransaction(context).execute(sql)),
    ),
  );

const listedHandles = (harness: Harness) =>
  Effect.runPromise(harness.custody.listHandles({ purpose }));

const RequestSchema = z.looseObject({
  requestId: z.string(),
  state: z.string(),
  version: z.number(),
});

let sequence = 0;
const nextKey = (prefix: string): string => {
  sequence += 1;
  return `${prefix}-${String(sequence)}`;
};

const createRequest = async (harness: Harness, creator: VerifiedPrincipalContext) =>
  RequestSchema.parse(
    z.looseObject({ kind: z.literal('accepted'), request: z.unknown() }).parse(
      outputOf(
        await harness.invoke(creator, operationIds.create, {
          idempotencyKey: nextKey('create'),
          callerRequestId: 'caller-create',
          kind: 'new_connection',
          connectorId,
          rail: 'live_rail',
          label: requestLabel,
        }),
      ),
    ).request,
  );

const claimedRequest = async (harness: Harness, creator: VerifiedPrincipalContext = agent) => {
  const request = await createRequest(harness, creator);
  const claimed = z
    .looseObject({
      kind: z.literal('accepted'),
      claim: z.looseObject({ claimId: z.string() }),
    })
    .parse(
      outputOf(
        await harness.invoke(human, operationIds.claim, {
          idempotencyKey: nextKey('claim'),
          callerRequestId: 'caller-claim',
          requestId: request.requestId,
        }),
      ),
    );
  return { requestId: request.requestId, claimId: claimed.claim.claimId };
};

const readRequest = async (harness: Harness, requestId: string) =>
  z
    .object({ kind: z.literal('visible'), request: RequestSchema })
    .strict()
    .parse(outputOf(await harness.invoke(human, operationIds.read, { requestId }))).request;

const fulfillInput = (
  input: { readonly requestId: string; readonly claimId: string; readonly privateKeyPem: string },
  overrides: Readonly<Record<string, unknown>> = {},
) => ({
  idempotencyKey: 'fulfill-1',
  callerRequestId: 'caller-fulfill',
  keyName,
  ...input,
  ...overrides,
});

const fulfillDefinition = (harness: Harness): OperationDefinition => {
  const found = harness.operations.find(
    (entry) => entry.contract.operationId === operationIds.fulfill,
  );
  if (found === undefined) throw new Error('the fulfillment operation is not registered');
  return found;
};

const keyCountingInput = (
  request: { readonly requestId: string; readonly claimId: string },
  pem: string,
) => {
  const counter = { reads: 0 };
  const input = {
    ...fulfillInput({ ...request, privateKeyPem: '' }),
    get privateKeyPem() {
      counter.reads += 1;
      return pem;
    },
  };
  return { input, counter };
};

const failCommitOfConnectionRecords = (harness: Harness) =>
  executeInOwnWrite(
    harness,
    `CREATE TRIGGER fault_fulfillment_commit BEFORE INSERT ON stendar_connections_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
  );

const expectNothingCommittedFor = async (
  harness: Harness,
  request: { readonly requestId: string; readonly claimId: string },
) => {
  expect(await rows(harness, 'stendar_connections_records')).toEqual([]);
  expect(await readRequest(harness, request.requestId)).toMatchObject({
    state: 'pending',
    activeClaimId: request.claimId,
    fulfilledConnectionId: null,
  });
  expect(
    (await rows(harness, 'stendar_audit_records')).filter(
      (row) => row.event_type === 'connections.fulfillment.committed',
    ),
  ).toEqual([]);
};

const staleOwner = {
  kind: 'invocation-rejected',
  code: 'OPERATION_UNAVAILABLE',
  fieldIssues: [{ path: ['operation'], message: matching.stringContaining('authority-stale') }],
};

const expectHandlerFailure = (harness: Harness, result: InvocationDispatchResult) => {
  expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
  expect(harness.diagnostics).toMatchObject([
    { operationId: operationIds.fulfill, phase: 'handler' },
  ]);
  expect(result).toMatchObject({
    diagnosticReference: harness.diagnostics[0]?.diagnosticReference,
  });
};

const expectPrivateKeyHidden = (
  harness: Harness,
  key: ReturnType<typeof generatedP256Key>,
  ...results: InvocationDispatchResult[]
) => {
  for (const text of [
    JSON.stringify(results),
    JSON.stringify(harness.diagnostics),
    ...harness.logLines,
  ]) {
    expect(sharesPartOfKey(text, key.pem)).toBe(false);
    expect(text).not.toContain(keyName);
    expect(text).not.toContain(key.fingerprint);
    expect(text).not.toMatch(/pcr_[0-9a-f]{32}/u);
    expect(text).not.toContain('injected');
  }
};

const fulfillmentBindings = async (harness: Harness) =>
  (await rows(harness, 'stendar_connections_idempotency_bindings')).filter(
    (row) => row.operation_id === operationIds.fulfill,
  );

const fulfillmentEvents = (harness: Harness) =>
  read(harness, (context) =>
    columnsOf(
      harness.access.queryRows(
        context,
        "SELECT event_type FROM stendar_audit_records WHERE event_type LIKE 'connections.fulfillment.%' OR event_type LIKE 'connections.secret-effect.%' ORDER BY ordinal",
      ),
    ).map((row) => row.event_type),
  );

const AcceptedSchema = z
  .object({
    kind: z.literal('accepted'),
    record: z.looseObject({ recordId: z.string() }),
    version: z.looseObject({ value: z.number() }),
    connection: z.looseObject({ connectionId: z.string() }),
    replayed: z.boolean(),
    riskNotice: z.boolean(),
  })
  .strict();

const unknownRequestId = `cer_${'1'.repeat(32)}`;
const unknownClaimId = `ccl_${'2'.repeat(32)}`;

describe('connections enrollment request fulfillment operation', () => {
  it('registers the fulfillment contract as a human-only provider-credentials authority change with durable execution and a write-only private key in discovery', async () => {
    await withHarness(async ({ dispatcher }) => {
      const described = dispatcher.describe(operationIds.fulfill, human);
      expect(described?.artifact).toMatchObject({
        operationId: operationIds.fulfill,
        owner: 'harness.connections',
        contractVersion: 1,
        capabilityFamily: 'provider-credentials',
        execution: { kind: 'durable', idempotencyKey: 'required', callerRequestId: 'required' },
        stateEffect: { kind: 'authority-change' },
        authorityEffect: { kind: 'grants' },
        access: {
          audience: 'human',
          principalClass: 'human-session',
          requiredScopes: [],
          presence: 'none',
          disclosureProfile: `${operationIds.fulfill}.result`,
          sizeBounds: { inputBytes: 16_384 },
          secretInputFields: ['privateKeyPem'],
        },
        lifecycle: durableLifecycle,
      });
      expect(described?.inputJsonSchema).toMatchObject({
        properties: {
          privateKeyPem: {
            type: 'string',
            minLength: 1,
            maxLength: secretKeyLength,
            writeOnly: true,
          },
          keyName: { type: 'string', minLength: 1, maxLength: keyNameLength },
          acceptWithdrawalRisk: { type: 'boolean' },
        },
      });
      const properties = z
        .object({ properties: z.record(z.string(), z.record(z.string(), z.unknown())) })
        .parse(described?.inputJsonSchema).properties;
      expect(
        Object.entries(properties)
          .filter(([, property]) => property.writeOnly === true)
          .map(([name]) => name),
      ).toEqual(['privateKeyPem']);
      expect(Object.keys(properties).sort()).toEqual(
        [
          'acceptWithdrawalRisk',
          'callerRequestId',
          'claimId',
          'confirmedSettlementAsset',
          'idempotencyKey',
          'keyName',
          'privateKeyPem',
          'requestId',
        ].sort(),
      );
    });
  });

  it('admits a key name of 256 characters and a private key of 8,192 characters to the fulfillment program', async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const atLimit = await harness.invoke(
        human,
        operationIds.fulfill,
        fulfillInput(
          {
            requestId: unknownRequestId,
            claimId: unknownClaimId,
            privateKeyPem: key.pem.padEnd(secretKeyLength, ' '),
          },
          { keyName: 'k'.repeat(keyNameLength), idempotencyKey: 'fulfill-at-limit' },
        ),
      );
      expect(outputOf(atLimit)).toEqual({ kind: 'rejected', reason: 'unknown' });
    });
  });

  it('refuses malformed identifiers, longer or empty fields, an unknown settlement asset, unknown fields, and oversized input with constant rejections that carry no part of the key and touch no custody, secret effect, or verifier', async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const base = { requestId: unknownRequestId, claimId: unknownClaimId, privateKeyPem: key.pem };
      const refusedAsInvalid = [
        fulfillInput({ ...base, requestId: 'cer_not-an-identifier' }),
        fulfillInput({ ...base, claimId: `cer_${'2'.repeat(32)}` }),
        fulfillInput(base, { keyName: 'k'.repeat(keyNameLength + 1) }),
        fulfillInput(base, { keyName: '' }),
        fulfillInput({ ...base, privateKeyPem: key.pem.padEnd(secretKeyLength + 1, ' ') }),
        fulfillInput({ ...base, privateKeyPem: '' }),
        fulfillInput(base, { confirmedSettlementAsset: 'EUR' }),
        fulfillInput(base, { privateKeyPassphrase: key.pem }),
        fulfillInput(base, { acceptWithdrawalRisk: 'true' }),
        fulfillInput(base, { acceptWithdrawalRisk: 1 }),
        fulfillInput(base, { acceptWithdrawalRisk: null }),
      ];
      const results: InvocationDispatchResult[] = [];
      for (const input of refusedAsInvalid) {
        const result = await harness.invoke(human, operationIds.fulfill, input);
        expect(rejectionCode(result)).toBe('INPUT_INVALID');
        results.push(result);
      }
      const oversized = await harness.invoke(
        human,
        operationIds.fulfill,
        fulfillInput({ ...base, privateKeyPem: key.pem.padEnd(20_000, ' ') }),
      );
      expect(rejectionCode(oversized)).toBe('INPUT_TOO_LARGE');
      results.push(oversized);

      for (const result of results) {
        expect(sharesPartOfKey(JSON.stringify(result), key.pem)).toBe(false);
      }
      expect(harness.verifierCalls).toEqual([]);
      expect(await listedHandles(harness)).toEqual([]);
      expect(await rows(harness, 'stendar_connections_secret_effects')).toEqual([]);
    });
  });

  it("lets a human create, claim, and fulfill a request through the dispatcher and returns the active connection's human view at its record version", async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const { requestId, claimId } = await claimedRequest(harness, human);
      const result = outputOf(
        await harness.invoke(
          human,
          operationIds.fulfill,
          fulfillInput({ requestId, claimId, privateKeyPem: key.pem }),
        ),
      );
      const connectionId = z
        .object({ connection: z.object({ connectionId: z.string() }).loose() })
        .loose()
        .parse(result).connection.connectionId;
      expect(connectionId).toMatch(/^con_[0-9a-f]{32}$/u);
      expect(result).toEqual({
        kind: 'accepted',
        record: {
          revision: 'durable-record-reference.v1',
          kind: 'durable-record-reference',
          recordType: 'connection',
          recordId: connectionId,
        },
        version: { revision: 'record-version.v1', kind: 'record-version', value: 1 },
        connection: {
          connectionId,
          workspaceId,
          connectorId,
          connectorRevision,
          rail: 'live_rail',
          label: requestLabel,
          state: 'active',
          blockedReason: null,
          accountBinding: {
            providerAccountRef: portfolioUuid,
            accountKind: 'DEFAULT',
            booksAccountId,
          },
          settlementAsset: 'USDC',
          credential: { algorithm: 'ecdsa-p256' },
          permissions: {
            canView: true,
            canTrade: true,
            canTransfer: false,
            observedAt: startRecordedAt,
          },
          warnings: ['shared_key_risk'],
          transferOverride: false,
          observation: {
            connectionId,
            health: 'unobserved',
            lastAttemptAt: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            lastFailureReason: null,
            consecutiveFailures: 0,
            nextRunAtMilliseconds: null,
            refreshRequestedAtMilliseconds: startMilliseconds,
            updatedAt: startRecordedAt,
          },
          createdAt: startRecordedAt,
          updatedAt: startRecordedAt,
          version: 1,
        },
        replayed: false,
        riskNotice: true,
      });
      expect(harness.verifierCalls).toEqual([{ keyName, confirmedSettlementAsset: null }]);
      expect(await readRequest(harness, requestId)).toMatchObject({
        state: 'fulfilled',
        fulfilledConnectionId: connectionId,
      });
      expect(await listedHandles(harness)).toHaveLength(1);
    });
  });
  it('returns the same connection with replayed true when the fulfillment repeats its idempotency key, and rejects the key reused with a different intent as idempotency_conflict', async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const { requestId, claimId } = await claimedRequest(harness);
      const input = fulfillInput({ requestId, claimId, privateKeyPem: key.pem });
      const first = AcceptedSchema.parse(
        outputOf(await harness.invoke(human, operationIds.fulfill, input)),
      );
      const replayed = outputOf(await harness.invoke(human, operationIds.fulfill, input));
      expect(replayed).toEqual({ ...first, replayed: true });
      expect(
        outputOf(
          await harness.invoke(
            human,
            operationIds.fulfill,
            fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
          ),
        ),
      ).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      expect(harness.verifierCalls).toHaveLength(1);
      expect(await listedHandles(harness)).toHaveLength(1);
      expect(await rows(harness, 'stendar_connections_records')).toHaveLength(1);
    });
  });

  it('keeps a committed fulfillment when the read of its connection view fails, discloses no part of the key, and returns the human view with replayed true once the same idempotency key repeats', async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const { requestId, claimId } = await claimedRequest(harness);
      await executeInOwnWrite(
        harness,
        `CREATE TRIGGER unreadable_connection_view AFTER INSERT ON stendar_connections_observation_status BEGIN UPDATE stendar_connections_observation_status SET updated_at = 'unreadable' WHERE connection_id = NEW.connection_id; END`,
      );
      const input = fulfillInput({ requestId, claimId, privateKeyPem: key.pem });
      const failed = await harness.invoke(human, operationIds.fulfill, input);
      expect(failed).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      for (const text of [JSON.stringify(failed), ...harness.logLines]) {
        expect(sharesPartOfKey(text, key.pem)).toBe(false);
      }

      const committed = await rows(harness, 'stendar_connections_records');
      expect(committed).toEqual([
        matching.objectContaining({ state: 'active', provider_account_ref: portfolioUuid }),
      ]);
      const connectionId = committed[0]?.connection_id;
      expect(await readRequest(harness, requestId)).toMatchObject({
        state: 'fulfilled',
        fulfilledConnectionId: connectionId,
      });
      expect(await listedHandles(harness)).toHaveLength(1);

      await executeInOwnWrite(harness, 'DROP TRIGGER unreadable_connection_view');
      await executeInOwnWrite(
        harness,
        `UPDATE stendar_connections_observation_status SET updated_at = '${startRecordedAt}'`,
      );
      const replayed = AcceptedSchema.parse(
        outputOf(await harness.invoke(human, operationIds.fulfill, input)),
      );
      expect(replayed).toMatchObject({
        kind: 'accepted',
        record: { recordType: 'connection', recordId: connectionId },
        connection: {
          connectionId,
          state: 'active',
          credential: { algorithm: 'ecdsa-p256' },
          observation: { connectionId, health: 'unobserved' },
        },
        replayed: true,
      });
      expect(harness.verifierCalls).toHaveLength(1);
    });
  });

  it('reports a failed view read after a fulfillment commits and refuses a stale retry without repeating the effect or diagnostic', async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const { requestId, claimId } = await claimedRequest(harness);
      await executeInOwnWrite(
        harness,
        `CREATE TRIGGER withdraw_during_commit AFTER INSERT ON stendar_connections_observation_status BEGIN
          UPDATE stendar_identity_humans SET authority_epoch = 2 WHERE id = 'human-1';
          UPDATE stendar_connections_observation_status SET updated_at = 'unreadable' WHERE connection_id = NEW.connection_id;
        END`,
      );
      const input = fulfillInput({ requestId, claimId, privateKeyPem: key.pem });
      const failed = await harness.invoke(human, operationIds.fulfill, input);
      expectHandlerFailure(harness, failed);
      const committed = await rows(harness, 'stendar_connections_records');
      expect(committed).toMatchObject([{ state: 'active', provider_account_ref: portfolioUuid }]);
      const connectionId = committed[0]?.connection_id;
      expect(await readRequest(harness, requestId)).toMatchObject({
        state: 'fulfilled',
        activeClaimId: null,
        fulfilledConnectionId: connectionId,
      });

      const refused = await harness.invoke(human, operationIds.fulfill, input);
      expect(refused).toMatchObject(staleOwner);
      expectPrivateKeyHidden(harness, key, failed, refused);
      expect(harness.diagnostics).toHaveLength(1);
      expect(harness.verifierCalls).toHaveLength(1);
      expect(await rows(harness, 'stendar_connections_records')).toEqual(committed);
      expect(await rows(harness, 'stendar_connections_enrollment_claims')).toMatchObject([
        { claim_id: claimId, state: 'consumed' },
      ]);
      expect(await fulfillmentBindings(harness)).toMatchObject([
        {
          idempotency_key: input.idempotencyKey,
          target_kind: 'connection',
          target_id: connectionId,
        },
      ]);
      const handles = await listedHandles(harness);
      expect(handles).toHaveLength(1);
      expect(await rows(harness, 'stendar_connections_secret_effects')).toMatchObject([
        { state: 'applied', credential_handle: handles[0] },
      ]);
      expect(await fulfillmentEvents(harness)).toEqual([
        'connections.secret-effect.intended',
        'connections.fulfillment.committed',
      ]);
    });
  });

  const failureCases: ReadonlyArray<{
    readonly reason: string;
    readonly arrange: (harness: Harness) => Promise<string>;
  }> = [
    ...(
      [
        'credential_rejected',
        'credential_cannot_view',
        'provider_unreachable',
        'settlement_asset_unknown',
      ] as const
    ).map((reason) => ({
      reason,
      arrange: (harness: Harness) => {
        harness.setVerifierOutcome({ kind: 'failed', reason });
        return Promise.resolve(generatedP256Key().pem);
      },
    })),
    {
      reason: 'credential_can_transfer',
      arrange: (harness: Harness) => {
        harness.setVerifierOutcome(transferCapable);
        return Promise.resolve(generatedP256Key().pem);
      },
    },
    {
      reason: 'unsupported_key_algorithm',
      arrange: () => Promise.resolve(generatedEd25519Pem()),
    },
    {
      reason: 'account_already_connected',
      arrange: async (harness: Harness) => {
        const earlier = await claimedRequest(harness);
        AcceptedSchema.parse(
          outputOf(
            await harness.invoke(
              human,
              operationIds.fulfill,
              fulfillInput(
                { ...earlier, privateKeyPem: generatedP256Key().pem },
                { idempotencyKey: 'fulfill-earlier' },
              ),
            ),
          ),
        );
        return generatedP256Key().pem;
      },
    },
  ];

  it.each(failureCases)(
    'returns failed with $reason and the request still pending under its durable record when fulfillment fails for that reason',
    async ({ reason, arrange }) => {
      await withHarness(async (harness) => {
        const privateKeyPem = await arrange(harness);
        const { requestId, claimId } = await claimedRequest(harness);
        const result = outputOf(
          await harness.invoke(
            human,
            operationIds.fulfill,
            fulfillInput({ requestId, claimId, privateKeyPem }),
          ),
        );
        const pending = await readRequest(harness, requestId);
        expect(pending).toMatchObject({
          state: 'pending',
          lastFailureReason: reason,
          activeClaimId: null,
        });
        expect(result).toEqual({
          kind: 'failed',
          reason,
          record: {
            revision: 'durable-record-reference.v1',
            kind: 'durable-record-reference',
            recordType: 'connection-enrollment-request',
            recordId: requestId,
          },
          request: pending,
        });
        expect(sharesPartOfKey(JSON.stringify(result), privateKeyPem)).toBe(false);
      });
    },
  );
  it('connects a key that can transfer funds through the dispatcher only when the human passes acceptWithdrawalRisk true, returning the human view with the transfer override and key_can_transfer', async () => {
    await withHarness(async (harness) => {
      harness.setVerifierOutcome(transferCapable);
      const { requestId, claimId } = await claimedRequest(harness);
      const privateKeyPem = generatedP256Key().pem;
      const refused = outputOf(
        await harness.invoke(
          human,
          operationIds.fulfill,
          fulfillInput({ requestId, claimId, privateKeyPem }, { acceptWithdrawalRisk: false }),
        ),
      );
      expect(refused).toMatchObject({ kind: 'failed', reason: 'credential_can_transfer' });
      const retryClaim = z.looseObject({ claim: z.looseObject({ claimId: z.string() }) }).parse(
        outputOf(
          await harness.invoke(human, operationIds.claim, {
            idempotencyKey: nextKey('claim'),
            callerRequestId: 'caller-claim',
            requestId,
          }),
        ),
      ).claim.claimId;
      const accepted = AcceptedSchema.parse(
        outputOf(
          await harness.invoke(
            human,
            operationIds.fulfill,
            fulfillInput(
              { requestId, claimId: retryClaim, privateKeyPem },
              { acceptWithdrawalRisk: true, idempotencyKey: 'fulfill-2' },
            ),
          ),
        ),
      );
      expect(accepted.connection).toMatchObject({
        permissions: { canTransfer: true },
        warnings: ['key_can_transfer', 'shared_key_risk'],
        transferOverride: true,
      });
    });
  });

  it('rejects a fulfillment as custody_unavailable when custody cannot import the key, leaving the request pending with its claim released and no handle stored', async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const { requestId, claimId } = await claimedRequest(harness);
      harness.unavailableCustody.add('importSigningKey');
      const result = outputOf(
        await harness.invoke(
          human,
          operationIds.fulfill,
          fulfillInput({ requestId, claimId, privateKeyPem: key.pem }),
        ),
      );
      harness.unavailableCustody.clear();
      expect(result).toEqual({ kind: 'rejected', reason: 'custody_unavailable' });
      expect(await readRequest(harness, requestId)).toMatchObject({
        state: 'pending',
        activeClaimId: null,
      });
      expect(await listedHandles(harness)).toEqual([]);
      expect(harness.verifierCalls).toEqual([]);
    });
  });

  it.each(['success', 'deletion failure', 'recording failure'] as const)(
    'releases the claim on owner withdrawal during verification and reports the cleanup outcome for %s',
    async (cleanup) => {
      await withHarness(async (harness) => {
        const key = generatedP256Key();
        const { requestId, claimId } = await claimedRequest(harness);
        if (cleanup === 'deletion failure') harness.unavailableCustody.add('deleteHandle');
        if (cleanup === 'recording failure') {
          await executeInOwnWrite(
            harness,
            "CREATE TRIGGER fail_removal BEFORE UPDATE ON stendar_connections_secret_effects WHEN NEW.state = 'removed' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
          );
        }
        harness.duringVerification(
          Effect.orDie(
            harness.resource.write((context) =>
              Effect.sync(() => {
                harness.resource
                  .writeTransaction(context)
                  .execute(
                    "UPDATE stendar_identity_humans SET authority_epoch = 2 WHERE id = 'human-1'",
                  );
              }),
            ),
          ),
        );
        const result = await harness.invoke(
          human,
          operationIds.fulfill,
          fulfillInput({ requestId, claimId, privateKeyPem: key.pem }),
        );
        if (cleanup === 'success') {
          expect(result).toMatchObject(staleOwner);
          expect(harness.diagnostics).toEqual([]);
        } else {
          expectHandlerFailure(harness, result);
          expect(harness.diagnostics[0]).toMatchObject({
            phase: 'handler',
            errorType:
              cleanup === 'deletion failure' ? 'ResourceUnavailable' : 'StorageTransactionError',
          });
        }
        expectPrivateKeyHidden(harness, key, result);
        expect(harness.verifierCalls).toHaveLength(1);
        expect(await rows(harness, 'stendar_connections_records')).toEqual([]);
        expect(await fulfillmentBindings(harness)).toEqual([]);
        expect(await readRequest(harness, requestId)).toMatchObject({
          state: 'pending',
          activeClaimId: null,
          fulfilledConnectionId: null,
        });
        expect(await rows(harness, 'stendar_connections_enrollment_claims')).toMatchObject([
          { claim_id: claimId, state: 'released' },
        ]);
        if (cleanup !== 'success') {
          const imports = await rows(harness, 'stendar_connections_secret_effects');
          expect(imports).toMatchObject([
            { kind: 'import', state: 'abandoned', request_id: requestId },
          ]);
          expect(await listedHandles(harness)).toEqual(
            cleanup === 'deletion failure' ? [imports[0]?.credential_handle] : [],
          );
          expect(await fulfillmentEvents(harness)).toEqual(['connections.secret-effect.intended']);
          harness.unavailableCustody.clear();
          if (cleanup === 'recording failure') {
            await executeInOwnWrite(harness, 'DROP TRIGGER fail_removal');
          }
          expect(await Effect.runPromise(harness.secretEffects.recoverAtStartup())).toEqual({
            applied: 0,
            removed: 1,
            unrecovered: [],
          });
        }
        expect(await listedHandles(harness)).toEqual([]);
        expect(await rows(harness, 'stendar_connections_secret_effects')).toMatchObject([
          { kind: 'import', state: 'removed', request_id: requestId },
        ]);
        expect(await fulfillmentEvents(harness)).toEqual([
          'connections.secret-effect.intended',
          cleanup === 'success'
            ? 'connections.secret-effect.removed'
            : 'connections.secret-effect.recovered',
        ]);
      });
    },
  );

  it('hides fulfillment from agent and automation discovery and answers their dispatch with OPERATION_UNKNOWN without reading the submitted key', async () => {
    await withHarness(async (harness) => {
      const { requestId, claimId } = await claimedRequest(harness);
      const pem = generatedP256Key().pem;
      const unregistered = await harness.invoke(
        agent,
        'connections.enrollment-request.unregistered',
        {},
      );
      expect(rejectionCode(unregistered)).toBe('OPERATION_UNKNOWN');
      for (const principal of [agent, automation]) {
        const { input, counter } = keyCountingInput({ requestId, claimId }, pem);
        expect(harness.dispatcher.describe(operationIds.fulfill, principal)).toBeUndefined();
        const result = await harness.invoke(principal, operationIds.fulfill, input);
        expect({ ...result, trace: null }).toEqual({ ...unregistered, trace: null });
        expect(counter.reads).toBe(0);
        expect(sharesPartOfKey(JSON.stringify(result), pem)).toBe(false);
      }
      expect(harness.dispatcher.describe(operationIds.fulfill, human)).toBeDefined();
      expect(await readRequest(harness, requestId)).toMatchObject({
        state: 'pending',
        activeClaimId: claimId,
      });
      expect(harness.verifierCalls).toEqual([]);
      expect(await listedHandles(harness)).toEqual([]);
      expect(await rows(harness, 'stendar_connections_secret_effects')).toEqual([]);
    });
  });

  it('throws TypeError from the fulfillment handler for an agent or automation principal before it reads the submitted key, records a secret effect, imports into custody, or calls the verifier', async () => {
    await withHarness(async (harness) => {
      const { requestId, claimId } = await claimedRequest(harness);
      const pem = generatedP256Key().pem;
      for (const principal of [agent, automation]) {
        const { input, counter } = keyCountingInput({ requestId, claimId }, pem);
        const thrown = await fulfillDefinition(harness)
          .handler(input, principal)
          .then(
            () => null,
            (error: unknown) => error,
          );
        expect(thrown).toBeInstanceOf(TypeError);
        expect(counter.reads).toBe(0);
        expect(sharesPartOfKey(inspect(thrown, { depth: null }), pem)).toBe(false);
      }
      expect(await readRequest(harness, requestId)).toMatchObject({
        state: 'pending',
        activeClaimId: claimId,
      });
      expect(harness.verifierCalls).toEqual([]);
      expect(await listedHandles(harness)).toEqual([]);
      expect(await rows(harness, 'stendar_connections_secret_effects')).toEqual([]);
    });
  });
  it('keeps every part of the private key out of dispatcher results, audit rows, disclosure diagnostics, and log lines, keeps the key name, handle, and fingerprint out of every result, and keeps the handle out of disclosure diagnostics and log lines, across success, replay, conflict, failure, custody outage, and a storage fault at the commit', async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const results: InvocationDispatchResult[] = [];
      const fulfillWith = async (
        request: { readonly requestId: string; readonly claimId: string },
        idempotencyKey: string,
        privateKeyPem = key.pem,
      ) => {
        const result = await harness.invoke(
          human,
          operationIds.fulfill,
          fulfillInput({ ...request, privateKeyPem }, { idempotencyKey }),
        );
        results.push(result);
        return result;
      };

      harness.setVerifierOutcome({ kind: 'failed', reason: 'credential_rejected' });
      expect(
        outputOf(await fulfillWith(await claimedRequest(harness), 'leak-failed')),
      ).toMatchObject({ kind: 'failed' });
      harness.setVerifierOutcome(viewAndTrade);

      harness.unavailableCustody.add('importSigningKey');
      expect(
        outputOf(await fulfillWith(await claimedRequest(harness), 'leak-outage')),
      ).toMatchObject({ kind: 'rejected', reason: 'custody_unavailable' });
      harness.unavailableCustody.clear();

      await failCommitOfConnectionRecords(harness);
      const faulted = await claimedRequest(harness);
      expect(await fulfillWith(faulted, 'leak-fault')).toMatchObject({
        kind: 'disclosure-failure',
        code: 'DISCLOSURE_FAILED',
      });
      await expectNothingCommittedFor(harness, faulted);
      await executeInOwnWrite(harness, 'DROP TRIGGER fault_fulfillment_commit');

      const accepted = await claimedRequest(harness);
      AcceptedSchema.parse(outputOf(await fulfillWith(accepted, 'leak-accepted')));
      expect(outputOf(await fulfillWith(accepted, 'leak-accepted'))).toMatchObject({
        replayed: true,
      });
      expect(
        outputOf(await fulfillWith(accepted, 'leak-accepted', generatedP256Key().pem)),
      ).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });

      const handles = await listedHandles(harness);
      expect(handles.length).toBeGreaterThan(0);
      expect(harness.diagnostics.length).toBeGreaterThan(0);
      expect(harness.logLines.length).toBeGreaterThan(0);
      const auditRows = await rows(harness, 'stendar_audit_records');
      expect(auditRows.length).toBeGreaterThan(0);
      for (const text of [
        ...results.map((result) => JSON.stringify(result)),
        ...auditRows.map((row) => JSON.stringify(row)),
        ...harness.diagnostics.map((diagnostic) => JSON.stringify(diagnostic)),
        ...harness.logLines,
      ]) {
        expect(sharesPartOfKey(text, key.pem)).toBe(false);
      }
      for (const text of [
        ...harness.diagnostics.map((diagnostic) => JSON.stringify(diagnostic)),
        ...harness.logLines,
      ]) {
        for (const handle of handles) {
          expect(text).not.toContain(handle);
        }
      }
      for (const result of results) {
        const text = JSON.stringify(result);
        for (const forbidden of [keyName, key.fingerprint, ...handles]) {
          expect(text).not.toContain(forbidden);
        }
      }
    });
  });

  it('throws an error that carries no part of the key, the key name, the fingerprint, or the custody handle from the fulfillment handler when storage fails at the commit', async () => {
    await withHarness(async (harness) => {
      const key = generatedP256Key();
      const { requestId, claimId } = await claimedRequest(harness);
      await failCommitOfConnectionRecords(harness);
      const thrown = await fulfillDefinition(harness)
        .handler(fulfillInput({ requestId, claimId, privateKeyPem: key.pem }), human, {
          principal: human,
          operationId: fulfillDefinition(harness).contract.operationId,
          inputDigest: '0'.repeat(64),
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(thrown).toBeInstanceOf(Error);
      const text = [String(thrown), inspect(thrown, { depth: null })].join('\n');
      expect(sharesPartOfKey(text, key.pem)).toBe(false);
      expect(text).not.toContain(keyName);
      expect(text).not.toContain(key.fingerprint);
      const handles = await listedHandles(harness);
      expect(
        handles.length,
        'relies on a commit fault leaving the handle in custody, so an empty list means that behavior changed, not that a handle leaked',
      ).toBeGreaterThan(0);
      for (const handle of handles) {
        expect(text).not.toContain(handle);
      }
      await expectNothingCommittedFor(harness, { requestId, claimId });
    });
  });
});
