import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  classifyConnectionsIdempotency,
  generateConnectionId,
  generateCredentialHandle,
  generateEnrollmentClaimId,
  generateEnrollmentRequestId,
  generateSecretEffectId,
  insertConnectionsIdempotencyBinding,
  lookupConnectionsIdempotencyBinding,
  makeConnectionsRecovery,
  readConnection,
  readEnrollmentClaim,
  readEnrollmentRequest,
  readObservationStatus,
  readSecretEffect,
  type ConnectionsIdempotencyBinding,
  type ConnectionsPersistenceAccess,
} from '@stendar/connections/assembly';
import {
  ConnectionIdSchema,
  ConnectionsStoredFactError,
  CredentialHandleSchema,
  EnrollmentClaimIdSchema,
  EnrollmentRequestIdSchema,
  SecretEffectIdSchema,
  type ConnectionRecord,
  type EnrollmentClaim,
  type EnrollmentRequest,
  type ObservationStatus,
  type SecretEffectRecord,
} from '@stendar/connections';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';

type Row = Readonly<Record<string, unknown>>;
type Seed = readonly (readonly [string, Row])[];

const directories: string[] = [];
const hex = (digit: string): string => digit.repeat(32);
const requestIdentifier = `cer_${hex('a')}`;
const claimIdentifier = `ccl_${hex('b')}`;
const connectionIdentifier = `con_${hex('c')}`;
const missingRequestIdentifier = `cer_${hex('f')}`;
const createdAt = '2026-10-22T12:00:00.000Z';
const expiresAt = '2026-10-22T13:00:00.000Z';
const expiresAtMilliseconds = 1_792_674_000_000;
const updatedAt = '2026-10-22T12:05:00.000Z';
const secondClaimIdentifier = `ccl_${hex('9')}`;
const claimExpiresAtMilliseconds = 1_792_671_000_000;
const requestsTable = 'stendar_connections_enrollment_requests';
const claimsTable = 'stendar_connections_enrollment_claims';
const idempotencyTable = 'stendar_connections_idempotency_bindings';
const recordsTable = 'stendar_connections_records';
const secondConnectionIdentifier = `con_${hex('7')}`;
const missingConnectionIdentifier = `con_${hex('6')}`;
const credentialHandle = `pcr_${hex('d')}`;
const portfolioUuid = '8f1b0c2e-3d4a-4b5c-9d6e-7f8a9b0c1d2e';
const keyName = 'organizations/org-1/apiKeys/key-1';
const fingerprint = 'e'.repeat(64);
const secretEffectsTable = 'stendar_connections_secret_effects';
const observationStatusTable = 'stendar_connections_observation_status';
const lastAttemptAt = '2026-10-22T12:01:00.000Z';
const lastSuccessAt = '2026-10-22T11:00:00.000Z';
const refreshRequestedAtMilliseconds = 1_792_670_400_000;
const secretEffectIdentifier = `sef_${hex('e')}`;
const secondSecretEffectIdentifier = `sef_${hex('4')}`;
const contractDigest = 'a'.repeat(64);
const intentDigest = 'b'.repeat(64);
const changedIntentDigest = 'c'.repeat(64);

const expectedDefinitions = [
  ['connections.enrollment-requests', 'stendar_connections_enrollment_requests', 'table'],
  ['connections.enrollment-claims', 'stendar_connections_enrollment_claims', 'table'],
  ['connections.enrollment-claims', 'stendar_connections_enrollment_claims_one_active', 'index'],
  ['connections.idempotency-bindings', 'stendar_connections_idempotency_bindings', 'table'],
  ['connections.records', 'stendar_connections_records', 'table'],
  ['connections.records', 'stendar_connections_records_one_live_binding', 'index'],
  ['connections.secret-effects', 'stendar_connections_secret_effects', 'table'],
  ['connections.observation-status', 'stendar_connections_observation_status', 'table'],
] as const;

const createDatabasePath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-persistence-'));
  directories.push(directory);
  return join(directory, 'product.sqlite');
};

const accessFor = (resource: SqliteProductDatabaseResource): ConnectionsPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withDatabase = async <A>(
  operation: (input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly access: ConnectionsPersistenceAccess;
  }) => Promise<A>,
  databasePath: string = createDatabasePath(),
): Promise<A> => {
  if (!existsSync(databasePath)) {
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
    );
  }
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        return yield* Effect.promise(() => operation({ resource, access: accessFor(resource) }));
      }),
    ),
  );
};

const installSchema = (resource: SqliteProductDatabaseResource) =>
  Effect.runPromise(
    resource.write((context) =>
      Effect.sync(() => {
        for (const definition of CONNECTIONS_PERSISTENCE_DEFINITIONS) {
          resource.writeTransaction(context).execute(definition.createStatement);
        }
      }),
    ),
  );

const insertRow = (
  resource: SqliteProductDatabaseResource,
  context: Parameters<ConnectionsPersistenceAccess['execute']>[0],
  tableName: string,
  row: Row,
): void => {
  const columns = Object.keys(row);
  resource
    .writeTransaction(context)
    .execute(
      `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      Object.values(row),
    );
};

const writeRows = (resource: SqliteProductDatabaseResource, rows: Seed) =>
  Effect.runPromise(
    Effect.result(
      resource.write((context) =>
        Effect.sync(() => {
          for (const [tableName, row] of rows) insertRow(resource, context, tableName, row);
        }),
      ),
    ),
  );

const countRows = (
  resource: SqliteProductDatabaseResource,
  access: ConnectionsPersistenceAccess,
  tableName: string,
) =>
  Effect.runPromise(
    resource.read((context) =>
      Effect.sync(() => access.queryRows(context, `SELECT count(*) AS count FROM ${tableName}`)[0]),
    ),
  );

const failureText = (failure: unknown): string => {
  const parts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || value === undefined || value === null) return;
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (value instanceof Error) parts.push(value.message);
    if (typeof value === 'object' && 'cause' in value) visit(value.cause, depth + 1);
  };
  visit(failure, 0);
  return parts.join('\n');
};

const attemptInsert = async (input: {
  readonly seed: Seed;
  readonly tableName: string;
  readonly row: Row;
}): Promise<{
  readonly seeded: boolean;
  readonly rejection: string | null;
  readonly rowCountChanged: boolean;
}> =>
  withDatabase(async ({ resource, access }) => {
    await installSchema(resource);
    const seeded = await writeRows(resource, input.seed);
    const before = await countRows(resource, access, input.tableName);
    const inserted = await writeRows(resource, [[input.tableName, input.row]]);
    const after = await countRows(resource, access, input.tableName);
    return {
      seeded: seeded._tag === 'Success',
      rejection: inserted._tag === 'Failure' ? failureText(inserted.failure) : null,
      rowCountChanged: JSON.stringify(after) !== JSON.stringify(before),
    };
  });

const rejectedBy = (constraint: 'CHECK' | 'UNIQUE') => ({
  seeded: true,
  rejection: matching.stringContaining(`${constraint} constraint failed`),
  rowCountChanged: false,
});

const seedFailure = async (seed: Seed): Promise<string | null> => {
  const outcome = await withDatabase(async ({ resource }) => {
    await installSchema(resource);
    return writeRows(resource, seed);
  });
  return outcome._tag === 'Failure' ? failureText(outcome.failure) : null;
};

const requestRow: Row = {
  request_id: requestIdentifier,
  workspace_id: 'default',
  kind: 'new_connection',
  connector_id: 'coinbase-advanced-trade',
  rail: 'live_rail',
  label: 'Trading portfolio',
  target_connection_id: null,
  requester_kind: 'agent',
  requester_id: 'agent-1',
  state: 'pending',
  active_claim_id: claimIdentifier,
  last_failure_reason: null,
  fulfilled_connection_id: null,
  created_at: createdAt,
  expires_at: expiresAt,
  expires_at_milliseconds: expiresAtMilliseconds,
  updated_at: updatedAt,
  version: 1,
};

const claimRow: Row = {
  claim_id: claimIdentifier,
  request_id: requestIdentifier,
  human_id: 'human-1',
  session_id: 'session-1',
  admission_epoch: 1,
  state: 'active',
  claimed_at: createdAt,
  expires_at_milliseconds: claimExpiresAtMilliseconds,
  ended_at: null,
};

const readAfterSeed = async <A>(
  seed: Seed,
  read: (
    context: Parameters<ConnectionsPersistenceAccess['execute']>[0],
    access: ConnectionsPersistenceAccess,
  ) => A,
): Promise<
  | { readonly kind: 'read'; readonly value: A }
  | { readonly kind: 'failed'; readonly cause: unknown }
> =>
  withDatabase(async ({ resource, access }) => {
    await installSchema(resource);
    const seeded = await writeRows(resource, seed);
    if (seeded._tag === 'Failure') throw new Error(failureText(seeded.failure));
    try {
      return {
        kind: 'read' as const,
        value: await Effect.runPromise(
          resource.read((context) => Effect.sync(() => read(context, access))),
        ),
      };
    } catch (cause) {
      return { kind: 'failed' as const, cause };
    }
  });

const binding: ConnectionsIdempotencyBinding = {
  principal: { kind: 'agent', id: 'agent-1' },
  workspaceId: 'default',
  operationId: 'connections.enrollment-request.create',
  operationContractDigest: contractDigest,
  idempotencyKey: 'create-1',
  intentDigest,
  target: { kind: 'enrollment_request', id: EnrollmentRequestIdSchema.parse(requestIdentifier) },
  callerRequestId: 'caller-1',
  createdAt,
};

const bindingRow: Row = {
  principal_kind: 'agent',
  principal_id: 'agent-1',
  workspace_id: 'default',
  operation_id: 'connections.enrollment-request.create',
  operation_contract_digest: contractDigest,
  idempotency_key: 'create-1',
  intent_digest: intentDigest,
  target_kind: 'enrollment_request',
  target_id: requestIdentifier,
  caller_request_id: 'caller-1',
  created_at: createdAt,
};

const lookupFor = (
  context: Parameters<ConnectionsPersistenceAccess['execute']>[0],
  access: ConnectionsPersistenceAccess,
  scope: Partial<
    Pick<
      ConnectionsIdempotencyBinding,
      'principal' | 'workspaceId' | 'operationId' | 'idempotencyKey'
    >
  > = {},
) =>
  lookupConnectionsIdempotencyBinding(context, {
    access,
    principal: scope.principal ?? binding.principal,
    workspaceId: scope.workspaceId ?? binding.workspaceId,
    operationId: scope.operationId ?? binding.operationId,
    idempotencyKey: scope.idempotencyKey ?? binding.idempotencyKey,
  });

const connectionRow: Row = {
  connection_id: connectionIdentifier,
  workspace_id: 'default',
  connector_id: 'coinbase-advanced-trade',
  connector_revision: 1,
  rail: 'live_rail',
  label: 'Trading portfolio',
  provider_account_ref: portfolioUuid,
  account_kind: 'DEFAULT',
  books_account_id: `coinbase:live:${portfolioUuid}`,
  settlement_asset: 'USD',
  credential_handle: credentialHandle,
  credential_key_name: keyName,
  credential_fingerprint: fingerprint,
  credential_algorithm: 'ecdsa-p256',
  can_view: 1,
  can_trade: 1,
  can_transfer: 0,
  permissions_observed_at: createdAt,
  warnings_json: '["shared_key_risk"]',
  transfer_override: 0,
  state: 'active',
  blocked_reason: null,
  created_at: createdAt,
  updated_at: updatedAt,
  version: 1,
};

const secretEffectRow: Row = {
  secret_effect_id: secretEffectIdentifier,
  workspace_id: 'default',
  kind: 'import',
  state: 'intended',
  credential_handle: credentialHandle,
  request_id: requestIdentifier,
  connection_id: null,
  created_at: createdAt,
  updated_at: updatedAt,
  version: 1,
};

const observationStatusRow: Row = {
  connection_id: connectionIdentifier,
  health: 'failing',
  last_attempt_at: lastAttemptAt,
  last_success_at: lastSuccessAt,
  last_failure_at: lastAttemptAt,
  last_failure_reason: 'provider_unreachable',
  consecutive_failures: 2,
  next_run_at_milliseconds: null,
  refresh_requested_at_milliseconds: refreshRequestedAtMilliseconds,
  updated_at: updatedAt,
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('connections persistence definitions', () => {
  it('create every connections table and index in the ticket order, each under its fact, and apply again without change', async () => {
    const created = await withDatabase(async ({ resource, access }) => {
      await installSchema(resource);
      await installSchema(resource);
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            access
              .queryRows(
                context,
                "SELECT type, name FROM sqlite_master WHERE name LIKE 'stendar_connections_%' ORDER BY rowid",
              )
              .map((row) => [row.type, row.name]),
          ),
        ),
      );
    });

    expect(
      CONNECTIONS_PERSISTENCE_DEFINITIONS.map((definition) => [
        definition.factId,
        definition.tableName,
      ]),
    ).toEqual(expectedDefinitions.map(([factId, name]) => [factId, name]));
    expect(created).toEqual(expectedDefinitions.map(([, name, type]) => [type, name]));
  });
});

describe('connections identifiers', () => {
  it.each([
    ['enrollment request', 'cer', generateEnrollmentRequestId],
    ['enrollment claim', 'ccl', generateEnrollmentClaimId],
    ['connection', 'con', generateConnectionId],
    ['credential handle', 'pcr', generateCredentialHandle],
    ['secret effect', 'sef', generateSecretEffectId],
  ] as const)(
    'generate a fresh %s identifier as %s_ followed by 32 lowercase hex characters',
    (_name, prefix, generate) => {
      const generated = Array.from({ length: 16 }, () => generate());
      for (const identifier of generated) {
        expect(identifier).toMatch(new RegExp(`^${prefix}_[0-9a-f]{32}$`, 'u'));
      }
      expect(new Set(generated).size).toBe(generated.length);
    },
  );
});

describe('connections enrollment request persistence', () => {
  it('reads a stored pending request back as its enrollment request record', async () => {
    const read = await withDatabase(async ({ resource, access }) => {
      await installSchema(resource);
      await writeRows(resource, [[requestsTable, requestRow]]);
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => ({
            stored: readEnrollmentRequest(context, {
              access,
              requestId: EnrollmentRequestIdSchema.parse(requestIdentifier),
            }),
            missing: readEnrollmentRequest(context, {
              access,
              requestId: EnrollmentRequestIdSchema.parse(missingRequestIdentifier),
            }),
          })),
        ),
      );
    });

    const expected: EnrollmentRequest = {
      requestId: EnrollmentRequestIdSchema.parse(requestIdentifier),
      workspaceId: 'default',
      kind: 'new_connection',
      connectorId: 'coinbase-advanced-trade',
      rail: 'live_rail',
      label: 'Trading portfolio',
      targetConnectionId: null,
      requesterKind: 'agent',
      requesterId: 'agent-1',
      state: 'pending',
      activeClaimId: EnrollmentClaimIdSchema.parse(claimIdentifier),
      lastFailureReason: null,
      fulfilledConnectionId: null,
      createdAt,
      expiresAt,
      expiresAtMilliseconds,
      updatedAt,
      version: 1,
    };
    expect(read.stored).toEqual(expected);
    expect(read.missing).toBeNull();
  });

  it('fails the read with a stored-fact error when a stored request time is not a timestamp', async () => {
    const failure = await withDatabase(async ({ resource, access }) => {
      await installSchema(resource);
      await writeRows(resource, [[requestsTable, { ...requestRow, updated_at: 'not-a-time' }]]);
      try {
        await Effect.runPromise(
          resource.read((context) =>
            Effect.sync(() =>
              readEnrollmentRequest(context, {
                access,
                requestId: EnrollmentRequestIdSchema.parse(requestIdentifier),
              }),
            ),
          ),
        );
        return null;
      } catch (cause) {
        return cause;
      }
    });

    expect(failure).toBeInstanceOf(ConnectionsStoredFactError);
  });

  it('accepts a credential replacement request that names its target connection', async () => {
    expect(
      await seedFailure([
        [
          requestsTable,
          {
            ...requestRow,
            kind: 'credential_replacement',
            target_connection_id: connectionIdentifier,
            label: null,
            requester_kind: 'human',
            requester_id: 'human-1',
          },
        ],
      ]),
    ).toBeNull();
  });

  it('accepts a fulfilled request that names its connection and keeps its last failure', async () => {
    expect(
      await seedFailure([
        [
          requestsTable,
          {
            ...requestRow,
            state: 'fulfilled',
            active_claim_id: null,
            last_failure_reason: 'provider_unreachable',
            fulfilled_connection_id: connectionIdentifier,
            version: 3,
          },
        ],
      ]),
    ).toBeNull();
  });

  it.each([
    ['a request ID outside cer_ and 32 hex characters', { request_id: `con_${hex('a')}` }],
    ['a workspace ID that is not a safe token', { workspace_id: 'two words' }],
    ['an unknown request kind', { kind: 'reconnect' }],
    ['a connector ID outside lowercase words joined by hyphens', { connector_id: 'Coinbase_AT' }],
    ['a rail outside the connection rails', { rail: 'paper_rail' }],
    ['an empty label', { label: '' }],
    ['a label longer than 80 characters', { label: 'x'.repeat(81) }],
    [
      'a target connection ID outside con_',
      { kind: 'credential_replacement', target_connection_id: `cer_${hex('c')}` },
    ],
    ['an unknown requester kind', { requester_kind: 'service' }],
    ['a requester ID that is not a safe token', { requester_id: 'two words' }],
    ['an unknown request state', { state: 'open' }],
    ['an active claim ID outside ccl_', { active_claim_id: `cer_${hex('b')}` }],
    ['an unknown last failure reason', { last_failure_reason: 'timeout' }],
    [
      'a fulfilled connection ID outside con_',
      { state: 'fulfilled', active_claim_id: null, fulfilled_connection_id: `ccl_${hex('c')}` },
    ],
    ['an empty creation time', { created_at: '' }],
    ['an empty expiry time', { expires_at: '' }],
    ['a negative expiry instant', { expires_at_milliseconds: -1 }],
    ['a fractional expiry instant', { expires_at_milliseconds: 1.5 }],
    ['an empty update time', { updated_at: '' }],
    ['a version of zero', { version: 0 }],
    [
      'a credential replacement request without a target connection',
      { kind: 'credential_replacement', target_connection_id: null },
    ],
    [
      'a new-connection request with a target connection',
      { target_connection_id: connectionIdentifier },
    ],
    ['a declined request that keeps an active claim', { state: 'declined' }],
    [
      'a pending request with a fulfilled connection ID',
      { fulfilled_connection_id: connectionIdentifier },
    ],
    [
      'a fulfilled request without a fulfilled connection ID',
      { state: 'fulfilled', active_claim_id: null },
    ],
  ] as const)('reject an enrollment request with %s', async (_rule, override) => {
    expect(
      await attemptInsert({
        seed: [],
        tableName: requestsTable,
        row: { ...requestRow, ...override },
      }),
    ).toEqual(rejectedBy('CHECK'));
  });
});

describe('connections enrollment claim persistence', () => {
  it('reads a stored active claim back as its enrollment claim record and an unknown claim as null', async () => {
    const read = await readAfterSeed(
      [
        [requestsTable, requestRow],
        [claimsTable, claimRow],
      ],
      (context, access) => ({
        stored: readEnrollmentClaim(context, {
          access,
          claimId: EnrollmentClaimIdSchema.parse(claimIdentifier),
        }),
        missing: readEnrollmentClaim(context, {
          access,
          claimId: EnrollmentClaimIdSchema.parse(secondClaimIdentifier),
        }),
      }),
    );

    const expected: EnrollmentClaim = {
      claimId: EnrollmentClaimIdSchema.parse(claimIdentifier),
      requestId: EnrollmentRequestIdSchema.parse(requestIdentifier),
      humanId: 'human-1',
      sessionId: 'session-1',
      admissionEpoch: 1,
      state: 'active',
      claimedAt: createdAt,
      expiresAtMilliseconds: claimExpiresAtMilliseconds,
      endedAt: null,
    };
    expect(read).toEqual({ kind: 'read', value: { stored: expected, missing: null } });
  });

  it('fails the read with a stored-fact error when a stored claim time is not a timestamp', async () => {
    const read = await readAfterSeed(
      [
        [requestsTable, requestRow],
        [claimsTable, { ...claimRow, claimed_at: 'not-a-time' }],
      ],
      (context, access) =>
        readEnrollmentClaim(context, {
          access,
          claimId: EnrollmentClaimIdSchema.parse(claimIdentifier),
        }),
    );

    expect(read.kind === 'failed' ? read.cause : read).toBeInstanceOf(ConnectionsStoredFactError);
  });

  it('accepts a new active claim on a request whose earlier claims ended', async () => {
    expect(
      await seedFailure([
        [requestsTable, requestRow],
        [claimsTable, { ...claimRow, state: 'released', ended_at: updatedAt }],
        [
          claimsTable,
          { ...claimRow, claim_id: `ccl_${hex('8')}`, state: 'expired', ended_at: updatedAt },
        ],
        [claimsTable, { ...claimRow, claim_id: secondClaimIdentifier }],
      ]),
    ).toBeNull();
  });

  it('rejects a second active claim for one request and keeps the first', async () => {
    expect(
      await attemptInsert({
        seed: [
          [requestsTable, requestRow],
          [claimsTable, claimRow],
        ],
        tableName: claimsTable,
        row: { ...claimRow, claim_id: secondClaimIdentifier, session_id: 'session-2' },
      }),
    ).toEqual(rejectedBy('UNIQUE'));
  });

  it.each([
    ['a claim ID outside ccl_ and 32 hex characters', { claim_id: `cer_${hex('b')}` }, 'CHECK'],
    ['a request ID outside cer_ and 32 hex characters', { request_id: `con_${hex('a')}` }, 'CHECK'],
    ['a human ID that is not a safe token', { human_id: 'two words' }, 'CHECK'],
    ['a session ID that is not a safe token', { session_id: 'two words' }, 'CHECK'],
    ['an admission epoch of zero', { admission_epoch: 0 }, 'CHECK'],
    ['a fractional admission epoch', { admission_epoch: 1.5 }, 'CHECK'],
    ['an unknown claim state', { state: 'held' }, 'CHECK'],
    ['an empty claim time', { claimed_at: '' }, 'CHECK'],
    ['a negative expiry instant', { expires_at_milliseconds: -1 }, 'CHECK'],
    ['an empty end time', { state: 'consumed', ended_at: '' }, 'CHECK'],
    ['an active claim with an end time', { ended_at: updatedAt }, 'CHECK'],
    ['a consumed claim without an end time', { state: 'consumed' }, 'CHECK'],
  ] as const)('reject an enrollment claim with %s', async (_rule, override, constraint) => {
    expect(
      await attemptInsert({
        seed: [[requestsTable, requestRow]],
        tableName: claimsTable,
        row: { ...claimRow, ...override },
      }),
    ).toEqual(rejectedBy(constraint));
  });
});

describe('connections idempotency bindings', () => {
  it('classify an unbound key as new, the same intent as a replay of the stored target, and a changed intent as a conflict', async () => {
    const outcome = await withDatabase(async ({ resource, access }) => {
      await installSchema(resource);
      const before = await Effect.runPromise(
        resource.read((context) => Effect.sync(() => lookupFor(context, access))),
      );
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => insertConnectionsIdempotencyBinding(context, { access, binding })),
        ),
      );
      const after = await Effect.runPromise(
        resource.read((context) => Effect.sync(() => lookupFor(context, access))),
      );
      return { before, after };
    });

    expect(outcome.before).toBeNull();
    const operationContractDigest = binding.operationContractDigest;
    expect(
      classifyConnectionsIdempotency(outcome.before, { operationContractDigest, intentDigest }),
    ).toEqual({ kind: 'new' });
    expect(outcome.after).toEqual(binding);
    expect(
      classifyConnectionsIdempotency(outcome.after, { operationContractDigest, intentDigest }),
    ).toEqual({
      kind: 'replay',
      target: { kind: 'enrollment_request', id: requestIdentifier },
    });
    expect(
      classifyConnectionsIdempotency(outcome.after, {
        operationContractDigest,
        intentDigest: changedIntentDigest,
      }),
    ).toEqual({ kind: 'conflict' });
  });

  it('classify a stored binding found under the same operation and key but recorded under another contract digest as a conflict, even with the same intent', async () => {
    const stored = await withDatabase(async ({ resource, access }) => {
      await installSchema(resource);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => insertConnectionsIdempotencyBinding(context, { access, binding })),
        ),
      );
      return Effect.runPromise(
        resource.read((context) => Effect.sync(() => lookupFor(context, access))),
      );
    });

    expect(stored).toEqual(binding);
    expect(
      classifyConnectionsIdempotency(stored, {
        operationContractDigest: 'd'.repeat(64),
        intentDigest,
      }),
    ).toEqual({ kind: 'conflict' });
  });

  it('find a binding only under its own principal, workspace, operation, and key', async () => {
    const lookups = await withDatabase(async ({ resource, access }) => {
      await installSchema(resource);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => insertConnectionsIdempotencyBinding(context, { access, binding })),
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => [
            lookupFor(context, access, { principal: { kind: 'automation', id: 'agent-1' } }),
            lookupFor(context, access, { principal: { kind: 'agent', id: 'agent-2' } }),
            lookupFor(context, access, { workspaceId: 'workspace-2' }),
            lookupFor(context, access, { operationId: 'connections.enrollment-request.withdraw' }),
            lookupFor(context, access, { idempotencyKey: 'create-2' }),
          ]),
        ),
      );
    });

    expect(lookups).toEqual([null, null, null, null, null]);
  });

  it('reject a second binding for the same scope and key and keep the first target', async () => {
    const outcome = await withDatabase(async ({ resource, access }) => {
      await installSchema(resource);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => insertConnectionsIdempotencyBinding(context, { access, binding })),
        ),
      );
      const second = await Effect.runPromise(
        Effect.result(
          resource.write((context) =>
            Effect.sync(() =>
              insertConnectionsIdempotencyBinding(context, {
                access,
                binding: {
                  ...binding,
                  intentDigest: changedIntentDigest,
                  target: { kind: 'claim', id: EnrollmentClaimIdSchema.parse(claimIdentifier) },
                },
              }),
            ),
          ),
        ),
      );
      const stored = await Effect.runPromise(
        resource.read((context) => Effect.sync(() => lookupFor(context, access))),
      );
      return { second, stored };
    });

    expect(outcome.second._tag).toBe('Failure');
    if (outcome.second._tag === 'Failure') {
      expect(failureText(outcome.second.failure)).toContain('UNIQUE constraint failed');
    }
    expect(outcome.stored).toEqual(binding);
  });

  it('fails the lookup with a stored-fact error when a stored binding time is not a timestamp', async () => {
    const read = await readAfterSeed(
      [[idempotencyTable, { ...bindingRow, created_at: 'not-a-time' }]],
      (context, access) => lookupFor(context, access),
    );

    expect(read.kind === 'failed' ? read.cause : read).toBeInstanceOf(ConnectionsStoredFactError);
  });

  it.each([
    ['a claim', 'claim', claimIdentifier],
    ['a connection', 'connection', connectionIdentifier],
  ] as const)(
    'accept an idempotency binding whose target is %s with its own prefix',
    async (_name, targetKind, targetId) => {
      expect(
        await seedFailure([
          [idempotencyTable, { ...bindingRow, target_kind: targetKind, target_id: targetId }],
        ]),
      ).toBeNull();
    },
  );

  it.each([
    ['an unknown principal kind', { principal_kind: 'service' }],
    ['a principal ID that is not a safe token', { principal_id: 'two words' }],
    ['a workspace ID that is not a safe token', { workspace_id: 'two words' }],
    ['an operation ID that is not a safe token', { operation_id: 'two words' }],
    [
      'an operation contract digest that is not 64 lowercase hex',
      { operation_contract_digest: 'A'.repeat(64) },
    ],
    ['an idempotency key that is not a safe token', { idempotency_key: 'two words' }],
    ['an intent digest that is not 64 lowercase hex', { intent_digest: 'b'.repeat(63) }],
    ['an unknown target kind', { target_kind: 'action' }],
    ['an enrollment request target outside cer_', { target_id: connectionIdentifier }],
    ['a claim target outside ccl_', { target_kind: 'claim', target_id: requestIdentifier }],
    ['a connection target outside con_', { target_kind: 'connection', target_id: claimIdentifier }],
    ['a caller request ID that is not a safe token', { caller_request_id: 'two words' }],
    ['an empty creation time', { created_at: '' }],
  ] as const)('reject an idempotency binding with %s', async (_rule, override) => {
    expect(
      await attemptInsert({
        seed: [],
        tableName: idempotencyTable,
        row: { ...bindingRow, ...override },
      }),
    ).toEqual(rejectedBy('CHECK'));
  });

  it('recovery fails as stored-fact corruption, never a recovered record, when a binding names a record kind its operation cannot make', async () => {
    const outcomes = await withDatabase(async ({ resource, access }) => {
      await installSchema(resource);
      const corrupt: readonly ConnectionsIdempotencyBinding[] = [
        {
          ...binding,
          operationId: 'connections.disconnect',
          idempotencyKey: 'disconnect-1',
          target: {
            kind: 'enrollment_request',
            id: EnrollmentRequestIdSchema.parse(requestIdentifier),
          },
        },
        {
          ...binding,
          operationId: 'connections.enrollment-request.create',
          idempotencyKey: 'create-connection-1',
          target: { kind: 'connection', id: ConnectionIdSchema.parse(connectionIdentifier) },
        },
      ];
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            for (const stored of corrupt) {
              insertConnectionsIdempotencyBinding(context, { access, binding: stored });
            }
          }),
        ),
      );
      const unreachable = () =>
        Effect.die(new Error('recovery read a record for a corrupt binding'));
      const recovery = makeConnectionsRecovery({
        resource,
        access,
        requests: { read: unreachable },
        reads: { read: unreachable, currentVersion: unreachable },
      });
      return Promise.all(
        corrupt.map((stored) =>
          Effect.runPromise(
            Effect.exit(
              recovery.recover({
                principal: { kind: 'agent', principalId: 'agent-1', workspaceId: 'default' },
                operationId: stored.operationId,
                idempotencyKey: stored.idempotencyKey,
              }),
            ),
          ),
        ),
      );
    });

    expect(
      outcomes.map((exit) => (exit._tag === 'Failure' ? Cause.squash(exit.cause) : exit)),
    ).toEqual([
      new ConnectionsStoredFactError({ fact: 'idempotency_binding', id: 'disconnect-1' }),
      new ConnectionsStoredFactError({ fact: 'idempotency_binding', id: 'create-connection-1' }),
    ]);
  });
});

describe('connections record persistence', () => {
  it('reads a stored connection back with its account binding, credential reference, permissions, and warnings grouped', async () => {
    const read = await readAfterSeed([[recordsTable, connectionRow]], (context, access) => ({
      stored: readConnection(context, {
        access,
        connectionId: ConnectionIdSchema.parse(connectionIdentifier),
      }),
      missing: readConnection(context, {
        access,
        connectionId: ConnectionIdSchema.parse(missingConnectionIdentifier),
      }),
    }));

    const expected: ConnectionRecord = {
      connectionId: ConnectionIdSchema.parse(connectionIdentifier),
      workspaceId: 'default',
      connectorId: 'coinbase-advanced-trade',
      connectorRevision: 1,
      rail: 'live_rail',
      label: 'Trading portfolio',
      accountBinding: {
        providerAccountRef: portfolioUuid,
        accountKind: 'DEFAULT',
        booksAccountId: `coinbase:live:${portfolioUuid}`,
      },
      settlementAsset: 'USD',
      credential: {
        handle: CredentialHandleSchema.parse(credentialHandle),
        keyName,
        fingerprint,
        algorithm: 'ecdsa-p256',
      },
      permissions: { canView: true, canTrade: true, canTransfer: false, observedAt: createdAt },
      warnings: ['shared_key_risk'],
      transferOverride: false,
      state: 'active',
      blockedReason: null,
      createdAt,
      updatedAt,
      version: 1,
    };
    expect(read).toEqual({ kind: 'read', value: { stored: expected, missing: null } });
  });

  it('fails the read with a stored-fact error when a stored permission time is not a timestamp', async () => {
    const read = await readAfterSeed(
      [[recordsTable, { ...connectionRow, permissions_observed_at: 'not-a-time' }]],
      (context, access) =>
        readConnection(context, {
          access,
          connectionId: ConnectionIdSchema.parse(connectionIdentifier),
        }),
    );

    expect(read.kind === 'failed' ? read.cause : read).toBeInstanceOf(ConnectionsStoredFactError);
  });

  it('accepts a blocked connection with its blocking reason', async () => {
    expect(
      await seedFailure([
        [
          recordsTable,
          { ...connectionRow, state: 'blocked', blocked_reason: 'account_binding_mismatch' },
        ],
      ]),
    ).toBeNull();
  });

  it.each([
    '[]',
    '["key_can_transfer"]',
    '["key_can_transfer","shared_key_risk"]',
    '["shared_key_risk","key_can_transfer"]',
    '["key_transfer_unknown","shared_key_risk"]',
  ])('accept a connection whose warnings are the distinct known set %s', async (warnings) => {
    expect(
      await seedFailure([[recordsTable, { ...connectionRow, warnings_json: warnings }]]),
    ).toBeNull();
  });

  it('accepts a connection whose transfer permission is unknown, stored as NULL, beside known view and trade permissions', async () => {
    expect(
      await seedFailure([
        [
          recordsTable,
          {
            ...connectionRow,
            can_transfer: null,
            warnings_json: '["key_transfer_unknown","shared_key_risk"]',
          },
        ],
      ]),
    ).toBeNull();
  });

  it('accepts a connection that records the transfer override on a key that can transfer funds', async () => {
    expect(
      await seedFailure([
        [
          recordsTable,
          {
            ...connectionRow,
            can_transfer: 1,
            transfer_override: 1,
            warnings_json: '["key_can_transfer","shared_key_risk"]',
          },
        ],
      ]),
    ).toBeNull();
  });

  it('accepts a new live connection for an account whose earlier connection is disconnected', async () => {
    expect(
      await seedFailure([
        [recordsTable, { ...connectionRow, state: 'disconnected' }],
        [
          recordsTable,
          {
            ...connectionRow,
            connection_id: secondConnectionIdentifier,
            credential_handle: `pcr_${hex('5')}`,
          },
        ],
      ]),
    ).toBeNull();
  });

  it('accepts a live connection for the same account on the other rail', async () => {
    expect(
      await seedFailure([
        [recordsTable, connectionRow],
        [
          recordsTable,
          {
            ...connectionRow,
            connection_id: secondConnectionIdentifier,
            rail: 'verification_fixture',
            label: null,
            settlement_asset: 'USDC',
          },
        ],
      ]),
    ).toBeNull();
  });

  it.each([
    ['an active connection', 'active'],
    ['a blocked connection', 'blocked'],
  ] as const)(
    'rejects a second live connection for one connector, rail, and account beside %s',
    async (_name, state) => {
      expect(
        await attemptInsert({
          seed: [
            [
              recordsTable,
              {
                ...connectionRow,
                state,
                blocked_reason: state === 'blocked' ? 'credential_rejected' : null,
              },
            ],
          ],
          tableName: recordsTable,
          row: {
            ...connectionRow,
            connection_id: secondConnectionIdentifier,
            credential_handle: `pcr_${hex('5')}`,
          },
        }),
      ).toEqual(rejectedBy('UNIQUE'));
    },
  );

  it.each([
    ['a connection ID outside con_ and 32 hex characters', { connection_id: `cer_${hex('c')}` }],
    ['a workspace ID that is not a safe token', { workspace_id: 'two words' }],
    ['a connector ID outside lowercase words joined by hyphens', { connector_id: '-coinbase' }],
    ['a connector revision of zero', { connector_revision: 0 }],
    ['a rail outside the connection rails', { rail: 'local_simulation' }],
    ['an empty label', { label: '' }],
    ['a label longer than 80 characters', { label: 'x'.repeat(81) }],
    [
      'a provider account reference that is not a safe token',
      { provider_account_ref: 'two words' },
    ],
    ['an account kind that is not a safe token', { account_kind: 'two words' }],
    ['a books account ID that is not a safe token', { books_account_id: 'two words' }],
    ['a settlement asset outside USD and USDC', { settlement_asset: 'EUR' }],
    ['a credential handle outside pcr_', { credential_handle: `sef_${hex('d')}` }],
    ['an empty key name', { credential_key_name: '' }],
    ['a key name longer than 256 characters', { credential_key_name: 'k'.repeat(257) }],
    ['a fingerprint that is not 64 lowercase hex', { credential_fingerprint: 'E'.repeat(64) }],
    ['a credential algorithm other than ecdsa-p256', { credential_algorithm: 'ed25519' }],
    ['a view permission outside 0 and 1', { can_view: 2 }],
    ['a trade permission outside 0 and 1', { can_trade: 2 }],
    ['a transfer permission outside 0, 1, and NULL', { can_transfer: -1 }],
    ['a transfer override outside 0 and 1', { transfer_override: 2 }],
    ['an empty permission observation time', { permissions_observed_at: '' }],
    ['warnings that are not a JSON array', { warnings_json: 'shared_key_risk' }],
    ['an unknown warning', { warnings_json: '["key_can_withdraw"]' }],
    ['a repeated warning', { warnings_json: '["shared_key_risk","shared_key_risk"]' }],
    ['an unknown connection state', { state: 'paused' }],
    ['an unknown blocking reason', { state: 'blocked', blocked_reason: 'expired' }],
    ['an empty creation time', { created_at: '' }],
    ['an empty update time', { updated_at: '' }],
    ['a version of zero', { version: 0 }],
    ['a blocked connection without a reason', { state: 'blocked' }],
    ['an active connection with a blocking reason', { blocked_reason: 'credential_rejected' }],
  ] as const)('reject a connection with %s', async (_rule, override) => {
    expect(
      await attemptInsert({
        seed: [],
        tableName: recordsTable,
        row: { ...connectionRow, ...override },
      }),
    ).toEqual(rejectedBy('CHECK'));
  });
});

describe('connections secret effect persistence', () => {
  it('reads a stored import intent back as its secret effect record and an unknown effect as null', async () => {
    const read = await readAfterSeed(
      [
        [requestsTable, requestRow],
        [secretEffectsTable, secretEffectRow],
      ],
      (context, access) => ({
        stored: readSecretEffect(context, {
          access,
          secretEffectId: SecretEffectIdSchema.parse(secretEffectIdentifier),
        }),
        missing: readSecretEffect(context, {
          access,
          secretEffectId: SecretEffectIdSchema.parse(secondSecretEffectIdentifier),
        }),
      }),
    );

    const expected: SecretEffectRecord = {
      secretEffectId: SecretEffectIdSchema.parse(secretEffectIdentifier),
      workspaceId: 'default',
      kind: 'import',
      state: 'intended',
      credentialHandle: CredentialHandleSchema.parse(credentialHandle),
      requestId: EnrollmentRequestIdSchema.parse(requestIdentifier),
      connectionId: null,
      createdAt,
      updatedAt,
      version: 1,
    };
    expect(read).toEqual({ kind: 'read', value: { stored: expected, missing: null } });
  });

  it('fails the read with a stored-fact error when a stored effect time is not a timestamp', async () => {
    const read = await readAfterSeed(
      [
        [requestsTable, requestRow],
        [secretEffectsTable, { ...secretEffectRow, created_at: 'not-a-time' }],
      ],
      (context, access) =>
        readSecretEffect(context, {
          access,
          secretEffectId: SecretEffectIdSchema.parse(secretEffectIdentifier),
        }),
    );

    expect(read.kind === 'failed' ? read.cause : read).toBeInstanceOf(ConnectionsStoredFactError);
  });

  it('accepts a removed deletion effect that names its connection', async () => {
    expect(
      await seedFailure([
        [recordsTable, connectionRow],
        [
          secretEffectsTable,
          {
            ...secretEffectRow,
            kind: 'delete',
            state: 'removed',
            request_id: null,
            connection_id: connectionIdentifier,
            version: 2,
          },
        ],
      ]),
    ).toBeNull();
  });

  it.each([
    [
      'a secret effect ID outside sef_ and 32 hex characters',
      { secret_effect_id: `pcr_${hex('e')}` },
      'CHECK',
    ],
    ['a workspace ID that is not a safe token', { workspace_id: 'two words' }, 'CHECK'],
    ['an unknown effect kind', { kind: 'rotate' }, 'CHECK'],
    ['an unknown effect state', { state: 'pending' }, 'CHECK'],
    ['a credential handle outside pcr_', { credential_handle: `sef_${hex('d')}` }, 'CHECK'],
    ['a request ID outside cer_', { request_id: `con_${hex('a')}` }, 'CHECK'],
    ['a connection ID outside con_', { connection_id: `cer_${hex('c')}` }, 'CHECK'],
    ['an empty creation time', { created_at: '' }, 'CHECK'],
    ['an empty update time', { updated_at: '' }, 'CHECK'],
    ['a version of zero', { version: 0 }, 'CHECK'],
  ] as const)('reject a secret effect with %s', async (_rule, override, constraint) => {
    expect(
      await attemptInsert({
        seed: [
          [requestsTable, requestRow],
          [recordsTable, connectionRow],
        ],
        tableName: secretEffectsTable,
        row: { ...secretEffectRow, ...override },
      }),
    ).toEqual(rejectedBy(constraint));
  });
});

describe('connections observation status persistence', () => {
  it('reads a stored failing status back as its observation status record and an unobserved connection as null', async () => {
    const read = await readAfterSeed(
      [
        [recordsTable, connectionRow],
        [observationStatusTable, observationStatusRow],
      ],
      (context, access) => ({
        stored: readObservationStatus(context, {
          access,
          connectionId: ConnectionIdSchema.parse(connectionIdentifier),
        }),
        missing: readObservationStatus(context, {
          access,
          connectionId: ConnectionIdSchema.parse(missingConnectionIdentifier),
        }),
      }),
    );

    const expected: ObservationStatus = {
      connectionId: ConnectionIdSchema.parse(connectionIdentifier),
      health: 'failing',
      lastAttemptAt,
      lastSuccessAt,
      lastFailureAt: lastAttemptAt,
      lastFailureReason: 'provider_unreachable',
      consecutiveFailures: 2,
      nextRunAtMilliseconds: null,
      refreshRequestedAtMilliseconds,
      updatedAt,
    };
    expect(read).toEqual({ kind: 'read', value: { stored: expected, missing: null } });
  });

  it('fails the read with a stored-fact error when a stored attempt time is not a timestamp', async () => {
    const read = await readAfterSeed(
      [
        [recordsTable, connectionRow],
        [observationStatusTable, { ...observationStatusRow, last_attempt_at: 'not-a-time' }],
      ],
      (context, access) =>
        readObservationStatus(context, {
          access,
          connectionId: ConnectionIdSchema.parse(connectionIdentifier),
        }),
    );

    expect(read.kind === 'failed' ? read.cause : read).toBeInstanceOf(ConnectionsStoredFactError);
  });

  it('accepts an unobserved status with no attempt', async () => {
    expect(
      await seedFailure([
        [recordsTable, connectionRow],
        [
          observationStatusTable,
          {
            ...observationStatusRow,
            health: 'unobserved',
            last_attempt_at: null,
            last_success_at: null,
            last_failure_at: null,
            last_failure_reason: null,
            consecutive_failures: 0,
            refresh_requested_at_milliseconds: null,
          },
        ],
      ]),
    ).toBeNull();
  });

  it('accepts a healthy status with a next run', async () => {
    expect(
      await seedFailure([
        [recordsTable, connectionRow],
        [
          observationStatusTable,
          {
            ...observationStatusRow,
            health: 'healthy',
            consecutive_failures: 0,
            next_run_at_milliseconds: refreshRequestedAtMilliseconds,
          },
        ],
      ]),
    ).toBeNull();
  });

  it.each([
    [
      'a connection ID outside con_ and 32 hex characters',
      { connection_id: `cer_${hex('c')}` },
      'CHECK',
    ],
    ['an unknown health', { health: 'degraded' }, 'CHECK'],
    ['an empty last attempt time', { last_attempt_at: '' }, 'CHECK'],
    ['an empty last success time', { last_success_at: '' }, 'CHECK'],
    ['an empty last failure time', { last_failure_at: '' }, 'CHECK'],
    [
      'a fulfillment failure as the observation failure',
      { last_failure_reason: 'settlement_asset_unknown' },
      'CHECK',
    ],
    ['a negative failure count', { consecutive_failures: -1 }, 'CHECK'],
    ['a fractional failure count', { consecutive_failures: 1.5 }, 'CHECK'],
    ['a negative next run instant', { next_run_at_milliseconds: -1 }, 'CHECK'],
    ['a negative refresh request instant', { refresh_requested_at_milliseconds: -1 }, 'CHECK'],
    ['an empty update time', { updated_at: '' }, 'CHECK'],
    ['a second status for the same connection', {}, 'UNIQUE'],
  ] as const)('reject an observation status with %s', async (_rule, override, constraint) => {
    expect(
      await attemptInsert({
        seed:
          constraint === 'UNIQUE'
            ? [
                [recordsTable, connectionRow],
                [observationStatusTable, observationStatusRow],
              ]
            : [[recordsTable, connectionRow]],
        tableName: observationStatusTable,
        row: { ...observationStatusRow, ...override },
      }),
    ).toEqual(rejectedBy(constraint));
  });
});
