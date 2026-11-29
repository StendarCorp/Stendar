import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentPrincipalId,
  auditEventTypes,
  authenticateHuman,
  createStandingAuthorization,
  delayedResponseVenueConfiguration,
  exchangeAgentScopes,
  invokeSecret,
  issueAgentCredential,
  listAgentGrants,
  listAssignedProposals,
  liveSmokeGrantDocument,
  numberField,
  outputOf,
  proposeBuy,
  readVenueRecord,
  recordOf,
  removeTemporaryLayouts,
  revokeGrant,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  textField,
  waitForAction,
  type DaemonEndpoints,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';

const testTimeoutMilliseconds = 180_000;
const grantValidityMilliseconds = 3_600_000;
const replayPollMilliseconds = 100;
const replayWaitMilliseconds = 20_000;
const settledStates = [
  'awaiting_approval',
  'succeeded',
  'partially_succeeded',
  'failed',
  'cancelled',
  'reconciliation_required',
];

const attemptKinds = (action: Readonly<Record<string, unknown>>) =>
  (Array.isArray(action.attempts) ? action.attempts : []).map((attempt) => recordOf(attempt)?.kind);

const cancelAction = (input: {
  readonly daemon: DaemonEndpoints;
  readonly secret: string;
  readonly actionId: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
}) =>
  invokeSecret(
    input.daemon,
    input.secret,
    'action.cancel',
    {
      idempotencyKey: input.idempotencyKey,
      callerRequestId: input.callerRequestId,
      actionId: input.actionId,
    },
    { idempotencyKey: input.idempotencyKey, requestId: input.callerRequestId },
  );

describe('the verification daemon orders revocation, stop, and cancellation around an attempt record held by a delayed venue response', () => {
  const startedDaemons: VerificationDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  const startRace = async () => {
    const expiresAt = new Date(Date.now() + grantValidityMilliseconds).toISOString();
    const daemon = await startVerificationDaemon({
      layout: temporaryLayout(),
      venueConfiguration: delayedResponseVenueConfiguration(),
    });
    startedDaemons.push(daemon);
    const human = await authenticateHuman(daemon, 'global');
    const secret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
    const principalId = await agentPrincipalId({ daemon, secret });
    await createStandingAuthorization({
      daemon,
      human,
      document: liveSmokeGrantDocument({ principalId, expiresAt }),
    });
    const actionAId = textField((await proposeBuy({ daemon, secret, quantity: '4' })).action, 'id');
    await waitForAction({ daemon, secret, actionId: actionAId, states: ['executing'] });
    const proposedB = await proposeBuy({ daemon, secret, quantity: '4' });
    expect(proposedB.action).toMatchObject({
      state: 'scheduled',
      coverage: { kind: 'standing_authorization' },
    });
    return {
      daemon,
      human,
      secret,
      principalId,
      actionAId,
      actionBId: textField(proposedB.action, 'id'),
    };
  };

  const expectRaceOrdering = async (race: {
    readonly daemon: DaemonEndpoints;
    readonly secret: string;
    readonly actionAId: string;
  }) => {
    const read = await invokeSecret(race.daemon, race.secret, 'action.read', {
      actionId: race.actionAId,
    });
    const state = recordOf(outputOf(read)?.action)?.state;
    if (state !== 'executing') {
      throw new Error(
        `the race precondition did not hold: action A was ${String(state)}, not executing, when the competing transition returned`,
      );
    }
  };

  const settle = (
    race: { readonly daemon: DaemonEndpoints; readonly secret: string },
    actionId: string,
  ) => waitForAction({ daemon: race.daemon, secret: race.secret, actionId, states: settledStates });

  const expectOneFilledSubmission = async (daemon: VerificationDaemon, actionAId: string) => {
    const venueRecord = await readVenueRecord(daemon);
    expect(
      venueRecord.requests
        .filter((request) => request.kind === 'submit')
        .map((request) => request.correlationId),
    ).toEqual([actionAId]);
    expect(
      venueRecord.orders.map((order) => ({
        correlationId: order.correlationId,
        filledQuantity: order.filledQuantity,
        status: order.status,
      })),
    ).toEqual([{ correlationId: actionAId, filledQuantity: '4', status: 'filled' }]);
    return venueRecord;
  };

  it(
    'revocation loses to the action whose attempt record is committed and reroutes the unstarted action to the human',
    async () => {
      const race = await startRace();
      const { daemon, human, secret, actionAId, actionBId } = race;
      const grants = await listAgentGrants({ daemon, secret });
      expect(grants).toHaveLength(1);
      expect(
        outputOf(
          await revokeGrant({
            daemon,
            human,
            id: textField(grants[0], 'id'),
            expectedVersion: numberField(grants[0], 'version'),
          }),
        ),
      ).toMatchObject({ kind: 'revoked', status: 'revoked' });
      await expectRaceOrdering(race);

      const actionA = await settle(race, actionAId);
      expect(actionA.state).toBe('succeeded');
      expect(attemptKinds(actionA)).toEqual(['submission']);
      const actionB = await settle(race, actionBId);
      expect(actionB).toMatchObject({
        state: 'awaiting_approval',
        coverage: { kind: 'human_approval' },
      });
      expect(attemptKinds(actionB)).toEqual([]);
      expect(
        (await listAssignedProposals({ daemon, human })).map((proposal) => proposal.actionId),
      ).toContain(actionBId);
      await expectOneFilledSubmission(daemon, actionAId);
    },
    testTimeoutMilliseconds,
  );

  it(
    'an emergency self-stop loses to the action whose attempt record is committed and cancels only the unstarted action',
    async () => {
      const race = await startRace();
      const { daemon, secret, principalId, actionAId, actionBId } = race;
      const idempotencyKey = `stop-${randomUUID()}`;
      const callerRequestId = `caller-stop-${randomUUID()}`;
      const stopped = outputOf(
        await invokeSecret(
          daemon,
          secret,
          'authority.emergency.stop',
          {
            idempotencyKey,
            callerRequestId,
            scope: { kind: 'self', principalKind: 'agent', principalId },
          },
          { idempotencyKey, requestId: callerRequestId },
        ),
      );
      expect(stopped?.kind).toBe('stopped');
      expect(stopped?.cancelledActionIds).toEqual([actionBId]);
      await expectRaceOrdering(race);

      const actionA = await settle(race, actionAId);
      expect(actionA.state).toBe('succeeded');
      expect(attemptKinds(actionA)).toEqual(['submission']);
      const actionB = await settle(race, actionBId);
      expect(actionB).toMatchObject({ state: 'cancelled', terminalCause: 'emergency_stop' });
      expect(attemptKinds(actionB)).toEqual([]);
      await expectOneFilledSubmission(daemon, actionAId);
    },
    testTimeoutMilliseconds,
  );

  it(
    'cancellation loses to the action whose attempt record is committed and resolves too late, and stops the unstarted action before its attempt',
    async () => {
      const race = await startRace();
      const { daemon, human, secret, actionAId, actionBId } = race;
      const cancelA = {
        daemon,
        secret,
        actionId: actionAId,
        idempotencyKey: `cancel-a-${randomUUID()}`,
        callerRequestId: `caller-cancel-a-${randomUUID()}`,
      };
      const cancelledA = outputOf(await cancelAction(cancelA));
      expect(cancelledA).toMatchObject({
        kind: 'requested',
        request: { state: 'awaiting_attempt' },
      });
      const requestId = textField(cancelledA?.request, 'id');
      expect(
        outputOf(
          await cancelAction({
            daemon,
            secret,
            actionId: actionBId,
            idempotencyKey: `cancel-b-${randomUUID()}`,
            callerRequestId: `caller-cancel-b-${randomUUID()}`,
          }),
        ),
      ).toMatchObject({ kind: 'stopped', request: { state: 'stopped_before_attempt' } });
      await expectRaceOrdering(race);

      const actionB = await settle(race, actionBId);
      expect(actionB).toMatchObject({
        state: 'cancelled',
        terminalCause: 'cancellation_requested',
      });
      expect(attemptKinds(actionB)).toEqual([]);
      expect((await settle(race, actionAId)).state).toBe('succeeded');

      const deadline = Date.now() + replayWaitMilliseconds;
      let replay = outputOf(await cancelAction(cancelA));
      while (recordOf(replay?.request)?.state === 'awaiting_attempt' && Date.now() < deadline) {
        await new Promise((resolve) => {
          setTimeout(resolve, replayPollMilliseconds);
        });
        replay = outputOf(await cancelAction(cancelA));
      }
      expect(replay).toMatchObject({
        replayed: true,
        request: { id: requestId, state: 'too_late' },
      });
      expect(
        (await auditEventTypes({ daemon, human })).filter(
          (eventType) => eventType === 'action.cancellation.resolved',
        ),
      ).toHaveLength(1);
      const venueRecord = await expectOneFilledSubmission(daemon, actionAId);
      expect(venueRecord.requests.filter((request) => request.kind === 'cancel')).toEqual([]);
    },
    testTimeoutMilliseconds,
  );
});
