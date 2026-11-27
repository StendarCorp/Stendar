import { afterEach, describe, expect, it } from 'vitest';
import {
  auditEventTypes,
  authenticateHuman,
  decideProposal,
  exchangeAgentScopes,
  invokeOperation,
  invokeSecret,
  issueAgentCredential,
  outputOf,
  planBuy,
  readVenueRecord,
  recordOf,
  removeTemporaryLayouts,
  requestAndAccept,
  sixOfTenVenueConfiguration,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  textField,
  waitForAction,
  type HumanSession,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';
import { matching } from '../matchers.js';

const testTimeoutMilliseconds = 180_000;

const anyFilter = { kind: 'any' };

const exchangeBudgetPolicy = {
  kind: 'change_policy',
  expectedRevision: 1,
  document: {
    defaultDecision: 'approval_required',
    rules: [
      {
        kind: 'rolling_budget',
        name: 'exchange-budget',
        match: {
          effectTypes: anyFilter,
          accounts: anyFilter,
          instruments: anyFilter,
          sides: anyFilter,
          executionPostures: anyFilter,
        },
        windowMilliseconds: 86_400_000,
        maximumNotional: '16',
        onExceed: 'deny',
      },
    ],
  },
};

const listedItems = (result: unknown): readonly Readonly<Record<string, unknown>>[] => {
  const listed = outputOf(result);
  if (listed?.kind !== 'listed' || !Array.isArray(listed.items)) {
    throw new Error(`expected a listed book ${JSON.stringify(result)}`);
  }
  return listed.items.map((item) => recordOf(item) ?? {});
};

const listBooksAsHuman = async (daemon: VerificationDaemon, human: HumanSession, book: string) =>
  listedItems(
    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      `books.${book}.list`,
      {},
      `human-books-${book}`,
    ),
  );

const fillTerms = (fills: readonly Readonly<Record<string, unknown>>[] | undefined) =>
  (fills ?? [])
    .map((fill) => ({ quantity: fill.quantity, price: fill.price }))
    .sort((left, right) => String(left.quantity).localeCompare(String(right.quantity)));

const sixOfTenFillTerms = [
  { quantity: '2', price: '1' },
  { quantity: '4', price: '0.98' },
];

const lifecycleAuditEventTypes = [
  'action.proposal.accepted',
  'authority.proposal-decision.decided',
  'action.attempt.recorded',
  'action.cancellation.requested',
  'action.outcome.recorded',
];

const proposeAsAgent = (
  daemon: VerificationDaemon,
  agentSecret: string,
  input: {
    readonly planId: string;
    readonly planDigest: string;
    readonly idempotencyKey: string;
    readonly callerRequestId: string;
  },
) =>
  invokeSecret(daemon, agentSecret, 'action.propose', input, {
    idempotencyKey: input.idempotencyKey,
    requestId: input.callerRequestId,
  });

const planReference = (planned: Readonly<Record<string, unknown>>) => ({
  planId: textField(planned, 'planId'),
  planDigest: textField(planned, 'planDigest'),
});

describe('the verification daemon drives one ten-unit exchange action through a six-of-ten fill and cancellation', () => {
  const startedDaemons: VerificationDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'fills six of ten, releases the cancelled remainder from the budget, and leaves matching books, audit, venue record, and one idempotent action',
    async () => {
      const daemon = await startVerificationDaemon({
        layout: temporaryLayout(),
        venueConfiguration: sixOfTenVenueConfiguration(),
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      await requestAndAccept({ daemon, human, proposal: exchangeBudgetPolicy });
      const agentSecret = await issueAgentCredential({
        daemon,
        human,
        scopes: exchangeAgentScopes,
      });

      const plan = planReference(await planBuy({ daemon, secret: agentSecret, quantity: '10' }));
      const proposal = {
        idempotencyKey: 'propose-six-of-ten',
        callerRequestId: 'caller-propose-six-of-ten',
      };
      const proposed = outputOf(
        await proposeAsAgent(daemon, agentSecret, { ...plan, ...proposal }),
      );
      expect(proposed).toMatchObject({ kind: 'accepted', action: { state: 'awaiting_approval' } });
      const actionId = textField(proposed?.action, 'id');

      expect(
        outputOf(
          await decideProposal({
            daemon,
            human,
            actionId,
            outcome: 'approved_once',
            pinPolicyRevision: false,
            approvalValidity: null,
          }),
        ),
      ).toMatchObject({ kind: 'decided', outcome: 'approved_once' });

      const executing = await waitForAction({
        daemon,
        secret: agentSecret,
        actionId,
        states: ['executing'],
        until: (action) => recordOf(action.financialResult)?.filledQuantity === '6',
      });
      expect(executing).toMatchObject({
        state: 'executing',
        financialResult: { filledQuantity: '6' },
      });

      expect(
        outputOf(
          await invokeSecret(
            daemon,
            agentSecret,
            'action.cancel',
            {
              idempotencyKey: 'cancel-six-of-ten',
              callerRequestId: 'caller-cancel-six-of-ten',
              actionId,
            },
            { idempotencyKey: 'cancel-six-of-ten', requestId: 'caller-cancel-six-of-ten' },
          ),
        ),
      ).toMatchObject({ kind: 'requested' });
      const finished = await waitForAction({
        daemon,
        secret: agentSecret,
        actionId,
        states: ['partially_succeeded'],
      });
      expect(finished).toMatchObject({
        state: 'partially_succeeded',
        financialResult: { filledQuantity: '6', unfilledQuantity: '4', incurredFees: '0.02' },
        objectiveMet: false,
      });

      const [orders, fills, fees, acquisitions] = await Promise.all(
        ['orders', 'fills', 'fees', 'acquisitions'].map((book) =>
          listBooksAsHuman(daemon, human, book),
        ),
      );
      expect(orders).toHaveLength(1);
      expect(orders?.[0]).toMatchObject({ actionId, filledQuantity: '6' });
      expect(fillTerms(fills)).toEqual(sixOfTenFillTerms);
      expect(fees?.map((fee) => fee.amount)).toEqual(['0.01', '0.01']);
      expect(acquisitions?.map((acquisition) => acquisition.quantity)).toEqual(['6']);
      expect(
        [orders, fills, fees, acquisitions]
          .flatMap((items) => items ?? [])
          .every((item) => item.executionPosture === 'verification_fixture'),
      ).toBe(true);

      expect(await auditEventTypes({ daemon, human })).toEqual(
        matching.arrayContaining(lifecycleAuditEventTypes),
      );
      expect(
        outputOf(
          await invokeOperation(
            daemon,
            human.privateKey,
            human.session,
            'audit.verify',
            {},
            'audit-verify',
          ),
        ),
      ).toMatchObject({ kind: 'verified' });

      const agentFills = listedItems(
        await invokeSecret(daemon, agentSecret, 'books.fills.list', {}),
      );
      expect(fillTerms(agentFills)).toEqual(sixOfTenFillTerms);
      expect(agentFills.every((fill) => fill.actionId === actionId)).toBe(true);
      expect(
        listedItems(await invokeSecret(daemon, agentSecret, 'books.observations.list', {})),
      ).toEqual([]);

      const withinBudget = await planBuy({ daemon, secret: agentSecret, quantity: '10' });
      const overBudget = await planBuy({ daemon, secret: agentSecret, quantity: '10.5' });
      expect(withinBudget).toMatchObject({
        preview: { worstCaseNotional: '10.04' },
        policyExpectation: { decision: 'approval_required' },
      });
      expect(overBudget).toMatchObject({
        preview: { worstCaseNotional: '10.54' },
        policyExpectation: { decision: 'deny', ruleName: 'exchange-budget' },
      });

      const venueRecord = await readVenueRecord(daemon);
      expect(
        venueRecord.requests
          .filter((request) => request.kind === 'submit')
          .map((request) => request.correlationId),
      ).toEqual([actionId]);
      expect(
        venueRecord.orders.map((order) => ({
          correlationId: order.correlationId,
          filledQuantity: order.filledQuantity,
          status: order.status,
        })),
      ).toEqual([{ correlationId: actionId, filledQuantity: '6', status: 'cancelled' }]);
      expect(
        venueRecord.cancellations.map((cancellation) => ({
          correlationId: cancellation.correlationId,
          status: cancellation.status,
          cancelledQuantity: cancellation.cancelledQuantity,
        })),
      ).toEqual([{ correlationId: `${actionId}:1`, status: 'confirmed', cancelledQuantity: '4' }]);

      expect(
        outputOf(await proposeAsAgent(daemon, agentSecret, { ...plan, ...proposal })),
      ).toMatchObject({ kind: 'accepted', action: { id: actionId }, replayed: true });
      expect(
        outputOf(
          await proposeAsAgent(daemon, agentSecret, {
            ...planReference(overBudget),
            idempotencyKey: proposal.idempotencyKey,
            callerRequestId: 'caller-propose-reused-key',
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      const listed = outputOf(await invokeSecret(daemon, agentSecret, 'action.list', {}));
      expect(listed).toMatchObject({ kind: 'listed' });
      expect(
        (Array.isArray(listed?.actions) ? listed.actions : []).map(
          (action) => recordOf(action)?.id,
        ),
      ).toEqual([actionId]);
    },
    testTimeoutMilliseconds,
  );
});
