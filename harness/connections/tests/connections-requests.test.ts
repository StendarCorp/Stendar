import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import type { AuditRecord } from '@stendar/control/audit';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import { secretMaterialPaths } from '@stendar/control/contracts';
import { StoredRows, type TransactionContext } from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  countPendingEnrollmentRequests,
  makeEnrollmentRequests,
  type ConnectionsPersistenceAccess,
  type CreateEnrollmentRequestInput,
  type EnrollmentRequests,
  type ListEnrollmentRequestsInput,
} from '@stendar/connections/assembly';
import {
  CONNECTIONS_AUDIT_EVENTS,
  type ConnectionsPrincipal,
  type ConnectionsTrustedNow,
} from '@stendar/connections';
import {
  openSqliteTestDatabase,
  type SqliteTestDatabase,
} from '../../../control/tests/support/sqlite-test-database.js';
import { matching } from '../../../tests/matchers.js';
import { columnsOf } from '../../../control/tests/support/stored-columns.js';

type Row = Readonly<Record<string, unknown>>;
type Rail = 'live_rail' | 'verification_fixture';

interface Owner {
  readonly requests: EnrollmentRequests;
  readonly resource: SqliteTestDatabase;
  readonly access: ConnectionsPersistenceAccess;
  readonly setClock: (now: ConnectionsTrustedNow) => void;
  readonly auditRecords: () => Promise<readonly AuditRecord[]>;
}

const directories: string[] = [];
const scriptedContext = {} as TransactionContext;
const workspaceId = 'workspace-a';
const otherWorkspaceId = 'workspace-b';
const startRecordedAt = '2026-10-24T12:00:00.000Z';
const startMilliseconds = Date.parse(startRecordedAt);
const oneHourLater = '2026-10-24T13:00:00.000Z';
const createContractDigest = 'a'.repeat(64);
const withdrawContractDigest = 'b'.repeat(64);
const declineContractDigest = 'c'.repeat(64);
const requestsTable = 'stendar_connections_enrollment_requests';
const bindingsTable = 'stendar_connections_idempotency_bindings';
const auditTable = 'stendar_audit_records';
const exampleConnectorId = 'example-exchange';
const liveOnlyConnectorId = 'live-only-exchange';

const agent: ConnectionsPrincipal = {
  kind: 'agent',
  principalId: 'agent-1',
  workspaceId,
};
const otherAgent: ConnectionsPrincipal = {
  kind: 'agent',
  principalId: 'agent-2',
  workspaceId,
};
const automation: ConnectionsPrincipal = {
  kind: 'automation',
  principalId: 'automation-1',
  workspaceId,
};
const human: ConnectionsPrincipal = {
  kind: 'human',
  humanId: 'human-1',
  sessionId: 'session-1',
  workspaceId,
};
const otherWorkspaceHuman: ConnectionsPrincipal = {
  kind: 'human',
  humanId: 'human-2',
  sessionId: 'session-2',
  workspaceId: otherWorkspaceId,
};

const liveRailHost = {
  host: 'api.example.test',
  pathPrefix: '/v1',
  role: 'brokerage',
  credentials: 'allowed',
} as const;

const exampleDefinition: ConnectorDefinition = {
  connectorId: exampleConnectorId,
  revision: 1,
  displayName: 'Example exchange',
  rails: [
    {
      rail: 'live_rail',
      hosts: [liveRailHost],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
    {
      rail: 'verification_fixture',
      hosts: [
        {
          host: 'example.verification.invalid',
          pathPrefix: '',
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

const liveOnlyDefinition: ConnectorDefinition = {
  ...exampleDefinition,
  connectorId: liveOnlyConnectorId,
  displayName: 'Live-only exchange',
  rails: [
    {
      rail: 'live_rail',
      hosts: [liveRailHost],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
  ],
};

const ordinaryLineage: readonly Rail[] = ['live_rail'];
const verificationLineage: readonly Rail[] = ['verification_fixture'];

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

const accessFor = (resource: SqliteTestDatabase): ConnectionsPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withOwner = async <A>(
  options: { readonly lineageRails?: readonly Rail[] },
  operation: (owner: Owner) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-requests-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let now = trustedAt(startMilliseconds);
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
            ]) {
              access.execute(context, definition.createStatement);
            }
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        const requests = makeEnrollmentRequests({
          resource,
          access,
          trustedTime: () => Effect.sync(() => now),
          appendAudit: (context, record) => {
            appendAuditRecord(context, { persistence, record });
          },
          lineageRails: options.lineageRails ?? ordinaryLineage,
          definitions: [exampleDefinition, liveOnlyDefinition],
        });
        return yield* Effect.promise(() =>
          operation({
            requests,
            resource,
            access,
            setClock: (next) => {
              now = next;
            },
            auditRecords: () =>
              Effect.runPromise(persistence.readChain({ afterOrdinal: 0, limit: 100 })),
          }),
        );
      }),
    ),
  );
};

const read = <A>(owner: Owner, operation: (context: TransactionContext) => A): Promise<A> =>
  Effect.runPromise(owner.resource.read((context) => Effect.sync(() => operation(context))));

const rowsOf = (owner: Owner, table: string): Promise<readonly Row[]> =>
  read(owner, (context) => columnsOf(owner.access.queryRows(context, `SELECT * FROM ${table}`)));

const injectFault = (owner: Owner, sql: string): Promise<void> =>
  Effect.runPromise(
    owner.resource.write((context) =>
      Effect.sync(() => owner.resource.writeTransaction(context).execute(sql)),
    ),
  );

const writtenFacts = async (owner: Owner) => ({
  requests: await rowsOf(owner, requestsTable),
  bindings: await rowsOf(owner, bindingsTable),
  audit: await rowsOf(owner, auditTable),
});

const targetConnectionId = `con_${'c'.repeat(32)}`;

interface ConnectionOverrides {
  readonly workspaceId?: string;
  readonly connectorId?: string;
  readonly rail?: Rail;
  readonly state?: 'active' | 'disconnected';
}

const insertConnection = (owner: Owner, overrides: ConnectionOverrides): Promise<void> => {
  const portfolioUuid = '8f1b0c2e-3d4a-4b5c-9d6e-7f8a9b0c1d2e';
  const row: Row = {
    connection_id: targetConnectionId,
    workspace_id: overrides.workspaceId ?? workspaceId,
    connector_id: overrides.connectorId ?? exampleConnectorId,
    connector_revision: 1,
    rail: overrides.rail ?? 'live_rail',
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
    permissions_observed_at: startRecordedAt,
    warnings_json: '["shared_key_risk"]',
    transfer_override: 0,
    state: overrides.state ?? 'active',
    blocked_reason: null,
    created_at: startRecordedAt,
    updated_at: startRecordedAt,
    version: 1,
  };
  const columns = Object.keys(row);
  return Effect.runPromise(
    owner.resource.write((context) =>
      Effect.sync(() => {
        owner.access.execute(
          context,
          `INSERT INTO stendar_connections_records (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
          Object.values(row),
        );
      }),
    ),
  );
};

const emptyFacts = { requests: [], bindings: [], audit: [] };

const faultTrigger = (
  name: string,
  statement: string,
  table: string,
  condition: string | null = null,
): string =>
  `CREATE TRIGGER ${name} BEFORE ${statement} ON ${table}${condition === null ? '' : ` WHEN ${condition}`} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`;

let keySequence = 0;
const nextKey = (): string => {
  keySequence += 1;
  return `key-${String(keySequence)}`;
};

type CreateOverrides = Partial<
  Pick<
    CreateEnrollmentRequestInput,
    'idempotencyKey' | 'connectorId' | 'rail' | 'label' | 'validityMilliseconds'
  >
> & { readonly replacing?: string };

const createInput = (
  principal: ConnectionsPrincipal,
  overrides: CreateOverrides = {},
): CreateEnrollmentRequestInput => {
  const { replacing, ...fields } = overrides;
  return {
    principal,
    idempotencyKey: nextKey(),
    callerRequestId: 'caller-request-1',
    operationContractDigest: createContractDigest,
    connectorId: exampleConnectorId,
    rail: 'live_rail',
    label: 'Trading desk',
    ...fields,
    ...(replacing === undefined
      ? { kind: 'new_connection', targetConnectionId: null }
      : { kind: 'credential_replacement', targetConnectionId: replacing }),
  };
};

const create = (owner: Owner, principal: ConnectionsPrincipal, overrides: CreateOverrides = {}) =>
  Effect.runPromise(owner.requests.create(createInput(principal, overrides)));

const createdRequest = async (
  owner: Owner,
  principal: ConnectionsPrincipal,
  overrides: CreateOverrides = {},
) => {
  const result = await create(owner, principal, overrides);
  if (result.kind !== 'created') throw new Error(`expected created, got ${result.kind}`);
  return result.request;
};

const requestIdOf = (record: AuditRecord): unknown =>
  typeof record.evidence === 'object' && record.evidence !== null && 'requestId' in record.evidence
    ? record.evidence.requestId
    : undefined;

const createTen = async (owner: Owner, principal: ConnectionsPrincipal): Promise<void> => {
  for (let index = 0; index < 10; index += 1) await createdRequest(owner, principal);
};

const storedState = async (owner: Owner, requestId: string) => {
  const rows = await read(owner, (context) =>
    columnsOf(
      owner.access.queryRows(
        context,
        `SELECT state, version FROM ${requestsTable} WHERE request_id = ?`,
        [requestId],
      ),
    ),
  );
  return rows[0];
};

const readAs = (owner: Owner, principal: ConnectionsPrincipal, requestId: string) =>
  Effect.runPromise(owner.requests.read({ principal, requestId }));

const listAs = (
  owner: Owner,
  principal: ConnectionsPrincipal,
  options: Partial<Omit<ListEnrollmentRequestsInput, 'principal'>> = {},
) => Effect.runPromise(owner.requests.list({ principal, cursor: null, limit: 50, ...options }));

type Decision = 'withdraw' | 'decline';

const decide = (
  owner: Owner,
  decision: Decision,
  principal: ConnectionsPrincipal,
  requestId: string,
  idempotencyKey: string = nextKey(),
) =>
  Effect.runPromise(
    owner.requests[decision]({
      principal,
      idempotencyKey,
      callerRequestId: 'caller-request-2',
      operationContractDigest:
        decision === 'withdraw' ? withdrawContractDigest : declineContractDigest,
      requestId,
    }),
  );

describe('connections enrollment request creation', () => {
  it('an agent creates a pending request that expires one hour later by default and commits one request, version, binding, and workspace-scoped audit record', async () => {
    await withOwner({}, async (owner) => {
      const result = await create(owner, agent, { idempotencyKey: 'create-1' });

      expect(result.kind).toBe('created');
      if (result.kind !== 'created') return;
      expect(result.request).toMatchObject({
        workspaceId,
        kind: 'new_connection',
        connectorId: exampleConnectorId,
        rail: 'live_rail',
        label: 'Trading desk',
        targetConnectionId: null,
        requesterKind: 'agent',
        requesterId: 'agent-1',
        state: 'pending',
        createdAt: startRecordedAt,
        expiresAt: oneHourLater,
        version: 1,
      });
      const requestId = result.request.requestId;
      expect(await rowsOf(owner, requestsTable)).toEqual([
        matching.objectContaining({ request_id: requestId, state: 'pending', version: 1 }),
      ]);
      expect(await rowsOf(owner, bindingsTable)).toEqual([
        matching.objectContaining({
          principal_kind: 'agent',
          principal_id: 'agent-1',
          workspace_id: workspaceId,
          operation_id: 'connections.enrollment-request.create',
          operation_contract_digest: createContractDigest,
          idempotency_key: 'create-1',
          target_kind: 'enrollment_request',
          target_id: requestId,
          caller_request_id: 'caller-request-1',
        }),
      ]);
      const audit = await owner.auditRecords();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        scope: workspaceId,
        eventType: CONNECTIONS_AUDIT_EVENTS.requestCreated,
        actorId: 'agent-1',
        evidence: {
          requestId,
          kind: 'new_connection',
          connectorId: exampleConnectorId,
          rail: 'live_rail',
          requesterKind: 'agent',
          state: 'pending',
          expiresAt: oneHourLater,
        },
      });
    });
  });

  it('a repeated create with the same key and intent returns the same request as replayed and writes nothing more', async () => {
    await withOwner({}, async (owner) => {
      const first = await createdRequest(owner, agent, { idempotencyKey: 'repeat-1' });
      const before = await writtenFacts(owner);

      const repeated = await create(owner, agent, { idempotencyKey: 'repeat-1' });

      expect(repeated).toEqual({ kind: 'replayed', request: first, setupGuideUrl: null });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a repeated create with the same key and intent returns the same request as replayed while trusted time is uncertain and writes nothing more', async () => {
    await withOwner({}, async (owner) => {
      const first = await createdRequest(owner, agent, { idempotencyKey: 'repeat-uncertain' });
      const before = await writtenFacts(owner);
      owner.setClock({ kind: 'clock_uncertain', recordedAt: startRecordedAt });

      const repeated = await create(owner, agent, { idempotencyKey: 'repeat-uncertain' });

      expect(repeated).toEqual({ kind: 'replayed', request: first, setupGuideUrl: null });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('the same key with a different label is an idempotency conflict and writes nothing', async () => {
    await withOwner({}, async (owner) => {
      await createdRequest(owner, agent, { idempotencyKey: 'repeat-2' });
      const before = await writtenFacts(owner);

      const conflicting = await create(owner, agent, {
        idempotencyKey: 'repeat-2',
        label: 'Another desk',
      });

      expect(conflicting).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });
});

describe('connections enrollment request creation rejections', () => {
  it.each([
    {
      name: 'a verification_fixture request in an ordinary lineage',
      lineageRails: ordinaryLineage,
      overrides: { rail: 'verification_fixture' },
      reason: 'rail_not_allowed_in_lineage',
    },
    {
      name: 'a live_rail request in a verification lineage',
      lineageRails: verificationLineage,
      overrides: { rail: 'live_rail' },
      reason: 'rail_not_allowed_in_lineage',
    },
    {
      name: 'a rail the connector does not declare',
      lineageRails: verificationLineage,
      overrides: { connectorId: liveOnlyConnectorId, rail: 'verification_fixture' },
      reason: 'rail_not_supported',
    },
    {
      name: 'an unknown connector',
      lineageRails: ordinaryLineage,
      overrides: { connectorId: 'unknown-exchange' },
      reason: 'connector_unknown',
    },
    {
      name: 'a validity of 59 seconds',
      lineageRails: ordinaryLineage,
      overrides: { validityMilliseconds: 59_000 },
      reason: 'validity_out_of_range',
    },
    {
      name: 'a validity of eight days',
      lineageRails: ordinaryLineage,
      overrides: { validityMilliseconds: 691_200_000 },
      reason: 'validity_out_of_range',
    },
    {
      name: 'a fractional validity',
      lineageRails: ordinaryLineage,
      overrides: { validityMilliseconds: 60_000.5 },
      reason: 'validity_out_of_range',
    },
  ] satisfies readonly {
    readonly name: string;
    readonly lineageRails: readonly Rail[];
    readonly overrides: CreateOverrides;
    readonly reason: string;
  }[])('rejects $name with $reason and writes nothing', async (example) => {
    await withOwner({ lineageRails: example.lineageRails }, async (owner) => {
      const result = await create(owner, agent, example.overrides);

      expect(result).toEqual({ kind: 'rejected', reason: example.reason });
      expect(await writtenFacts(owner)).toEqual(emptyFacts);
    });
  });

  it('accepts the one-minute and seven-day validity bounds', async () => {
    await withOwner({}, async (owner) => {
      const shortest = await createdRequest(owner, agent, { validityMilliseconds: 60_000 });
      const longest = await createdRequest(owner, agent, { validityMilliseconds: 604_800_000 });

      expect(shortest.expiresAt).toBe('2026-10-24T12:01:00.000Z');
      expect(longest.expiresAt).toBe('2026-10-31T12:00:00.000Z');
    });
  });

  it('rejects creation with clock_uncertain and writes nothing when trusted time is uncertain', async () => {
    await withOwner({}, async (owner) => {
      owner.setClock({ kind: 'clock_uncertain', recordedAt: startRecordedAt });

      const result = await create(owner, agent);

      expect(result).toEqual({ kind: 'rejected', reason: 'clock_uncertain' });
      expect(await writtenFacts(owner)).toEqual(emptyFacts);
    });
  });
});

describe('connections credential replacement requests', () => {
  it('a replacement request names an active connection in its workspace with the same connector and rail', async () => {
    await withOwner({}, async (owner) => {
      await insertConnection(owner, {});

      const request = await createdRequest(owner, human, { replacing: targetConnectionId });

      expect(request).toMatchObject({
        kind: 'credential_replacement',
        targetConnectionId,
        requesterKind: 'human',
        requesterId: 'human-1',
        state: 'pending',
      });
    });
  });

  it.each([
    { name: 'a connection that does not exist', connection: null, target: targetConnectionId },
    { name: 'a malformed connection identifier', connection: null, target: 'con_not-an-id' },
    {
      name: 'a disconnected connection',
      connection: { state: 'disconnected' },
      target: targetConnectionId,
    },
    {
      name: 'a connection in another workspace',
      connection: { workspaceId: otherWorkspaceId },
      target: targetConnectionId,
    },
    {
      name: 'a connection to another connector',
      connection: { connectorId: liveOnlyConnectorId },
      target: targetConnectionId,
    },
    {
      name: 'a connection on another rail',
      connection: { rail: 'verification_fixture' },
      target: targetConnectionId,
    },
  ] satisfies readonly {
    readonly name: string;
    readonly connection: ConnectionOverrides | null;
    readonly target: string;
  }[])(
    'rejects a replacement that targets $name with target_connection_unknown and writes nothing',
    async (example) => {
      await withOwner({}, async (owner) => {
        if (example.connection !== null) await insertConnection(owner, example.connection);

        const result = await create(owner, human, { replacing: example.target });

        expect(result).toEqual({ kind: 'rejected', reason: 'target_connection_unknown' });
        expect(await writtenFacts(owner)).toEqual(emptyFacts);
      });
    },
  );
});

describe('connections pending request limit', () => {
  it('rejects the eleventh pending request from one agent with pending_limit_reached and stores no eleventh request', async () => {
    await withOwner({}, async (owner) => {
      await createTen(owner, agent);

      const eleventh = await create(owner, agent);

      expect(eleventh).toEqual({ kind: 'rejected', reason: 'pending_limit_reached' });
      expect(await rowsOf(owner, requestsTable)).toHaveLength(10);
      expect(await rowsOf(owner, bindingsTable)).toHaveLength(10);
    });
  });

  it('after one of ten pending requests expires on trusted time, the agent creates another and the overdue request is recorded as expired', async () => {
    await withOwner({}, async (owner) => {
      const shortLived = await createdRequest(owner, agent, { validityMilliseconds: 60_000 });
      for (let index = 0; index < 9; index += 1) await createdRequest(owner, agent);
      expect(await create(owner, agent)).toEqual({
        kind: 'rejected',
        reason: 'pending_limit_reached',
      });

      owner.setClock(trustedAt(startMilliseconds + 60_000));
      const next = await create(owner, agent);

      expect(next.kind).toBe('created');
      expect(await storedState(owner, shortLived.requestId)).toEqual({
        state: 'expired',
        version: 2,
      });
      const expiry = (await owner.auditRecords()).filter(
        (record) => record.eventType === CONNECTIONS_AUDIT_EVENTS.requestExpired,
      );
      expect(expiry).toEqual([
        matching.objectContaining({
          scope: workspaceId,
          actorId: null,
          evidence: matching.objectContaining({
            requestId: shortLived.requestId,
            state: 'expired',
          }),
        }),
      ]);
    });
  });

  it('limits an automation principal to ten pending requests', async () => {
    await withOwner({}, async (owner) => {
      await createTen(owner, automation);

      expect(await create(owner, automation)).toEqual({
        kind: 'rejected',
        reason: 'pending_limit_reached',
      });
    });
  });

  it("counts each agent's pending requests separately", async () => {
    await withOwner({}, async (owner) => {
      await createTen(owner, agent);

      expect((await create(owner, otherAgent)).kind).toBe('created');
    });
  });

  it('lets a human hold more than ten pending requests', async () => {
    await withOwner({}, async (owner) => {
      await createTen(owner, human);

      expect((await create(owner, human)).kind).toBe('created');
    });
  });
});

describe('connections enrollment request reads', () => {
  it("an agent reads its own request and gets null for another agent's request", async () => {
    await withOwner({}, async (owner) => {
      const own = await createdRequest(owner, agent);
      const others = await createdRequest(owner, otherAgent);

      expect(await readAs(owner, agent, own.requestId)).toEqual(own);
      expect(await readAs(owner, agent, others.requestId)).toBeNull();
    });
  });

  it('a human reads any request in its workspace and none in another workspace', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);

      expect(await readAs(owner, human, request.requestId)).toEqual(request);
      expect(await readAs(owner, otherWorkspaceHuman, request.requestId)).toBeNull();
    });
  });

  it('a missing or malformed request identifier reads as null', async () => {
    await withOwner({}, async (owner) => {
      expect(await readAs(owner, human, `cer_${'f'.repeat(32)}`)).toBeNull();
      expect(await readAs(owner, human, 'cer_not-an-id')).toBeNull();
    });
  });

  it('an agent lists only its own requests', async () => {
    await withOwner({}, async (owner) => {
      const own = await createdRequest(owner, agent);
      await createdRequest(owner, otherAgent);

      expect(await listAs(owner, agent)).toEqual({ items: [own], nextCursor: null });
    });
  });

  it('a human lists every request in its workspace and none from another workspace', async () => {
    await withOwner({}, async (owner) => {
      const first = await createdRequest(owner, agent);
      owner.setClock(trustedAt(startMilliseconds + 1_000));
      const second = await createdRequest(owner, otherAgent);

      expect(await listAs(owner, human)).toEqual({ items: [first, second], nextCursor: null });
      expect(await listAs(owner, otherWorkspaceHuman)).toEqual({ items: [], nextCursor: null });
    });
  });

  it('a list cursor continues after the last item of the previous page until every request is listed once', async () => {
    await withOwner({}, async (owner) => {
      const first = await createdRequest(owner, agent);
      owner.setClock(trustedAt(startMilliseconds + 1_000));
      const second = await createdRequest(owner, agent);
      owner.setClock(trustedAt(startMilliseconds + 2_000));
      const third = await createdRequest(owner, agent);

      const firstPage = await listAs(owner, agent, { limit: 2 });
      expect(firstPage.items).toEqual([first, second]);
      expect(firstPage.nextCursor).not.toBeNull();
      const secondPage = await listAs(owner, agent, { limit: 2, cursor: firstPage.nextCursor });

      expect(secondPage).toEqual({ items: [third], nextCursor: null });
    });
  });

  it('a read and a list after the expiry time report the request as expired without writing', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);
      const before = await writtenFacts(owner);
      owner.setClock(trustedAt(startMilliseconds + 3_600_000));

      const expired = { ...request, state: 'expired' };
      expect(await readAs(owner, agent, request.requestId)).toEqual(expired);
      expect(await listAs(owner, agent, { states: ['expired'] })).toEqual({
        items: [expired],
        nextCursor: null,
      });
      expect(await listAs(owner, agent, { states: ['pending'] })).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a read while trusted time is uncertain reports the stored pending state', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);
      owner.setClock({ kind: 'clock_uncertain', recordedAt: '2026-10-24T14:00:00.000Z' });

      expect(await readAs(owner, agent, request.requestId)).toEqual(request);
    });
  });
});

describe('connections enrollment request decisions', () => {
  it('the creator withdraws its pending request with one binding and one workspace-scoped audit record', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);
      const before = await writtenFacts(owner);

      const result = await decide(owner, 'withdraw', agent, request.requestId, 'withdraw-1');

      expect(result).toEqual({
        kind: 'withdrawn',
        request: { ...request, state: 'withdrawn', updatedAt: startRecordedAt, version: 2 },
      });
      const after = await writtenFacts(owner);
      expect(after.bindings.slice(before.bindings.length)).toEqual([
        matching.objectContaining({
          operation_id: 'connections.enrollment-request.withdraw',
          operation_contract_digest: withdrawContractDigest,
          idempotency_key: 'withdraw-1',
          target_id: request.requestId,
        }),
      ]);
      expect((await owner.auditRecords()).slice(before.audit.length)).toEqual([
        matching.objectContaining({
          scope: workspaceId,
          eventType: CONNECTIONS_AUDIT_EVENTS.requestWithdrawn,
          actorId: 'agent-1',
          evidence: matching.objectContaining({ requestId: request.requestId, state: 'withdrawn' }),
        }),
      ]);
    });
  });

  it('a human declines a pending request in its workspace with a workspace-scoped audit record', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);

      const result = await decide(owner, 'decline', human, request.requestId);

      expect(result).toMatchObject({
        kind: 'declined',
        request: { state: 'declined', version: 2 },
      });
      expect((await owner.auditRecords()).at(-1)).toMatchObject({
        scope: workspaceId,
        eventType: CONNECTIONS_AUDIT_EVENTS.requestDeclined,
        actorId: 'human-1',
      });
    });
  });

  it.each([
    { name: "another agent's withdraw", decision: 'withdraw', principal: otherAgent },
    {
      name: "a human's withdraw of a request it did not create",
      decision: 'withdraw',
      principal: human,
    },
    { name: "an agent's decline", decision: 'decline', principal: agent },
    {
      name: 'a decline by a human in another workspace',
      decision: 'decline',
      principal: otherWorkspaceHuman,
    },
  ] satisfies readonly {
    readonly name: string;
    readonly decision: Decision;
    readonly principal: ConnectionsPrincipal;
  }[])('$name returns unknown and writes nothing', async (example) => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);
      const before = await writtenFacts(owner);

      const result = await decide(owner, example.decision, example.principal, request.requestId);

      expect(result).toEqual({ kind: 'rejected', reason: 'unknown' });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a decision on a missing or malformed request identifier returns unknown', async () => {
    await withOwner({}, async (owner) => {
      expect(await decide(owner, 'decline', human, `cer_${'f'.repeat(32)}`)).toEqual({
        kind: 'rejected',
        reason: 'unknown',
      });
      expect(await decide(owner, 'decline', human, 'cer_not-an-id')).toEqual({
        kind: 'rejected',
        reason: 'unknown',
      });
    });
  });

  it('a second decision on a decided request returns not_pending and writes nothing', async () => {
    await withOwner({}, async (owner) => {
      const declined = await createdRequest(owner, agent);
      const withdrawn = await createdRequest(owner, agent);
      await decide(owner, 'decline', human, declined.requestId);
      await decide(owner, 'withdraw', agent, withdrawn.requestId);
      const before = await writtenFacts(owner);

      expect(await decide(owner, 'withdraw', agent, declined.requestId)).toEqual({
        kind: 'rejected',
        reason: 'not_pending',
      });
      expect(await decide(owner, 'decline', human, withdrawn.requestId)).toEqual({
        kind: 'rejected',
        reason: 'not_pending',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a decision on a pending request past its expiry returns not_pending and writes nothing', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);
      owner.setClock(trustedAt(startMilliseconds + 3_600_000));
      const before = await writtenFacts(owner);

      expect(await decide(owner, 'withdraw', agent, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'not_pending',
      });
      expect(await decide(owner, 'decline', human, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'not_pending',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a repeated withdraw with the same key returns the withdrawn request as replayed and writes nothing more', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);
      const first = await decide(owner, 'withdraw', agent, request.requestId, 'withdraw-repeat');
      if (first.kind !== 'withdrawn') throw new Error('expected withdrawn');
      const before = await writtenFacts(owner);

      expect(await decide(owner, 'withdraw', agent, request.requestId, 'withdraw-repeat')).toEqual({
        kind: 'replayed',
        request: first.request,
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a withdraw key reused for another request is an idempotency conflict and writes nothing', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);
      const other = await createdRequest(owner, agent);
      await decide(owner, 'withdraw', agent, request.requestId, 'withdraw-reused');
      const before = await writtenFacts(owner);

      expect(await decide(owner, 'withdraw', agent, other.requestId, 'withdraw-reused')).toEqual({
        kind: 'rejected',
        reason: 'idempotency_conflict',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a withdraw that repeats its idempotency key under a changed contract digest is an idempotency conflict and writes nothing', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, human);
      const shared = {
        principal: human,
        requestId: request.requestId,
        idempotencyKey: 'decision-shared',
        callerRequestId: 'caller-request-2',
        operationContractDigest: 'f'.repeat(64),
      };
      const withdrawn = await Effect.runPromise(owner.requests.withdraw(shared));
      expect(withdrawn.kind).toBe('withdrawn');
      const before = await writtenFacts(owner);

      expect(
        await Effect.runPromise(
          owner.requests.withdraw({ ...shared, operationContractDigest: 'e'.repeat(64) }),
        ),
      ).toEqual({
        kind: 'rejected',
        reason: 'idempotency_conflict',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('withdraw and decline reject with clock_uncertain and write nothing when trusted time is uncertain', async () => {
    await withOwner({}, async (owner) => {
      const request = await createdRequest(owner, agent);
      owner.setClock({ kind: 'clock_uncertain', recordedAt: startRecordedAt });
      const before = await writtenFacts(owner);

      expect(await decide(owner, 'withdraw', agent, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'clock_uncertain',
      });
      expect(await decide(owner, 'decline', human, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'clock_uncertain',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a list filtered to withdrawn requests returns only the withdrawn ones', async () => {
    await withOwner({}, async (owner) => {
      const withdrawn = await createdRequest(owner, agent);
      await createdRequest(owner, agent);
      await decide(owner, 'withdraw', agent, withdrawn.requestId);

      const page = await listAs(owner, human, { states: ['withdrawn'] });

      expect(page.items.map((request) => [request.requestId, request.state])).toEqual([
        [withdrawn.requestId, 'withdrawn'],
      ]);
    });
  });
});

describe('connections enrollment request expiry sweep', () => {
  it('expireDue records every overdue pending request as expired with its workspace-scoped audit record, once', async () => {
    await withOwner({}, async (owner) => {
      const agentRequest = await createdRequest(owner, agent, { validityMilliseconds: 60_000 });
      const humanRequest = await createdRequest(owner, otherWorkspaceHuman, {
        validityMilliseconds: 60_000,
      });
      const stillPending = await createdRequest(owner, agent);
      owner.setClock(trustedAt(startMilliseconds + 60_000));

      expect(await Effect.runPromise(owner.requests.expireDue())).toEqual({ expired: 2 });

      expect(await storedState(owner, agentRequest.requestId)).toEqual({
        state: 'expired',
        version: 2,
      });
      expect(await storedState(owner, humanRequest.requestId)).toEqual({
        state: 'expired',
        version: 2,
      });
      expect(await storedState(owner, stillPending.requestId)).toEqual({
        state: 'pending',
        version: 1,
      });
      const expiries = (await owner.auditRecords()).filter(
        (record) => record.eventType === CONNECTIONS_AUDIT_EVENTS.requestExpired,
      );
      expect(expiries.map((record) => [record.scope, record.actorId, requestIdOf(record)])).toEqual(
        matching.arrayContaining([
          [workspaceId, null, agentRequest.requestId],
          [otherWorkspaceId, null, humanRequest.requestId],
        ]),
      );
      expect(expiries).toHaveLength(2);
      expect(await Effect.runPromise(owner.requests.expireDue())).toEqual({ expired: 0 });
    });
  });

  it('expireDue expires nothing and writes nothing while trusted time is uncertain', async () => {
    await withOwner({}, async (owner) => {
      await createdRequest(owner, agent, { validityMilliseconds: 60_000 });
      owner.setClock({ kind: 'clock_uncertain', recordedAt: '2026-10-24T13:00:00.000Z' });
      const before = await writtenFacts(owner);

      expect(await Effect.runPromise(owner.requests.expireDue())).toEqual({ expired: 0 });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });
});

describe('connections enrollment request storage faults', () => {
  it.each([
    { participant: 'the request insert', table: requestsTable, statement: 'INSERT' },
    { participant: 'the idempotency binding', table: bindingsTable, statement: 'INSERT' },
    { participant: 'the audit append', table: auditTable, statement: 'INSERT' },
  ])('a storage fault at $participant leaves no row from the create transition', async (fault) => {
    await withOwner({}, async (owner) => {
      await injectFault(owner, faultTrigger('create_fault', fault.statement, fault.table));

      const exit = await Effect.runPromiseExit(owner.requests.create(createInput(agent)));

      expect(exit._tag).toBe('Failure');
      expect(await writtenFacts(owner)).toEqual(emptyFacts);
    });
  });

  it.each([
    { participant: 'the request update', table: requestsTable, statement: 'UPDATE' },
    { participant: 'the idempotency binding', table: bindingsTable, statement: 'INSERT' },
    { participant: 'the audit append', table: auditTable, statement: 'INSERT' },
  ])(
    'a storage fault at $participant leaves no row from the withdraw transition',
    async (fault) => {
      await withOwner({}, async (owner) => {
        const request = await createdRequest(owner, agent);
        const before = await writtenFacts(owner);
        await injectFault(owner, faultTrigger('withdraw_fault', fault.statement, fault.table));

        const exit = await Effect.runPromiseExit(
          owner.requests.withdraw({
            principal: agent,
            idempotencyKey: 'withdraw-fault',
            callerRequestId: 'caller-request-3',
            operationContractDigest: withdrawContractDigest,
            requestId: request.requestId,
          }),
        );

        expect(exit._tag).toBe('Failure');
        expect(await writtenFacts(owner)).toEqual(before);
      });
    },
  );

  it('a storage fault at the second expiry leaves neither expiry from the sweep', async () => {
    await withOwner({}, async (owner) => {
      await createdRequest(owner, agent, { validityMilliseconds: 60_000 });
      owner.setClock(trustedAt(startMilliseconds + 1_000));
      const second = await createdRequest(owner, agent, { validityMilliseconds: 60_000 });
      owner.setClock(trustedAt(startMilliseconds + 120_000));
      const before = await writtenFacts(owner);
      await injectFault(
        owner,
        faultTrigger(
          'sweep_fault',
          'UPDATE',
          requestsTable,
          `NEW.request_id = '${second.requestId}' AND NEW.version = 2`,
        ),
      );

      const exit = await Effect.runPromiseExit(owner.requests.expireDue());

      expect(exit._tag).toBe('Failure');
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a storage fault at the new request insert also rolls back the overdue expiry recorded for the pending limit', async () => {
    await withOwner({}, async (owner) => {
      await createdRequest(owner, agent, { validityMilliseconds: 60_000 });
      owner.setClock(trustedAt(startMilliseconds + 60_000));
      const before = await writtenFacts(owner);
      await injectFault(owner, faultTrigger('limit_fault', 'INSERT', requestsTable));

      const exit = await Effect.runPromiseExit(owner.requests.create(createInput(agent)));

      expect(exit._tag).toBe('Failure');
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });
});

describe('connections enrollment request audit records', () => {
  it('every request audit record carries its request workspace as scope and only the request evidence fields, with no secret material', async () => {
    await withOwner({}, async (owner) => {
      const withdrawn = await createdRequest(owner, agent, { label: 'Desk with a label' });
      const declined = await createdRequest(owner, otherWorkspaceHuman);
      const expiring = await createdRequest(owner, automation, { validityMilliseconds: 60_000 });
      await decide(owner, 'withdraw', agent, withdrawn.requestId);
      await decide(owner, 'decline', otherWorkspaceHuman, declined.requestId);
      owner.setClock(trustedAt(startMilliseconds + 60_000));
      await Effect.runPromise(owner.requests.expireDue());

      const audit = await owner.auditRecords();
      const workspaces = new Map<unknown, string>([
        [withdrawn.requestId, workspaceId],
        [declined.requestId, otherWorkspaceId],
        [expiring.requestId, workspaceId],
      ]);
      expect(audit).toHaveLength(6);
      for (const record of audit) {
        expect(record.evidence).toEqual({
          requestId: matching.any(String),
          kind: matching.any(String),
          connectorId: exampleConnectorId,
          rail: 'live_rail',
          requesterKind: matching.any(String),
          state: matching.any(String),
          expiresAt: matching.any(String),
          stendarAttribution: { actorId: record.actorId, subjectCredentialIds: [] },
        });
        expect(record.scope).toBe(workspaces.get(requestIdOf(record)));
        expect(secretMaterialPaths(record)).toEqual([]);
        expect(JSON.stringify(record)).not.toContain('session-');
        expect(JSON.stringify(record)).not.toContain('Desk with a label');
      }
    });
  });
});

const requestCounts: readonly {
  readonly counted: string;
  readonly run: (access: ConnectionsPersistenceAccess) => Promise<number>;
}[] = [
  {
    counted: 'the open requests of one requester',
    run: (access) =>
      Effect.runPromise(
        Effect.sync(() =>
          countPendingEnrollmentRequests(scriptedContext, {
            access,
            requester: { kind: 'agent', id: 'agent-1' },
            nowMilliseconds: startMilliseconds,
          }),
        ),
      ),
  },
  ...[startMilliseconds, null].map((nowMilliseconds) => ({
    counted: `the waiting requests of a workspace, ${nowMilliseconds === null ? 'without' : 'with'} a trusted time`,
    run: (access: ConnectionsPersistenceAccess) =>
      withOwner({}, ({ resource }) =>
        Effect.runPromise(
          makeEnrollmentRequests({
            resource,
            access,
            trustedTime: () => Effect.succeed(trustedAt(startMilliseconds)),
            appendAudit: () => undefined,
            lineageRails: ordinaryLineage,
            definitions: [exampleDefinition],
          }).countWaiting({ workspaceId, nowMilliseconds }),
        ),
      ),
  })),
];

describe('a count of enrollment requests that storage reports', () => {
  const reporting = (rows: readonly Row[]): ConnectionsPersistenceAccess => ({
    execute: () => undefined,
    queryRows: () => new StoredRows(rows),
  });

  it.each(requestCounts)('is given back for $counted', async ({ run }) => {
    expect(await run(reporting([{ pending: 3 }]))).toBe(3);
  });

  it.each(
    requestCounts.flatMap((count) => [
      { ...count, reported: 'no row', rows: [], path: [] },
      { ...count, reported: 'a row without a count', rows: [{}], path: ['pending'] },
    ]),
  )('names what is missing for $counted after $reported', async ({ run, rows, path }) => {
    await expect(run(reporting(rows))).rejects.toMatchObject({
      issues: [matching.objectContaining({ path })],
    });
  });
});
