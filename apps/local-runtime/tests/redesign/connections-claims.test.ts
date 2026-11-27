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
import type { TransactionContext } from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  attachEnrollmentClaim,
  consumeEnrollmentClaim,
  detachEnrollmentClaim,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  releaseEnrollmentClaim,
  validateEnrollmentClaim,
  type ClaimInput,
  type ConnectionsPersistenceAccess,
  type EnrollmentClaims,
  type EnrollmentRequests,
} from '@stendar/connections/assembly';
import {
  CONNECTIONS_AUDIT_EVENTS,
  EnrollmentClaimIdSchema,
  EnrollmentRequestIdSchema,
  type ConnectionsPrincipal,
  type ConnectionsTrustedNow,
  type EnrollmentRequest,
} from '@stendar/connections';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';

type Row = Readonly<Record<string, unknown>>;
type HumanPrincipal = Extract<ConnectionsPrincipal, { kind: 'human' }>;

interface Owner {
  readonly requests: EnrollmentRequests;
  readonly claims: EnrollmentClaims;
  readonly claimsOnSecondConnection: EnrollmentClaims;
  readonly claimsInEpoch: (admissionEpoch: number) => EnrollmentClaims;
  readonly resource: SqliteProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly setClock: (now: ConnectionsTrustedNow) => void;
  readonly auditRecords: () => Promise<readonly AuditRecord[]>;
}

const directories: string[] = [];
const workspaceId = 'workspace-a';
const otherWorkspaceId = 'workspace-b';
const admissionEpoch = 3;
const startRecordedAt = '2026-10-24T12:00:00.000Z';
const startMilliseconds = Date.parse(startRecordedAt);
const tenMinutes = 600_000;
const tenMinutesLater = '2026-10-24T12:10:00.000Z';
const createContractDigest = 'a'.repeat(64);
const withdrawContractDigest = 'b'.repeat(64);
const declineContractDigest = 'c'.repeat(64);
const claimContractDigest = 'd'.repeat(64);
const requestsTable = 'stendar_connections_enrollment_requests';
const claimsTable = 'stendar_connections_enrollment_claims';
const bindingsTable = 'stendar_connections_idempotency_bindings';
const auditTable = 'stendar_audit_records';
const exampleConnectorId = 'example-exchange';

const agent: ConnectionsPrincipal = { kind: 'agent', principalId: 'agent-1', workspaceId };
const human: HumanPrincipal = {
  kind: 'human',
  humanId: 'human-1',
  sessionId: 'session-1',
  workspaceId,
};
const otherSession: HumanPrincipal = { ...human, sessionId: 'session-2' };
const otherHuman: HumanPrincipal = {
  kind: 'human',
  humanId: 'human-2',
  sessionId: 'session-3',
  workspaceId,
};
const otherWorkspaceHuman: HumanPrincipal = {
  kind: 'human',
  humanId: 'human-3',
  sessionId: 'session-4',
  workspaceId: otherWorkspaceId,
};

const exampleDefinition: ConnectorDefinition = {
  connectorId: exampleConnectorId,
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

const withOwner = async <A>(operation: (owner: Owner) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-claims-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  let now = trustedAt(startMilliseconds);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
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
        const portsFor = (connection: SqliteProductDatabaseResource) => {
          const connectionAccess = accessFor(connection);
          const connectionAudit = makeAuditPersistence({
            resource: connection,
            access: connectionAccess,
          });
          return {
            resource: connection,
            access: connectionAccess,
            trustedTime: () => Effect.sync(() => now),
            appendAudit: (
              context: TransactionContext,
              record: Parameters<typeof appendAuditRecord>[1]['record'],
            ) => {
              appendAuditRecord(context, { persistence: connectionAudit, record });
            },
          };
        };
        const ports = portsFor(resource);
        const secondResource = yield* openSqliteProductDatabase({
          databasePath,
          busyTimeoutMs: 250,
        });
        if (secondResource.kind !== 'healthy') throw new Error('expected a healthy database');
        const claimsInEpoch = (epoch: number) =>
          makeEnrollmentClaims({ ...ports, admissionEpoch: epoch });
        return yield* Effect.promise(() =>
          operation({
            requests: makeEnrollmentRequests({
              ...ports,
              lineageRails: ['live_rail'],
              definitions: [exampleDefinition],
            }),
            claims: claimsInEpoch(admissionEpoch),
            claimsOnSecondConnection: makeEnrollmentClaims({
              ...portsFor(secondResource),
              admissionEpoch,
            }),
            claimsInEpoch,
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
  read(owner, (context) => owner.access.queryRows(context, `SELECT * FROM ${table}`));

const writtenFacts = async (owner: Owner) => ({
  requests: await rowsOf(owner, requestsTable),
  claims: await rowsOf(owner, claimsTable),
  bindings: await rowsOf(owner, bindingsTable),
  audit: await rowsOf(owner, auditTable),
});

let keySequence = 0;
const nextKey = (): string => {
  keySequence += 1;
  return `key-${String(keySequence)}`;
};

const pendingRequest = async (
  owner: Owner,
  validityMilliseconds?: number,
): Promise<EnrollmentRequest> => {
  const result = await Effect.runPromise(
    owner.requests.create({
      principal: agent,
      idempotencyKey: nextKey(),
      callerRequestId: 'caller-request-1',
      operationContractDigest: createContractDigest,
      connectorId: exampleConnectorId,
      rail: 'live_rail',
      kind: 'new_connection',
      targetConnectionId: null,
      ...(validityMilliseconds === undefined ? {} : { validityMilliseconds }),
    }),
  );
  if (result.kind !== 'created') throw new Error(`expected created, got ${result.kind}`);
  return result.request;
};

const claimInput = (
  principal: ConnectionsPrincipal,
  requestId: string,
  idempotencyKey: string = nextKey(),
): ClaimInput => ({
  principal,
  requestId,
  idempotencyKey,
  callerRequestId: 'caller-request-claim',
  operationContractDigest: claimContractDigest,
});

const claimAs = (
  owner: Owner,
  principal: ConnectionsPrincipal,
  requestId: string,
  idempotencyKey?: string,
) => Effect.runPromise(owner.claims.claim(claimInput(principal, requestId, idempotencyKey)));

const claimedBy = async (owner: Owner, principal: ConnectionsPrincipal, requestId: string) => {
  const result = await claimAs(owner, principal, requestId);
  if (result.kind !== 'claimed') throw new Error(`expected claimed, got ${result.kind}`);
  return result.claim;
};

const claimRow = async (owner: Owner, claimId: string) =>
  (
    await read(owner, (context) =>
      owner.access.queryRows(
        context,
        `SELECT state, ended_at FROM ${claimsTable} WHERE claim_id = ?`,
        [claimId],
      ),
    )
  )[0];

const decide = (
  owner: Owner,
  decision: 'withdraw' | 'decline',
  principal: ConnectionsPrincipal,
  requestId: string,
) =>
  Effect.runPromise(
    owner.requests[decision]({
      principal,
      idempotencyKey: nextKey(),
      callerRequestId: 'caller-request-2',
      operationContractDigest:
        decision === 'withdraw' ? withdrawContractDigest : declineContractDigest,
      requestId,
    }),
  );

const validate = (
  owner: Owner,
  input: {
    readonly claimId: string;
    readonly requestId: string;
    readonly principal: HumanPrincipal;
    readonly admissionEpoch?: number;
    readonly nowMilliseconds: number;
  },
) =>
  read(owner, (context) =>
    validateEnrollmentClaim(context, {
      access: owner.access,
      admissionEpoch,
      ...input,
    }),
  );

const requestRow = async (owner: Owner, requestId: string) =>
  (
    await read(owner, (context) =>
      owner.access.queryRows(
        context,
        `SELECT state, active_claim_id, version FROM ${requestsTable} WHERE request_id = ?`,
        [requestId],
      ),
    )
  )[0];

describe('connections enrollment claim creation', () => {
  it('a human claims a pending request: the claim is active for ten minutes, the request names it, and the claim commits one binding and one workspace-scoped audit record', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const before = await writtenFacts(owner);

      const result = await claimAs(owner, human, request.requestId, 'claim-1');

      expect(result.kind).toBe('claimed');
      if (result.kind !== 'claimed') return;
      expect(result.claim).toMatchObject({
        requestId: request.requestId,
        humanId: 'human-1',
        sessionId: 'session-1',
        admissionEpoch,
        state: 'active',
        claimedAt: startRecordedAt,
        expiresAtMilliseconds: startMilliseconds + tenMinutes,
        endedAt: null,
      });
      const claimId = result.claim.claimId;
      expect(claimId).toMatch(/^ccl_[0-9a-f]{32}$/u);
      const after = await writtenFacts(owner);
      expect(after.claims).toEqual([
        matching.objectContaining({ claim_id: claimId, state: 'active', ended_at: null }),
      ]);
      expect(await requestRow(owner, request.requestId)).toEqual({
        state: 'pending',
        active_claim_id: claimId,
        version: request.version,
      });
      expect(after.bindings.slice(before.bindings.length)).toEqual([
        matching.objectContaining({
          principal_kind: 'human',
          principal_id: 'human-1',
          workspace_id: workspaceId,
          operation_id: 'connections.enrollment-request.claim',
          operation_contract_digest: claimContractDigest,
          idempotency_key: 'claim-1',
          target_kind: 'claim',
          target_id: claimId,
          caller_request_id: 'caller-request-claim',
        }),
      ]);
      expect((await owner.auditRecords()).slice(before.audit.length)).toEqual([
        matching.objectContaining({
          scope: workspaceId,
          eventType: CONNECTIONS_AUDIT_EVENTS.claimCreated,
          actorId: 'human-1',
          evidence: {
            claimId,
            requestId: request.requestId,
            state: 'active',
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        }),
      ]);
    });
  });
});

describe('connections enrollment claim idempotency', () => {
  it('a repeated claim with the same key returns the same claim as replayed and writes nothing more', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const first = await claimAs(owner, human, request.requestId, 'claim-repeat');
      if (first.kind !== 'claimed') throw new Error('expected claimed');
      const before = await writtenFacts(owner);

      expect(await claimAs(owner, human, request.requestId, 'claim-repeat')).toEqual({
        kind: 'replayed',
        claim: first.claim,
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a claim key reused for another request is an idempotency conflict and writes nothing', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const other = await pendingRequest(owner);
      await claimAs(owner, human, request.requestId, 'claim-reused');
      const before = await writtenFacts(owner);

      expect(await claimAs(owner, human, other.requestId, 'claim-reused')).toEqual({
        kind: 'rejected',
        reason: 'idempotency_conflict',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a decline that reuses the idempotency key and contract digest of a claim on the same request is an idempotency conflict and writes nothing', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const shared = {
        principal: human,
        requestId: request.requestId,
        idempotencyKey: 'claim-then-decline',
        callerRequestId: 'caller-request-claim',
        operationContractDigest: 'f'.repeat(64),
      };
      expect((await Effect.runPromise(owner.claims.claim(shared))).kind).toBe('claimed');
      const before = await writtenFacts(owner);

      expect(await Effect.runPromise(owner.requests.decline(shared))).toEqual({
        kind: 'rejected',
        reason: 'idempotency_conflict',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a claim that reuses the idempotency key and contract digest of a decline on the same request is an idempotency conflict and writes nothing', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const shared = {
        principal: human,
        requestId: request.requestId,
        idempotencyKey: 'decline-then-claim',
        callerRequestId: 'caller-request-decline',
        operationContractDigest: 'f'.repeat(64),
      };
      expect((await Effect.runPromise(owner.requests.decline(shared))).kind).toBe('declined');
      const before = await writtenFacts(owner);

      expect(await Effect.runPromise(owner.claims.claim(shared))).toEqual({
        kind: 'rejected',
        reason: 'idempotency_conflict',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a replayed claim that has since expired on trusted time reads as expired', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const first = await claimAs(owner, human, request.requestId, 'claim-late-replay');
      if (first.kind !== 'claimed') throw new Error('expected claimed');
      owner.setClock(trustedAt(startMilliseconds + tenMinutes));

      expect(await claimAs(owner, human, request.requestId, 'claim-late-replay')).toEqual({
        kind: 'replayed',
        claim: { ...first.claim, state: 'expired' },
      });
    });
  });
});

describe('connections enrollment claim exclusivity', () => {
  it('two sessions that claim one request at the same time over separate database connections get exactly one claimed and one already_claimed', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);

      const results = await Promise.all([
        claimAs(owner, human, request.requestId),
        Effect.runPromise(
          owner.claimsOnSecondConnection.claim(claimInput(otherSession, request.requestId)),
        ),
      ]);

      expect(results.map((result) => result.kind).sort()).toEqual(['claimed', 'rejected']);
      expect(results.filter((result) => result.kind === 'rejected')).toEqual([
        { kind: 'rejected', reason: 'already_claimed' },
      ]);
      expect(await rowsOf(owner, claimsTable)).toHaveLength(1);
    });
  });

  it('a second claim by the same session on an actively claimed request is already_claimed and writes nothing', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      await claimedBy(owner, human, request.requestId);
      const before = await writtenFacts(owner);

      expect(await claimAs(owner, human, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'already_claimed',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });
});

describe('connections enrollment claim visibility', () => {
  it.each([
    { name: "an agent's claim", principal: agent },
    { name: 'a claim by a human in another workspace', principal: otherWorkspaceHuman },
  ] satisfies readonly { readonly name: string; readonly principal: ConnectionsPrincipal }[])(
    '$name on a pending request returns unknown and writes nothing',
    async (example) => {
      await withOwner(async (owner) => {
        const request = await pendingRequest(owner);
        const before = await writtenFacts(owner);

        expect(await claimAs(owner, example.principal, request.requestId)).toEqual({
          kind: 'rejected',
          reason: 'unknown',
        });
        expect(await writtenFacts(owner)).toEqual(before);
      });
    },
  );

  it('a claim on a missing or malformed request identifier returns unknown', async () => {
    await withOwner(async (owner) => {
      expect(await claimAs(owner, human, `cer_${'f'.repeat(32)}`)).toEqual({
        kind: 'rejected',
        reason: 'unknown',
      });
      expect(await claimAs(owner, human, 'cer_not-an-id')).toEqual({
        kind: 'rejected',
        reason: 'unknown',
      });
      expect(await rowsOf(owner, claimsTable)).toEqual([]);
    });
  });
});

describe('connections enrollment claim on a request that is no longer pending', () => {
  it('a claim on a withdrawn request returns not_pending and writes nothing', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      await decide(owner, 'withdraw', agent, request.requestId);
      const before = await writtenFacts(owner);

      expect(await claimAs(owner, human, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'not_pending',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('a claim on a pending request past its expiry records the request expiry, creates no claim, and returns not_pending', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner, 60_000);
      owner.setClock(trustedAt(startMilliseconds + 60_000));
      const before = await writtenFacts(owner);

      expect(await claimAs(owner, human, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'not_pending',
      });
      expect(await requestRow(owner, request.requestId)).toEqual({
        state: 'expired',
        active_claim_id: null,
        version: 2,
      });
      const after = await writtenFacts(owner);
      expect(after.claims).toEqual([]);
      expect(after.bindings).toEqual(before.bindings);
      expect((await owner.auditRecords()).slice(before.audit.length)).toEqual([
        matching.objectContaining({
          scope: workspaceId,
          eventType: CONNECTIONS_AUDIT_EVENTS.requestExpired,
          actorId: null,
          evidence: matching.objectContaining({ requestId: request.requestId, state: 'expired' }),
        }),
      ]);
    });
  });
});

describe('connections enrollment claim validity', () => {
  it('an active claim is valid for its own session on its own request in the current admission epoch until ten minutes pass', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const claim = await claimedBy(owner, human, request.requestId);

      expect(
        await validate(owner, {
          claimId: claim.claimId,
          requestId: request.requestId,
          principal: human,
          nowMilliseconds: startMilliseconds + tenMinutes - 1,
        }),
      ).toEqual({ kind: 'valid', claim });
    });
  });

  it.each([
    { name: 'another session of the same human', principal: otherSession },
    { name: 'another human', principal: otherHuman },
  ])('the claim is claim_not_owned for $name', async (example) => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const claim = await claimedBy(owner, human, request.requestId);

      expect(
        await validate(owner, {
          claimId: claim.claimId,
          requestId: request.requestId,
          principal: example.principal,
          nowMilliseconds: startMilliseconds,
        }),
      ).toEqual({ kind: 'invalid', reason: 'claim_not_owned' });
    });
  });

  const noLongerLive = [
    { liveness: 'in a different admission epoch, as after a restart', epochOffset: 1, elapsed: 0 },
    {
      liveness: 'once ten minutes of trusted time have passed',
      epochOffset: 0,
      elapsed: tenMinutes,
    },
  ];

  const holders = [
    { holder: 'its own session', principal: human, reason: 'claim_expired' },
    {
      holder: 'another session of the same human',
      principal: otherSession,
      reason: 'claim_expired',
    },
    { holder: 'another human', principal: otherHuman, reason: 'claim_not_owned' },
  ];

  it.each(noLongerLive.flatMap((row) => holders.map((holder) => ({ ...row, ...holder }))))(
    'a claim that is no longer live $liveness is $reason for $holder',
    async (example) => {
      await withOwner(async (owner) => {
        const request = await pendingRequest(owner);
        const claim = await claimedBy(owner, human, request.requestId);

        expect(
          await validate(owner, {
            claimId: claim.claimId,
            requestId: request.requestId,
            principal: example.principal,
            admissionEpoch: admissionEpoch + example.epochOffset,
            nowMilliseconds: startMilliseconds + example.elapsed,
          }),
        ).toEqual({ kind: 'invalid', reason: example.reason });
      });
    },
  );

  const endedAt = '2026-10-24T12:05:00.000Z';
  type ClaimEnding = (
    context: TransactionContext,
    owner: Owner,
    claimId: ReturnType<typeof claimIdOf>,
  ) => unknown;
  const releasedTo =
    (to: 'expired' | 'released'): ClaimEnding =>
    (context, owner, claimId) =>
      releaseEnrollmentClaim(context, { access: owner.access, claimId, to, recordedAt: endedAt });
  const consumed: ClaimEnding = (context, owner, claimId) =>
    consumeEnrollmentClaim(context, { access: owner.access, claimId, recordedAt: endedAt });

  it.each([
    { ending: 'ended as expired', reason: 'claim_expired', end: releasedTo('expired') },
    { ending: 'released', reason: 'claim_unknown', end: releasedTo('released') },
    { ending: 'consumed', reason: 'claim_unknown', end: consumed },
  ])(
    'a claim $ending is $reason for any session of its human and claim_not_owned for another human',
    async (example) => {
      await withOwner(async (owner) => {
        const request = await pendingRequest(owner);
        const claim = await claimedBy(owner, human, request.requestId);
        await writeWith(owner, (context) => example.end(context, owner, claimIdOf(claim.claimId)));
        const check = (principal: HumanPrincipal) =>
          validate(owner, {
            claimId: claim.claimId,
            requestId: request.requestId,
            principal,
            nowMilliseconds: startMilliseconds,
          });

        expect(await check(human)).toEqual({ kind: 'invalid', reason: example.reason });
        expect(await check(otherSession)).toEqual({ kind: 'invalid', reason: example.reason });
        expect(await check(otherHuman)).toEqual({ kind: 'invalid', reason: 'claim_not_owned' });
      });
    },
  );

  it('a missing claim, a malformed claim identifier, or a claim on another request is claim_unknown', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const other = await pendingRequest(owner);
      const claim = await claimedBy(owner, human, request.requestId);
      const check = (claimId: string, requestId: string) =>
        validate(owner, {
          claimId,
          requestId,
          principal: human,
          nowMilliseconds: startMilliseconds,
        });

      expect(await check(`ccl_${'f'.repeat(32)}`, request.requestId)).toEqual({
        kind: 'invalid',
        reason: 'claim_unknown',
      });
      expect(await check('ccl_not-an-id', request.requestId)).toEqual({
        kind: 'invalid',
        reason: 'claim_unknown',
      });
      expect(await check(claim.claimId, other.requestId)).toEqual({
        kind: 'invalid',
        reason: 'claim_unknown',
      });
    });
  });
});

describe('connections enrollment claim expiry on a new claim', () => {
  it('after ten minutes a second session claims the request, and the first claim reads expired with a workspace-scoped audit record whose actor is null', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const first = await claimedBy(owner, human, request.requestId);
      owner.setClock(trustedAt(startMilliseconds + tenMinutes));
      const before = await writtenFacts(owner);

      const second = await claimAs(owner, otherSession, request.requestId);

      expect(second.kind).toBe('claimed');
      if (second.kind !== 'claimed') return;
      expect(await claimRow(owner, first.claimId)).toEqual({
        state: 'expired',
        ended_at: tenMinutesLater,
      });
      expect(await requestRow(owner, request.requestId)).toEqual({
        state: 'pending',
        active_claim_id: second.claim.claimId,
        version: request.version,
      });
      expect((await owner.auditRecords()).slice(before.audit.length)).toEqual([
        matching.objectContaining({
          scope: workspaceId,
          eventType: CONNECTIONS_AUDIT_EVENTS.claimReleased,
          actorId: null,
          evidence: {
            claimId: first.claimId,
            requestId: request.requestId,
            state: 'expired',
            stendarAttribution: { actorId: null, subjectCredentialIds: [] },
          },
        }),
        matching.objectContaining({
          eventType: CONNECTIONS_AUDIT_EVENTS.claimCreated,
          actorId: 'human-1',
          evidence: matching.objectContaining({ claimId: second.claim.claimId, state: 'active' }),
        }),
      ]);
      expect(
        await validate(owner, {
          claimId: first.claimId,
          requestId: request.requestId,
          principal: human,
          nowMilliseconds: startMilliseconds,
        }),
      ).toEqual({ kind: 'invalid', reason: 'claim_expired' });
    });
  });

  it('a claim from an earlier admission epoch no longer blocks a claim after a restart', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const first = await claimedBy(owner, human, request.requestId);
      const restarted = owner.claimsInEpoch(admissionEpoch + 1);

      const second = await Effect.runPromise(restarted.claim(claimInput(human, request.requestId)));

      expect(second).toMatchObject({
        kind: 'claimed',
        claim: { admissionEpoch: admissionEpoch + 1, state: 'active' },
      });
      expect(await claimRow(owner, first.claimId)).toEqual({
        state: 'expired',
        ended_at: startRecordedAt,
      });
    });
  });
});

describe('connections enrollment claim expiry sweep', () => {
  it('expireDue expires each active claim past ten minutes or from another admission epoch, once, with an audit record each, and leaves a valid claim active', async () => {
    await withOwner(async (owner) => {
      const timedOut = await pendingRequest(owner);
      const restarted = await pendingRequest(owner);
      const stillValid = await pendingRequest(owner);
      const timedOutClaim = await claimedBy(owner, human, timedOut.requestId);
      const earlierEpochClaim = await Effect.runPromise(
        owner.claimsInEpoch(admissionEpoch - 1).claim(claimInput(otherHuman, restarted.requestId)),
      );
      if (earlierEpochClaim.kind !== 'claimed') throw new Error('expected claimed');
      owner.setClock(trustedAt(startMilliseconds + 1_000));
      const validClaim = await claimedBy(owner, otherSession, stillValid.requestId);
      owner.setClock(trustedAt(startMilliseconds + tenMinutes));
      const before = await writtenFacts(owner);

      expect(await Effect.runPromise(owner.claims.expireDue())).toEqual({ expired: 2 });

      expect(await claimRow(owner, timedOutClaim.claimId)).toEqual({
        state: 'expired',
        ended_at: tenMinutesLater,
      });
      expect(await claimRow(owner, earlierEpochClaim.claim.claimId)).toEqual({
        state: 'expired',
        ended_at: tenMinutesLater,
      });
      expect(await claimRow(owner, validClaim.claimId)).toEqual({
        state: 'active',
        ended_at: null,
      });
      expect((await requestRow(owner, timedOut.requestId))?.active_claim_id).toBeNull();
      expect((await requestRow(owner, restarted.requestId))?.active_claim_id).toBeNull();
      expect((await requestRow(owner, stillValid.requestId))?.active_claim_id).toBe(
        validClaim.claimId,
      );
      const released = (await owner.auditRecords()).slice(before.audit.length);
      expect(released).toHaveLength(2);
      expect(
        released.map((record) => [record.eventType, record.scope, record.actorId, record.evidence]),
      ).toEqual(
        matching.arrayContaining(
          [timedOutClaim.claimId, earlierEpochClaim.claim.claimId].map((claimId): unknown[] => [
            CONNECTIONS_AUDIT_EVENTS.claimReleased,
            workspaceId,
            null,
            matching.objectContaining({ claimId, state: 'expired' }),
          ]),
        ),
      );
      expect(await Effect.runPromise(owner.claims.expireDue())).toEqual({ expired: 0 });
    });
  });
});

describe('connections enrollment claims under clock uncertainty', () => {
  it('a claim rejects with clock_uncertain and writes nothing while trusted time is uncertain', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      owner.setClock({ kind: 'clock_uncertain', recordedAt: startRecordedAt });
      const before = await writtenFacts(owner);

      expect(await claimAs(owner, human, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'clock_uncertain',
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it('expireDue expires no claim and writes nothing while trusted time is uncertain', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      await claimedBy(owner, human, request.requestId);
      owner.setClock({ kind: 'clock_uncertain', recordedAt: '2026-10-24T13:00:00.000Z' });
      const before = await writtenFacts(owner);

      expect(await Effect.runPromise(owner.claims.expireDue())).toEqual({ expired: 0 });
      expect(await Effect.runPromise(owner.claimsInEpoch(admissionEpoch + 1).expireDue())).toEqual({
        expired: 0,
      });
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });
});

describe('connections request decisions and expiry end an active claim', () => {
  it.each([
    { decision: 'withdraw', principal: agent, state: 'withdrawn' },
    { decision: 'decline', principal: otherHuman, state: 'declined' },
  ] satisfies readonly {
    readonly decision: 'withdraw' | 'decline';
    readonly principal: ConnectionsPrincipal;
    readonly state: string;
  }[])(
    '$decision of a claimed request ends the claim as released in the same transaction and writes only the request audit record',
    async (example) => {
      await withOwner(async (owner) => {
        const request = await pendingRequest(owner);
        const claim = await claimedBy(owner, human, request.requestId);
        owner.setClock(trustedAt(startMilliseconds + 1_000));
        const before = await writtenFacts(owner);

        const result = await decide(owner, example.decision, example.principal, request.requestId);

        expect(result).toMatchObject({
          request: { state: example.state, activeClaimId: null, version: request.version + 1 },
        });
        expect(await claimRow(owner, claim.claimId)).toEqual({
          state: 'released',
          ended_at: '2026-10-24T12:00:01.000Z',
        });
        expect(await requestRow(owner, request.requestId)).toEqual({
          state: example.state,
          active_claim_id: null,
          version: request.version + 1,
        });
        expect(
          (await owner.auditRecords()).slice(before.audit.length).map((record) => record.eventType),
        ).toEqual([
          example.decision === 'withdraw'
            ? CONNECTIONS_AUDIT_EVENTS.requestWithdrawn
            : CONNECTIONS_AUDIT_EVENTS.requestDeclined,
        ]);
        expect(
          await validate(owner, {
            claimId: claim.claimId,
            requestId: request.requestId,
            principal: human,
            nowMilliseconds: startMilliseconds + 1_000,
          }),
        ).toEqual({ kind: 'invalid', reason: 'claim_unknown' });
      });
    },
  );

  it('the request expiry sweep ends the active claim of a claimed request as expired in the same transaction and writes only the request audit record', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner, 60_000);
      const claim = await claimedBy(owner, human, request.requestId);
      owner.setClock(trustedAt(startMilliseconds + 60_000));
      const before = await writtenFacts(owner);

      expect(await Effect.runPromise(owner.requests.expireDue())).toEqual({ expired: 1 });

      expect(await claimRow(owner, claim.claimId)).toEqual({
        state: 'expired',
        ended_at: '2026-10-24T12:01:00.000Z',
      });
      expect(await requestRow(owner, request.requestId)).toEqual({
        state: 'expired',
        active_claim_id: null,
        version: request.version + 1,
      });
      expect(
        (await owner.auditRecords()).slice(before.audit.length).map((record) => record.eventType),
      ).toEqual([CONNECTIONS_AUDIT_EVENTS.requestExpired]);
    });
  });

  it('a claim on an overdue claimed request expires the request and its claim and returns not_pending', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner, 60_000);
      const claim = await claimedBy(owner, human, request.requestId);
      owner.setClock(trustedAt(startMilliseconds + 60_000));
      const before = await writtenFacts(owner);

      expect(await claimAs(owner, otherSession, request.requestId)).toEqual({
        kind: 'rejected',
        reason: 'not_pending',
      });
      expect(await claimRow(owner, claim.claimId)).toEqual({
        state: 'expired',
        ended_at: '2026-10-24T12:01:00.000Z',
      });
      expect(await requestRow(owner, request.requestId)).toEqual({
        state: 'expired',
        active_claim_id: null,
        version: request.version + 1,
      });
      const after = await writtenFacts(owner);
      expect(after.claims).toHaveLength(1);
      expect(
        (await owner.auditRecords()).slice(before.audit.length).map((record) => record.eventType),
      ).toEqual([CONNECTIONS_AUDIT_EVENTS.requestExpired]);
    });
  });
});

const injectFault = (owner: Owner, sql: string): Promise<void> =>
  Effect.runPromise(
    owner.resource.write((context) =>
      Effect.sync(() => owner.resource.writeTransaction(context).execute(sql)),
    ),
  );

const faultTrigger = (
  name: string,
  statement: string,
  table: string,
  condition: string | null = null,
): string =>
  `CREATE TRIGGER ${name} BEFORE ${statement} ON ${table}${condition === null ? '' : ` WHEN ${condition}`} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`;

const failureText = (failure: unknown): string => {
  const parts: string[] = [];
  let current: unknown = failure;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    parts.push(current.message, current.name);
    current = current.cause;
  }
  return parts.join(' ');
};

const failureOf = (program: Effect.Effect<unknown, unknown>): Promise<string> =>
  Effect.runPromise(program).then(
    (value) => `unexpected success ${JSON.stringify(value)}`,
    (failure: unknown) => failureText(failure),
  );

describe('connections enrollment claim storage faults', () => {
  it.each([
    { participant: 'the claim insert', table: claimsTable, statement: 'INSERT' },
    { participant: 'the request update', table: requestsTable, statement: 'UPDATE' },
    { participant: 'the idempotency binding', table: bindingsTable, statement: 'INSERT' },
    { participant: 'the audit append', table: auditTable, statement: 'INSERT' },
  ])('a storage fault at $participant leaves no row from the claim transition', async (fault) => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const before = await writtenFacts(owner);
      await injectFault(owner, faultTrigger('claim_fault', fault.statement, fault.table));

      expect(await failureOf(owner.claims.claim(claimInput(human, request.requestId)))).toContain(
        'injected storage fault',
      );
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });

  it.each([
    {
      participant: 'the expired claim update',
      table: claimsTable,
      statement: 'UPDATE',
      condition: null,
    },
    {
      participant: 'the request detach',
      table: requestsTable,
      statement: 'UPDATE',
      condition: 'NEW.active_claim_id IS NULL',
    },
    {
      participant: 'the claim release audit append',
      table: auditTable,
      statement: 'INSERT',
      condition: `NEW.event_type = '${CONNECTIONS_AUDIT_EVENTS.claimReleased}'`,
    },
    {
      participant: 'the new claim audit append',
      table: auditTable,
      statement: 'INSERT',
      condition: `NEW.event_type = '${CONNECTIONS_AUDIT_EVENTS.claimCreated}'`,
    },
  ])(
    'a storage fault at $participant keeps the expired claim active and creates no new claim',
    async (fault) => {
      await withOwner(async (owner) => {
        const request = await pendingRequest(owner);
        const first = await claimedBy(owner, human, request.requestId);
        owner.setClock(trustedAt(startMilliseconds + tenMinutes));
        const before = await writtenFacts(owner);
        await injectFault(
          owner,
          faultTrigger('release_fault', fault.statement, fault.table, fault.condition),
        );

        expect(
          await failureOf(owner.claims.claim(claimInput(otherSession, request.requestId))),
        ).toContain('injected storage fault');
        expect(await writtenFacts(owner)).toEqual(before);
        expect(await claimRow(owner, first.claimId)).toEqual({ state: 'active', ended_at: null });
      });
    },
  );

  it.each(
    (
      [
        { decision: 'withdraw', principal: agent, contractDigest: withdrawContractDigest },
        { decision: 'decline', principal: otherHuman, contractDigest: declineContractDigest },
      ] as const
    ).flatMap((decision) =>
      [
        {
          participant: 'the claim release',
          table: claimsTable,
          statement: 'UPDATE',
          condition: null,
        },
        {
          participant: 'the request detach',
          table: requestsTable,
          statement: 'UPDATE',
          condition: 'NEW.active_claim_id IS NULL AND NEW.state = OLD.state',
        },
        {
          participant: 'the request update',
          table: requestsTable,
          statement: 'UPDATE',
          condition: 'NEW.state <> OLD.state',
        },
        {
          participant: 'the audit append',
          table: auditTable,
          statement: 'INSERT',
          condition: null,
        },
      ].map((fault) => ({ ...decision, ...fault })),
    ),
  )(
    'a storage fault at $participant of a $decision leaves the request pending with its claim active',
    async (fault) => {
      await withOwner(async (owner) => {
        const request = await pendingRequest(owner);
        const claim = await claimedBy(owner, human, request.requestId);
        const before = await writtenFacts(owner);
        await injectFault(
          owner,
          faultTrigger('decision_fault', fault.statement, fault.table, fault.condition),
        );

        expect(
          await failureOf(
            owner.requests[fault.decision]({
              principal: fault.principal,
              idempotencyKey: 'decision-fault',
              callerRequestId: 'caller-request-3',
              operationContractDigest: fault.contractDigest,
              requestId: request.requestId,
            }),
          ),
        ).toContain('injected storage fault');
        expect(await writtenFacts(owner)).toEqual(before);
        expect(await requestRow(owner, request.requestId)).toEqual({
          state: 'pending',
          active_claim_id: claim.claimId,
          version: request.version,
        });
      });
    },
  );

  it('a storage fault at the second expiry leaves neither claim expiry from the sweep', async () => {
    await withOwner(async (owner) => {
      const firstRequest = await pendingRequest(owner);
      const secondRequest = await pendingRequest(owner);
      await claimedBy(owner, human, firstRequest.requestId);
      owner.setClock(trustedAt(startMilliseconds + 1_000));
      const second = await claimedBy(owner, otherHuman, secondRequest.requestId);
      owner.setClock(trustedAt(startMilliseconds + 2 * tenMinutes));
      const before = await writtenFacts(owner);
      await injectFault(
        owner,
        faultTrigger('sweep_fault', 'UPDATE', claimsTable, `OLD.claim_id = '${second.claimId}'`),
      );

      expect(await failureOf(owner.claims.expireDue())).toContain('injected storage fault');
      expect(await writtenFacts(owner)).toEqual(before);
    });
  });
});

const writeWith = <A>(owner: Owner, operation: (context: TransactionContext) => A): Promise<A> =>
  Effect.runPromise(owner.resource.write((context) => Effect.sync(() => operation(context))));

const claimIdOf = (claimId: string) => EnrollmentClaimIdSchema.parse(claimId);
const requestIdOf = (requestId: string) => EnrollmentRequestIdSchema.parse(requestId);
const strangerClaimId = claimIdOf(`ccl_${'e'.repeat(32)}`);

describe('connections enrollment claim participants', () => {
  it('consumeEnrollmentClaim moves an active claim to consumed with its end time and appends no audit record', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const claim = await claimedBy(owner, human, request.requestId);
      const auditBefore = await rowsOf(owner, auditTable);

      const consumed = await writeWith(owner, (context) =>
        consumeEnrollmentClaim(context, {
          access: owner.access,
          claimId: claimIdOf(claim.claimId),
          recordedAt: '2026-10-24T12:05:00.000Z',
        }),
      );

      expect(consumed).toEqual({
        ...claim,
        state: 'consumed',
        endedAt: '2026-10-24T12:05:00.000Z',
      });
      expect(await claimRow(owner, claim.claimId)).toEqual({
        state: 'consumed',
        ended_at: '2026-10-24T12:05:00.000Z',
      });
      expect(await rowsOf(owner, auditTable)).toEqual(auditBefore);
    });
  });

  it('a claim that is no longer active cannot be consumed or released again', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const claim = await claimedBy(owner, human, request.requestId);
      await decide(owner, 'decline', human, request.requestId);
      const claimId = claimIdOf(claim.claimId);
      const recordedAt = '2026-10-24T12:05:00.000Z';

      await expect(
        writeWith(owner, (context) =>
          consumeEnrollmentClaim(context, { access: owner.access, claimId, recordedAt }),
        ),
      ).rejects.toThrow(TypeError);
      await expect(
        writeWith(owner, (context) =>
          releaseEnrollmentClaim(context, {
            access: owner.access,
            claimId,
            to: 'expired',
            recordedAt,
          }),
        ),
      ).rejects.toThrow(TypeError);
      expect(await claimRow(owner, claim.claimId)).toEqual({
        state: 'released',
        ended_at: startRecordedAt,
      });
    });
  });

  it.each([
    { name: 'attaching a second claim', participant: attachEnrollmentClaim },
    { name: 'detaching a claim the request does not name', participant: detachEnrollmentClaim },
  ])(
    '$name on a claimed request throws and leaves its claim and version unchanged',
    async (example) => {
      await withOwner(async (owner) => {
        const request = await pendingRequest(owner);
        const claim = await claimedBy(owner, human, request.requestId);

        await expect(
          writeWith(owner, (context) =>
            example.participant(context, {
              access: owner.access,
              requestId: requestIdOf(request.requestId),
              claimId: strangerClaimId,
            }),
          ),
        ).rejects.toThrow(TypeError);
        expect(await requestRow(owner, request.requestId)).toEqual({
          state: 'pending',
          active_claim_id: claim.claimId,
          version: request.version,
        });
      });
    },
  );

  it('a request that is no longer pending cannot take a claim', async () => {
    await withOwner(async (owner) => {
      const withdrawn = await pendingRequest(owner);
      await decide(owner, 'withdraw', agent, withdrawn.requestId);

      await expect(
        writeWith(owner, (context) =>
          attachEnrollmentClaim(context, {
            access: owner.access,
            requestId: requestIdOf(withdrawn.requestId),
            claimId: strangerClaimId,
          }),
        ),
      ).rejects.toThrow(TypeError);
      expect(await requestRow(owner, withdrawn.requestId)).toEqual({
        state: 'withdrawn',
        active_claim_id: null,
        version: withdrawn.version + 1,
      });
    });
  });
});

describe('connections enrollment claim audit records', () => {
  it('every claim audit record carries its request workspace as scope and only the claim evidence fields, without the session', async () => {
    await withOwner(async (owner) => {
      const request = await pendingRequest(owner);
      const otherWorkspaceRequest = await Effect.runPromise(
        owner.requests.create({
          principal: otherWorkspaceHuman,
          idempotencyKey: nextKey(),
          callerRequestId: 'caller-request-1',
          operationContractDigest: createContractDigest,
          connectorId: exampleConnectorId,
          rail: 'live_rail',
          kind: 'new_connection',
          targetConnectionId: null,
        }),
      );
      if (otherWorkspaceRequest.kind !== 'created') throw new Error('expected created');
      await claimedBy(owner, human, request.requestId);
      await claimedBy(owner, otherWorkspaceHuman, otherWorkspaceRequest.request.requestId);
      owner.setClock(trustedAt(startMilliseconds + tenMinutes));
      await Effect.runPromise(owner.claims.expireDue());

      const claimRecords = (await owner.auditRecords()).filter(
        (record) =>
          record.eventType === CONNECTIONS_AUDIT_EVENTS.claimCreated ||
          record.eventType === CONNECTIONS_AUDIT_EVENTS.claimReleased,
      );
      const workspaces = new Map<unknown, string>([
        [request.requestId, workspaceId],
        [otherWorkspaceRequest.request.requestId, otherWorkspaceId],
      ]);
      expect(claimRecords).toHaveLength(4);
      for (const record of claimRecords) {
        expect(record.evidence).toEqual({
          claimId: matching.stringMatching(/^ccl_[0-9a-f]{32}$/u),
          requestId: matching.any(String),
          state: record.eventType === CONNECTIONS_AUDIT_EVENTS.claimCreated ? 'active' : 'expired',
          stendarAttribution: { actorId: record.actorId, subjectCredentialIds: [] },
        });
        const evidenceRequestId =
          typeof record.evidence === 'object' &&
          record.evidence !== null &&
          'requestId' in record.evidence
            ? record.evidence.requestId
            : undefined;
        expect(record.scope).toBe(workspaces.get(evidenceRequestId));
        expect(JSON.stringify(record)).not.toContain('session-');
      }
    });
  });
});
