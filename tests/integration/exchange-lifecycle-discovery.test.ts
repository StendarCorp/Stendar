import { afterEach, describe, expect, it } from 'vitest';
import {
  OperationIdSchema,
  OperationReferenceSchema,
} from '@stendar/control/contracts/domain-envelopes';
import {
  agentCapabilities,
  authenticateHuman,
  baseVenueConfiguration,
  buyPlanInput,
  exchangeAgentScopes,
  humanCapabilities,
  invokeOperation,
  invokeSecret,
  issueAgentCredential,
  outputOf,
  pinnedClient,
  removeTemporaryLayouts,
  startOrdinaryDaemon,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  type RunningDaemon,
} from './exchange-lifecycle-harness.ts';
import { matching } from '../matchers.js';

const testTimeoutMilliseconds = 180_000;

const humanOnlyOperations = [
  'action.restart-hold.read',
  'action.restart-hold.set',
  'action.restart-hold.clear',
  'authority.proposal-decision.begin',
  'authority.proposal-decision.approve',
  'authority.proposal-decision.decline',
  'authority.proposal-routing.retry',
  'authority.proposal-assignments.list',
  'authority.emergency.resume',
  'authority.emergency.self-stop.enable',
  'authority.emergency.self-stop.disable',
  'authority.emergency.grant.revoke',
  'authority.approval-settings.read',
  'authority.approval-settings.set',
  'authority.standing-authorization.revoke',
];

const guessedInvocation = (operationId: string) => ({
  operation: OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId,
    contractVersion: 1,
    inputDigest: 'a'.repeat(64),
    outputDigest: 'b'.repeat(64),
    contractDigest: 'c'.repeat(64),
  }),
  input: {},
});

const bindingUnknownMessage =
  'no execution binding with this ID is available; connect Coinbase with stendar connections add coinbase';

const availabilityOf = (
  operations: readonly { readonly operationId: string; readonly availability: string }[],
  operationId: string,
) => operations.find((operation) => operation.operationId === operationId)?.availability;

describe('exchange lifecycle discovery through the real listener', () => {
  const startedDaemons: RunningDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'an agent with every M3 scope discovers exchange planning and proposal but cannot discover, describe, or invoke the fourteen human-only operations the human sees available',
    async () => {
      const daemon = await startVerificationDaemon({
        layout: temporaryLayout(),
        venueConfiguration: baseVenueConfiguration(),
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      const secret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
      const agentOperations = await agentCapabilities({ daemon, secret });
      const humanOperations = await humanCapabilities({ daemon, human });
      const agent = pinnedClient(daemon, { kind: 'non-human-credential', secret });

      expect(availabilityOf(agentOperations, 'exchange.plan')).toBe('available');
      expect(availabilityOf(agentOperations, 'action.propose')).toBe('available');
      for (const operationId of humanOnlyOperations) {
        expect(
          agentOperations.filter((operation) => operation.operationId === operationId),
        ).toEqual([]);
        expect(await agent.describe(OperationIdSchema.parse(operationId))).toEqual({
          kind: 'operation-unavailable',
        });
        expect(await agent.invoke(guessedInvocation(operationId))).toMatchObject({
          kind: 'invocation-rejected',
          code: 'OPERATION_UNKNOWN',
        });
        expect(availabilityOf(humanOperations, operationId)).toBe('available');
      }
    },
    testTimeoutMilliseconds,
  );

  it(
    'an ordinary installation with no Coinbase connection reports exchange execution active to both principals and blocks a plan with EXECUTION_BINDING_UNKNOWN naming stendar connections add coinbase while the restored families answer the agent',
    async () => {
      const daemon = await startOrdinaryDaemon({ layout: temporaryLayout() });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      const status = outputOf(
        await invokeOperation(
          daemon,
          human.privateKey,
          human.session,
          'lifecycle.status',
          {},
          'human-lifecycle-status',
        ),
      );
      expect(status?.families).toEqual(
        matching.arrayContaining([
          { family: 'exchange-execution', status: 'active', restoringUnit: null },
          { family: 'workflows', status: 'unavailable', restoringUnit: 'M6' },
          { family: 'actions', status: 'active', restoringUnit: null },
          { family: 'policy', status: 'active', restoringUnit: null },
          { family: 'standing-authorizations', status: 'active', restoringUnit: null },
          { family: 'books', status: 'active', restoringUnit: null },
        ]),
      );

      const secret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
      const availablePlan = {
        operationId: 'exchange.plan',
        availability: 'available',
        restoringUnit: null,
        blocker: null,
      };
      expect(
        (await agentCapabilities({ daemon, secret })).filter(
          (operation) => operation.operationId === 'exchange.plan',
        ),
      ).toMatchObject([availablePlan]);
      expect(
        (await humanCapabilities({ daemon, human })).filter(
          (operation) => operation.operationId === 'exchange.plan',
        ),
      ).toMatchObject([availablePlan]);
      expect(
        outputOf(await invokeSecret(daemon, secret, 'exchange.plan', buyPlanInput('10'))),
      ).toEqual({
        kind: 'blocked',
        blocker: { code: 'EXECUTION_BINDING_UNKNOWN', message: bindingUnknownMessage },
      });

      expect(
        outputOf(await invokeSecret(daemon, secret, 'authority.policy.read', {})),
      ).toMatchObject({
        kind: 'policy',
        revision: 1,
        active: true,
        document: { defaultDecision: 'approval_required' },
      });
      expect(outputOf(await invokeSecret(daemon, secret, 'action.list', {}))).toMatchObject({
        kind: 'listed',
        actions: [],
      });
      expect(outputOf(await invokeSecret(daemon, secret, 'books.orders.list', {}))).toMatchObject({
        kind: 'listed',
        items: [],
      });
      expect(
        outputOf(await invokeSecret(daemon, secret, 'authority.standing-authorization.list', {})),
      ).toEqual({ kind: 'listed', grants: [], nextCursor: null });
    },
    testTimeoutMilliseconds,
  );
});
