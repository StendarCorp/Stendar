import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  claimFixtureRequest,
  coinbaseFixtureConfiguration,
  connectionAgentScopes,
  createFixtureRequest,
  custodyFileProviderHandles,
  fixtureRequestsOf,
  freshDurableIdentity,
  fulfillInputOf,
  generateCoinbaseKey,
  invokeAsHuman,
  startFixtureDaemon,
  waitForTrustedTime,
  waitForTrustedTimeAsAgent,
  type FixtureDaemon,
  type GeneratedCoinbaseKey,
} from './connection-lifecycle-harness.ts';
import {
  authedClient,
  authenticateHuman,
  issueAgentCredential,
  loginHuman,
  recordOf,
  removeTemporaryLayouts,
  stopDaemonWithDetails,
  temporaryLayout,
  textField,
  type HumanSession,
  type TemporaryLayout,
} from './exchange-lifecycle-harness.ts';

const setupTimeoutMilliseconds = 300_000;
const stepTimeoutMilliseconds = 60_000;
const cleanupKillMilliseconds = 30_000;
const fulfillOperationId = 'connections.enrollment-request.fulfill';
const portfolioUuid = '7e1c4b90-3a5d-4f28-b6e7-91d0c2a8f465';

const running = new Set<FixtureDaemon>();

const stopOrKill = async (daemon: FixtureDaemon): Promise<void> => {
  const killTimer = setTimeout(() => {
    daemon.child.kill('SIGKILL');
  }, cleanupKillMilliseconds);
  await stopDaemonWithDetails(daemon);
  clearTimeout(killTimer);
};

afterAll(async () => {
  for (const daemon of running) await stopOrKill(daemon);
  running.clear();
  removeTemporaryLayouts();
}, cleanupKillMilliseconds * 2);

const launch = async (
  layout: TemporaryLayout,
  key: GeneratedCoinbaseKey,
): Promise<FixtureDaemon> => {
  const daemon = await startFixtureDaemon({
    layout,
    coinbaseConfiguration: coinbaseFixtureConfiguration({
      keys: [key],
      portfolioUuid,
      permissions: { canView: true, canTrade: true, canTransfer: false },
      balances: [[{ currency: 'BTC', available: '1', hold: '0' }]],
    }),
  });
  running.add(daemon);
  return daemon;
};

const endProcess = {
  graceful: (daemon: FixtureDaemon) => stopDaemonWithDetails(daemon),
  killed: (daemon: FixtureDaemon) =>
    new Promise<void>((resolve) => {
      daemon.child.once('exit', () => {
        resolve();
      });
      daemon.child.kill('SIGKILL');
    }),
} as const;

interface RestartedClaim {
  readonly layout: TemporaryLayout;
  readonly key: GeneratedCoinbaseKey;
  readonly restarted: FixtureDaemon;
  readonly preRestartHuman: HumanSession;
  readonly freshHuman: HumanSession;
  readonly requestId: string;
  readonly claimId: string;
  readonly claimExpiresAtMilliseconds: number;
}

const claimThenRestart = async (end: keyof typeof endProcess): Promise<RestartedClaim> => {
  const layout = temporaryLayout();
  const key = generateCoinbaseKey();
  const first = await launch(layout, key);
  const preRestartHuman = await authenticateHuman(first, 'global');
  await waitForTrustedTime(first, preRestartHuman);
  const agentSecret = await issueAgentCredential({
    daemon: first,
    human: preRestartHuman,
    scopes: connectionAgentScopes,
  });
  const requestId = await createFixtureRequest(first, preRestartHuman);
  const { claimed } = await claimFixtureRequest(first, { human: preRestartHuman, requestId });
  if (claimed.kind !== 'accepted') {
    throw new Error(`the request was not claimed ${JSON.stringify(claimed)}`);
  }
  const claim = recordOf(claimed.claim);
  await endProcess[end](first);
  running.delete(first);
  const restarted = await launch(layout, key);
  await waitForTrustedTimeAsAgent(restarted, agentSecret);
  return {
    layout,
    key,
    restarted,
    preRestartHuman,
    freshHuman: await loginHuman(restarted, preRestartHuman.humanId),
    requestId,
    claimId: textField(claim, 'claimId'),
    claimExpiresAtMilliseconds: Date.parse(textField(claim, 'expiresAt')),
  };
};

const fulfillInvocation = async (state: RestartedClaim) => {
  const described = await authedClient(
    state.restarted,
    state.freshHuman.privateKey,
    state.freshHuman.session,
    Buffer.from('{}'),
    `describe-${state.freshHuman.session.sessionId}`,
  ).describe(OperationIdSchema.parse(fulfillOperationId));
  if (described.kind !== 'operation-described') {
    throw new Error(`${fulfillOperationId} was not described ${JSON.stringify(described)}`);
  }
  const durable = freshDurableIdentity('pre-restart-fulfill');
  return {
    operation: described.contract,
    input: {
      ...fulfillInputOf({ requestId: state.requestId, claimId: state.claimId, key: state.key }),
      ...durable,
    },
    idempotencyKey: durable.idempotencyKey,
    requestId: durable.callerRequestId,
  };
};

describe.each([
  { end: 'graceful' as const, name: 'a SIGTERM stop' },
  { end: 'killed' as const, name: 'a SIGKILL' },
])(
  'connections enrollment claims after $name and restart of the built verification daemon',
  (example) => {
    let state: RestartedClaim | undefined;
    const stateOf = (): RestartedClaim => {
      if (state === undefined) throw new Error('the claim and restart did not complete');
      return state;
    };

    beforeAll(async () => {
      state = await claimThenRestart(example.end);
    }, setupTimeoutMilliseconds);

    it(
      'the pre-restart session is refused at authentication when it invokes public fulfill',
      async () => {
        const current = stateOf();
        const invocation = await fulfillInvocation(current);

        await expect(
          authedClient(
            current.restarted,
            current.preRestartHuman.privateKey,
            current.preRestartHuman.session,
            Buffer.from(JSON.stringify(invocation)),
            invocation.requestId,
          ).invoke(invocation),
        ).rejects.toMatchObject({ status: 401, code: 'AUTHENTICATION_REJECTED' });
      },
      stepTimeoutMilliseconds,
    );

    it(
      'public fulfill by the same human in a fresh session rejects the pre-restart claim as claim_expired within its timeout, before any key import, and the request stays pending',
      async () => {
        const current = stateOf();
        expect(current.freshHuman.admissionEpoch).toBeGreaterThan(
          current.preRestartHuman.admissionEpoch,
        );

        const fulfilled = await invokeAsHuman({
          daemon: current.restarted,
          human: current.freshHuman,
          operationId: fulfillOperationId,
          operationInput: fulfillInputOf({
            requestId: current.requestId,
            claimId: current.claimId,
            key: current.key,
          }),
          durable: freshDurableIdentity('fulfill'),
        });

        expect(Date.now()).toBeLessThan(current.claimExpiresAtMilliseconds);
        expect(fulfilled).toEqual({ kind: 'rejected', reason: 'claim_expired' });
        const read = await invokeAsHuman({
          daemon: current.restarted,
          human: current.freshHuman,
          operationId: 'connections.enrollment-request.read',
          operationInput: { requestId: current.requestId },
        });
        expect(recordOf(read.request)).toMatchObject({ state: 'pending' });
        expect(await fixtureRequestsOf(current.restarted)).toBe('fixture_never_opened');
        expect(await custodyFileProviderHandles(current.layout)).toEqual([]);
      },
      stepTimeoutMilliseconds,
    );

    it(
      'the fresh session can claim the request again, getting a claim other than the pre-restart one',
      async () => {
        const current = stateOf();

        const { claimed } = await claimFixtureRequest(current.restarted, {
          human: current.freshHuman,
          requestId: current.requestId,
        });

        expect(claimed.kind).toBe('accepted');
        expect(textField(recordOf(claimed.claim), 'claimId')).not.toBe(current.claimId);
      },
      stepTimeoutMilliseconds,
    );
  },
);
