import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WaitRequestSchema } from '@stendar/client-protocol';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import { DEFAULT_WORKSPACE_ID } from '@stendar/control/identity';
import {
  claimAndFulfill,
  coinbaseConnectorId,
  coinbaseFixtureConfiguration,
  custodyFileProviderHandles,
  freshDurableIdentity,
  generateCoinbaseKey,
  invokeAsAgent,
  invokeAsHuman,
  startFixtureDaemon,
  waitForTrustedTime,
  type DurableIdentity,
  type FixtureDaemon,
  type FixtureSnapshot,
  type GeneratedCoinbaseKey,
} from './connection-lifecycle-harness.ts';
import {
  agentCapabilities,
  authedClient,
  authenticateHuman,
  issueAgentCredential,
  holdFor,
  pinnedClient,
  readCoinbaseFixtureRecord,
  recordOf,
  removeTemporaryLayouts,
  stopDaemonWithDetails,
  temporaryLayout,
  textField,
  type HumanSession,
} from './exchange-lifecycle-harness.ts';
import { matching } from '../matchers.js';
import { lookUntil } from '../../tooling/verify-stendar/src/wait.ts';

const stepTimeoutMilliseconds = 180_000;
const cleanupKillMilliseconds = 30_000;
const agentWaitMilliseconds = 5_000;
const installationLevelEventTypes = [
  'connectors.revision.recorded',
  'connections.secret-effect.recovered',
];
const isM4EventType = (eventType: unknown): boolean =>
  typeof eventType === 'string' &&
  (eventType.startsWith('connections.') ||
    eventType.startsWith('connectors.') ||
    eventType === 'books.connection-observation.published');
const fiberIdlePollMilliseconds = 1_000;
const fiberSettleMilliseconds = 3 * fiberIdlePollMilliseconds;
const observationWaitMilliseconds = 30_000;
const observationPollMilliseconds = 250;
const agentScopes = ['connections:request', 'connections:read'];
const agentConnectionOperationIds = [
  'connections.enrollment-request.create',
  'connections.enrollment-request.list',
  'connections.enrollment-request.read',
  'connections.enrollment-request.withdraw',
  'connections.list',
  'connections.read',
];
const portfolioUuid = '3c9f1a52-7d4e-4b8a-9e61-2f0d8c4b7a13';
const snapshotS1: FixtureSnapshot = [
  { currency: 'USD', available: '120.25', hold: '0' },
  { currency: 'BTC', available: '0.5', hold: '0' },
];
const snapshotS2: FixtureSnapshot = [
  { currency: 'USD', available: '250.5', hold: '10' },
  { currency: 'BTC', available: '0.75', hold: '0' },
];
const snapshotS3: FixtureSnapshot = [
  { currency: 'USD', available: '250.5', hold: '10' },
  { currency: 'BTC', available: '1.25', hold: '0' },
];

interface FlowState {
  key?: GeneratedCoinbaseKey;
  daemon?: FixtureDaemon;
  human?: HumanSession;
  agentSecret?: string;
  auditAtStart?: unknown;
  requestId?: string;
  requestWorkspaceId?: string;
  createdVersion?: number;
  connectionId?: string;
  observedAt?: string;
  balancesAfterS2?: readonly Readonly<Record<string, unknown>>[];
}

const flow: FlowState = {};

const required = <Value>(value: Value | undefined, name: string): Value => {
  if (value === undefined) throw new Error(`an earlier step did not produce ${name}`);
  return value;
};

const daemonOf = () => required(flow.daemon, 'the daemon');
const humanOf = () => required(flow.human, 'the human session');
const agentOf = () => required(flow.agentSecret, 'the agent credential');
const requestIdOf = () => required(flow.requestId, 'the enrollment request');
const keyOf = () => required(flow.key, 'the generated key');
const connectionIdOf = () => required(flow.connectionId, 'the connection');

const expectedBalances = (snapshot: FixtureSnapshot) =>
  snapshot
    .map((account) => ({
      accountId: `coinbase:fixture:${portfolioUuid}`,
      asset: account.currency,
      available: account.available,
      held: account.hold,
      executionPosture: 'verification_fixture',
      bindingId: connectionIdOf(),
    }))
    .sort((left, right) => left.asset.localeCompare(right.asset));

const listBalances = async () => {
  const listed = await asHuman('books.balances.list', {});
  if (listed.kind !== 'listed' || !Array.isArray(listed.items) || listed.nextCursor !== null) {
    throw new Error(`expected one page of balances ${JSON.stringify(listed)}`);
  }
  return listed.items
    .map((item) => recordOf(item) ?? {})
    .sort((left, right) => String(left.asset).localeCompare(String(right.asset)));
};

const balanceTerms = (balances: readonly Readonly<Record<string, unknown>>[]) =>
  balances.map((balance) => ({
    accountId: balance.accountId,
    asset: balance.asset,
    available: balance.available,
    held: balance.held,
    executionPosture: balance.executionPosture,
    bindingId: recordOf(balance.provenance)?.bindingId,
  }));

const auditRecords = async () => {
  const collected: {
    readonly id: unknown;
    readonly eventType: unknown;
    readonly scope: unknown;
  }[] = [];
  let cursor: string | null = null;
  do {
    const page = await asHuman('audit.read', {
      limit: 50,
      ...(cursor === null ? {} : { cursor }),
    });
    if (page.accepted !== true || !Array.isArray(page.records)) {
      throw new Error(`expected an audit page ${JSON.stringify(page)}`);
    }
    for (const record of page.records.map((entry) => recordOf(entry) ?? {})) {
      collected.push({ id: record.id, eventType: record.eventType, scope: record.scope });
    }
    cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  } while (cursor !== null);
  return collected;
};

const observationIdOf = (balances: readonly Readonly<Record<string, unknown>>[], asset: string) =>
  balances.find((balance) => balance.asset === asset)?.observationId;

const observationStatus = async () => {
  const read = await asHuman('connections.read', { connectionId: connectionIdOf() });
  return recordOf(recordOf(read.connection)?.observation);
};

const waitForObservationAfter = async (previousSuccessAt: unknown): Promise<string> => {
  const { status, succeededAt } = await lookUntil(
    async () => {
      const read = await observationStatus();
      const last = read?.lastSuccessAt;
      const settled = read?.refreshRequestedAtMilliseconds === null;
      return {
        status: read,
        succeededAt:
          settled && typeof last === 'string' && last !== previousSuccessAt ? last : undefined,
      };
    },
    (seen) => seen.succeededAt !== undefined || seen.status?.health === 'failing',
    { within: observationWaitMilliseconds, pause: observationPollMilliseconds },
  );
  if (succeededAt === undefined) {
    throw new Error(`the observation did not succeed ${JSON.stringify(status)}`);
  }
  return succeededAt;
};

const asHuman = (
  operationId: string,
  operationInput: Readonly<Record<string, unknown>>,
  durable?: DurableIdentity,
) =>
  invokeAsHuman({
    daemon: daemonOf(),
    human: humanOf(),
    operationId,
    operationInput,
    ...(durable === undefined ? {} : { durable }),
  });

const writeOnlyInputFields = async (operationId: string): Promise<readonly string[]> => {
  const human = humanOf();
  const described = recordOf(
    await authedClient(
      daemonOf(),
      human.privateKey,
      human.session,
      Buffer.from('{}'),
      `describe-${operationId}`,
    ).describe(OperationIdSchema.parse(operationId)),
  );
  const properties = recordOf(recordOf(recordOf(described?.artifact)?.inputSchema)?.properties);
  return Object.entries(properties ?? {})
    .filter(([, property]) => recordOf(property)?.writeOnly === true)
    .map(([field]) => field);
};

const fixtureRequests = async () =>
  (await Effect.runPromise(readCoinbaseFixtureRecord(daemonOf().stateDirectory))).requests;

const signedFixtureRequest = (endpoint: 'key_permissions' | 'accounts') => ({
  endpoint,
  method: 'GET',
  path: `/api/v3/brokerage/${endpoint}`,
  kid: keyOf().keyName,
  jwtVerified: true,
  status: 200,
  fault: null,
});

const asAgent = (
  operationId: string,
  operationInput: Readonly<Record<string, unknown>>,
  durable?: DurableIdentity,
) =>
  invokeAsAgent({
    daemon: daemonOf(),
    secret: agentOf(),
    operationId,
    operationInput,
    ...(durable === undefined ? {} : { durable }),
  });

const versionValue = (output: Readonly<Record<string, unknown>>): number => {
  const value = recordOf(output.version)?.value;
  if (typeof value !== 'number') throw new Error(`expected a version in ${JSON.stringify(output)}`);
  return value;
};

describe('the complete M4 connection lifecycle, run step by step in order over one built verification entry with the Coinbase fixture', () => {
  beforeAll(async () => {
    const key = generateCoinbaseKey();
    flow.key = key;
    flow.daemon = await startFixtureDaemon({
      layout: temporaryLayout(),
      coinbaseConfiguration: coinbaseFixtureConfiguration({
        keys: [key],
        portfolioUuid,
        permissions: { canView: true, canTrade: true, canTransfer: false },
        balances: [snapshotS1, snapshotS2, snapshotS3],
      }),
    });
  }, stepTimeoutMilliseconds);

  afterAll(async () => {
    const daemon = flow.daemon;
    if (daemon !== undefined) {
      const killTimer = setTimeout(() => {
        daemon.child.kill('SIGKILL');
      }, cleanupKillMilliseconds);
      await stopDaemonWithDetails(daemon);
      clearTimeout(killTimer);
    }
    removeTemporaryLayouts();
  }, stepTimeoutMilliseconds);

  it(
    'the enrolled human issues an agent credential whose discovery shows the six agent connection operations and no human-only one',
    async () => {
      const daemon = daemonOf();
      flow.human = await authenticateHuman(daemon, 'global');
      flow.auditAtStart = await asHuman('audit.verify', {});
      flow.agentSecret = await issueAgentCredential({
        daemon,
        human: humanOf(),
        scopes: agentScopes,
      });

      const discovered = (await agentCapabilities({ daemon, secret: flow.agentSecret })).map(
        (operation) => String(operation.operationId),
      );

      expect(
        discovered.filter((operationId) => operationId.startsWith('connections.')).sort(),
      ).toEqual(agentConnectionOperationIds);
      expect(discovered).not.toContain('books.balances.list');
    },
    stepTimeoutMilliseconds,
  );

  it(
    'the agent creates an inert pending new_connection request for coinbase-advanced-trade on verification_fixture, reads and lists it, and gets the same request back for the same idempotency key',
    async () => {
      const identity = freshDurableIdentity('agent-create');
      const createInput = {
        kind: 'new_connection',
        connectorId: coinbaseConnectorId,
        rail: 'verification_fixture',
      };

      const created = await asAgent('connections.enrollment-request.create', createInput, identity);
      const replayed = await asAgent(
        'connections.enrollment-request.create',
        createInput,
        identity,
      );
      const requestId = textField(recordOf(created.record), 'recordId');
      const read = await asAgent('connections.enrollment-request.read', { requestId });
      const listed = await asAgent('connections.enrollment-request.list', {});
      const agentConnections = await asAgent('connections.list', {});
      flow.requestId = requestId;
      flow.requestWorkspaceId = textField(created.request, 'workspaceId');
      flow.createdVersion = versionValue(created);

      expect(created).toMatchObject({
        kind: 'accepted',
        replayed: false,
        request: {
          requestId,
          kind: 'new_connection',
          connectorId: coinbaseConnectorId,
          rail: 'verification_fixture',
          requesterKind: 'agent',
          state: 'pending',
          activeClaimId: null,
          fulfilledConnectionId: null,
        },
      });
      expect(replayed).toMatchObject({
        kind: 'accepted',
        replayed: true,
        record: created.record,
        version: created.version,
      });
      expect(read).toEqual({ kind: 'visible', request: created.request });
      expect(listed).toEqual({ kind: 'listed', items: [created.request], nextCursor: null });
      expect(agentConnections).toEqual({
        kind: 'listed',
        view: 'agent',
        items: [],
        nextCursor: null,
      });
    },
    stepTimeoutMilliseconds,
  );

  it(
    'the human lists the pending agent request, claims it, and fulfills it through the generic client with the generated key in the writeOnly input field, which activates a verification_fixture connection bound to the fixture portfolio after signed key-permissions and accounts verification reads',
    async () => {
      const requestId = requestIdOf();
      await waitForTrustedTime(daemonOf(), humanOf());

      const pending = await asHuman('connections.enrollment-request.list', {
        states: ['pending'],
      });
      const secretFields = await writeOnlyInputFields('connections.enrollment-request.fulfill');
      const { claimed, fulfilled } = await claimAndFulfill(daemonOf(), {
        human: humanOf(),
        requestId,
        key: keyOf(),
      });
      flow.connectionId = textField(recordOf(fulfilled.record), 'recordId');

      expect(pending).toMatchObject({
        kind: 'listed',
        items: [{ requestId, requesterKind: 'agent', state: 'pending' }],
        nextCursor: null,
      });
      expect(secretFields).toEqual(['privateKeyPem']);
      expect(claimed).toMatchObject({
        kind: 'accepted',
        claim: { requestId, state: 'active' },
        replayed: false,
      });
      expect(fulfilled).toMatchObject({
        kind: 'accepted',
        replayed: false,
        connection: {
          connectionId: flow.connectionId,
          connectorId: coinbaseConnectorId,
          connectorRevision: 1,
          rail: 'verification_fixture',
          state: 'active',
          blockedReason: null,
          accountBinding: {
            providerAccountRef: portfolioUuid,
            accountKind: 'DEFAULT',
            booksAccountId: `coinbase:fixture:${portfolioUuid}`,
          },
          settlementAsset: 'USD',
          permissions: { canView: true, canTrade: true, canTransfer: false },
          credential: { algorithm: 'ecdsa-p256' },
          warnings: ['shared_key_risk'],
        },
      });
      expect((await fixtureRequests()).slice(0, 2)).toMatchObject([
        signedFixtureRequest('key_permissions'),
        signedFixtureRequest('accounts'),
      ]);
    },
    stepTimeoutMilliseconds,
  );

  it(
    "the agent's bounded wait on its request from the created version returns the changed version, at which the request reads fulfilled with the new connection",
    async () => {
      const requestId = requestIdOf();

      const waited = await pinnedClient(daemonOf(), {
        kind: 'non-human-credential',
        secret: agentOf(),
      }).wait(
        WaitRequestSchema.parse({
          record: {
            revision: 'durable-record-reference.v1',
            kind: 'durable-record-reference',
            recordType: 'connection-enrollment-request',
            recordId: requestId,
          },
          lastObservedVersion: {
            revision: 'record-version.v1',
            kind: 'record-version',
            value: required(flow.createdVersion, 'the created version'),
          },
          durationMs: agentWaitMilliseconds,
          requestId: 'agent-wait-fulfilled',
        }),
      );
      const read = await asAgent('connections.enrollment-request.read', { requestId });

      expect(read).toMatchObject({
        kind: 'visible',
        request: { requestId, state: 'fulfilled', fulfilledConnectionId: connectionIdOf() },
      });
      expect(waited).toMatchObject({
        kind: 'record-changed',
        record: { recordType: 'connection-enrollment-request', recordId: requestId },
        version: { kind: 'record-version', value: recordOf(read.request)?.version },
      });
    },
    stepTimeoutMilliseconds,
  );

  it(
    'the fiber observes the new connection once, reading S2 because verification read S1, and the human balances list S2 with verification_fixture posture after only verified fixture requests',
    async () => {
      flow.observedAt = await waitForObservationAfter(null);
      await holdFor(fiberSettleMilliseconds);

      const balances = await listBalances();
      const requests = await fixtureRequests();
      flow.balancesAfterS2 = balances;

      expect(balanceTerms(balances)).toEqual(expectedBalances(snapshotS2));
      expect(requests).toMatchObject([
        signedFixtureRequest('key_permissions'),
        signedFixtureRequest('accounts'),
        signedFixtureRequest('key_permissions'),
        signedFixtureRequest('accounts'),
      ]);
    },
    stepTimeoutMilliseconds,
  );

  it(
    "the agent's connections.read returns exactly the agent view, with the fixture portfolio, the account a plan names, and trade capability but no key name, credential handle, fingerprint, warnings, observation, or balances",
    async () => {
      const connectionId = connectionIdOf();
      const humanRead = await asHuman('connections.read', { connectionId });

      const agentRead = await asAgent('connections.read', { connectionId });

      expect(agentRead).toStrictEqual({
        kind: 'visible',
        view: 'agent',
        connection: {
          connectionId,
          connectorId: coinbaseConnectorId,
          connectorRevision: 1,
          rail: 'verification_fixture',
          state: 'active',
          blockedReason: null,
          providerAccountRef: portfolioUuid,
          accountKind: 'DEFAULT',
          accountId: `coinbase:fixture:${portfolioUuid}`,
          settlementAsset: 'USD',
          canTrade: true,
          version: recordOf(humanRead.connection)?.version,
        },
      });
    },
    stepTimeoutMilliseconds,
  );

  it(
    'a human refresh reads S3 and publishes the one changed balance once, and a further refresh reads the repeated S3 and adds no balance row and no audit record',
    async () => {
      const connectionId = connectionIdOf();
      const balancesAfterS2 = required(flow.balancesAfterS2, 'the S2 balances');
      const auditBefore = await auditRecords();

      const firstRefresh = await asHuman(
        'connections.observe',
        { connectionId },
        freshDurableIdentity('refresh-s3'),
      );
      const s3ObservedAt = await waitForObservationAfter(flow.observedAt);
      const balancesAfterS3 = await listBalances();
      const auditAfterS3 = await auditRecords();
      const repeatRefresh = await asHuman(
        'connections.observe',
        { connectionId },
        freshDurableIdentity('refresh-repeat'),
      );
      await waitForObservationAfter(s3ObservedAt);
      const balancesAfterRepeat = await listBalances();
      const auditAfterRepeat = await auditRecords();

      expect(firstRefresh).toMatchObject({ kind: 'accepted', replayed: false });
      expect(repeatRefresh).toMatchObject({ kind: 'accepted', replayed: false });
      expect(balanceTerms(balancesAfterS3)).toEqual(expectedBalances(snapshotS3));
      expect(observationIdOf(balancesAfterS3, 'USD')).toBe(observationIdOf(balancesAfterS2, 'USD'));
      expect(observationIdOf(balancesAfterS3, 'BTC')).not.toBe(
        observationIdOf(balancesAfterS2, 'BTC'),
      );
      expect(auditAfterS3.slice(auditBefore.length).map((record) => record.eventType)).toEqual([
        'books.connection-observation.published',
      ]);
      expect(balancesAfterRepeat).toEqual(balancesAfterS3);
      expect(auditAfterRepeat).toEqual(auditAfterS3);
      expect(await fixtureRequests()).toMatchObject(
        Array.from({ length: 4 }, () => [
          signedFixtureRequest('key_permissions'),
          signedFixtureRequest('accounts'),
        ]).flat(),
      );
    },
    stepTimeoutMilliseconds,
  );

  it(
    'the human disconnects the connection, which leaves it disconnected, removes its credential handle from the encrypted custody file, and stops every fixture request for longer than a fiber poll interval',
    async () => {
      const connectionId = connectionIdOf();
      const layout = daemonOf().layout;
      const handlesBefore = await custodyFileProviderHandles(layout);

      const disconnected = await asHuman(
        'connections.disconnect',
        { connectionId },
        freshDurableIdentity('disconnect'),
      );
      const requestsAtDisconnect = await fixtureRequests();
      const humanRead = await asHuman('connections.read', { connectionId });
      const handlesAfter = await custodyFileProviderHandles(layout);
      await holdFor(fiberSettleMilliseconds);
      const requestsAfterPolls = await fixtureRequests();

      expect(handlesBefore).toHaveLength(1);
      expect(disconnected).toMatchObject({
        kind: 'accepted',
        replayed: false,
        connection: { connectionId, state: 'disconnected' },
        providerRevocation: 'required_by_human',
      });
      expect(humanRead).toMatchObject({
        kind: 'visible',
        view: 'human',
        connection: { connectionId, state: 'disconnected' },
      });
      expect(handlesAfter).toEqual([]);
      expect(requestsAtDisconnect).toHaveLength(8);
      expect(requestsAfterPolls).toEqual(requestsAtDisconnect);
    },
    stepTimeoutMilliseconds,
  );

  it(
    'audit verification passes at the start and the end, every M4 audit record carries the workspace of the record it describes, and connector revision and startup recovery records carry the default workspace',
    async () => {
      const connectionRead = await asHuman('connections.read', { connectionId: connectionIdOf() });
      const workspaceId = textField(connectionRead.connection, 'workspaceId');

      const auditAtEnd = await asHuman('audit.verify', {});
      const m4Records = (await auditRecords()).filter((record) => isM4EventType(record.eventType));

      expect(workspaceId).toBe(flow.requestWorkspaceId);
      expect(flow.auditAtStart).toMatchObject({ kind: 'verified', ok: true });
      expect(auditAtEnd).toMatchObject({ kind: 'verified', ok: true });
      expect(m4Records.map((record) => record.eventType)).toEqual(
        matching.arrayContaining([
          'connectors.revision.recorded',
          'connections.enrollment-request.created',
          'connections.fulfillment.committed',
          'books.connection-observation.published',
          'connections.connection.disconnected',
        ]),
      );
      expect(
        m4Records.map((record) => ({ eventType: record.eventType, scope: record.scope })),
      ).toEqual(
        m4Records.map((record) => ({
          eventType: record.eventType,
          scope: installationLevelEventTypes.includes(String(record.eventType))
            ? DEFAULT_WORKSPACE_ID
            : workspaceId,
        })),
      );
    },
    stepTimeoutMilliseconds,
  );
});
