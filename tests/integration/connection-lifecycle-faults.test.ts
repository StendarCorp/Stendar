import { afterEach, describe, expect, it } from 'vitest';
import {
  claimFixtureRequest,
  createFixtureRequest,
  custodyFileProviderHandles,
  enrollFixtureConnection,
  faultPortfolioUuid,
  fulfillInputOf,
  fixtureRequestsOf,
  freshDurableIdentity,
  fulfillmentFaultRows,
  invokeAsHuman,
  listHumanBalances,
  observationFaultRows,
  productTableRowCounts,
  runFulfillmentFault,
  runLostResponses,
  runObservationFault,
  snapshotServedToFirstPageRead,
  startFaultFixture,
  threeFiberPollsMilliseconds,
  waitForObservationSettled,
  type FaultSnapshot,
  type FixtureDaemon,
  type FixtureRequest,
  type FixtureRequests,
  type FulfillmentFaultEvidence,
} from './connection-lifecycle-harness.ts';
import { lookAfter } from '@stendar/control/resources/wait';
import {
  recordOf,
  removeTemporaryLayouts,
  stopDaemon,
  textField,
} from './exchange-lifecycle-harness.ts';
import { matching } from '../matchers.js';

const testTimeoutMilliseconds = 240_000;
const contradictionsTable = 'stendar_books_contradictions';

const servedTerms = (requests: FixtureRequests) =>
  requests === 'fixture_never_opened'
    ? requests
    : requests.map(({ endpoint, kid, jwtVerified, status, fault }) => ({
        endpoint,
        kid,
        jwtVerified,
        status,
        fault,
      }));

const served = (
  endpoint: NonNullable<FixtureRequest['endpoint']>,
  kid: string,
  outcome: { readonly status: number | null; readonly fault: FixtureRequest['fault'] } = {
    status: 200,
    fault: null,
  },
) => ({ endpoint, kid, jwtVerified: true, ...outcome });

const verificationReads = (kid: string) => [
  served('key_permissions', kid),
  served('accounts', kid),
];

const openedRequests = (requests: FixtureRequests): readonly FixtureRequest[] => {
  if (requests === 'fixture_never_opened') throw new Error('the fixture never opened');
  return requests;
};

const cursorsOf = (request: FixtureRequest | undefined) =>
  (request?.query ?? []).filter(([name]) => name === 'cursor');

const byAssetThenBinding = (
  left: { readonly asset: unknown; readonly bindingId: unknown },
  right: { readonly asset: unknown; readonly bindingId: unknown },
) =>
  String(left.asset).localeCompare(String(right.asset)) ||
  String(left.bindingId).localeCompare(String(right.bindingId));

const balanceTerms = (balances: readonly Readonly<Record<string, unknown>>[]) =>
  balances
    .map((balance) => ({
      accountId: balance.accountId,
      asset: balance.asset,
      available: balance.available,
      held: balance.held,
      executionPosture: balance.executionPosture,
      bindingId: recordOf(balance.provenance)?.bindingId,
    }))
    .toSorted(byAssetThenBinding);

const expectedBalances = (snapshot: FaultSnapshot, connectionId: string) =>
  snapshot.map((account) => ({
    accountId: `coinbase:fixture:${faultPortfolioUuid}`,
    asset: account.currency,
    available: account.available,
    held: account.hold,
    executionPosture: 'verification_fixture',
    bindingId: connectionId,
  }));

const expectFailedFulfillmentCleanedUp = (
  evidence: FulfillmentFaultEvidence,
  reason: string,
): void => {
  const { requestId } = evidence;
  expect(evidence.fulfilled).toMatchObject({
    kind: 'failed',
    reason,
    record: { recordType: 'connection-enrollment-request', recordId: requestId },
    request: {
      requestId,
      state: 'pending',
      activeClaimId: null,
      lastFailureReason: reason,
      fulfilledConnectionId: null,
    },
  });
  expect(evidence.claimReplay).toMatchObject({
    kind: 'accepted',
    replayed: true,
    claim: { requestId, state: 'released' },
  });
  expect(evidence.requestRead).toMatchObject({
    kind: 'visible',
    request: { requestId, state: 'pending', activeClaimId: null, lastFailureReason: reason },
  });
  expect(evidence.handlesAfter).toEqual(evidence.handlesBefore);
};

describe('each Coinbase fixture fault during fulfillment or observation ends in its documented connection state', () => {
  const startedDaemons: FixtureDaemon[] = [];
  const track = (daemon: FixtureDaemon) => {
    startedDaemons.push(daemon);
  };

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'a reset after the key-permissions request is written fails fulfillment as provider_unreachable, leaves the request pending with its claim released, and leaves no credential handle or connection',
    async () => {
      const evidence = await runFulfillmentFault(
        fulfillmentFaultRows.keyPermissionsResetAfterWrite,
        track,
      );

      expectFailedFulfillmentCleanedUp(evidence, 'provider_unreachable');
      expect(evidence.handlesBefore).toEqual([]);
      expect(evidence.connections).toEqual({
        kind: 'listed',
        view: 'human',
        items: [],
        nextCursor: null,
      });
      expect(servedTerms(evidence.fixtureRequests)).toEqual([
        served('key_permissions', evidence.submittedKey.keyName, {
          status: null,
          fault: 'reset_after_write',
        }),
      ]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a 401 on the key-permissions request fails fulfillment as credential_rejected, leaves the request pending with its claim released, and leaves no credential handle or connection',
    async () => {
      const evidence = await runFulfillmentFault(
        fulfillmentFaultRows.keyPermissionsStatus401,
        track,
      );

      expectFailedFulfillmentCleanedUp(evidence, 'credential_rejected');
      expect(evidence.handlesBefore).toEqual([]);
      expect(evidence.connections).toMatchObject({ kind: 'listed', items: [] });
      expect(servedTerms(evidence.fixtureRequests)).toEqual([
        served('key_permissions', evidence.submittedKey.keyName, {
          status: 401,
          fault: 'status_401',
        }),
      ]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a key whose permissions cannot view fails fulfillment as credential_cannot_view before any accounts read, leaves the request pending with its claim released, and leaves no credential handle or connection',
    async () => {
      const evidence = await runFulfillmentFault(fulfillmentFaultRows.keyCannotView, track);

      expectFailedFulfillmentCleanedUp(evidence, 'credential_cannot_view');
      expect(evidence.handlesBefore).toEqual([]);
      expect(evidence.connections).toMatchObject({ kind: 'listed', items: [] });
      expect(servedTerms(evidence.fixtureRequests)).toEqual([
        served('key_permissions', evidence.submittedKey.keyName),
      ]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a key that can transfer funds fails fulfillment from a client that skips the withdrawal-risk override as credential_can_transfer after verification, leaves the request pending with its claim released, and leaves no credential handle or connection',
    async () => {
      const evidence = await runFulfillmentFault(fulfillmentFaultRows.keyCanTransfer, track);

      expectFailedFulfillmentCleanedUp(evidence, 'credential_can_transfer');
      expect(evidence.handlesAfter).toEqual([]);
      expect(evidence.connections).toMatchObject({ kind: 'listed', items: [] });
      expect(servedTerms(evidence.fixtureRequests)).toEqual(
        verificationReads(evidence.submittedKey.keyName),
      );
    },
    testTimeoutMilliseconds,
  );

  it(
    'a key that can transfer funds connects when the human passes acceptWithdrawalRisk, with the transfer override, key_can_transfer, and its stored handle',
    async () => {
      const fixture = await startFaultFixture(
        { permissions: { canView: true, canTrade: true, canTransfer: true } },
        track,
      );
      const { daemon, human, key } = fixture;
      const requestId = await createFixtureRequest(daemon, human);
      const { claimed } = await claimFixtureRequest(daemon, { human, requestId });
      const fulfilled = await invokeAsHuman({
        daemon,
        human,
        operationId: 'connections.enrollment-request.fulfill',
        operationInput: {
          ...fulfillInputOf({
            requestId,
            claimId: textField(recordOf(claimed.claim), 'claimId'),
            key,
          }),
          acceptWithdrawalRisk: true,
        },
        durable: freshDurableIdentity('fulfill'),
      });

      expect(fulfilled).toMatchObject({
        kind: 'accepted',
        connection: {
          state: 'active',
          permissions: { canView: true, canTrade: true, canTransfer: true },
          warnings: ['key_can_transfer', 'shared_key_risk'],
          transferOverride: true,
        },
      });
      expect(await custodyFileProviderHandles(daemon.layout)).toHaveLength(1);
    },
    testTimeoutMilliseconds,
  );

  it(
    'an Ed25519 private key fails fulfillment as unsupported_key_algorithm, imports nothing into custody, and never opens the fixture',
    async () => {
      const evidence = await runFulfillmentFault(fulfillmentFaultRows.ed25519PrivateKey, track);

      expectFailedFulfillmentCleanedUp(evidence, 'unsupported_key_algorithm');
      expect(evidence.handlesAfter).toEqual([]);
      expect(evidence.connections).toMatchObject({ kind: 'listed', items: [] });
      expect(evidence.fixtureRequests).toBe('fixture_never_opened');
    },
    testTimeoutMilliseconds,
  );

  it(
    'a second request for the fixture portfolio that an active connection already binds fails as account_already_connected after verification, keeps only the first connection and its handle, and releases the claim',
    async () => {
      const evidence = await runFulfillmentFault(
        fulfillmentFaultRows.portfolioAlreadyConnected,
        track,
      );
      const firstKeyName = evidence.fixture.key.keyName;

      expectFailedFulfillmentCleanedUp(evidence, 'account_already_connected');
      expect(evidence.handlesBefore).toHaveLength(1);
      expect(evidence.connections).toMatchObject({
        kind: 'listed',
        items: [{ connectionId: evidence.firstConnectionId, state: 'active' }],
      });
      expect(servedTerms(evidence.fixtureRequests)).toEqual([
        ...verificationReads(firstKeyName),
        ...verificationReads(firstKeyName),
        ...verificationReads(evidence.submittedKey.keyName),
      ]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a 500 on the second accounts page of an observation run publishes no balance, marks observation health failing as provider_unreachable, keeps the connection active, and makes no further request without a refresh',
    async () => {
      const evidence = await runObservationFault(
        observationFaultRows.accountsPage2Status500,
        track,
      );
      const keyName = evidence.fixture.key.keyName;
      const requests = openedRequests(evidence.requestsAtSettle);

      expect(evidence.settled).toMatchObject({
        kind: 'visible',
        connection: {
          connectionId: evidence.connectionId,
          state: 'active',
          blockedReason: null,
          observation: {
            health: 'failing',
            lastSuccessAt: null,
            lastFailureReason: 'provider_unreachable',
            consecutiveFailures: 1,
          },
        },
      });
      expect(evidence.balances).toEqual([]);
      expect(servedTerms(requests)).toEqual([
        ...verificationReads(keyName),
        ...verificationReads(keyName),
        served('accounts', keyName, { status: 500, fault: 'status_500' }),
      ]);
      expect(cursorsOf(requests.at(-2))).toEqual([]);
      expect(cursorsOf(requests.at(-1))).toEqual([['cursor', matching.any(String)]]);
      expect(evidence.requestsAfterPolls).toEqual(requests);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a 401 on accounts during an observation run blocks the connection as credential_rejected, publishes no balance, refuses a human refresh as not_active, and makes no further fixture request',
    async () => {
      const evidence = await runObservationFault(observationFaultRows.accountsStatus401, track);
      const keyName = evidence.fixture.key.keyName;

      const requestsAfterRefresh = await lookAfter(threeFiberPollsMilliseconds, () =>
        fixtureRequestsOf(evidence.fixture.daemon),
      );

      expect(evidence.settled).toMatchObject({
        kind: 'visible',
        connection: {
          connectionId: evidence.connectionId,
          state: 'blocked',
          blockedReason: 'credential_rejected',
          observation: { lastSuccessAt: null, lastFailureReason: 'credential_rejected' },
        },
      });
      expect(evidence.balances).toEqual([]);
      expect(servedTerms(evidence.requestsAtSettle)).toEqual([
        ...verificationReads(keyName),
        served('key_permissions', keyName),
        served('accounts', keyName, { status: 401, fault: 'status_401' }),
      ]);
      expect(evidence.requestsAfterPolls).toEqual(evidence.requestsAtSettle);
      expect(evidence.refresh).toEqual({ kind: 'rejected', reason: 'not_active' });
      expect(requestsAfterRefresh).toEqual(evidence.requestsAtSettle);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a portfolio change behind the same key during an observation run blocks the connection as account_binding_mismatch, keeps its original account binding, reads no accounts, and publishes no balance',
    async () => {
      const evidence = await runObservationFault(
        observationFaultRows.keyPermissionsPortfolioChange,
        track,
      );
      const keyName = evidence.fixture.key.keyName;

      expect(evidence.settled).toMatchObject({
        kind: 'visible',
        connection: {
          connectionId: evidence.connectionId,
          state: 'blocked',
          blockedReason: 'account_binding_mismatch',
          accountBinding: { providerAccountRef: faultPortfolioUuid },
          observation: { lastSuccessAt: null, lastFailureReason: 'account_binding_mismatch' },
        },
      });
      expect(evidence.balances).toEqual([]);
      expect(servedTerms(evidence.requestsAtSettle)).toEqual([
        ...verificationReads(keyName),
        served('key_permissions', keyName, { status: 200, fault: 'portfolio_change' }),
      ]);
      expect(evidence.requestsAfterPolls).toEqual(evidence.requestsAtSettle);
      expect(evidence.refresh).toEqual({ kind: 'rejected', reason: 'not_active' });
    },
    testTimeoutMilliseconds,
  );

  it(
    'enrolling the same fixture portfolio again after a disconnection records the next observed balances under the new connection, keeps the last balances of the disconnected connection as history, and writes no contradiction of any subject kind',
    async () => {
      const { daemon, human, key, secondKey } = await startFaultFixture({}, track);
      const first = await enrollFixtureConnection(daemon, { human, key });
      await waitForObservationSettled(daemon, human, first.connectionId);
      const balancesUnderFirst = await listHumanBalances(daemon, human);
      const disconnected = await invokeAsHuman({
        daemon,
        human,
        operationId: 'connections.disconnect',
        operationInput: { connectionId: first.connectionId },
        durable: freshDurableIdentity('disconnect-first'),
      });

      const second = await enrollFixtureConnection(daemon, { human, key: secondKey });
      const settled = await waitForObservationSettled(daemon, human, second.connectionId);
      const balancesUnderSecond = await listHumanBalances(daemon, human);
      const contradictions = await productTableRowCounts(daemon, [contradictionsTable]);
      const firstObservation = expectedBalances(
        snapshotServedToFirstPageRead(2),
        first.connectionId,
      );

      expect(balanceTerms(balancesUnderFirst)).toEqual(
        firstObservation.toSorted(byAssetThenBinding),
      );
      expect(disconnected).toMatchObject({
        kind: 'accepted',
        connection: { connectionId: first.connectionId, state: 'disconnected' },
      });
      expect(second.connectionId).not.toBe(first.connectionId);
      expect(settled).toMatchObject({
        connection: {
          state: 'active',
          accountBinding: { providerAccountRef: faultPortfolioUuid },
          observation: { health: 'healthy' },
        },
      });
      expect(balanceTerms(balancesUnderSecond)).toEqual(
        [
          ...firstObservation,
          ...expectedBalances(snapshotServedToFirstPageRead(4), second.connectionId),
        ].toSorted(byAssetThenBinding),
      );
      expect(contradictions).toEqual({ [contradictionsTable]: 0 });
    },
    testTimeoutMilliseconds,
  );

  it(
    'a lost creation response and a lost fulfillment response are each recovered by idempotency key through replay and the generic recover facility, which return the same request and the same connection after one verification and one import',
    async () => {
      const evidence = await runLostResponses(track);
      const keyName = evidence.fixture.key.keyName;
      const connectionId = recordOf(evidence.requestRead.request)?.fulfilledConnectionId;

      expect(evidence.createReplay).toMatchObject({
        kind: 'accepted',
        replayed: true,
        record: { recordType: 'connection-enrollment-request', recordId: evidence.requestId },
        request: { requestId: evidence.requestId, requesterKind: 'agent' },
      });
      expect(evidence.createRecovery).toMatchObject({
        kind: 'record-recovered',
        record: { recordType: 'connection-enrollment-request', recordId: evidence.requestId },
      });
      expect(evidence.requestList).toMatchObject({
        kind: 'listed',
        items: [{ requestId: evidence.requestId, state: 'fulfilled' }],
        nextCursor: null,
      });
      expect(evidence.fulfillReplay).toMatchObject({
        kind: 'accepted',
        replayed: true,
        record: {
          recordType: 'connection',
          recordId: matching.stringMatching(/^con_[0-9a-f]{32}$/u),
        },
        connection: { connectionId, state: 'active' },
      });
      expect(evidence.fulfillRecovery).toMatchObject({
        kind: 'record-recovered',
        record: { recordType: 'connection', recordId: connectionId },
      });
      expect(evidence.requestRead).toMatchObject({
        kind: 'visible',
        request: {
          requestId: evidence.requestId,
          state: 'fulfilled',
          fulfilledConnectionId: connectionId,
        },
      });
      expect(evidence.handles).toHaveLength(1);
      expect(servedTerms(evidence.fixtureRequests)).toEqual([
        ...verificationReads(keyName),
        ...verificationReads(keyName),
      ]);
    },
    testTimeoutMilliseconds,
  );
});
