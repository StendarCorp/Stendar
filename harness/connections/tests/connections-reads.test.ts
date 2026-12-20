import {
  ownerGrant,
  recordFixtureOwnerWithMember,
} from '../../../control/tests/support/owner-decision.js';
import { createHash, generateKeyPairSync } from 'node:crypto';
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
import type { ConnectorDefinition } from '@stendar/control/connectors';
import type { TransactionContext } from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  makeConnectionReads,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  makeFulfillment,
  makeSecretEffects,
  type ConnectionReads,
  type ConnectionsPersistenceAccess,
} from '@stendar/connections/assembly';
import type {
  ConnectionEnrollmentVerifier,
  ConnectionListPosition,
  ConnectionRecord,
  ConnectionsPrincipal,
  ConnectionsTrustedNow,
  EnrollmentVerification,
} from '@stendar/connections';
import { createProtectedSecretCustodyResource } from '@stendar/control/resources/protected-secret-custody';
import { protectedSecretFileStore } from '../../../control/tests/support/protected-secret-file-store.js';
import {
  openSqliteTestDatabase,
  type SqliteTestDatabase,
} from '../../../control/tests/support/sqlite-test-database.js';

type HumanPrincipal = Extract<ConnectionsPrincipal, { kind: 'human' }>;
type Verified = Extract<EnrollmentVerification, { kind: 'verified' }>;

interface Owner {
  readonly reads: ConnectionReads;
  readonly resource: SqliteTestDatabase;
  readonly enroll: (input: {
    readonly human: HumanPrincipal;
    readonly portfolioUuid: string;
    readonly recordedAt: string;
    readonly label?: string;
    readonly canTrade?: boolean;
    readonly canTransfer?: boolean;
  }) => Promise<ConnectionRecord>;
}

const directories: string[] = [];
const connectorId = 'example-exchange';
const connectorRevision = 4;
const admissionEpoch = 3;
const keyName = 'organizations/org-614/apiKeys/key-614';
const startRecordedAt = '2026-10-29T12:00:00.000Z';
const startMilliseconds = Date.parse(startRecordedAt);
const portfolioA1 = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const portfolioA2 = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const portfolioA3 = '9c5b94b1-35ad-49bb-b118-8e8fc24abf80';
const portfolioB1 = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

const humanA: HumanPrincipal = {
  kind: 'human',
  humanId: 'human-a',
  sessionId: 'session-a',
  workspaceId: 'workspace-a',
};
const humanB: HumanPrincipal = {
  kind: 'human',
  humanId: 'human-b',
  sessionId: 'session-b',
  workspaceId: 'workspace-b',
};
const agentA: ConnectionsPrincipal = {
  kind: 'agent',
  principalId: 'agent-a',
  workspaceId: 'workspace-a',
};
const automationA: ConnectionsPrincipal = {
  kind: 'automation',
  principalId: 'automation-a',
  workspaceId: 'workspace-a',
};
const agentB: ConnectionsPrincipal = {
  kind: 'agent',
  principalId: 'agent-b',
  workspaceId: 'workspace-b',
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
  ],
  enrollmentVerification: { procedureId: 'key_permissions' },
  observationCapabilities: ['balance_snapshot'],
  liveCapabilityEvidence: [],
};

const trustedAt = (recordedAt: string): ConnectionsTrustedNow => ({
  kind: 'trusted',
  nowMilliseconds: Date.parse(recordedAt),
  recordedAt,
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

const generatedP256Pem = (): string =>
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString();

let sequence = 0;
const nextKey = (prefix: string): string => {
  sequence += 1;
  return `${prefix}-${String(sequence)}`;
};

const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex');

const withOwner = async <A>(operation: (owner: Owner) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-reads-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const custody = createProtectedSecretCustodyResource(
    protectedSecretFileStore(join(directory, 'secrets.json')),
  );
  let now = trustedAt(startRecordedAt);
  let verification: Verified | null = null;
  const verifier: ConnectionEnrollmentVerifier = {
    connectorId,
    verify: () => {
      if (verification === null) throw new Error('no verification scripted');
      return Effect.succeed(verification);
    },
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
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
        const requests = makeEnrollmentRequests({
          ...ports,
          lineageRails: ['live_rail'],
          definitions: [definition],
        });
        const claims = makeEnrollmentClaims({ ...ports, admissionEpoch });
        const fulfillment = makeFulfillment({
          ...ports,
          admissionEpoch,
          lineageRails: ['live_rail'],
          definitions: [definition],
          custody,
          secretEffects: makeSecretEffects({ ...ports, custody }),
          verifiers: [verifier],
        });
        const enroll: Owner['enroll'] = async (input) => {
          now = trustedAt(input.recordedAt);
          verification = {
            kind: 'verified',
            providerAccountRef: input.portfolioUuid,
            accountKind: 'DEFAULT',
            booksAccountId: `coinbase:live:${input.portfolioUuid}`,
            settlementAsset: 'USDC',
            permissions: {
              canView: true,
              canTrade: input.canTrade ?? true,
              canTransfer: input.canTransfer ?? false,
            },
          };
          const created = await Effect.runPromise(
            requests.create({
              principal: input.human,
              kind: 'new_connection',
              targetConnectionId: null,
              connectorId,
              rail: 'live_rail',
              ...(input.label === undefined ? {} : { label: input.label }),
              idempotencyKey: nextKey('create'),
              callerRequestId: 'caller-create',
              operationContractDigest: digestOf('create'),
            }),
          );
          if (created.kind !== 'created')
            throw new Error(`expected a request, got ${created.kind}`);
          const claimed = await Effect.runPromise(
            claims.claim({
              principal: input.human,
              requestId: created.request.requestId,
              idempotencyKey: nextKey('claim'),
              callerRequestId: 'caller-claim',
              operationContractDigest: digestOf('claim'),
              grant: ownerGrant('human-1', 'fixture.grant'),
            }),
          );
          if (claimed.kind !== 'claimed') throw new Error(`expected a claim, got ${claimed.kind}`);
          const fulfilled = await Effect.runPromise(
            fulfillment.fulfill({
              principal: input.human,
              requestId: created.request.requestId,
              claimId: claimed.claim.claimId,
              keyName,
              privateKeyPem: generatedP256Pem(),
              idempotencyKey: nextKey('fulfill'),
              callerRequestId: 'caller-fulfill',
              operationContractDigest: digestOf('fulfill'),
              confirmedSettlementAsset: null,
              acceptWithdrawalRisk: input.canTransfer === true,
              grant: ownerGrant('human-1', 'fixture.grant'),
            }),
          );
          if (fulfilled.kind !== 'fulfilled') {
            throw new Error(`expected a connection, got ${JSON.stringify(fulfilled)}`);
          }
          return fulfilled.connection;
        };
        return yield* Effect.promise(() =>
          operation({ reads: makeConnectionReads({ resource, access }), resource, enroll }),
        );
      }),
    ),
  );
};

const readAs = (owner: Owner, principal: ConnectionsPrincipal, connectionId: string) =>
  Effect.runPromise(owner.reads.read({ principal, connectionId }));

const currentVersionOf = (owner: Owner, connectionId: string) =>
  Effect.runPromise(owner.reads.currentVersion({ connectionId }));

const disconnectInStorage = (owner: Owner, connectionId: string, recordedAt: string) =>
  Effect.runPromise(
    owner.resource.write((context) =>
      Effect.sync(() =>
        owner.resource
          .writeTransaction(context)
          .execute(
            "UPDATE stendar_connections_records SET state = 'disconnected', version = 2, updated_at = ? WHERE connection_id = ?",
            [recordedAt, connectionId],
          ),
      ),
    ),
  );

interface EnrolledDefaults {
  readonly connectionId: string;
  readonly portfolioUuid: string;
  readonly recordedAt: string;
}

const expectedAgentView = (connection: EnrolledDefaults) => ({
  connectionId: connection.connectionId,
  connectorId,
  connectorRevision,
  rail: 'live_rail',
  state: 'active',
  blockedReason: null,
  providerAccountRef: connection.portfolioUuid,
  accountKind: 'DEFAULT',
  accountId: `coinbase:live:${connection.portfolioUuid}`,
  settlementAsset: 'USDC',
  canTrade: true,
  version: 1,
});

const expectedHumanView = (connection: EnrolledDefaults) => ({
  connectionId: connection.connectionId,
  workspaceId: 'workspace-a',
  connectorId,
  connectorRevision,
  rail: 'live_rail',
  label: null,
  state: 'active',
  blockedReason: null,
  accountBinding: {
    providerAccountRef: connection.portfolioUuid,
    accountKind: 'DEFAULT',
    booksAccountId: `coinbase:live:${connection.portfolioUuid}`,
  },
  settlementAsset: 'USDC',
  credential: { algorithm: 'ecdsa-p256' },
  permissions: {
    canView: true,
    canTrade: true,
    canTransfer: false,
    observedAt: connection.recordedAt,
  },
  warnings: ['shared_key_risk'],
  transferOverride: false,
  observation: {
    connectionId: connection.connectionId,
    health: 'unobserved',
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureReason: null,
    consecutiveFailures: 0,
    nextRunAtMilliseconds: null,
    refreshRequestedAtMilliseconds: Date.parse(connection.recordedAt),
    updatedAt: connection.recordedAt,
  },
  createdAt: connection.recordedAt,
  updatedAt: connection.recordedAt,
  version: 1,
});

const listAs = (
  owner: Owner,
  principal: ConnectionsPrincipal,
  after: ConnectionListPosition | null,
  limit: number,
) => Effect.runPromise(owner.reads.list({ principal, after, limit }));

const pagesOfOne = async (owner: Owner, principal: ConnectionsPrincipal) => {
  const pages: Awaited<ReturnType<typeof listAs>>[] = [];
  let after: ConnectionListPosition | null = null;
  do {
    const page = await listAs(owner, principal, after, 1);
    pages.push(page);
    after = page.next;
  } while (after !== null && pages.length <= 10);
  return pages;
};

const enrollThreeInA = async (
  owner: Owner,
): Promise<readonly [ConnectionRecord, ConnectionRecord, ConnectionRecord]> => [
  await owner.enroll({ human: humanA, portfolioUuid: portfolioA1, recordedAt: startRecordedAt }),
  await owner.enroll({
    human: humanA,
    portfolioUuid: portfolioA2,
    recordedAt: '2026-10-29T12:05:00.000Z',
  }),
  await owner.enroll({
    human: humanA,
    portfolioUuid: portfolioA3,
    recordedAt: '2026-10-29T12:10:00.000Z',
  }),
];

describe('connection reads over the real SQLite adapter', () => {
  it('a human reads a connection with its binding, settlement asset, permissions, warnings, and observation status, and the serialized view holds no handle, key name, or fingerprint', async () => {
    await withOwner(async (owner) => {
      const connection = await owner.enroll({
        human: humanA,
        portfolioUuid: portfolioA1,
        recordedAt: startRecordedAt,
        label: 'Trading desk',
        canTransfer: true,
      });

      const result = await readAs(owner, humanA, connection.connectionId);

      expect(result).toEqual({
        kind: 'human',
        connection: {
          connectionId: connection.connectionId,
          workspaceId: 'workspace-a',
          connectorId,
          connectorRevision,
          rail: 'live_rail',
          label: 'Trading desk',
          state: 'active',
          blockedReason: null,
          accountBinding: {
            providerAccountRef: portfolioA1,
            accountKind: 'DEFAULT',
            booksAccountId: `coinbase:live:${portfolioA1}`,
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
          observation: {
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
          },
          createdAt: startRecordedAt,
          updatedAt: startRecordedAt,
          version: 1,
        },
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(connection.credential.handle);
      expect(serialized).not.toContain(keyName);
      expect(serialized).not.toContain(connection.credential.fingerprint);
    });
  });

  it('agents and automation read exactly the agent view fields, with the account a plan names and canTrade from the observed permissions, and no key name, handle, fingerprint, warning, or balance', async () => {
    await withOwner(async (owner) => {
      const trading = await owner.enroll({
        human: humanA,
        portfolioUuid: portfolioA1,
        recordedAt: startRecordedAt,
        label: 'Trading desk',
        canTransfer: true,
      });
      const viewOnly = await owner.enroll({
        human: humanA,
        portfolioUuid: portfolioA2,
        recordedAt: '2026-10-29T12:05:00.000Z',
        canTrade: false,
        canTransfer: true,
      });

      for (const principal of [agentA, automationA]) {
        const tradingResult = await readAs(owner, principal, trading.connectionId);
        const viewOnlyResult = await readAs(owner, principal, viewOnly.connectionId);

        expect(tradingResult).toEqual({
          kind: 'agent',
          connection: {
            connectionId: trading.connectionId,
            connectorId,
            connectorRevision,
            rail: 'live_rail',
            state: 'active',
            blockedReason: null,
            providerAccountRef: portfolioA1,
            accountKind: 'DEFAULT',
            accountId: `coinbase:live:${portfolioA1}`,
            settlementAsset: 'USDC',
            canTrade: true,
            version: 1,
          },
        });
        expect(viewOnlyResult).toEqual({
          kind: 'agent',
          connection: {
            connectionId: viewOnly.connectionId,
            connectorId,
            connectorRevision,
            rail: 'live_rail',
            state: 'active',
            blockedReason: null,
            providerAccountRef: portfolioA2,
            accountKind: 'DEFAULT',
            accountId: `coinbase:live:${portfolioA2}`,
            settlementAsset: 'USDC',
            canTrade: false,
            version: 1,
          },
        });
        for (const [result, connection] of [
          [tradingResult, trading],
          [viewOnlyResult, viewOnly],
        ] as const) {
          const serialized = JSON.stringify(result);
          expect(serialized).not.toContain(connection.credential.handle);
          expect(serialized).not.toContain(keyName);
          expect(serialized).not.toContain(connection.credential.fingerprint);
          expect(serialized).not.toContain('key_can_transfer');
          expect(serialized).not.toContain('shared_key_risk');
          expect(serialized.toLowerCase()).not.toContain('balance');
        }
      }
    });
  });

  it('a connection in another workspace reads as unknown for humans, agents, and automation', async () => {
    await withOwner(async (owner) => {
      const inA = await owner.enroll({
        human: humanA,
        portfolioUuid: portfolioA1,
        recordedAt: startRecordedAt,
      });
      const inB = await owner.enroll({
        human: humanB,
        portfolioUuid: portfolioB1,
        recordedAt: '2026-10-29T12:05:00.000Z',
      });

      for (const principal of [humanB, agentB]) {
        expect(await readAs(owner, principal, inA.connectionId)).toEqual({ kind: 'unknown' });
      }
      for (const principal of [humanA, agentA, automationA]) {
        expect(await readAs(owner, principal, inB.connectionId)).toEqual({ kind: 'unknown' });
      }
    });
  });

  it('a malformed or wrong-prefix connection ID reads as unknown for humans and agents, even when it carries a real connection or handle digest', async () => {
    await withOwner(async (owner) => {
      const connection = await owner.enroll({
        human: humanA,
        portfolioUuid: portfolioA1,
        recordedAt: startRecordedAt,
      });
      const digest = connection.connectionId.slice('con_'.length);
      const hostileIds = [
        `cer_${digest}`,
        `pcr_${digest}`,
        connection.credential.handle,
        connection.connectionId.toUpperCase(),
        `${connection.connectionId} `,
        `${connection.connectionId}0`,
        connection.connectionId.slice(0, -1),
        `con_${digest.slice(0, 31)}%`,
        `' OR connection_id LIKE 'con_%`,
        '',
      ];

      for (const principal of [humanA, agentA]) {
        for (const connectionId of hostileIds) {
          expect(await readAs(owner, principal, connectionId), connectionId).toEqual({
            kind: 'unknown',
          });
        }
      }
    });
  });

  it('listing with limit 1 returns every connection in the workspace once, in creation order, as human views for a human and agent views for agents and automation', async () => {
    await withOwner(async (owner) => {
      const [first, second, third] = await enrollThreeInA(owner);
      const created = [
        {
          connectionId: first.connectionId,
          portfolioUuid: portfolioA1,
          recordedAt: startRecordedAt,
        },
        {
          connectionId: second.connectionId,
          portfolioUuid: portfolioA2,
          recordedAt: '2026-10-29T12:05:00.000Z',
        },
        {
          connectionId: third.connectionId,
          portfolioUuid: portfolioA3,
          recordedAt: '2026-10-29T12:10:00.000Z',
        },
      ];
      const expectedNext = [
        { createdAt: startRecordedAt, connectionId: first.connectionId },
        { createdAt: '2026-10-29T12:05:00.000Z', connectionId: second.connectionId },
        null,
      ];

      const humanPages = await pagesOfOne(owner, humanA);

      expect(humanPages.map((page) => page.kind)).toEqual(['human', 'human', 'human']);
      expect(humanPages.map((page) => page.items)).toEqual(
        created.map((connection) => [expectedHumanView(connection)]),
      );
      expect(humanPages.map((page) => page.next)).toEqual(expectedNext);
      for (const principal of [agentA, automationA]) {
        const agentPages = await pagesOfOne(owner, principal);

        expect(agentPages.map((page) => page.kind)).toEqual(['agent', 'agent', 'agent']);
        expect(agentPages.map((page) => page.items)).toEqual(
          created.map((connection) => [expectedAgentView(connection)]),
        );
        expect(agentPages.map((page) => page.next)).toEqual(expectedNext);
      }
    });
  });

  it("a list, from the start or from an after position crafted from another workspace's connection, never returns another workspace's connections", async () => {
    await withOwner(async (owner) => {
      const [first, second, third] = await enrollThreeInA(owner);
      const inB = await owner.enroll({
        human: humanB,
        portfolioUuid: portfolioB1,
        recordedAt: '2026-10-29T12:02:00.000Z',
      });
      const idsOf = (page: Awaited<ReturnType<typeof listAs>>) =>
        page.items.map((item) => item.connectionId);
      const inAIds = [first, second, third].map((connection) => connection.connectionId);

      for (const principal of [humanA, agentA]) {
        expect((await pagesOfOne(owner, principal)).flatMap(idsOf)).toEqual(inAIds);
        const fromB = await listAs(
          owner,
          principal,
          { createdAt: inB.createdAt, connectionId: inB.connectionId },
          10,
        );
        expect(idsOf(fromB)).toEqual(inAIds.slice(1));
        expect(fromB.next).toBeNull();
      }
      for (const principal of [humanB, agentB]) {
        for (const after of [
          null,
          { createdAt: '', connectionId: '' },
          { createdAt: startRecordedAt, connectionId: first.connectionId },
          { createdAt: "' OR 1=1 --", connectionId: "' OR 1=1 --" },
        ]) {
          const page = await listAs(owner, principal, after, 10);
          expect(idsOf(page), JSON.stringify(after)).toEqual([inB.connectionId]);
          expect(page.next).toBeNull();
        }
      }
    });
  });

  it('currentVersion returns the stored version of a connection, and null for an unknown or malformed ID', async () => {
    await withOwner(async (owner) => {
      const connection = await owner.enroll({
        human: humanA,
        portfolioUuid: portfolioA1,
        recordedAt: startRecordedAt,
      });

      expect(await currentVersionOf(owner, connection.connectionId)).toBe(1);
      await disconnectInStorage(owner, connection.connectionId, '2026-10-29T13:00:00.000Z');
      expect(await currentVersionOf(owner, connection.connectionId)).toBe(2);
      for (const connectionId of [
        `con_${'0'.repeat(32)}`,
        `cer_${connection.connectionId.slice('con_'.length)}`,
        connection.credential.handle,
        '',
      ]) {
        expect(await currentVersionOf(owner, connectionId), connectionId).toBeNull();
      }
    });
  });

  it("positionOf returns a connection's creation time and ID in the caller's workspace, also after it is disconnected, and null for another workspace's connection or an unknown, malformed, or hostile ID", async () => {
    await withOwner(async (owner) => {
      const inA = await owner.enroll({
        human: humanA,
        portfolioUuid: portfolioA1,
        recordedAt: startRecordedAt,
      });
      const inB = await owner.enroll({
        human: humanB,
        portfolioUuid: portfolioB1,
        recordedAt: '2026-10-29T12:02:00.000Z',
      });
      const positionAs = (principal: ConnectionsPrincipal, connectionId: string) =>
        Effect.runPromise(owner.reads.positionOf({ principal, connectionId }));
      const expected = { createdAt: startRecordedAt, connectionId: inA.connectionId };

      for (const principal of [humanA, agentA, automationA]) {
        expect(await positionAs(principal, inA.connectionId)).toEqual(expected);
        expect(await positionAs(principal, inB.connectionId)).toBeNull();
      }
      await disconnectInStorage(owner, inA.connectionId, '2026-10-29T13:00:00.000Z');
      expect(await positionAs(agentA, inA.connectionId)).toEqual(expected);
      for (const principal of [humanB, agentB]) {
        expect(await positionAs(principal, inA.connectionId)).toBeNull();
      }
      const digest = inA.connectionId.slice('con_'.length);
      for (const connectionId of [
        `con_${'0'.repeat(32)}`,
        `cer_${digest}`,
        inA.credential.handle,
        inA.connectionId.toUpperCase(),
        `${inA.connectionId}0`,
        `' OR connection_id LIKE 'con_%`,
        '',
      ]) {
        expect(await positionAs(humanA, connectionId), connectionId).toBeNull();
      }
    });
  });

  it('a disconnected connection stays readable and listed in its workspace for humans and agents', async () => {
    await withOwner(async (owner) => {
      const connection = await owner.enroll({
        human: humanA,
        portfolioUuid: portfolioA1,
        recordedAt: startRecordedAt,
      });
      await disconnectInStorage(owner, connection.connectionId, '2026-10-29T13:00:00.000Z');

      for (const principal of [humanA, agentA]) {
        const read = await readAs(owner, principal, connection.connectionId);
        const page = await listAs(owner, principal, null, 10);

        expect(read.kind === 'unknown' ? null : read.connection).toMatchObject({
          connectionId: connection.connectionId,
          state: 'disconnected',
          version: 2,
        });
        expect(page.items.map((item) => [item.connectionId, item.state])).toEqual([
          [connection.connectionId, 'disconnected'],
        ]);
      }
    });
  });

  it('listing with limit 1 orders connections created at the same moment by connection ID, each once', async () => {
    await withOwner(async (owner) => {
      const sameMoment = [
        await owner.enroll({
          human: humanA,
          portfolioUuid: portfolioA1,
          recordedAt: startRecordedAt,
        }),
        await owner.enroll({
          human: humanA,
          portfolioUuid: portfolioA2,
          recordedAt: startRecordedAt,
        }),
        await owner.enroll({
          human: humanA,
          portfolioUuid: portfolioA3,
          recordedAt: startRecordedAt,
        }),
      ];
      const byConnectionId = sameMoment
        .map((connection) => connection.connectionId)
        .toSorted((left, right) => (left < right ? -1 : 1));

      for (const principal of [humanA, agentA]) {
        const pages = await pagesOfOne(owner, principal);

        expect(pages.map((page) => page.items.map((item) => item.connectionId))).toEqual(
          byConnectionId.map((connectionId) => [connectionId]),
        );
        expect(pages.map((page) => page.next)).toEqual([
          { createdAt: startRecordedAt, connectionId: byConnectionId[0] },
          { createdAt: startRecordedAt, connectionId: byConnectionId[1] },
          null,
        ]);
      }
    });
  });
});
