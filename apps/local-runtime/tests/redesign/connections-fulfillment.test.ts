import {
  ownerGrant,
  recordFixtureOwnerWithMember,
} from '../../../../control/tests/support/owner-decision.js';
import { createHash, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { daemonLogs, type DaemonLogEntry } from './daemon-logs.js';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import type { AuditRecord } from '@stendar/control/audit';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import {
  type ProtectedSecretHandleCustody,
  ProtectedSecretMissing,
  ResourceUnavailable,
  Secret,
  type TransactionContext,
  UnsupportedKeyAlgorithm,
} from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  makeFulfillment,
  makeSecretEffects,
  readConnection,
  readEnrollmentClaim,
  readEnrollmentRequest,
  readObservationStatus,
  requestObservationRefresh,
  type ConnectionsPersistenceAccess,
  type EnrollmentClaims,
  type EnrollmentRequests,
  type FulfillInput,
  type FulfillResult,
  type SecretEffects,
} from '@stendar/connections/assembly';
import {
  CONNECTION_KEY_NAME_MAXIMUM_CHARACTERS,
  ConnectionIdSchema,
  EnrollmentClaimIdSchema,
  EnrollmentRequestIdSchema,
  type CONNECTION_RAILS,
  type ConnectionEnrollmentVerifier,
  type ConnectionSigner,
  type ConnectionsPrincipal,
  type ConnectionsTrustedNow,
  type EnrollmentVerification,
} from '@stendar/connections';
import { encryptedFileProtectedSecretCustody } from '../../src/adapters/configured-protected-secret-custody.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

type Rail = (typeof CONNECTION_RAILS)[number];
type Row = Readonly<Record<string, unknown>>;
type HumanPrincipal = Extract<ConnectionsPrincipal, { kind: 'human' }>;
type CustodyCall = keyof ProtectedSecretHandleCustody;
type VerifierScript = (input: {
  readonly sign: ConnectionSigner;
}) => Effect.Effect<EnrollmentVerification, ProtectedSecretMissing | ResourceUnavailable>;

interface VerifierCall {
  readonly rail: Rail;
  readonly keyName: string;
  readonly confirmedSettlementAsset: FulfillInput['confirmedSettlementAsset'];
}

interface CustodyFaults {
  readonly unavailable: Set<CustodyCall>;
  readonly halted: Map<CustodyCall, Effect.Effect<never>>;
  rejectImportAlgorithm: boolean;
  beforeCall?: ((call: CustodyCall) => Promise<void>) | undefined;
}

interface Owner {
  readonly requests: EnrollmentRequests;
  readonly fixtureLineageRequests: EnrollmentRequests;
  readonly claims: EnrollmentClaims;
  readonly secretEffects: SecretEffects;
  readonly retryRemovals: () => Promise<void>;
  readonly fulfill: (input: FulfillInput) => Promise<FulfillResult>;
  readonly fixtureLineageFulfill: (input: FulfillInput) => Promise<FulfillResult>;
  readonly fulfillExit: (input: FulfillInput) => Promise<Exit.Exit<FulfillResult, unknown>>;
  readonly resource: SqliteProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly custody: ProtectedSecretHandleCustody;
  readonly faults: CustodyFaults;
  readonly verifierCalls: VerifierCall[];
  readonly setVerifier: (script: VerifierScript) => void;
  readonly setClock: (now: ConnectionsTrustedNow) => void;
  readonly auditRecords: () => Promise<readonly AuditRecord[]>;
  readonly logs: DaemonLogEntry[];
}

const directories: string[] = [];
const passphrase = 'connections-fulfillment-passphrase';
const workspaceId = 'workspace-a';
const admissionEpoch = 5;
const connectorId = 'example-exchange';
const connectorRevision = 4;
const startRecordedAt = '2026-10-25T12:00:00.000Z';
const startMilliseconds = Date.parse(startRecordedAt);
const createContractDigest = 'a'.repeat(64);
const claimContractDigest = 'b'.repeat(64);
const declineContractDigest = 'c'.repeat(64);
const fulfillContractDigest = 'd'.repeat(64);
const purpose = 'provider-credential';
const keyName = 'organizations/org-7/apiKeys/key-7';
const portfolioUuid = '7c9e6679-7425-40de-944b-e07fc1f97ef0';
const booksAccountId = `coinbase:live:${portfolioUuid}`;
const signedPayload = new TextEncoder().encode('fulfillment signer probe');
const fulfillmentCommitted = 'connections.fulfillment.committed';
const fulfillmentFailed = 'connections.fulfillment.failed';

const agent: ConnectionsPrincipal = { kind: 'agent', principalId: 'agent-1', workspaceId };
const human: HumanPrincipal = {
  kind: 'human',
  humanId: 'human-1',
  sessionId: 'session-1',
  workspaceId,
};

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
    {
      rail: 'verification_fixture',
      hosts: [
        {
          host: 'example.verification.invalid',
          pathPrefix: '/v1',
          role: 'verification_fixture',
          credentials: 'allowed',
        },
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

const transferUnknown: Extract<EnrollmentVerification, { kind: 'verified' }> = {
  ...viewAndTrade,
  permissions: { canView: true, canTrade: true, canTransfer: null },
};

const trustedAt = (milliseconds: number): ConnectionsTrustedNow => ({
  kind: 'trusted',
  nowMilliseconds: milliseconds,
  recordedAt: new Date(milliseconds).toISOString(),
});

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const accessFor = (resource: SqliteProductDatabaseResource): ConnectionsPersistenceAccess => ({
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

const faultInjecting = (
  custody: ProtectedSecretHandleCustody,
  faults: CustodyFaults,
): ProtectedSecretHandleCustody => {
  const guarded = <A, E>(
    call: CustodyCall,
    operation: () => Effect.Effect<A, E>,
    fault: () => E | ResourceUnavailable | null = () => null,
  ): Effect.Effect<A, E | ResourceUnavailable> =>
    Effect.flatMap(
      Effect.promise(() => faults.beforeCall?.(call) ?? Promise.resolve()),
      (): Effect.Effect<A, E | ResourceUnavailable> => {
        const halt = faults.halted.get(call);
        if (halt !== undefined) return halt;
        if (faults.unavailable.has(call)) return Effect.fail(custodyOutage());
        const injected = fault();
        return injected === null ? operation() : Effect.fail(injected);
      },
    );
  return {
    importBearer: (input) => guarded('importBearer', () => custody.importBearer(input)),
    importSigningKey: (input) =>
      guarded(
        'importSigningKey',
        () => custody.importSigningKey(input),
        () =>
          faults.rejectImportAlgorithm
            ? new UnsupportedKeyAlgorithm({ detected: 'unrecognized' })
            : null,
      ),
    signWithHandle: (input) => guarded('signWithHandle', () => custody.signWithHandle(input)),
    deleteHandle: (input) => guarded('deleteHandle', () => custody.deleteHandle(input)),
    listHandles: (input) => guarded('listHandles', () => custody.listHandles(input)),
  };
};

const signingVerifier =
  (verification: EnrollmentVerification): VerifierScript =>
  ({ sign }) =>
    Effect.as(sign(signedPayload), verification);

const withOwner = async <A>(operation: (owner: Owner) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-fulfillment-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  const configured = encryptedFileProtectedSecretCustody({
    filePath: join(directory, 'secrets.enc.json'),
    passphrase: Secret.fromText(passphrase),
    installationScope: 'installation-connections-fulfillment',
  });
  if (configured.kind !== 'encrypted-file') throw new Error('expected encrypted-file custody');
  const faults: CustodyFaults = {
    unavailable: new Set(),
    halted: new Map(),
    rejectImportAlgorithm: false,
  };
  const custody = faultInjecting(configured.custody, faults);
  let now = trustedAt(startMilliseconds);
  let script = signingVerifier(viewAndTrade);
  const verifierCalls: VerifierCall[] = [];
  const logs: DaemonLogEntry[] = [];
  const recordingLogs = daemonLogs(logs).layer;
  const verifier: ConnectionEnrollmentVerifier = {
    connectorId,
    verify: (input) => {
      verifierCalls.push({
        rail: input.rail,
        keyName: input.keyName,
        confirmedSettlementAsset: input.confirmedSettlementAsset,
      });
      return script({ sign: input.sign });
    },
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        const access = accessFor(resource);
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const entry of [
              ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, entry.createStatement);
            }
            recordFixtureOwnerWithMember(resource, context, 'human-1');
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        const ports = {
          resource,
          access,
          trustedTime: () => Effect.sync(() => now),
          appendAudit: (
            context: TransactionContext,
            record: Parameters<typeof appendAuditRecord>[1]['record'],
          ) => {
            appendAuditRecord(context, { persistence, record });
          },
        };
        const secretEffects = makeSecretEffects({ ...ports, custody });
        const fulfillmentFor = (lineageRails: readonly Rail[]) =>
          makeFulfillment({
            ...ports,
            admissionEpoch,
            lineageRails,
            definitions: [definition],
            custody,
            secretEffects,
            verifiers: [verifier],
          });
        const fulfillment = fulfillmentFor(['live_rail']);
        const fixtureLineageFulfillment = fulfillmentFor(['verification_fixture']);
        return yield* Effect.promise(() =>
          operation({
            requests: makeEnrollmentRequests({
              ...ports,
              lineageRails: ['live_rail'],
              definitions: [definition],
            }),
            fixtureLineageRequests: makeEnrollmentRequests({
              ...ports,
              lineageRails: ['verification_fixture'],
              definitions: [definition],
            }),
            claims: makeEnrollmentClaims({ ...ports, admissionEpoch }),
            secretEffects,
            retryRemovals: () =>
              Effect.runPromise(secretEffects.retryRemovals().pipe(Effect.provide(recordingLogs))),
            fulfill: (input) =>
              Effect.runPromise(fulfillment.fulfill(input).pipe(Effect.provide(recordingLogs))),
            fixtureLineageFulfill: (input) =>
              Effect.runPromise(
                fixtureLineageFulfillment.fulfill(input).pipe(Effect.provide(recordingLogs)),
              ),
            fulfillExit: (input) =>
              Effect.runPromiseExit(fulfillment.fulfill(input).pipe(Effect.provide(recordingLogs))),
            resource,
            access,
            custody: configured.custody,
            faults,
            verifierCalls,
            setVerifier: (next) => {
              script = next;
            },
            setClock: (next) => {
              now = next;
            },
            auditRecords: () =>
              Effect.runPromise(persistence.readChain({ afterOrdinal: 0, limit: 100 })),
            logs,
          }),
        );
      }),
    ),
  );
};

const read = <A>(owner: Owner, operation: (context: TransactionContext) => A): Promise<A> =>
  Effect.runPromise(owner.resource.read((context) => Effect.sync(() => operation(context))));

const executeInOwnWrite = (owner: Owner, sql: string): Promise<void> =>
  Effect.runPromise(
    owner.resource.write((context) =>
      Effect.sync(() => owner.resource.writeTransaction(context).execute(sql)),
    ),
  );

const rows = (owner: Owner, table: string): Promise<readonly Row[]> =>
  read(owner, (context) => columnsOf(owner.access.queryRows(context, `SELECT * FROM ${table}`)));

const generatedP256Key = (): { readonly pem: string; readonly publicKey: KeyObject } => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { pem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), publicKey };
};

const fingerprintOf = (publicKey: KeyObject): string =>
  createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');

const generatedEd25519Pem = (): string =>
  generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

let sequence = 0;
const nextKey = (prefix: string): string => {
  sequence += 1;
  return `${prefix}-${String(sequence)}`;
};

const createRequest = async (
  owner: Owner,
  options: {
    readonly rail?: Rail;
    readonly validityMilliseconds?: number;
    readonly requests?: EnrollmentRequests;
    readonly replacing?: string;
  } = {},
): Promise<string> => {
  const requests = options.requests ?? owner.requests;
  const result = await Effect.runPromise(
    requests.create({
      principal: options.replacing === undefined ? agent : human,
      connectorId,
      rail: options.rail ?? 'live_rail',
      idempotencyKey: nextKey('create'),
      callerRequestId: 'caller-create',
      operationContractDigest: createContractDigest,
      ...(options.validityMilliseconds === undefined
        ? {}
        : { validityMilliseconds: options.validityMilliseconds }),
      ...(options.replacing === undefined
        ? { kind: 'new_connection' as const, targetConnectionId: null }
        : { kind: 'credential_replacement' as const, targetConnectionId: options.replacing }),
    }),
  );
  if (result.kind !== 'created') throw new Error(`expected a created request, got ${result.kind}`);
  return result.request.requestId;
};

const claimRequest = async (
  owner: Owner,
  requestId: string,
  principal: HumanPrincipal = human,
): Promise<string> => {
  const result = await Effect.runPromise(
    owner.claims.claim({
      grant: ownerGrant('human-1', 'fixture.grant'),
      principal,
      requestId,
      idempotencyKey: nextKey('claim'),
      callerRequestId: 'caller-claim',
      operationContractDigest: claimContractDigest,
    }),
  );
  if (result.kind !== 'claimed') throw new Error(`expected a claim, got ${result.kind}`);
  return result.claim.claimId;
};

const fulfillInput = (
  input: Partial<FulfillInput> & Pick<FulfillInput, 'requestId' | 'claimId' | 'privateKeyPem'>,
): FulfillInput => ({
  grant: ownerGrant('human-1', 'fixture.grant'),
  principal: human,
  keyName,
  idempotencyKey: 'fulfill-1',
  callerRequestId: 'caller-fulfill',
  operationContractDigest: fulfillContractDigest,
  confirmedSettlementAsset: null,
  acceptWithdrawalRisk: false,
  ...input,
});

const claimedRequest = async (owner: Owner, options: Parameters<typeof createRequest>[1] = {}) => {
  const requestId = await createRequest(owner, options);
  const claimId = await claimRequest(owner, requestId);
  return { requestId, claimId };
};

const requestOf = (owner: Owner, requestId: string) =>
  read(owner, (context) =>
    readEnrollmentRequest(context, {
      access: owner.access,
      requestId: EnrollmentRequestIdSchema.parse(requestId),
    }),
  );

const claimOf = (owner: Owner, claimId: string) =>
  read(owner, (context) =>
    readEnrollmentClaim(context, {
      access: owner.access,
      claimId: EnrollmentClaimIdSchema.parse(claimId),
    }),
  );

const connectionOf = (owner: Owner, connectionId: string) =>
  read(owner, (context) =>
    readConnection(context, {
      access: owner.access,
      connectionId: ConnectionIdSchema.parse(connectionId),
    }),
  );

const observationOf = (owner: Owner, connectionId: string) =>
  read(owner, (context) =>
    readObservationStatus(context, {
      access: owner.access,
      connectionId: ConnectionIdSchema.parse(connectionId),
    }),
  );

const listedHandles = (owner: Owner) => Effect.runPromise(owner.custody.listHandles({ purpose }));

const auditOfType = async (owner: Owner, eventType: string) =>
  (await owner.auditRecords()).filter((record) => record.eventType === eventType);

const evidenceField = (record: AuditRecord, field: string): unknown => {
  const evidence = record.evidence;
  if (typeof evidence !== 'object' || evidence === null) return undefined;
  return new Map(Object.entries(evidence)).get(field);
};

const fulfillmentFailuresFor = async (owner: Owner, claimId: string) =>
  (await auditOfType(owner, fulfillmentFailed)).filter(
    (record) => evidenceField(record, 'claimId') === claimId,
  );

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) throw new Error('expected a failure');
  return exit.cause;
};

const stackOf = (error: unknown): string => (error instanceof Error ? (error.stack ?? '') : '');

const fulfilledConnection = (result: FulfillResult) => {
  if (result.kind !== 'fulfilled' && result.kind !== 'replayed') {
    throw new Error(`expected a connection, got ${JSON.stringify(result)}`);
  }
  return result.connection;
};

const effectsOfRequest = async (owner: Owner, requestId: string) =>
  (await rows(owner, 'stendar_connections_secret_effects')).filter(
    (row) => row.request_id === requestId,
  );

const expectNoSecretMaterialInLogs = (
  owner: Owner,
  secrets: { readonly handle: unknown; readonly privateKeyPem: string },
) => {
  const serialized = JSON.stringify(owner.logs);
  expect(serialized).not.toContain(String(secrets.handle));
  expect(serialized).not.toContain(keyName);
  expect(serialized).not.toContain(secrets.privateKeyPem);
  expect(serialized).not.toContain('injected');
};

const bindingFor = async (owner: Owner, idempotencyKey: string) =>
  (await rows(owner, 'stendar_connections_idempotency_bindings')).filter(
    (row) => row.idempotency_key === idempotencyKey,
  );

const expectRecordedFailure = async (
  owner: Owner,
  input: {
    readonly result: FulfillResult;
    readonly requestId: string;
    readonly claimId: string;
    readonly reason: string;
    readonly idempotencyKey?: string;
  },
) => {
  expect(input.result).toEqual({
    kind: 'failed',
    reason: input.reason,
    request: matching.objectContaining({
      requestId: input.requestId,
      state: 'pending',
      lastFailureReason: input.reason,
      activeClaimId: null,
    }),
  });
  expect(await requestOf(owner, input.requestId)).toMatchObject({
    state: 'pending',
    lastFailureReason: input.reason,
    activeClaimId: null,
  });
  expect(await claimOf(owner, input.claimId)).toMatchObject({ state: 'released' });
  const failed = await fulfillmentFailuresFor(owner, input.claimId);
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({
    scope: workspaceId,
    actorId: human.humanId,
    evidence: { requestId: input.requestId, claimId: input.claimId, reason: input.reason },
  });
  expect(await bindingFor(owner, input.idempotencyKey ?? 'fulfill-1')).toEqual([
    matching.objectContaining({ target_kind: 'enrollment_request', target_id: input.requestId }),
  ]);
};

describe('connections fulfillment of new connections', () => {
  it('turns a valid claim and a P-256 key into an active connection with the verified binding, permissions, and shared_key_risk, fulfilling the request, consuming the claim, applying the import, requesting a first observation, and appending one fulfillment audit record, with a handle that signs', async () => {
    await withOwner(async (owner) => {
      const key = generatedP256Key();
      const { requestId, claimId } = await claimedRequest(owner);
      let signature: Uint8Array | null = null;
      owner.setVerifier(({ sign }) =>
        Effect.map(sign(signedPayload), (signed) => {
          signature = signed;
          return viewAndTrade;
        }),
      );
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: key.pem }),
      );
      expect(result.kind).toBe('fulfilled');
      const connection = fulfilledConnection(result);
      const fingerprint = fingerprintOf(key.publicKey);
      expect(connection).toEqual({
        connectionId: matching.stringMatching(/^con_[0-9a-f]{32}$/u),
        workspaceId,
        connectorId,
        connectorRevision,
        rail: 'live_rail',
        label: null,
        accountBinding: {
          providerAccountRef: portfolioUuid,
          accountKind: 'DEFAULT',
          booksAccountId,
        },
        settlementAsset: 'USDC',
        credential: {
          handle: matching.stringMatching(/^pcr_[0-9a-f]{32}$/u),
          keyName,
          fingerprint,
          algorithm: 'ecdsa-p256',
        },
        permissions: {
          canView: true,
          canTrade: true,
          canTransfer: false,
          observedAt: startRecordedAt,
        },
        warnings: ['shared_key_risk'],
        transferOverride: false,
        state: 'active',
        blockedReason: null,
        createdAt: startRecordedAt,
        updatedAt: startRecordedAt,
        version: 1,
      });
      expect(await connectionOf(owner, connection.connectionId)).toEqual(connection);
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'fulfilled',
        fulfilledConnectionId: connection.connectionId,
        activeClaimId: null,
        version: 2,
      });
      expect(await claimOf(owner, claimId)).toMatchObject({ state: 'consumed' });
      expect(await rows(owner, 'stendar_connections_secret_effects')).toEqual([
        matching.objectContaining({
          kind: 'import',
          state: 'applied',
          credential_handle: connection.credential.handle,
        }),
      ]);
      expect(await observationOf(owner, connection.connectionId)).toEqual({
        connectionId: connection.connectionId,
        health: 'unobserved',
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastFailureReason: null,
        consecutiveFailures: 0,
        nextRunAtMilliseconds: null,
        refreshRequestedAtMilliseconds: startMilliseconds,
        updatedAt: startRecordedAt,
      });
      const committed = await auditOfType(owner, fulfillmentCommitted);
      expect(committed).toHaveLength(1);
      expect(committed[0]).toMatchObject({
        scope: workspaceId,
        actorId: human.humanId,
        evidence: {
          requestId,
          claimId,
          connectionId: connection.connectionId,
          connectorId,
          connectorRevision,
          rail: 'live_rail',
          settlementAsset: 'USDC',
          warnings: ['shared_key_risk'],
          permissions: connection.permissions,
          transferOverride: false,
        },
      });
      expect(await listedHandles(owner)).toEqual([connection.credential.handle]);
      expect(signature).not.toBeNull();
      expect(
        verify(
          'sha256',
          signedPayload,
          { key: key.publicKey, dsaEncoding: 'ieee-p1363' },
          signature ?? new Uint8Array(),
        ),
      ).toBe(true);
      expect(owner.verifierCalls).toEqual([
        { rail: 'live_rail', keyName, confirmedSettlementAsset: null },
      ]);
    });
  });
  it('refuses a key that the verifier reports can transfer funds with credential_can_transfer when the human did not accept the withdrawal risk, leaving the request pending, releasing the claim, removing the import, deleting the handle from custody, and creating no connection', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.setVerifier(signingVerifier(transferCapable));
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectRecordedFailure(owner, {
        result,
        requestId,
        claimId,
        reason: 'credential_can_transfer',
      });
      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'removed' }),
      ]);
      expect(await listedHandles(owner)).toEqual([]);
      expect(await rows(owner, 'stendar_connections_records')).toEqual([]);
      expect(await auditOfType(owner, fulfillmentCommitted)).toEqual([]);
    });
  });

  it('connects a key that can transfer funds when the human accepts the withdrawal risk, recording the transfer override and key_can_transfer before shared_key_risk on the connection and in the fulfillment audit evidence', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.setVerifier(signingVerifier(transferCapable));
      const connection = fulfilledConnection(
        await owner.fulfill(
          fulfillInput({
            requestId,
            claimId,
            privateKeyPem: generatedP256Key().pem,
            acceptWithdrawalRisk: true,
          }),
        ),
      );
      expect(connection).toMatchObject({
        permissions: { canView: true, canTrade: true, canTransfer: true },
        warnings: ['key_can_transfer', 'shared_key_risk'],
        transferOverride: true,
      });
      expect(await connectionOf(owner, connection.connectionId)).toEqual(connection);
      const committed = await auditOfType(owner, fulfillmentCommitted);
      expect(committed).toHaveLength(1);
      expect(committed[0]?.evidence).toMatchObject({
        warnings: ['key_can_transfer', 'shared_key_risk'],
        permissions: connection.permissions,
        transferOverride: true,
      });
    });
  });

  it('connects a key whose transfer permission the provider did not report without the override, with key_transfer_unknown before shared_key_risk, the permission stored as unknown, and no transfer override', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.setVerifier(signingVerifier(transferUnknown));
      const connection = fulfilledConnection(
        await owner.fulfill(
          fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
        ),
      );
      expect(connection).toMatchObject({
        permissions: { canView: true, canTrade: true, canTransfer: null },
        warnings: ['key_transfer_unknown', 'shared_key_risk'],
        transferOverride: false,
      });
      expect(await connectionOf(owner, connection.connectionId)).toEqual(connection);
    });
  });

  it.each([
    { name: 'cannot transfer funds', verification: viewAndTrade, warnings: ['shared_key_risk'] },
    {
      name: 'has an unknown transfer permission',
      verification: transferUnknown,
      warnings: ['key_transfer_unknown', 'shared_key_risk'],
    },
  ])(
    'records no transfer override when the human accepts the withdrawal risk for a key that $name',
    async ({ verification, warnings }) => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        owner.setVerifier(signingVerifier(verification));
        const connection = fulfilledConnection(
          await owner.fulfill(
            fulfillInput({
              requestId,
              claimId,
              privateKeyPem: generatedP256Key().pem,
              acceptWithdrawalRisk: true,
            }),
          ),
        );
        expect(connection.warnings).toEqual(warnings);
        expect(connection.transferOverride).toBe(false);
      });
    },
  );

  it('rejects a retry that adds the withdrawal-risk acceptance under the idempotency key of a refusal as idempotency_conflict, and connects the key on a new idempotency key and claim', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.setVerifier(signingVerifier(transferCapable));
      const privateKeyPem = generatedP256Key().pem;
      const refused = await owner.fulfill(fulfillInput({ requestId, claimId, privateKeyPem }));
      expect(refused).toMatchObject({ kind: 'failed', reason: 'credential_can_transfer' });
      expect(
        await owner.fulfill(
          fulfillInput({ requestId, claimId, privateKeyPem, acceptWithdrawalRisk: true }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      const retryClaim = await claimRequest(owner, requestId);
      const connection = fulfilledConnection(
        await owner.fulfill(
          fulfillInput({
            requestId,
            claimId: retryClaim,
            privateKeyPem,
            acceptWithdrawalRisk: true,
            idempotencyKey: 'fulfill-2',
          }),
        ),
      );
      expect(connection.transferOverride).toBe(true);
      expect(owner.verifierCalls).toHaveLength(2);
    });
  });

  it('accepts a key whose newlines arrive as literal backslash-n sequences with surrounding whitespace, as the legacy adapter did', async () => {
    await withOwner(async (owner) => {
      const key = generatedP256Key();
      const { requestId, claimId } = await claimedRequest(owner);
      const escaped = `  ${key.pem.trim().replaceAll('\n', '\\n')}\n  `;
      expect(escaped).not.toContain('\n-----END');
      const connection = fulfilledConnection(
        await owner.fulfill(fulfillInput({ requestId, claimId, privateKeyPem: escaped })),
      );
      expect(connection.credential.fingerprint).toBe(fingerprintOf(key.publicKey));
    });
  });
  const rejectionScenarios: ReadonlyArray<{
    readonly name: string;
    readonly reason: string;
    readonly arrange: (owner: Owner) => Promise<FulfillInput>;
  }> = [
    {
      name: 'an expired claim',
      reason: 'claim_expired',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        owner.setClock(trustedAt(startMilliseconds + 600_000));
        return fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem });
      },
    },
    {
      name: "another session's claim",
      reason: 'claim_not_owned',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        return fulfillInput({
          requestId,
          claimId,
          privateKeyPem: generatedP256Key().pem,
          principal: { ...human, sessionId: 'session-2' },
        });
      },
    },
    {
      name: 'a credential replacement request',
      reason: 'wrong_request_kind',
      arrange: async (owner) => {
        const first = await claimedRequest(owner);
        const connection = fulfilledConnection(
          await owner.fulfill(
            fulfillInput({
              ...first,
              privateKeyPem: generatedP256Key().pem,
              idempotencyKey: 'first',
            }),
          ),
        );
        const replacement = await claimedRequest(owner, { replacing: connection.connectionId });
        return fulfillInput({ ...replacement, privateKeyPem: generatedP256Key().pem });
      },
    },
    {
      name: 'a verification_fixture request in an ordinary lineage',
      reason: 'rail_not_allowed_in_lineage',
      arrange: async (owner) => {
        const fixture = await claimedRequest(owner, {
          rail: 'verification_fixture',
          requests: owner.fixtureLineageRequests,
        });
        return fulfillInput({ ...fixture, privateKeyPem: generatedP256Key().pem });
      },
    },
    {
      name: 'an agent principal',
      reason: 'unknown',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        return fulfillInput({
          requestId,
          claimId,
          privateKeyPem: generatedP256Key().pem,
          principal: agent,
        });
      },
    },
    {
      name: 'an agent principal that accepts the withdrawal risk',
      reason: 'unknown',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        owner.setVerifier(signingVerifier(transferCapable));
        return fulfillInput({
          requestId,
          claimId,
          privateKeyPem: generatedP256Key().pem,
          principal: agent,
          acceptWithdrawalRisk: true,
        });
      },
    },
    {
      name: 'a request in another workspace',
      reason: 'unknown',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        return fulfillInput({
          requestId,
          claimId,
          privateKeyPem: generatedP256Key().pem,
          principal: { ...human, workspaceId: 'workspace-b' },
        });
      },
    },
    {
      name: 'a declined request',
      reason: 'not_pending',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        await Effect.runPromise(
          owner.requests.decline({
            principal: human,
            requestId,
            idempotencyKey: 'decline-1',
            callerRequestId: 'caller-decline',
            operationContractDigest: declineContractDigest,
          }),
        );
        return fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem });
      },
    },
    {
      name: 'an empty key name',
      reason: 'unknown',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        return fulfillInput({
          requestId,
          claimId,
          privateKeyPem: generatedP256Key().pem,
          keyName: '',
        });
      },
    },
    {
      name: 'a key name longer than the credential reference allows',
      reason: 'unknown',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        return fulfillInput({
          requestId,
          claimId,
          privateKeyPem: generatedP256Key().pem,
          keyName: 'k'.repeat(CONNECTION_KEY_NAME_MAXIMUM_CHARACTERS + 1),
        });
      },
    },
    {
      name: 'an uncertain clock',
      reason: 'clock_uncertain',
      arrange: async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        owner.setClock({ kind: 'clock_uncertain', recordedAt: startRecordedAt });
        return fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem });
      },
    },
  ];

  it.each(rejectionScenarios)(
    'rejects $name with $reason before recording a secret effect, importing a key, or calling the verifier',
    async ({ reason, arrange }) => {
      await withOwner(async (owner) => {
        const input = await arrange(owner);
        const effectsBefore = await rows(owner, 'stendar_connections_secret_effects');
        const handlesBefore = await listedHandles(owner);
        const callsBefore = owner.verifierCalls.length;
        const bindingsBefore = await rows(owner, 'stendar_connections_idempotency_bindings');
        expect(await owner.fulfill(input)).toEqual({ kind: 'rejected', reason });
        expect(await rows(owner, 'stendar_connections_secret_effects')).toEqual(effectsBefore);
        expect(await listedHandles(owner)).toEqual(handlesBefore);
        expect(owner.verifierCalls).toHaveLength(callsBefore);
        expect(await rows(owner, 'stendar_connections_idempotency_bindings')).toEqual(
          bindingsBefore,
        );
      });
    },
  );

  it.each([
    { name: 'a valid key name', fulfilledKeyName: keyName },
    { name: 'an empty key name', fulfilledKeyName: '' },
  ])(
    'expires an overdue request through connections.request-expire before checking the key name, rejecting the fulfillment with $name as not_pending',
    async ({ fulfilledKeyName }) => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner, {
          validityMilliseconds: 60_000,
        });
        owner.setClock(trustedAt(startMilliseconds + 60_000));
        expect(
          await owner.fulfill(
            fulfillInput({
              requestId,
              claimId,
              privateKeyPem: generatedP256Key().pem,
              keyName: fulfilledKeyName,
            }),
          ),
        ).toEqual({ kind: 'rejected', reason: 'not_pending' });
        expect(await requestOf(owner, requestId)).toMatchObject({
          state: 'expired',
          activeClaimId: null,
        });
        expect(await claimOf(owner, claimId)).toMatchObject({ state: 'expired' });
        expect(await auditOfType(owner, 'connections.enrollment-request.expired')).toHaveLength(1);
        expect(await rows(owner, 'stendar_connections_secret_effects')).toEqual([]);
        expect(owner.verifierCalls).toEqual([]);
      });
    },
  );
  it.each([
    { name: 'an Ed25519 key', privateKeyPem: () => generatedEd25519Pem() },
    {
      name: 'text that does not parse as a key',
      privateKeyPem: () => 'not a private key',
    },
  ])(
    'fails $name with unsupported_key_algorithm without recording a secret effect or calling custody, leaving the request pending and the claim released',
    async ({ privateKeyPem }) => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        const custodyCalls: CustodyCall[] = [];
        owner.faults.beforeCall = (call) => {
          custodyCalls.push(call);
          return Promise.resolve();
        };
        const result = await owner.fulfill(
          fulfillInput({ requestId, claimId, privateKeyPem: privateKeyPem() }),
        );
        await expectRecordedFailure(owner, {
          result,
          requestId,
          claimId,
          reason: 'unsupported_key_algorithm',
        });
        expect(await rows(owner, 'stendar_connections_secret_effects')).toEqual([]);
        expect(custodyCalls).toEqual([]);
        expect(await listedHandles(owner)).toEqual([]);
        expect(owner.verifierCalls).toEqual([]);
      });
    },
  );

  it.each([
    'credential_rejected',
    'credential_cannot_view',
    'provider_unreachable',
    'settlement_asset_unknown',
  ] as const)(
    'fails a %s verification by leaving the request pending with that reason, releasing the claim, removing the import, and deleting the handle from custody',
    async (reason) => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        owner.setVerifier(signingVerifier({ kind: 'failed', reason }));
        const result = await owner.fulfill(
          fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
        );
        await expectRecordedFailure(owner, { result, requestId, claimId, reason });
        expect(await effectsOfRequest(owner, requestId)).toEqual([
          matching.objectContaining({ kind: 'import', state: 'removed' }),
        ]);
        expect(await listedHandles(owner)).toEqual([]);
        expect(await rows(owner, 'stendar_connections_records')).toEqual([]);
      });
    },
  );

  it('fails a second connection to an already-connected portfolio on the same rail with account_already_connected and removes only the second handle', async () => {
    await withOwner(async (owner) => {
      const first = await claimedRequest(owner);
      const connection = fulfilledConnection(
        await owner.fulfill(
          fulfillInput({
            ...first,
            privateKeyPem: generatedP256Key().pem,
            idempotencyKey: 'first',
          }),
        ),
      );
      const { requestId, claimId } = await claimedRequest(owner);
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectRecordedFailure(owner, {
        result,
        requestId,
        claimId,
        reason: 'account_already_connected',
      });
      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'removed' }),
      ]);
      expect(await listedHandles(owner)).toEqual([connection.credential.handle]);
      expect(await rows(owner, 'stendar_connections_records')).toHaveLength(1);
      expect(await connectionOf(owner, connection.connectionId)).toEqual(connection);
    });
  });

  it.each([
    {
      name: 'a disconnected connection on the same rail',
      arrange: async (owner: Owner) => {
        const first = await claimedRequest(owner);
        const connection = fulfilledConnection(
          await owner.fulfill(
            fulfillInput({
              ...first,
              privateKeyPem: generatedP256Key().pem,
              idempotencyKey: 'first',
            }),
          ),
        );
        await executeInOwnWrite(
          owner,
          `UPDATE stendar_connections_records SET state = 'disconnected' WHERE connection_id = '${connection.connectionId}'`,
        );
        return connection.connectionId;
      },
    },
    {
      name: 'an active connection on another rail',
      arrange: async (owner: Owner) => {
        const fixture = await claimedRequest(owner, {
          rail: 'verification_fixture',
          requests: owner.fixtureLineageRequests,
        });
        return fulfilledConnection(
          await owner.fixtureLineageFulfill(
            fulfillInput({
              ...fixture,
              privateKeyPem: generatedP256Key().pem,
              idempotencyKey: 'first',
            }),
          ),
        ).connectionId;
      },
    },
  ])(
    'fulfills a live-rail connection to a portfolio that only $name already binds, without account_already_connected',
    async ({ arrange }) => {
      await withOwner(async (owner) => {
        const earlierConnectionId = await arrange(owner);
        const earlier = await connectionOf(owner, earlierConnectionId);
        const { requestId, claimId } = await claimedRequest(owner);
        const result = await owner.fulfill(
          fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
        );
        expect(result).toMatchObject({
          kind: 'fulfilled',
          connection: {
            rail: 'live_rail',
            state: 'active',
            accountBinding: { providerAccountRef: portfolioUuid },
          },
        });
        const connection = fulfilledConnection(result);
        expect(connection.connectionId).not.toBe(earlierConnectionId);
        expect(await requestOf(owner, requestId)).toMatchObject({
          state: 'fulfilled',
          fulfilledConnectionId: connection.connectionId,
          lastFailureReason: null,
        });
        expect(await rows(owner, 'stendar_connections_records')).toHaveLength(2);
        expect(await connectionOf(owner, earlierConnectionId)).toEqual(earlier);
      });
    },
  );

  it('replays a fulfilled idempotency key with the same connection without calling the verifier or importing again', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      const input = fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem });
      const connection = fulfilledConnection(await owner.fulfill(input));
      expect(await owner.fulfill(input)).toEqual({
        kind: 'replayed',
        connection,
        riskNotice: true,
      });
      expect(owner.verifierCalls).toHaveLength(1);
      expect(await rows(owner, 'stendar_connections_secret_effects')).toHaveLength(1);
      expect(await listedHandles(owner)).toEqual([connection.credential.handle]);
    });
  });

  describe('one-time risk notice', () => {
    const fulfillLive = async (owner: Owner, idempotencyKey: string) => {
      const request = await claimedRequest(owner);
      return owner.fulfill(
        fulfillInput({ ...request, privateKeyPem: generatedP256Key().pem, idempotencyKey }),
      );
    };
    const committedRiskNotices = async (owner: Owner) =>
      (await auditOfType(owner, fulfillmentCommitted)).map((record) =>
        evidenceField(record, 'riskNotice'),
      );

    it('marks the first live connection of an installation for the risk notice and records it in the audit log', async () => {
      await withOwner(async (owner) => {
        expect(await fulfillLive(owner, 'first')).toMatchObject({
          kind: 'fulfilled',
          riskNotice: true,
        });
        expect(await committedRiskNotices(owner)).toEqual([true]);
      });
    });

    it('does not mark a later live connection, even after the first one is disconnected', async () => {
      await withOwner(async (owner) => {
        const first = fulfilledConnection(await fulfillLive(owner, 'first'));
        await executeInOwnWrite(
          owner,
          `UPDATE stendar_connections_records SET state = 'disconnected' WHERE connection_id = '${first.connectionId}'`,
        );
        expect(await fulfillLive(owner, 'second')).toMatchObject({
          kind: 'fulfilled',
          riskNotice: false,
        });
        expect(await committedRiskNotices(owner)).toEqual([true, false]);
      });
    });

    it('never marks a verification fixture connection, and still marks the first live connection after one', async () => {
      await withOwner(async (owner) => {
        const fixture = await claimedRequest(owner, {
          rail: 'verification_fixture',
          requests: owner.fixtureLineageRequests,
        });
        expect(
          await owner.fixtureLineageFulfill(
            fulfillInput({ ...fixture, privateKeyPem: generatedP256Key().pem }),
          ),
        ).toMatchObject({ kind: 'fulfilled', riskNotice: false });
        expect(await fulfillLive(owner, 'live')).toMatchObject({
          kind: 'fulfilled',
          riskNotice: true,
        });
      });
    });

    it('keeps the mark when the fulfillment of the first live connection replays', async () => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        const input = fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem });
        const first = fulfilledConnection(await owner.fulfill(input));
        await executeInOwnWrite(
          owner,
          `UPDATE stendar_connections_records SET state = 'disconnected' WHERE connection_id = '${first.connectionId}'`,
        );
        expect(await fulfillLive(owner, 'second')).toMatchObject({ riskNotice: false });
        expect(await owner.fulfill(input)).toMatchObject({ kind: 'replayed', riskNotice: true });
        expect(await committedRiskNotices(owner)).toEqual([true, false]);
      });
    });
  });

  it('replays a failed idempotency key with the same failure and request without calling the verifier or importing again', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.setVerifier(signingVerifier({ kind: 'failed', reason: 'credential_rejected' }));
      const input = fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem });
      const failed = await owner.fulfill(input);
      expect(failed.kind).toBe('failed');
      expect(await owner.fulfill(input)).toEqual(failed);
      expect(owner.verifierCalls).toHaveLength(1);
      expect(await rows(owner, 'stendar_connections_secret_effects')).toHaveLength(1);
    });
  });

  it('rejects a reused idempotency key with a different key name as idempotency_conflict and changes nothing', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      const privateKeyPem = generatedP256Key().pem;
      const connection = fulfilledConnection(
        await owner.fulfill(fulfillInput({ requestId, claimId, privateKeyPem })),
      );
      expect(
        await owner.fulfill(
          fulfillInput({
            requestId,
            claimId,
            privateKeyPem,
            keyName: 'organizations/org-7/apiKeys/key-8',
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      expect(await connectionOf(owner, connection.connectionId)).toEqual(connection);
      expect(owner.verifierCalls).toHaveLength(1);
    });
  });
  const expectCustodyOutage = async (
    owner: Owner,
    input: {
      readonly result: FulfillResult;
      readonly requestId: string;
      readonly claimId: string;
      readonly earlierReason: string | null;
      readonly importState: 'removed' | 'abandoned';
    },
  ) => {
    expect(input.result).toEqual({ kind: 'rejected', reason: 'custody_unavailable' });
    expect(await requestOf(owner, input.requestId)).toMatchObject({
      state: 'pending',
      lastFailureReason: input.earlierReason,
      activeClaimId: null,
    });
    expect(await claimOf(owner, input.claimId)).toMatchObject({ state: 'released' });
    expect(await bindingFor(owner, 'fulfill-1')).toEqual([]);
    const effects = await effectsOfRequest(owner, input.requestId);
    expect(effects.at(-1)).toMatchObject({ kind: 'import', state: input.importState });
    const failed = await fulfillmentFailuresFor(owner, input.claimId);
    expect(failed).toEqual([
      matching.objectContaining({
        scope: workspaceId,
        evidence: matching.objectContaining({
          requestId: input.requestId,
          claimId: input.claimId,
          reason: 'custody_unavailable',
        }),
      }),
    ]);
  };

  it('rejects a custody outage at import as custody_unavailable, keeping the earlier failure reason, releasing the claim, and storing no binding, so the same idempotency key with a new claim fulfills once custody recovers', async () => {
    await withOwner(async (owner) => {
      const requestId = await createRequest(owner);
      const firstClaim = await claimRequest(owner, requestId);
      owner.setVerifier(signingVerifier({ kind: 'failed', reason: 'credential_rejected' }));
      await owner.fulfill(
        fulfillInput({
          requestId,
          claimId: firstClaim,
          privateKeyPem: generatedP256Key().pem,
          idempotencyKey: 'fulfill-0',
        }),
      );
      const claimId = await claimRequest(owner, requestId);
      owner.faults.unavailable.add('importSigningKey');
      const privateKeyPem = generatedP256Key().pem;
      const result = await owner.fulfill(fulfillInput({ requestId, claimId, privateKeyPem }));
      await expectCustodyOutage(owner, {
        result,
        requestId,
        claimId,
        earlierReason: 'credential_rejected',
        importState: 'removed',
      });
      expect(await listedHandles(owner)).toEqual([]);
      expect(owner.verifierCalls).toHaveLength(1);
      owner.faults.unavailable.delete('importSigningKey');
      owner.setVerifier(signingVerifier(viewAndTrade));
      const retryClaim = await claimRequest(owner, requestId);
      const connection = fulfilledConnection(
        await owner.fulfill(fulfillInput({ requestId, claimId: retryClaim, privateKeyPem })),
      );
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'fulfilled',
        fulfilledConnectionId: connection.connectionId,
      });
    });
  });

  it.each([
    {
      name: 'custody is unavailable while the verifier signs',
      arrange: (owner: Owner) => {
        owner.faults.unavailable.add('signWithHandle');
      },
    },
    {
      name: 'the verifier reports the handle missing from custody',
      arrange: (owner: Owner) => {
        owner.setVerifier(() =>
          Effect.fail(new ProtectedSecretMissing({ purpose: 'provider-credential' })),
        );
      },
    },
  ])(
    'rejects verification as custody_unavailable when $name, leaving the request reason unchanged, releasing the claim, storing no binding, and removing the handle',
    async ({ arrange }) => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        arrange(owner);
        const result = await owner.fulfill(
          fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
        );
        await expectCustodyOutage(owner, {
          result,
          requestId,
          claimId,
          earlierReason: null,
          importState: 'removed',
        });
        expect(await listedHandles(owner)).toEqual([]);
      });
    },
  );

  it('still rejects a custody outage as custody_unavailable when the handle removal also fails, logs the failure at error level with only the request, import, and error identifiers, and leaves the abandoned import for startup recovery to remove', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.faults.unavailable.add('signWithHandle');
      owner.faults.unavailable.add('deleteHandle');
      const privateKeyPem = generatedP256Key().pem;
      const result = await owner.fulfill(fulfillInput({ requestId, claimId, privateKeyPem }));
      await expectCustodyOutage(owner, {
        result,
        requestId,
        claimId,
        earlierReason: null,
        importState: 'abandoned',
      });
      expect(await listedHandles(owner)).toHaveLength(1);
      const [abandoned] = await effectsOfRequest(owner, requestId);
      expect(owner.logs).toEqual([
        {
          level: 'error',
          message: 'connections fulfill handle removal failed',
          context: {
            requestId,
            secretEffectId: abandoned?.secret_effect_id,
            error: 'ResourceUnavailable',
          },
        },
      ]);
      expectNoSecretMaterialInLogs(owner, {
        handle: abandoned?.credential_handle,
        privateKeyPem,
      });
      owner.faults.unavailable.clear();
      await Effect.runPromise(owner.secretEffects.recoverAtStartup());
      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ state: 'removed' }),
      ]);
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('still rejects a custody outage as custody_unavailable when a storage fault stops the removal commit after custody deleted the handle, logs the failure at warning level with only the request, import, and error identifiers, and startup recovery marks the import removed', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.faults.unavailable.add('signWithHandle');
      await executeInOwnWrite(
        owner,
        "CREATE TRIGGER fail_secret_effect_removed BEFORE UPDATE ON stendar_connections_secret_effects WHEN NEW.state = 'removed' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      const privateKeyPem = generatedP256Key().pem;
      const result = await owner.fulfill(fulfillInput({ requestId, claimId, privateKeyPem }));
      await expectCustodyOutage(owner, {
        result,
        requestId,
        claimId,
        earlierReason: null,
        importState: 'abandoned',
      });
      expect(await listedHandles(owner)).toEqual([]);
      const [abandoned] = await effectsOfRequest(owner, requestId);
      expect(owner.logs).toEqual([
        {
          level: 'warn',
          message: 'connections fulfill handle removal failed',
          context: {
            requestId,
            secretEffectId: abandoned?.secret_effect_id,
            error: 'StorageTransactionError',
          },
        },
      ]);
      expectNoSecretMaterialInLogs(owner, {
        handle: abandoned?.credential_handle,
        privateKeyPem,
      });
      await executeInOwnWrite(owner, 'DROP TRIGGER fail_secret_effect_removed');
      owner.faults.unavailable.clear();
      expect(await Effect.runPromise(owner.secretEffects.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        unrecovered: [],
      });
      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ state: 'removed' }),
      ]);
    });
  });

  it('removes, through the runtime sweep and without a restart, the handle of an abandoned import whose removal failed, marking the import removed with one workspace-scoped removal record', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.faults.unavailable.add('signWithHandle');
      owner.faults.unavailable.add('deleteHandle');
      await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      owner.faults.unavailable.clear();
      const [abandoned] = await effectsOfRequest(owner, requestId);
      expect(abandoned).toMatchObject({ kind: 'import', state: 'abandoned' });
      const auditBefore = (await owner.auditRecords()).length;
      owner.logs.splice(0);

      await owner.retryRemovals();

      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'removed' }),
      ]);
      expect(await listedHandles(owner)).toEqual([]);
      expect((await owner.auditRecords()).slice(auditBefore)).toEqual([
        matching.objectContaining({
          scope: workspaceId,
          eventType: 'connections.secret-effect.removed',
          actorId: null,
          evidence: matching.objectContaining({
            secretEffectId: abandoned?.secret_effect_id,
            kind: 'import',
            state: 'removed',
          }),
        }),
      ]);
      expect(owner.logs).toEqual([]);
    });
  });

  it('still removes the other abandoned imports when a storage fault stops the sweep commit of one, logging that one at warning level with only the request, import, and error identifiers', async () => {
    await withOwner(async (owner) => {
      owner.faults.unavailable.add('signWithHandle');
      owner.faults.unavailable.add('deleteHandle');
      const first = await claimedRequest(owner);
      await owner.fulfill(fulfillInput({ ...first, privateKeyPem: generatedP256Key().pem }));
      const second = await claimedRequest(owner);
      await owner.fulfill(
        fulfillInput({
          ...second,
          idempotencyKey: 'fulfill-2',
          privateKeyPem: generatedP256Key().pem,
        }),
      );
      owner.faults.unavailable.clear();
      const [stuck] = await effectsOfRequest(owner, first.requestId);
      const [freed] = await effectsOfRequest(owner, second.requestId);
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_first_removal BEFORE UPDATE ON stendar_connections_secret_effects WHEN NEW.secret_effect_id = '${String(stuck?.secret_effect_id)}' AND NEW.state = 'removed' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      owner.logs.splice(0);

      await owner.retryRemovals();

      expect(await effectsOfRequest(owner, first.requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'abandoned' }),
      ]);
      expect(await effectsOfRequest(owner, second.requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'removed' }),
      ]);
      expect(await listedHandles(owner)).toEqual([]);
      expect(owner.logs).toEqual([
        {
          level: 'warn',
          message: 'connections secret effect sweep removal failed',
          context: {
            requestId: first.requestId,
            secretEffectId: stuck?.secret_effect_id,
            error: 'StorageTransactionError',
          },
        },
      ]);
      expect(JSON.stringify(owner.logs)).not.toContain(String(stuck?.credential_handle));
      expect(JSON.stringify(owner.logs)).not.toContain(String(freed?.credential_handle));
    });
  });

  it('leaves an import in flight alone while its key waits on verification, so the fulfillment still commits the connection with a key that signs', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markGateReached = (): void => undefined;
      const gateReached = new Promise<void>((resolve) => {
        markGateReached = resolve;
      });
      owner.setVerifier((input) =>
        Effect.sync(markGateReached).pipe(
          Effect.andThen(Effect.promise(() => gate)),
          Effect.andThen(signingVerifier(viewAndTrade)(input)),
        ),
      );
      const fulfilling = owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      const beforeRelease = await Promise.race([
        gateReached.then(() => ({ kind: 'waiting at verification' })),
        fulfilling.then(
          (result) => ({ kind: 'settled before verification', result }),
          (error: unknown) => ({ kind: 'failed before verification', error }),
        ),
      ]);
      expect(beforeRelease).toEqual({ kind: 'waiting at verification' });

      await owner.retryRemovals();

      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'intended' }),
      ]);
      expect(await listedHandles(owner)).toHaveLength(1);
      release();
      const result = await fulfilling;

      expect(result.kind).toBe('fulfilled');
      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'applied' }),
      ]);
      expect(await listedHandles(owner)).toHaveLength(1);
      expect(owner.logs).toEqual([]);
    });
  });
  const injectedDefect = new Error('injected custody defect');
  it.each([
    {
      halt: 'a defect',
      effect: Effect.die(injectedDefect),
      proves: (cause: Cause.Cause<unknown>) => expect(Cause.squash(cause)).toBe(injectedDefect),
    },
    {
      halt: 'an interrupt',
      effect: Effect.interrupt,
      proves: (cause: Cause.Cause<unknown>) => expect(Cause.hasInterruptsOnly(cause)).toBe(true),
    },
  ])(
    'propagates $halt in the handle removal after a custody outage without logging it and keeps the committed claim release and abandoned import for startup recovery',
    async ({ effect, proves }) => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        owner.faults.unavailable.add('signWithHandle');
        owner.faults.halted.set('deleteHandle', effect);
        const exit = await owner.fulfillExit(
          fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
        );
        proves(failureOf(exit));
        expect(owner.logs).toEqual([]);
        expect(await claimOf(owner, claimId)).toMatchObject({ state: 'released' });
        expect(await effectsOfRequest(owner, requestId)).toEqual([
          matching.objectContaining({ kind: 'import', state: 'abandoned' }),
        ]);
        expect(await listedHandles(owner)).toHaveLength(1);
      });
    },
  );
  const commitFaults = [
    {
      participant: 'connections.records createConnection',
      trigger: 'BEFORE INSERT ON stendar_connections_records',
    },
    {
      participant: 'connections.enrollment-requests markEnrollmentRequestFulfilled',
      trigger:
        "BEFORE UPDATE ON stendar_connections_enrollment_requests WHEN NEW.state = 'fulfilled'",
    },
    {
      participant: 'connections.enrollment-requests detachEnrollmentClaim',
      trigger:
        'BEFORE UPDATE ON stendar_connections_enrollment_requests WHEN OLD.active_claim_id IS NOT NULL AND NEW.active_claim_id IS NULL',
    },
    {
      participant: 'connections.enrollment-claims consumeEnrollmentClaim',
      trigger: "BEFORE UPDATE ON stendar_connections_enrollment_claims WHEN NEW.state = 'consumed'",
    },
    {
      participant: 'connections.secret-effects markSecretEffectApplied',
      trigger: "BEFORE UPDATE ON stendar_connections_secret_effects WHEN NEW.state = 'applied'",
    },
    {
      participant: 'connections.observation-status initializeObservationStatus',
      trigger: 'BEFORE INSERT ON stendar_connections_observation_status',
    },
    {
      participant: 'connections.idempotency-bindings insertConnectionsIdempotencyBinding',
      trigger:
        "BEFORE INSERT ON stendar_connections_idempotency_bindings WHEN NEW.operation_id = 'connections.enrollment-request.fulfill'",
    },
    {
      participant: 'audit.chain-records appendAuditRecord',
      trigger: `BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = '${fulfillmentCommitted}'`,
    },
  ];

  it.each(commitFaults)(
    'leaves no connection and no fulfillment-commit change after a storage fault at $participant, and startup recovery then removes the imported handle',
    async ({ trigger }) => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        await executeInOwnWrite(
          owner,
          `CREATE TRIGGER injected_commit_fault ${trigger} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );
        const exit = await owner.fulfillExit(
          fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
        );
        expect(Cause.squash(failureOf(exit))).toMatchObject({
          _tag: 'StorageTransactionError',
        });
        expect(await rows(owner, 'stendar_connections_records')).toEqual([]);
        expect(await rows(owner, 'stendar_connections_observation_status')).toEqual([]);
        expect(await bindingFor(owner, 'fulfill-1')).toEqual([]);
        expect(await requestOf(owner, requestId)).toMatchObject({
          state: 'pending',
          activeClaimId: claimId,
          fulfilledConnectionId: null,
          version: 1,
        });
        expect(await claimOf(owner, claimId)).toMatchObject({ state: 'active' });
        expect(await effectsOfRequest(owner, requestId)).toEqual([
          matching.objectContaining({ state: 'intended' }),
        ]);
        expect(await auditOfType(owner, fulfillmentCommitted)).toEqual([]);
        expect(await listedHandles(owner)).toHaveLength(1);
        await executeInOwnWrite(owner, 'DROP TRIGGER injected_commit_fault');
        await Effect.runPromise(owner.secretEffects.recoverAtStartup());
        expect(await effectsOfRequest(owner, requestId)).toEqual([
          matching.objectContaining({ state: 'removed' }),
        ]);
        expect(await listedHandles(owner)).toEqual([]);
      });
    },
  );
  const expectStaleSettlement = async (
    owner: Owner,
    input: {
      readonly result: FulfillResult;
      readonly requestId: string;
      readonly claimId: string;
      readonly reason: string;
      readonly idempotencyKey?: string;
    },
  ) => {
    expect(input.result).toEqual({ kind: 'rejected', reason: input.reason });
    expect(await rows(owner, 'stendar_connections_records')).toEqual([]);
    expect(await bindingFor(owner, input.idempotencyKey ?? 'fulfill-1')).toEqual([]);
    expect((await effectsOfRequest(owner, input.requestId)).map((row) => row.state)).toEqual(
      matching.arrayContaining(['removed']),
    );
    expect(
      (await effectsOfRequest(owner, input.requestId)).filter((row) => row.state !== 'removed'),
    ).toEqual([]);
    expect(await listedHandles(owner)).toEqual([]);
    const failed = (await fulfillmentFailuresFor(owner, input.claimId)).filter(
      (record) => evidenceField(record, 'reason') === input.reason,
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ scope: workspaceId, actorId: human.humanId });
  };

  const verifyingAfter =
    (
      during: () => Promise<void>,
      verification: EnrollmentVerification = viewAndTrade,
    ): VerifierScript =>
    ({ sign }) =>
      Effect.flatMap(sign(signedPayload), () => Effect.as(Effect.promise(during), verification));

  it('fails a fulfillment with StorageTransactionError when another request fulfilled first under the same idempotency key and contract digest and its settle collides on the binding primary key, keeping its claim active and its import intended until startup recovery removes the handle', async () => {
    await withOwner(async (owner) => {
      const colliding = await claimedRequest(owner);
      const winning = await claimedRequest(owner);
      const sharedKey = 'fulfill-shared';
      const interleaved: { started: boolean; result?: FulfillResult } = { started: false };
      owner.setVerifier((input) => {
        if (interleaved.started) {
          return signingVerifier({ ...viewAndTrade, providerAccountRef: 'portfolio-2' })(input);
        }
        interleaved.started = true;
        return verifyingAfter(async () => {
          interleaved.result = await owner.fulfill(
            fulfillInput({
              ...winning,
              privateKeyPem: generatedP256Key().pem,
              idempotencyKey: sharedKey,
            }),
          );
        })(input);
      });

      const exit = await owner.fulfillExit(
        fulfillInput({
          ...colliding,
          privateKeyPem: generatedP256Key().pem,
          idempotencyKey: sharedKey,
        }),
      );

      expect(Cause.squash(failureOf(exit))).toMatchObject({
        _tag: 'StorageTransactionError',
        cause: matching.objectContaining({
          message: matching.stringContaining(
            'UNIQUE constraint failed: stendar_connections_idempotency_bindings',
          ),
        }),
      });
      if (interleaved.result === undefined)
        throw new Error('the interleaved fulfillment never ran');
      const won = fulfilledConnection(interleaved.result);
      expect(await rows(owner, 'stendar_connections_records')).toEqual([
        matching.objectContaining({ connection_id: won.connectionId }),
      ]);
      expect(await bindingFor(owner, sharedKey)).toEqual([
        matching.objectContaining({ target_kind: 'connection', target_id: won.connectionId }),
      ]);
      expect(await requestOf(owner, colliding.requestId)).toMatchObject({
        state: 'pending',
        activeClaimId: colliding.claimId,
        fulfilledConnectionId: null,
      });
      expect(await claimOf(owner, colliding.claimId)).toMatchObject({ state: 'active' });
      expect(await fulfillmentFailuresFor(owner, colliding.claimId)).toEqual([]);
      expect(await effectsOfRequest(owner, colliding.requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'intended' }),
      ]);
      expect(await listedHandles(owner)).toHaveLength(2);

      expect(await Effect.runPromise(owner.secretEffects.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        unrecovered: [],
      });
      expect(await effectsOfRequest(owner, colliding.requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'removed' }),
      ]);
      expect(await listedHandles(owner)).toEqual([won.credential.handle]);
    });
  });

  it('rejects the commit as claim_expired when the claim times out during verification, ending the claim expired and removing the import without recording a request failure or a binding', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.setVerifier(
        verifyingAfter(() => {
          owner.setClock(trustedAt(startMilliseconds + 600_000));
          return Promise.resolve();
        }),
      );
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectStaleSettlement(owner, { result, requestId, claimId, reason: 'claim_expired' });
      expect(await claimOf(owner, claimId)).toMatchObject({ state: 'expired' });
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'pending',
        activeClaimId: null,
        lastFailureReason: null,
        version: 1,
      });
    });
  });

  it('only abandons the import when the expiry sweep already ended the claim during verification, and rejects the commit as claim_expired', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      let swept: { readonly expired: number } | null = null;
      owner.setVerifier(
        verifyingAfter(async () => {
          owner.setClock(trustedAt(startMilliseconds + 600_000));
          swept = await Effect.runPromise(owner.claims.expireDue());
        }),
      );
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      expect(swept).toEqual({ expired: 1 });
      await expectStaleSettlement(owner, { result, requestId, claimId, reason: 'claim_expired' });
      expect(await claimOf(owner, claimId)).toMatchObject({
        state: 'expired',
        endedAt: new Date(startMilliseconds + 600_000).toISOString(),
      });
      expect(await auditOfType(owner, 'connections.enrollment-claim.released')).toHaveLength(1);
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'pending',
        activeClaimId: null,
        lastFailureReason: null,
      });
    });
  });

  it('rejects the commit as not_pending when the request is declined during verification and removes the import', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.setVerifier(
        verifyingAfter(async () => {
          await Effect.runPromise(
            owner.requests.decline({
              principal: human,
              requestId,
              idempotencyKey: 'decline-during',
              callerRequestId: 'caller-decline',
              operationContractDigest: declineContractDigest,
            }),
          );
        }),
      );
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectStaleSettlement(owner, { result, requestId, claimId, reason: 'not_pending' });
      expect(await requestOf(owner, requestId)).toMatchObject({ state: 'declined' });
      expect(await claimOf(owner, claimId)).toMatchObject({ state: 'released' });
    });
  });

  it('releases the claim and abandons the import when the request becomes overdue during verification, then expires the request through connections.request-expire in a later commit and rejects as not_pending', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner, { validityMilliseconds: 60_000 });
      owner.setVerifier(
        verifyingAfter(() => {
          owner.setClock(trustedAt(startMilliseconds + 60_000));
          return Promise.resolve();
        }),
      );
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectStaleSettlement(owner, { result, requestId, claimId, reason: 'not_pending' });
      expect(await claimOf(owner, claimId)).toMatchObject({ state: 'released' });
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'expired',
        activeClaimId: null,
        lastFailureReason: null,
      });
      const events = (await owner.auditRecords()).map((record) => record.eventType);
      expect(events.slice(-3)).toEqual([
        fulfillmentFailed,
        'connections.enrollment-request.expired',
        'connections.secret-effect.removed',
      ]);
    });
  });

  it('keeps the committed claim release and import abandonment when a storage fault fails the later connections.request-expire commit for a request that became overdue during verification, and startup recovery then removes the handle', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner, { validityMilliseconds: 60_000 });
      await executeInOwnWrite(
        owner,
        "CREATE TRIGGER injected_expire_fault BEFORE UPDATE ON stendar_connections_enrollment_requests WHEN NEW.state = 'expired' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      owner.setVerifier(
        verifyingAfter(() => {
          owner.setClock(trustedAt(startMilliseconds + 60_000));
          return Promise.resolve();
        }),
      );
      const exit = await owner.fulfillExit(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      expect(Cause.squash(failureOf(exit))).toMatchObject({ _tag: 'StorageTransactionError' });
      expect(await claimOf(owner, claimId)).toMatchObject({ state: 'released' });
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'pending',
        activeClaimId: null,
        lastFailureReason: null,
      });
      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ kind: 'import', state: 'abandoned' }),
      ]);
      const failed = await fulfillmentFailuresFor(owner, claimId);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ evidence: { reason: 'not_pending' } });
      expect(await auditOfType(owner, 'connections.enrollment-request.expired')).toEqual([]);
      expect(await rows(owner, 'stendar_connections_records')).toEqual([]);
      expect(await bindingFor(owner, 'fulfill-1')).toEqual([]);
      expect(await listedHandles(owner)).toHaveLength(1);
      await executeInOwnWrite(owner, 'DROP TRIGGER injected_expire_fault');
      await Effect.runPromise(owner.secretEffects.recoverAtStartup());
      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ state: 'removed' }),
      ]);
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('rejects the commit as claim_unknown when a concurrent fulfillment with the same claim failed and released it during verification', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      let concurrent: FulfillResult | null = null;
      owner.setVerifier(
        verifyingAfter(async () => {
          owner.setVerifier(signingVerifier({ kind: 'failed', reason: 'credential_rejected' }));
          concurrent = await owner.fulfill(
            fulfillInput({
              requestId,
              claimId,
              privateKeyPem: generatedP256Key().pem,
              idempotencyKey: 'concurrent',
            }),
          );
        }),
      );
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      expect(concurrent).toMatchObject({ kind: 'failed', reason: 'credential_rejected' });
      await expectStaleSettlement(owner, { result, requestId, claimId, reason: 'claim_unknown' });
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'pending',
        lastFailureReason: 'credential_rejected',
      });
      expect(await effectsOfRequest(owner, requestId)).toHaveLength(2);
    });
  });

  it('fails with unsupported_key_algorithm and removes the import when custody rejects a P-256 key at import and the re-check passes', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.faults.rejectImportAlgorithm = true;
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectRecordedFailure(owner, {
        result,
        requestId,
        claimId,
        reason: 'unsupported_key_algorithm',
      });
      expect(await effectsOfRequest(owner, requestId)).toEqual([
        matching.objectContaining({ state: 'removed' }),
      ]);
      expect(owner.verifierCalls).toEqual([]);
    });
  });

  it('rejects as not_pending without recording a failure reason when custody rejects the key at import after the request was declined', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.faults.rejectImportAlgorithm = true;
      owner.faults.beforeCall = async (call) => {
        if (call !== 'importSigningKey') return;
        owner.faults.beforeCall = undefined;
        await Effect.runPromise(
          owner.requests.decline({
            principal: human,
            requestId,
            idempotencyKey: 'decline-during-import',
            callerRequestId: 'caller-decline',
            operationContractDigest: declineContractDigest,
          }),
        );
      };
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectStaleSettlement(owner, { result, requestId, claimId, reason: 'not_pending' });
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'declined',
        lastFailureReason: null,
      });
    });
  });

  it('rejects a failed verification as claim_expired without recording its reason when the claim timed out during verification', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.setVerifier(
        verifyingAfter(
          () => {
            owner.setClock(trustedAt(startMilliseconds + 600_000));
            return Promise.resolve();
          },
          { kind: 'failed', reason: 'credential_rejected' },
        ),
      );
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectStaleSettlement(owner, { result, requestId, claimId, reason: 'claim_expired' });
      expect(await claimOf(owner, claimId)).toMatchObject({ state: 'expired' });
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'pending',
        activeClaimId: null,
        lastFailureReason: null,
      });
    });
  });

  it('takes the stale path for a custody outage when the expiry sweep ended the claim first, only abandoning the import and rejecting as claim_expired', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      owner.faults.unavailable.add('signWithHandle');
      owner.faults.beforeCall = async (call) => {
        if (call !== 'signWithHandle') return;
        owner.faults.beforeCall = undefined;
        owner.setClock(trustedAt(startMilliseconds + 600_000));
        await Effect.runPromise(owner.claims.expireDue());
      };
      const result = await owner.fulfill(
        fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
      );
      await expectStaleSettlement(owner, { result, requestId, claimId, reason: 'claim_expired' });
      expect(await auditOfType(owner, 'connections.enrollment-claim.released')).toHaveLength(1);
      expect(await requestOf(owner, requestId)).toMatchObject({
        state: 'pending',
        lastFailureReason: null,
      });
    });
  });
  const becomeUncertain = (owner: Owner) => {
    owner.setClock({ kind: 'clock_uncertain', recordedAt: '2026-10-25T12:00:30.000Z' });
  };

  const uncertainScenarios: ReadonlyArray<{
    readonly name: string;
    readonly arrange: (owner: Owner) => void;
  }> = [
    {
      name: 'the step 6 commit after custody rejects the key algorithm',
      arrange: (owner) => {
        owner.faults.rejectImportAlgorithm = true;
        owner.faults.beforeCall = (call) => {
          if (call === 'importSigningKey') becomeUncertain(owner);
          return Promise.resolve();
        };
      },
    },
    {
      name: 'the step 6 commit after a custody outage at import',
      arrange: (owner) => {
        owner.faults.unavailable.add('importSigningKey');
        owner.faults.beforeCall = (call) => {
          if (call === 'importSigningKey') becomeUncertain(owner);
          return Promise.resolve();
        };
      },
    },
    {
      name: 'the step 8 commit after a verified key',
      arrange: (owner) => {
        owner.setVerifier(
          verifyingAfter(() => {
            becomeUncertain(owner);
            return Promise.resolve();
          }),
        );
      },
    },
    {
      name: 'the step 9 commit after a failed verification',
      arrange: (owner) => {
        owner.setVerifier(
          verifyingAfter(
            () => {
              becomeUncertain(owner);
              return Promise.resolve();
            },
            { kind: 'failed', reason: 'credential_rejected' },
          ),
        );
      },
    },
  ];

  it.each(uncertainScenarios)(
    'leaves the request and claim unchanged when trusted time is uncertain at $name, removes the import, stores no binding, and lets the same claim and idempotency key fulfill once time is trusted again',
    async ({ arrange }) => {
      await withOwner(async (owner) => {
        const { requestId, claimId } = await claimedRequest(owner);
        const privateKeyPem = generatedP256Key().pem;
        const input = fulfillInput({ requestId, claimId, privateKeyPem });
        const requestBefore = await requestOf(owner, requestId);
        const claimBefore = await claimOf(owner, claimId);
        arrange(owner);
        expect(await owner.fulfill(input)).toEqual({ kind: 'rejected', reason: 'clock_uncertain' });
        expect(await requestOf(owner, requestId)).toEqual(requestBefore);
        expect(await claimOf(owner, claimId)).toEqual(claimBefore);
        expect(await bindingFor(owner, 'fulfill-1')).toEqual([]);
        expect(await effectsOfRequest(owner, requestId)).toEqual([
          matching.objectContaining({ state: 'removed' }),
        ]);
        expect(await listedHandles(owner)).toEqual([]);
        expect(
          (await auditOfType(owner, fulfillmentFailed)).map((record) =>
            evidenceField(record, 'reason'),
          ),
        ).toEqual(['clock_uncertain']);
        expect(await auditOfType(owner, 'connections.enrollment-request.expired')).toEqual([]);
        expect(await auditOfType(owner, 'connections.enrollment-claim.released')).toEqual([]);
        owner.faults.unavailable.clear();
        owner.faults.rejectImportAlgorithm = false;
        owner.faults.beforeCall = undefined;
        owner.setVerifier(signingVerifier(viewAndTrade));
        owner.setClock(trustedAt(startMilliseconds + 60_000));
        const connection = fulfilledConnection(await owner.fulfill(input));
        expect(await requestOf(owner, requestId)).toMatchObject({
          state: 'fulfilled',
          fulfilledConnectionId: connection.connectionId,
        });
        expect(await claimOf(owner, claimId)).toMatchObject({ state: 'consumed' });
      });
    },
  );
  it('keeps every private key out of all stored rows, audit evidence, results, and thrown errors, and keeps the key name only in the connection credential reference', async () => {
    await withOwner(async (owner) => {
      const fulfilledKey = generatedP256Key().pem;
      const rejectedKey = generatedP256Key().pem;
      const faultedKey = generatedP256Key().pem;
      const ed25519 = generatedEd25519Pem();
      const outcomes: unknown[] = [];
      const fulfilled = await claimedRequest(owner);
      outcomes.push(
        await owner.fulfill(
          fulfillInput({
            ...fulfilled,
            privateKeyPem: fulfilledKey.replaceAll('\n', '\\n'),
            idempotencyKey: 'secret-1',
          }),
        ),
      );
      const failedVerification = await claimedRequest(owner);
      owner.setVerifier(signingVerifier({ kind: 'failed', reason: 'credential_rejected' }));
      outcomes.push(
        await owner.fulfill(
          fulfillInput({
            ...failedVerification,
            privateKeyPem: rejectedKey,
            idempotencyKey: 'secret-2',
          }),
        ),
      );
      const unsupported = await claimedRequest(owner);
      outcomes.push(
        await owner.fulfill(
          fulfillInput({ ...unsupported, privateKeyPem: ed25519, idempotencyKey: 'secret-3' }),
        ),
      );
      const faulted = await claimedRequest(owner);
      owner.setVerifier(signingVerifier({ ...viewAndTrade, providerAccountRef: 'portfolio-2' }));
      await executeInOwnWrite(
        owner,
        "CREATE TRIGGER injected_secret_fault BEFORE INSERT ON stendar_connections_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      const exit = await owner.fulfillExit(
        fulfillInput({ ...faulted, privateKeyPem: faultedKey, idempotencyKey: 'secret-4' }),
      );
      const cause = failureOf(exit);
      const error = Cause.squash(cause);
      outcomes.push(Cause.pretty(cause), String(error), stackOf(error));
      const tables = await read(owner, (context) =>
        columnsOf(
          owner.access.queryRows(context, "SELECT name FROM sqlite_master WHERE type = 'table'"),
        ).map((row) => String(row.name)),
      );
      const stored = new Map<string, string>();
      for (const table of tables) stored.set(table, JSON.stringify(await rows(owner, table)));
      const audit = JSON.stringify(await owner.auditRecords());
      const results = JSON.stringify(outcomes);
      const secretFragments = [fulfilledKey, rejectedKey, faultedKey, ed25519].flatMap((pem) =>
        pem.split('\n').filter((line) => line.length > 0 && !line.startsWith('-----')),
      );
      expect(secretFragments.length).toBeGreaterThan(8);
      for (const fragment of secretFragments) {
        for (const [table, contents] of stored) expect(contents, table).not.toContain(fragment);
        expect(audit).not.toContain(fragment);
        expect(results).not.toContain(fragment);
      }
      const tablesWithKeyName = [...stored].filter(([, contents]) => contents.includes(keyName));
      expect(tablesWithKeyName.map(([table]) => table)).toEqual(['stendar_connections_records']);
      expect(
        (await rows(owner, 'stendar_connections_records')).map((row) => row.credential_key_name),
      ).toEqual([keyName]);
      expect(audit).not.toContain(keyName);
      expect(JSON.stringify(outcomes.slice(1))).not.toContain(keyName);
    });
  });

  it('requests an observation refresh on a status row whose refresh request is empty', async () => {
    await withOwner(async (owner) => {
      const connectionId = ConnectionIdSchema.parse(`con_${'e'.repeat(32)}`);
      await executeInOwnWrite(
        owner,
        `INSERT INTO stendar_connections_observation_status (connection_id, health, consecutive_failures, updated_at) VALUES ('${connectionId}', 'healthy', 0, '${startRecordedAt}')`,
      );
      const laterRecordedAt = '2026-10-25T12:05:00.000Z';
      const status = await Effect.runPromise(
        owner.resource.write((context) =>
          Effect.sync(() =>
            requestObservationRefresh(context, {
              access: owner.access,
              connectionId,
              nowMilliseconds: Date.parse(laterRecordedAt),
              recordedAt: laterRecordedAt,
            }),
          ),
        ),
      );
      expect(status).toMatchObject({
        health: 'healthy',
        refreshRequestedAtMilliseconds: Date.parse(laterRecordedAt),
        updatedAt: laterRecordedAt,
      });
      expect(await observationOf(owner, connectionId)).toEqual(status);
    });
  });

  it('keeps an earlier pending observation refresh request when another refresh is requested', async () => {
    await withOwner(async (owner) => {
      const { requestId, claimId } = await claimedRequest(owner);
      const connection = fulfilledConnection(
        await owner.fulfill(
          fulfillInput({ requestId, claimId, privateKeyPem: generatedP256Key().pem }),
        ),
      );
      const before = await observationOf(owner, connection.connectionId);
      const laterRecordedAt = '2026-10-25T12:05:00.000Z';
      const status = await Effect.runPromise(
        owner.resource.write((context) =>
          Effect.sync(() =>
            requestObservationRefresh(context, {
              access: owner.access,
              connectionId: connection.connectionId,
              nowMilliseconds: Date.parse(laterRecordedAt),
              recordedAt: laterRecordedAt,
            }),
          ),
        ),
      );
      expect(before?.refreshRequestedAtMilliseconds).toBe(startMilliseconds);
      expect(status).toEqual(before);
      expect(await observationOf(owner, connection.connectionId)).toEqual(before);
    });
  });
});
