import { afterEach, describe, expect, it } from 'vitest';
import {
  auditEventTypes,
  authenticateHuman,
  buyPlanInput,
  decideProposal,
  exchangeAgentScopes,
  issueAgentCredential,
  listAssignedProposals,
  outputOf,
  readVenueRecord,
  recordOf,
  recordingAgent,
  removeTemporaryLayouts,
  sixOfTenVenueConfiguration,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  textField,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';
import { matching } from '../matchers.js';
import { lookUntil } from '../../tooling/verify-stendar/src/wait.ts';

const testTimeoutMilliseconds = 180_000;
const actionPollMilliseconds = 100;
const actionWaitMilliseconds = 20_000;

const sentinelFaultQuantity = '3.14159';
const sentinelFaultPrice = '0.271828';

const sixOfTenWithSentinelFault = () => {
  const configuration = sixOfTenVenueConfiguration();
  return {
    ...configuration,
    faults: [
      ...(configuration.faults ?? []),
      {
        trigger: { kind: 'submission_ordinal' as const, ordinal: 999 },
        point: {
          kind: 'partial_completion' as const,
          fills: [{ quantity: sentinelFaultQuantity, price: sentinelFaultPrice }],
          completion: { kind: 'none' as const },
        },
      },
    ],
  };
};

const books = ['orders', 'fills', 'fees', 'acquisitions'];

type RecordingAgent = ReturnType<typeof recordingAgent>;

const waitForAgentAction = async (
  agent: RecordingAgent,
  actionId: string,
  accepts: (action: Readonly<Record<string, unknown>>) => boolean,
): Promise<Readonly<Record<string, unknown>>> => {
  const { answer, reached } = await lookUntil(
    async () => {
      const read = await agent.invoke('action.read', { actionId });
      const action = recordOf(outputOf(read)?.action);
      return {
        answer: read,
        reached: action !== undefined && accepts(action) ? action : undefined,
      };
    },
    (read) => read.reached !== undefined,
    { within: actionWaitMilliseconds, pause: actionPollMilliseconds },
  );
  if (reached === undefined) {
    throw new Error(
      `action ${actionId} did not reach the expected state ${JSON.stringify(answer)}`,
    );
  }
  return reached;
};

const planAndPropose = async (agent: RecordingAgent, label: string) => {
  const planned = outputOf(await agent.invoke('exchange.plan', buyPlanInput('10')));
  if (planned?.kind !== 'planned') throw new Error(`expected a plan ${JSON.stringify(planned)}`);
  const planId = textField(planned, 'planId');
  const planDigest = textField(planned, 'planDigest');
  const idempotencyKey = `propose-${label}`;
  const callerRequestId = `caller-propose-${label}`;
  const proposed = outputOf(
    await agent.invoke(
      'action.propose',
      { planId, planDigest, idempotencyKey, callerRequestId },
      { idempotencyKey, requestId: callerRequestId },
    ),
  );
  if (proposed?.kind !== 'accepted') {
    throw new Error(`expected an accepted proposal ${JSON.stringify(proposed)}`);
  }
  return { planId, planDigest, idempotencyKey, actionId: textField(proposed.action, 'id') };
};

const stopInput = (actionId: string, label: string) => ({
  input: { idempotencyKey: label, callerRequestId: `caller-${label}`, actionId },
  envelope: { idempotencyKey: label, requestId: `caller-${label}` },
});

const listedBook = async (agent: RecordingAgent, book: string) =>
  outputOf(await agent.invoke(`books.${book}.list`, {}))?.items;

describe('exchange lifecycle responses visible to agents', () => {
  const startedDaemons: VerificationDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'no agent response carries venue fault configuration or attempt material, and a second agent guessing the first agent identifiers learns none of its facts',
    async () => {
      const daemon = await startVerificationDaemon({
        layout: temporaryLayout(),
        venueConfiguration: sixOfTenWithSentinelFault(),
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      const agentA = recordingAgent({
        daemon,
        secret: await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes }),
      });
      const agentB = recordingAgent({
        daemon,
        secret: await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes }),
      });

      const principalA = textField(
        recordOf(outputOf(await agentA.invoke('identity.self.read', {}))?.principal),
        'principalId',
      );
      const proposalA = await planAndPropose(agentA, 'agent-a');
      expect(
        outputOf(
          await decideProposal({
            daemon,
            human,
            actionId: proposalA.actionId,
            outcome: 'approved_once',
            pinPolicyRevision: false,
            approvalValidity: null,
          }),
        ),
      ).toMatchObject({ kind: 'decided', outcome: 'approved_once' });
      await waitForAgentAction(
        agentA,
        proposalA.actionId,
        (action) =>
          action.state === 'executing' && recordOf(action.financialResult)?.filledQuantity === '6',
      );
      const cancelA = stopInput(proposalA.actionId, 'cancel-agent-a');
      expect(
        outputOf(await agentA.invoke('action.cancel', cancelA.input, cancelA.envelope)),
      ).toMatchObject({ kind: 'requested' });
      expect(
        await waitForAgentAction(
          agentA,
          proposalA.actionId,
          (action) => action.state === 'partially_succeeded',
        ),
      ).toMatchObject({ financialResult: { filledQuantity: '6', unfilledQuantity: '4' } });
      for (const book of books) await listedBook(agentA, book);
      await agentA.invoke('action.list', {});

      const proposalB = await planAndPropose(agentB, 'agent-b');
      expect(
        recordOf(outputOf(await agentB.invoke('action.read', { actionId: proposalB.actionId })))
          ?.action,
      ).toMatchObject({ state: 'awaiting_approval' });

      expect(
        outputOf(await agentB.invoke('action.read', { actionId: proposalA.actionId })),
      ).toEqual({ kind: 'unknown' });
      const cancelGuess = stopInput(proposalA.actionId, 'cancel-guess-agent-b');
      expect(
        outputOf(await agentB.invoke('action.cancel', cancelGuess.input, cancelGuess.envelope)),
      ).toEqual({ kind: 'unknown' });
      const withdrawGuess = stopInput(proposalA.actionId, 'withdraw-guess-agent-b');
      expect(
        outputOf(
          await agentB.invoke('action.withdraw', withdrawGuess.input, withdrawGuess.envelope),
        ),
      ).toEqual({ kind: 'unknown' });
      expect(await agentB.recover('action.propose', proposalA.idempotencyKey)).toEqual({
        kind: 'record-unknown',
      });

      const listedB = outputOf(await agentB.invoke('action.list', {}));
      expect(
        (Array.isArray(listedB?.actions) ? listedB.actions : []).map(
          (action) => recordOf(action)?.id,
        ),
      ).toEqual([proposalB.actionId]);
      for (const book of [...books, 'observations']) {
        expect(await listedBook(agentB, book)).toEqual([]);
      }
      expect(outputOf(await agentB.invoke('authority.standing-authorization.list', {}))).toEqual({
        kind: 'listed',
        grants: [],
        nextCursor: null,
      });
      expect(outputOf(await agentB.invoke('authority.emergency.list', {}))).toMatchObject({
        kind: 'emergency',
        restrictions: [],
      });

      const venueConfigurationDigest = (await readVenueRecord(daemon)).opens[0]
        ?.configurationDigest;
      if (venueConfigurationDigest === undefined) throw new Error('the venue never opened');
      const faultAndAttemptMaterial = [
        sentinelFaultQuantity,
        sentinelFaultPrice,
        venueConfigurationDigest,
        `${proposalA.actionId}:1`,
      ];
      const factsOfA = [proposalA.actionId, proposalA.planId, proposalA.planDigest, principalA];
      for (const response of [...agentA.responses, ...agentB.responses]) {
        for (const material of faultAndAttemptMaterial) {
          expect(response).not.toContain(material);
        }
      }
      for (const response of agentB.responses) {
        for (const fact of factsOfA) expect(response).not.toContain(fact);
      }
    },
    testTimeoutMilliseconds,
  );

  it(
    'a secret-shaped accountId is refused before it reaches the venue, plan storage, the approval prompt, the order book, or the daemon log',
    async () => {
      const daemon = await startVerificationDaemon({
        layout: temporaryLayout(),
        venueConfiguration: sixOfTenVenueConfiguration(),
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      const agent = recordingAgent({
        daemon,
        secret: await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes }),
      });
      const secretShapedAccountIds = ['MarketDataSyncAgent2', 'ABCD-EFGH-JKMN-PQRS-TVWX'];

      for (const accountId of secretShapedAccountIds) {
        expect(
          outputOf(await agent.invoke('exchange.plan', { ...buyPlanInput('10'), accountId })),
        ).toEqual({
          kind: 'blocked',
          blocker: {
            code: 'SECRET_MATERIAL_SHAPED',
            message: matching.stringContaining('accountId'),
          },
        });
      }
      expect(await auditEventTypes({ daemon, human })).not.toContain('action.plan.stored');

      const proposal = await planAndPropose(agent, 'after-refusal');
      const assigned = await listAssignedProposals({ daemon, human });
      expect(assigned.map((entry) => entry.actionId)).toEqual([proposal.actionId]);
      expect(
        outputOf(
          await decideProposal({
            daemon,
            human,
            actionId: proposal.actionId,
            outcome: 'approved_once',
            pinPolicyRevision: false,
            approvalValidity: null,
          }),
        ),
      ).toMatchObject({ kind: 'decided', outcome: 'approved_once' });
      await waitForAgentAction(
        agent,
        proposal.actionId,
        (action) =>
          action.state === 'executing' && recordOf(action.financialResult)?.filledQuantity === '6',
      );
      expect(await listedBook(agent, 'orders')).toMatchObject([
        { accountId: 'acct-1', actionId: proposal.actionId },
      ]);

      const venueRequests = (await readVenueRecord(daemon)).requests;
      expect(venueRequests.length).toBeGreaterThan(0);
      const observed = [
        ...agent.responses,
        JSON.stringify(assigned),
        JSON.stringify(venueRequests),
        daemon.stderr(),
      ];
      for (const accountId of secretShapedAccountIds) {
        for (const text of observed) expect(text).not.toContain(accountId);
      }
    },
    testTimeoutMilliseconds,
  );
});
