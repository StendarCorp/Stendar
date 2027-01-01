import { Effect } from 'effect';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureEnrollmentClaimOwner,
  coinbaseConnectorId,
  coinbaseFixtureConfiguration,
  custodyFileProviderHandles,
  freshDurableIdentity,
  fulfillWithCli,
  generateCoinbaseKey,
  invokeAsAgent,
  invokeAsHuman,
  loginCliHuman,
  launchFixtureDaemonWithRecoveryHold,
  secretEffectRecords,
  enrollCliHuman,
  startFixtureDaemon,
  waitForTrustedTime,
  waitForTrustedTimeAsAgent,
  validatePriorClaimAtCurrentEpoch,
  type FixtureDaemon,
  type FixtureSnapshot,
  type GeneratedCoinbaseKey,
} from './connection-lifecycle-harness.ts';
import {
  issueAgentCredential,
  outputOf,
  pinnedClient,
  readCoinbaseFixtureRecord,
  recordOf,
  removeTemporaryLayouts,
  stopDaemonWithDetails,
  temporaryLayout,
  textField,
  type HumanSession,
  type DaemonEndpoints,
  type DaemonLaunch,
  type RunningDaemon,
  type TemporaryLayout,
} from './exchange-lifecycle-harness.ts';
import type { CoinbaseFixtureConfigurationInput } from '../../tooling/verification-venue/src/coinbase/index.ts';
import { matching } from '../matchers.js';
import { lookAfter, lookUntil } from '@stendar/control/resources/wait';

const testTimeoutMilliseconds = 480_000;
const cleanupKillMilliseconds = 30_000;
const fixturePollMilliseconds = 100;
const fixtureWaitMilliseconds = 30_000;
const observationPollMilliseconds = 1_000;
const observationWaitMilliseconds = 150_000;
const fiberSettleMilliseconds = 3_000;
const admissionObservationMilliseconds = 2_000;
const admissionProbePollMilliseconds = 100;
const admissionProbeSettleMilliseconds = 10_000;
const agentScopes = ['connections:request', 'connections:read'];
const launchEventType = 'lifecycle.execution-binding.assembled';
const publicationEventType = 'books.connection-observation.published';
const recoveryEventType = 'connections.secret-effect.recovered';
const removalEventType = 'connections.secret-effect.removed';
const portfolioUuid = '8b4e2f61-3a9c-4d57-b1e8-6c0f9a2d7e34';
const btcSnapshot = (available: string): FixtureSnapshot => [
  { currency: 'USD', available: '100', hold: '0' },
  { currency: 'BTC', available, hold: '0' },
];
const snapshotS1 = btcSnapshot('1');
const snapshotS2 = btcSnapshot('2');
const snapshotS3 = btcSnapshot('3');

const fixtureRequests = async (daemon: Pick<RunningDaemon, 'stateDirectory'>) =>
  (await Effect.runPromise(readCoinbaseFixtureRecord(daemon.stateDirectory))).requests;

const fixtureRequestsOrNoneBeforeOpen = (daemon: Pick<RunningDaemon, 'stateDirectory'>) =>
  Effect.runPromise(
    readCoinbaseFixtureRecord(daemon.stateDirectory).pipe(
      Effect.map((record) => record.requests),
      Effect.catchTag('CoinbaseFixtureUnavailable', () => Effect.succeed([])),
    ),
  );

const waitForHeldRequest = async (
  daemon: FixtureDaemon,
  endpoint: 'key_permissions' | 'accounts',
): Promise<void> => {
  const { requests, held } = await lookUntil(
    async () => {
      const seen = await fixtureRequestsOrNoneBeforeOpen(daemon);
      return {
        requests: seen,
        held: seen.some((request) => request.endpoint === endpoint && request.fault === 'hold'),
      };
    },
    (seen) => seen.held,
    { within: fixtureWaitMilliseconds, pause: fixturePollMilliseconds },
  );
  if (!held) {
    throw new Error(`the fixture never held a ${endpoint} request ${JSON.stringify(requests)}`);
  }
};

const sigtermAndExpectCleanExit = async (daemon: RunningDaemon): Promise<void> => {
  const stopped = await stopDaemonWithDetails(daemon);
  expect({ code: stopped.code, signal: stopped.signal }).toEqual({ code: 0, signal: null });
};

const signedRequest = (key: GeneratedCoinbaseKey, endpoint: 'key_permissions' | 'accounts') => ({
  endpoint,
  method: 'GET',
  path: `/api/v3/brokerage/${endpoint}`,
  kid: key.keyName,
  jwtVerified: true,
  status: 200,
  fault: null,
});

const heldRequest = (key: GeneratedCoinbaseKey, endpoint: 'key_permissions' | 'accounts') => ({
  ...signedRequest(key, endpoint),
  status: null,
  fault: 'hold',
});

const expectRequestsInOrder = (input: {
  readonly requests: Awaited<ReturnType<typeof fixtureRequests>>;
  readonly expected: readonly (ReturnType<typeof signedRequest> | ReturnType<typeof heldRequest>)[];
}): void => {
  let nextRequest = 0;
  for (const expected of input.expected) {
    const index = input.requests.findIndex(
      (request, position) =>
        position >= nextRequest &&
        request.endpoint === expected.endpoint &&
        request.method === expected.method &&
        request.path === expected.path &&
        request.kid === expected.kid &&
        request.jwtVerified === expected.jwtVerified &&
        request.status === expected.status &&
        request.fault === expected.fault,
    );
    expect(index, `expected ${expected.endpoint} request in protocol order`).toBeGreaterThanOrEqual(
      nextRequest,
    );
    nextRequest = index + 1;
  }
};

interface AuditEntry {
  readonly eventType: unknown;
}

const requiredRecord = (value: unknown, what: string): Readonly<Record<string, unknown>> => {
  const parsed = recordOf(value);
  if (parsed === undefined)
    throw new Error(`expected ${what} to be an object ${JSON.stringify(value)}`);
  return parsed;
};

const auditEntries = async (daemon: FixtureDaemon, human: HumanSession) => {
  const collected: AuditEntry[] = [];
  let cursor: string | null = null;
  do {
    const page = await invokeAsHuman({
      daemon,
      human,
      operationId: 'audit.read',
      operationInput: { limit: 50, ...(cursor === null ? {} : { cursor }) },
    });
    if (page.accepted !== true || !Array.isArray(page.records)) {
      throw new Error(`expected an audit page ${JSON.stringify(page)}`);
    }
    for (const record of page.records.map((entry) => requiredRecord(entry, 'an audit record'))) {
      collected.push({ eventType: record.eventType });
    }
    cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  } while (cursor !== null);
  return collected;
};

const eventsOf = (entries: readonly AuditEntry[], eventType: string) =>
  entries.filter((entry) => entry.eventType === eventType);

const balanceRows = async (daemon: FixtureDaemon, human: HumanSession) => {
  const listed = await invokeAsHuman({
    daemon,
    human,
    operationId: 'books.balances.list',
    operationInput: {},
  });
  if (listed.kind !== 'listed' || !Array.isArray(listed.items) || listed.nextCursor !== null) {
    throw new Error(`expected one page of balances ${JSON.stringify(listed)}`);
  }
  return listed.items.map((item) => requiredRecord(item, 'a balance row'));
};

const btcBalance = async (daemon: FixtureDaemon, human: HumanSession) =>
  (await balanceRows(daemon, human))
    .filter((row) => row.asset === 'BTC')
    .map((row) => ({ available: row.available, executionPosture: row.executionPosture }));

const readConnection = async (input: {
  readonly daemon: FixtureDaemon;
  readonly human: HumanSession;
  readonly connectionId: string;
}) =>
  recordOf(
    (
      await invokeAsHuman({
        daemon: input.daemon,
        human: input.human,
        operationId: 'connections.read',
        operationInput: { connectionId: input.connectionId },
      })
    ).connection,
  );

const waitForObservationAfter = async (input: {
  readonly daemon: FixtureDaemon;
  readonly human: HumanSession;
  readonly connectionId: string;
  readonly previousSuccessAt: unknown;
}): Promise<void> => {
  const succeeded = (observation: ReturnType<typeof recordOf>) =>
    typeof observation?.lastSuccessAt === 'string' &&
    observation.lastSuccessAt !== input.previousSuccessAt;
  const observation = await lookUntil(
    async () => recordOf((await readConnection(input))?.observation),
    succeeded,
    { within: observationWaitMilliseconds, pause: observationPollMilliseconds },
  );
  if (!succeeded(observation)) {
    throw new Error(`the observation did not succeed ${JSON.stringify(observation)}`);
  }
};

const readRequestAsAgent = (input: {
  readonly daemon: FixtureDaemon;
  readonly secret: string;
  readonly requestId: string;
}) =>
  invokeAsAgent({
    daemon: input.daemon,
    secret: input.secret,
    operationId: 'connections.enrollment-request.read',
    operationInput: { requestId: input.requestId },
  });

const claimExpiryWaitMilliseconds = 10_000;

const readRequestOnceClaimExpires = (input: {
  readonly daemon: FixtureDaemon;
  readonly secret: string;
  readonly requestId: string;
}) =>
  lookUntil(
    () => readRequestAsAgent(input),
    (read) => recordOf(read.request)?.activeClaimId === null,
    { within: claimExpiryWaitMilliseconds, pause: observationPollMilliseconds },
  );

const loginAfterRestart = async (
  daemon: FixtureDaemon,
  agentSecret: string,
): Promise<HumanSession> => {
  await waitForTrustedTimeAsAgent(daemon, agentSecret);
  return loginCliHuman(daemon);
};

const createAgentRequest = async (input: {
  readonly daemon: FixtureDaemon;
  readonly human: HumanSession;
}): Promise<{ readonly secret: string; readonly requestId: string }> => {
  const secret = await issueAgentCredential({
    daemon: input.daemon,
    human: input.human,
    scopes: agentScopes,
  });
  const created = await invokeAsAgent({
    daemon: input.daemon,
    secret,
    operationId: 'connections.enrollment-request.create',
    operationInput: {
      kind: 'new_connection',
      connectorId: coinbaseConnectorId,
      rail: 'verification_fixture',
    },
    durable: freshDurableIdentity('agent-create'),
  });
  return { secret, requestId: textField(recordOf(created.record), 'recordId') };
};

type StatusContract = Extract<
  Awaited<ReturnType<ReturnType<typeof pinnedClient>['describe']>>,
  { readonly kind: 'operation-described' }
>['contract'];

const lifecycleStatusOutput = (result: unknown) => {
  const status = recordOf(result)?.kind === 'normalized-result' ? outputOf(result) : undefined;
  if (
    status?.enrollment !== 'initialized' ||
    status.occupancyHeld !== true ||
    !['trusted', 'clock_uncertain'].includes(String(status.clock)) ||
    !Array.isArray(status.families)
  ) {
    throw new Error('lifecycle.status returned no valid initialized status');
  }
  return status;
};

const observeAdmissionWhileRecoveryHeld = async (input: {
  readonly endpoints: DaemonEndpoints;
  readonly secret: string;
  readonly contract: StatusContract;
}) => {
  const controller = new AbortController();
  const client = pinnedClient(
    input.endpoints,
    { kind: 'non-human-credential', secret: input.secret },
    controller.signal,
  );
  const attempts: Promise<void>[] = [];
  let released = false;
  let admittedBeforeRelease = false;
  let completedBeforeRelease = 0;
  let unexpected: unknown;
  const attempt = () => {
    const pending = client.invoke({ operation: input.contract, input: {} }).then(
      (result) => {
        if (!released) {
          completedBeforeRelease += 1;
          if (result.kind === 'invocation-rejected') return;
          try {
            lifecycleStatusOutput(result);
            admittedBeforeRelease = true;
          } catch (cause) {
            unexpected = cause;
          }
        }
      },
      (cause: unknown) => {
        if (!released) {
          completedBeforeRelease += 1;
          const error = recordOf(cause);
          if (error?.code !== 'ECONNREFUSED' && error?.code !== 'ENOENT') unexpected = cause;
        }
      },
    );
    attempts.push(pending);
  };
  await lookUntil(attempt, () => false, {
    within: admissionObservationMilliseconds,
    pause: admissionProbePollMilliseconds,
  });
  return {
    admittedBeforeRelease: () => admittedBeforeRelease,
    completedBeforeRelease: () => completedBeforeRelease,
    assertExpectedCompletions: () => {
      if (unexpected !== undefined) {
        throw new Error('an invocation ended in an unexpected way', { cause: unexpected });
      }
    },
    release: () => {
      released = true;
    },
    settle: async () => {
      const timer = setTimeout(() => controller.abort(), admissionProbeSettleMilliseconds);
      try {
        const status = lifecycleStatusOutput(
          await client.invoke({ operation: input.contract, input: {} }),
        );
        await Promise.all(attempts);
        return status;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
    abort: () => controller.abort(),
  };
};

const fixtureConfiguration = (input: {
  readonly key: GeneratedCoinbaseKey;
  readonly balances: readonly [FixtureSnapshot, ...FixtureSnapshot[]];
  readonly faults: NonNullable<CoinbaseFixtureConfigurationInput['faults']>;
}): CoinbaseFixtureConfigurationInput => ({
  ...coinbaseFixtureConfiguration({
    keys: [input.key],
    portfolioUuid,
    permissions: { canView: true, canTrade: true, canTransfer: false },
    balances: input.balances,
  }),
  faults: input.faults,
});

describe('connection enrollment and observation across SIGTERM and restarts of the built verification entry', () => {
  const startedDaemons: (RunningDaemon | DaemonLaunch)[] = [];

  const start = async (input: {
    readonly layout: TemporaryLayout;
    readonly coinbaseConfiguration: CoinbaseFixtureConfigurationInput;
  }): Promise<FixtureDaemon> => {
    const daemon = await startFixtureDaemon(input);
    startedDaemons.push(daemon);
    return daemon;
  };

  afterEach(async () => {
    await Promise.all(
      startedDaemons.splice(0).map(async (daemon) => {
        const killTimer = setTimeout(() => {
          daemon.child.kill('SIGKILL');
        }, cleanupKillMilliseconds);
        await stopDaemonWithDetails(daemon);
        clearTimeout(killTimer);
      }),
    );
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'SIGTERM while the fixture holds the key-permissions response of a CLI fulfillment leaves an orphan handle that the next launch removes before its listener accepts a request, the request stays pending and its public owner predicate reports the old claim invalid after restart, a second CLI fulfillment activates the connection without manual cleanup, and a further restart observes with the stored key and publishes the next snapshot once',
    async () => {
      const key = generateCoinbaseKey();
      const layout = temporaryLayout();
      const coinbaseConfiguration = fixtureConfiguration({
        key,
        balances: [snapshotS1, snapshotS2, snapshotS3],
        faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'hold' }],
      });
      const first = await start({ layout, coinbaseConfiguration });
      const human = await enrollCliHuman(first);
      const { secret, requestId } = await createAgentRequest({ daemon: first, human });
      await waitForTrustedTime(first, human);

      const interrupted = fulfillWithCli({ daemon: first, requestId, key });
      await waitForHeldRequest(first, 'key_permissions');
      const handlesWhileHeld = await custodyFileProviderHandles(layout);
      const requestWhileHeld = await readRequestAsAgent({ daemon: first, secret, requestId });
      const priorClaimOwner = await captureEnrollmentClaimOwner({
        layout,
        requestId,
        claimId: textField(recordOf(requestWhileHeld.request), 'activeClaimId'),
      });
      expect(priorClaimOwner.principal.humanId).toBe(human.humanId);
      expect(priorClaimOwner.validationInstantMilliseconds).toBeLessThan(
        priorClaimOwner.expiresAtMilliseconds,
      );
      expect(priorClaimOwner.validity.kind).toBe('valid');
      const describedStatus = await pinnedClient(first, {
        kind: 'non-human-credential',
        secret,
      }).describe(OperationIdSchema.parse('lifecycle.status'));
      if (describedStatus.kind !== 'operation-described')
        throw new Error('lifecycle.status was not described before restart');
      const restartEndpoints: DaemonEndpoints = {
        runtimeSocket: first.runtimeSocket,
        admission: first.admission,
        trustRecordPath: first.trustRecordPath,
      };
      await sigtermAndExpectCleanExit(first);
      const interruptedCli = await interrupted;
      const handlesAfterExit = await custodyFileProviderHandles(layout);

      expect(handlesWhileHeld).toHaveLength(1);
      const orphan = handlesWhileHeld[0];
      if (orphan === undefined)
        throw new Error('the interrupted fulfillment left no provider credential');
      const secondLaunch = launchFixtureDaemonWithRecoveryHold({
        layout,
        coinbaseConfiguration,
        handle: orphan,
        onLaunch: (launch) => {
          startedDaemons.push(launch);
        },
      });
      try {
        await secondLaunch.held;
      } catch (cause) {
        const orphanPresent = (await custodyFileProviderHandles(layout)).includes(orphan);
        const unfinishedImport = (await secretEffectRecords(layout)).some(
          (effect) => effect.kind === 'import' && effect.state !== 'removed',
        );
        throw new Error(
          `custody enumeration hold was not reached; orphanPresent=${String(orphanPresent)}, unfinishedImport=${String(unfinishedImport)}`,
          { cause },
        );
      }
      expect(await custodyFileProviderHandles(layout)).toEqual(handlesWhileHeld);
      expect(await secretEffectRecords(layout)).toEqual([
        { kind: 'import', state: 'intended', credentialHandle: orphan },
      ]);
      const admission = await observeAdmissionWhileRecoveryHeld({
        endpoints: restartEndpoints,
        secret,
        contract: describedStatus.contract,
      });
      const { second, handlesAtSecondStart, secretEffectsAtSecondStart, normalStatus } =
        await (async () => {
          try {
            expect(await custodyFileProviderHandles(layout)).toEqual(handlesWhileHeld);
            expect(await secretEffectRecords(layout)).toEqual([
              { kind: 'import', state: 'intended', credentialHandle: orphan },
            ]);
            admission.assertExpectedCompletions();
            expect(
              admission.admittedBeforeRelease(),
              `authenticated lifecycle.status succeeded during the recovery enumeration hold (${admission.completedBeforeRelease()} completed probes)`,
            ).toBe(false);
            admission.release();
            await secondLaunch.release();
            const second = await secondLaunch.ready;
            const handlesAtSecondStart = await custodyFileProviderHandles(layout);
            const secretEffectsAtSecondStart = await secretEffectRecords(layout);
            const normalStatus = await admission.settle();
            return { second, handlesAtSecondStart, secretEffectsAtSecondStart, normalStatus };
          } finally {
            admission.abort();
          }
        })();
      expect(normalStatus).toMatchObject({ enrollment: 'initialized', occupancyHeld: true });
      expect(normalStatus.clock).toBe('trusted');
      const requestAfterRestart = await readRequestAsAgent({ daemon: second, secret, requestId });
      expect(requestAfterRestart).toMatchObject({
        kind: 'visible',
        request: { requestId, state: 'pending', fulfilledConnectionId: null },
      });
      const priorClaimAfterRestart = await validatePriorClaimAtCurrentEpoch({
        layout,
        owner: priorClaimOwner,
      });
      expect(priorClaimAfterRestart.installationId).toBe(priorClaimOwner.installationId);
      expect(priorClaimAfterRestart.admissionEpoch).not.toBe(priorClaimOwner.admissionEpoch);
      expect(priorClaimAfterRestart.validity).toEqual({ kind: 'invalid', reason: 'claim_expired' });
      const statusAfterOwnerValidation = await invokeAsAgent({
        daemon: second,
        secret,
        operationId: 'lifecycle.status',
        operationInput: {},
      });
      expect(statusAfterOwnerValidation.clock).toBe('trusted');
      const humanAtSecond = await loginAfterRestart(second, secret);
      const requestAtTrustedTime = await readRequestOnceClaimExpires({
        daemon: second,
        secret,
        requestId,
      });
      const auditAfterRestart = await auditEntries(second, humanAtSecond);

      expect(interruptedCli.code).not.toBe(0);
      expect(handlesAfterExit).toEqual(handlesWhileHeld);
      expect(handlesAtSecondStart).toEqual([]);
      expect(requestAtTrustedTime).toMatchObject({
        kind: 'visible',
        request: { requestId, state: 'pending', activeClaimId: null, fulfilledConnectionId: null },
      });
      expect(secretEffectsAtSecondStart).toEqual([
        { kind: 'import', state: 'removed', credentialHandle: handlesWhileHeld[0] },
      ]);
      expect(eventsOf(auditAfterRestart, recoveryEventType)).toHaveLength(1);
      expect(eventsOf(auditAfterRestart, removalEventType)).toEqual([]);
      expectRequestsInOrder({
        requests: await fixtureRequests(second),
        expected: [heldRequest(key, 'key_permissions')],
      });

      const fulfilled = await fulfillWithCli({ daemon: second, requestId, key });
      const fulfilledOutput = recordOf(JSON.parse(fulfilled.stdout));
      const connectionId = textField(recordOf(fulfilledOutput?.connection), 'connectionId');
      await waitForObservationAfter({
        daemon: second,
        human: humanAtSecond,
        connectionId,
        previousSuccessAt: null,
      });
      const handlesAfterSecondFulfillment = await lookAfter(fiberSettleMilliseconds, () =>
        custodyFileProviderHandles(layout),
      );
      const btcAfterEnrollment = await btcBalance(second, humanAtSecond);
      const publicationsBeforeSecondRestart = eventsOf(
        await auditEntries(second, humanAtSecond),
        publicationEventType,
      ).length;
      const requestsBeforeSecondRestart = await fixtureRequests(second);
      const observedBeforeSecondRestart = recordOf(
        (await readConnection({ daemon: second, human: humanAtSecond, connectionId }))?.observation,
      )?.lastSuccessAt;

      expect(fulfilled.code).toBe(0);
      expect(fulfilledOutput).toMatchObject({
        kind: 'accepted',
        connection: { connectionId, state: 'active', rail: 'verification_fixture' },
      });
      expect(handlesAfterSecondFulfillment).toHaveLength(1);
      expect(handlesAfterSecondFulfillment).not.toEqual(handlesWhileHeld);
      expectRequestsInOrder({
        requests: requestsBeforeSecondRestart,
        expected: [
          heldRequest(key, 'key_permissions'),
          signedRequest(key, 'key_permissions'),
          signedRequest(key, 'accounts'),
          signedRequest(key, 'key_permissions'),
          signedRequest(key, 'accounts'),
        ],
      });
      expect(btcAfterEnrollment).toEqual([
        { available: '2', executionPosture: 'verification_fixture' },
      ]);
      expect(publicationsBeforeSecondRestart).toBe(1);

      await sigtermAndExpectCleanExit(second);
      const third = await start({ layout, coinbaseConfiguration });
      const humanAtThird = await loginAfterRestart(third, secret);
      await waitForObservationAfter({
        daemon: third,
        human: humanAtThird,
        connectionId,
        previousSuccessAt: observedBeforeSecondRestart,
      });
      const requestsAfterThirdStart = (
        await lookAfter(fiberSettleMilliseconds, () => fixtureRequests(third))
      ).slice(requestsBeforeSecondRestart.length);
      const btcAfterRestart = await btcBalance(third, humanAtThird);
      const publicationsAfterRestart = eventsOf(
        await auditEntries(third, humanAtThird),
        publicationEventType,
      );

      expectRequestsInOrder({
        requests: requestsAfterThirdStart,
        expected: [signedRequest(key, 'key_permissions'), signedRequest(key, 'accounts')],
      });
      expect(btcAfterRestart).toEqual([
        { available: '3', executionPosture: 'verification_fixture' },
      ]);
      expect(publicationsAfterRestart).toHaveLength(publicationsBeforeSecondRestart + 1);
    },
    testTimeoutMilliseconds,
  );

  it(
    'SIGTERM while the fixture holds the first observation read after enrollment leaves the connection active with no balance published, and the first run after the restart reads the next snapshot and publishes it once',
    async () => {
      const key = generateCoinbaseKey();
      const layout = temporaryLayout();
      const coinbaseConfiguration = fixtureConfiguration({
        key,
        balances: [snapshotS1, snapshotS2],
        faults: [{ endpoint: 'accounts', occurrence: 2, kind: 'hold' }],
      });
      const first = await start({ layout, coinbaseConfiguration });
      const human = await enrollCliHuman(first);
      const { secret, requestId } = await createAgentRequest({ daemon: first, human });
      await waitForTrustedTime(first, human);

      const fulfilled = await fulfillWithCli({ daemon: first, requestId, key });
      const connectionId = textField(
        recordOf(recordOf(JSON.parse(fulfilled.stdout))?.connection),
        'connectionId',
      );
      await waitForHeldRequest(first, 'accounts');
      const balancesWhileHeld = await balanceRows(first, human);
      const publicationsWhileHeld = eventsOf(
        await auditEntries(first, human),
        publicationEventType,
      );
      await sigtermAndExpectCleanExit(first);
      const requestsBeforeRestart = await fixtureRequests(layout);

      const second = await start({ layout, coinbaseConfiguration });
      const agentViewAfterRestart = await invokeAsAgent({
        daemon: second,
        secret,
        operationId: 'connections.read',
        operationInput: { connectionId },
      });
      const humanAtSecond = await loginAfterRestart(second, secret);
      await waitForObservationAfter({
        daemon: second,
        human: humanAtSecond,
        connectionId,
        previousSuccessAt: null,
      });
      const balancesAfterRun = await lookAfter(fiberSettleMilliseconds, () =>
        balanceRows(second, humanAtSecond),
      );
      const launchesAndPublications = (await auditEntries(second, humanAtSecond))
        .map((entry) => entry.eventType)
        .filter((eventType) => eventType === launchEventType || eventType === publicationEventType);

      expect(fulfilled.code).toBe(0);
      expect(balancesWhileHeld).toEqual([]);
      expect(publicationsWhileHeld).toEqual([]);
      expectRequestsInOrder({
        requests: requestsBeforeRestart,
        expected: [
          signedRequest(key, 'key_permissions'),
          signedRequest(key, 'accounts'),
          signedRequest(key, 'key_permissions'),
          heldRequest(key, 'accounts'),
        ],
      });
      expect(agentViewAfterRestart).toMatchObject({
        kind: 'visible',
        connection: { connectionId, state: 'active', blockedReason: null },
      });
      expect(
        balancesAfterRun.map((row) => ({ asset: row.asset, available: row.available })),
      ).toEqual(
        matching.arrayContaining([
          { asset: 'BTC', available: '2' },
          { asset: 'USD', available: '100' },
        ]),
      );
      expect(balancesAfterRun).toHaveLength(2);
      expect(launchesAndPublications).toEqual([
        launchEventType,
        launchEventType,
        publicationEventType,
      ]);
      expectRequestsInOrder({
        requests: (await fixtureRequests(second)).slice(requestsBeforeRestart.length),
        expected: [signedRequest(key, 'key_permissions'), signedRequest(key, 'accounts')],
      });
    },
    testTimeoutMilliseconds,
  );
});
