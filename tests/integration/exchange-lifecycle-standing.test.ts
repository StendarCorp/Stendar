import { afterEach, describe, expect, it } from 'vitest';
import {
  agentPrincipalId,
  authenticateHuman,
  baseVenueConfiguration,
  createStandingAuthorization,
  exchangeAgentScopes,
  invokeOperation,
  issueAgentCredential,
  listAgentGrants,
  listAssignedProposals,
  listHumanGrants,
  liveSmokeGrantDocument,
  numberField,
  outputOf,
  planBuy,
  proposeBuy,
  proposePlanned,
  readVenueRecord,
  removeTemporaryLayouts,
  revokeGrant,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  textField,
  waitForAction,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';

const testTimeoutMilliseconds = 180_000;
const grantValidityMilliseconds = 3_600_000;
const secondGrantValidityOffsetMilliseconds = 60_000;

const capacity = (notional: string, count: number) => ({
  notional: { kind: 'bounded', amount: notional },
  count: { kind: 'bounded', count },
});

const grantView = (grants: readonly Readonly<Record<string, unknown>>[], id: string) => {
  const grant = grants.find((entry) => entry.id === id);
  if (grant === undefined) throw new Error(`expected grant ${id} in ${JSON.stringify(grants)}`);
  return { status: grant.status, remaining: grant.remaining, reservations: grant.reservations };
};

const assignedActionIds = (proposals: readonly Readonly<Record<string, unknown>>[]) =>
  proposals.map((proposal) => proposal.actionId);

describe('the verification daemon routes exchange proposals through the live smoke standing authorization', () => {
  const startedDaemons: VerificationDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'executes a covered proposal without an interrupt, lets exactly one of two concurrent proposals execute under the grant, and routes the next proposal to the human after revoking a second grant that differs only in its expiry',
    async () => {
      const expiresAt = new Date(Date.now() + grantValidityMilliseconds).toISOString();
      const secondExpiresAt = new Date(
        Date.now() + grantValidityMilliseconds + secondGrantValidityOffsetMilliseconds,
      ).toISOString();
      const daemon = await startVerificationDaemon({
        layout: temporaryLayout(),
        venueConfiguration: baseVenueConfiguration(),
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

      const initialGrants = await listAgentGrants({ daemon, secret });
      expect(initialGrants).toHaveLength(1);
      const grantOneId = textField(initialGrants[0], 'id');
      expect(grantView(initialGrants, grantOneId)).toEqual({
        status: 'active',
        remaining: capacity('10', 2),
        reservations: [],
      });
      expect(await listHumanGrants({ daemon, human })).toEqual(initialGrants);

      const covered = await proposeBuy({ daemon, secret, quantity: '4' });
      expect(covered.action).toMatchObject({
        state: 'scheduled',
        coverage: { kind: 'standing_authorization', standingAuthorizationId: grantOneId },
      });
      const coveredActionId = textField(covered.action, 'id');
      expect(assignedActionIds(await listAssignedProposals({ daemon, human }))).not.toContain(
        coveredActionId,
      );
      await waitForAction({ daemon, secret, actionId: coveredActionId, states: ['succeeded'] });
      expect(assignedActionIds(await listAssignedProposals({ daemon, human }))).not.toContain(
        coveredActionId,
      );
      expect(grantView(await listAgentGrants({ daemon, secret }), grantOneId)).toEqual({
        status: 'active',
        remaining: capacity('5.99', 1),
        reservations: [],
      });

      const firstPlan = await planBuy({ daemon, secret, quantity: '4' });
      const secondPlan = await planBuy({ daemon, secret, quantity: '4' });
      const concurrent = await Promise.all(
        [firstPlan, secondPlan].map((planned) => proposePlanned({ daemon, secret, planned })),
      );
      const settled = await Promise.all(
        concurrent.map((proposed) =>
          waitForAction({
            daemon,
            secret,
            actionId: textField(proposed.action, 'id'),
            states: ['succeeded', 'awaiting_approval'],
          }),
        ),
      );
      const executed = settled.filter((action) => action.state === 'succeeded');
      const waiting = settled.filter((action) => action.state === 'awaiting_approval');
      expect(executed).toHaveLength(1);
      expect(waiting).toHaveLength(1);
      expect(executed[0]).toMatchObject({
        coverage: { kind: 'standing_authorization', standingAuthorizationId: grantOneId },
      });
      expect(waiting[0]).toMatchObject({ coverage: { kind: 'human_approval' } });
      const executedActionId = textField(executed[0], 'id');
      expect(assignedActionIds(await listAssignedProposals({ daemon, human }))).toContain(
        textField(waiting[0], 'id'),
      );
      expect(grantView(await listAgentGrants({ daemon, secret }), grantOneId)).toEqual({
        status: 'active',
        remaining: capacity('1.98', 0),
        reservations: [],
      });

      await createStandingAuthorization({
        daemon,
        human,
        document: liveSmokeGrantDocument({ principalId, expiresAt: secondExpiresAt }),
      });
      const beforeRevocation = await listAgentGrants({ daemon, secret });
      expect(beforeRevocation).toHaveLength(2);
      const grantTwo = beforeRevocation.find((entry) => entry.id !== grantOneId);
      const grantTwoId = textField(grantTwo, 'id');
      expect(grantView(beforeRevocation, grantTwoId)).toEqual({
        status: 'active',
        remaining: capacity('10', 2),
        reservations: [],
      });
      expect(
        outputOf(
          await revokeGrant({
            daemon,
            human,
            id: grantTwoId,
            expectedVersion: numberField(grantTwo, 'version'),
          }),
        ),
      ).toMatchObject({ kind: 'revoked', id: grantTwoId, status: 'revoked' });
      expect(grantView(await listAgentGrants({ daemon, secret }), grantTwoId).status).toBe(
        'revoked',
      );
      const afterRevocation = await proposeBuy({ daemon, secret, quantity: '4' });
      expect(afterRevocation.action).toMatchObject({
        state: 'awaiting_approval',
        coverage: { kind: 'human_approval' },
      });
      expect(assignedActionIds(await listAssignedProposals({ daemon, human }))).toContain(
        textField(afterRevocation.action, 'id'),
      );

      const venueRecord = await readVenueRecord(daemon);
      expect(
        venueRecord.requests
          .filter((request) => request.kind === 'submit')
          .map((request) => request.correlationId),
      ).toEqual([coveredActionId, executedActionId]);
      expect(
        outputOf(
          await invokeOperation(
            daemon,
            human.privateKey,
            human.session,
            'audit.verify',
            {},
            'standing-audit-verify',
          ),
        ),
      ).toMatchObject({ kind: 'verified' });
    },
    testTimeoutMilliseconds,
  );
});
