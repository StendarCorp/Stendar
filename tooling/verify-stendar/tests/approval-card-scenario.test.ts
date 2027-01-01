import { describe, expect, it } from 'vitest';

import { scenarioDeclarationFailures } from '../src/runner.js';
import {
  approvalCardInvariants,
  approvalCardScenario,
  type ApprovalCardObservation,
  type CardAskObservation,
} from '../src/scenarios/approval-card.js';

const approvedId = 'act_0123456789abcdef0123456789abcdef';
const cappedId = 'act_fedcba9876543210fedcba9876543210';
const appId = 'act_00112233445566778899aabbccddeeff';
const offId = 'act_99887766554433221100ffeeddccbbaa';
const freshId = 'act_ffeeddccbbaa99887766554433221100';
const credentialId = `ncr_${'a'.repeat(32)}`;
const decide = (actionId: string) => `stendar proposals decide ${actionId}`;

const ask = (input: {
  readonly protocol: string;
  readonly choices: readonly string[];
  readonly message: string;
  readonly actionId: string;
  readonly state: string;
  readonly replayed: boolean;
  readonly next: unknown;
  readonly card: unknown;
}): CardAskObservation => ({
  protocol: input.protocol,
  elicitations: [
    {
      mode: 'form',
      message: input.message,
      requestedSchema: {
        type: 'object',
        properties: { decision: { type: 'string', enum: input.choices } },
        required: ['decision'],
      },
    },
  ],
  proposal: {
    name: 'stendar_plan_propose',
    arguments: {},
    isError: false,
    structuredContent: {
      outcome: 'succeeded',
      result: {
        kind: 'accepted',
        action: { id: input.actionId, state: input.state },
        replayed: input.replayed,
      },
      next: input.next,
      card: input.card,
    },
    text: '{}',
    textBytes: 2,
  },
});

const cappedMessage = `Stendar asks you to approve: Buy 4 BTC-USD\nThis trade is above your card approval cap, so this card can only reject it. To approve it, use your paired phone or Telegram, or run \`${decide(cappedId)}\` in a terminal. Only you should answer.`;

const decidedCard = (outcome: string, actionId: string, state: string) => ({
  kind: 'decided',
  outcome,
  action: { actionId, version: 2, state },
});

const action = (id: string, state: string, terminalCause: string | null, filled: string | null) =>
  ({
    id,
    state,
    terminalCause,
    financialResult: filled === null ? null : { filledQuantity: filled },
  }) as unknown as NonNullable<ApprovalCardObservation['approve']['final']>;

const turnedOnStderr = `Warning: card approvals turn on for Verifier card agent (${credentialId}). Whoever holds its credential can then approve, on an approval card in the agent's app, any trade it proposes with a worst-case notional up to 100, for 1d. Stendar records each answer as given in the agent's app, which does not show who answered.\nCard approvals for Verifier card agent (${credentialId}): card approvals on, agent cap 100 per card, until 2026-11-16T12:00:00.000Z.\n`;

const setTo = (approvals: unknown) => ({
  kind: 'set',
  credentialId,
  setting: { approvals, version: 1 },
});

const waitingWithoutCard = (actionId: string): CardAskObservation => ({
  protocol: '2026-07-28',
  elicitations: [],
  proposal: {
    name: 'stendar_plan_propose',
    arguments: {},
    isError: false,
    structuredContent: {
      outcome: 'succeeded',
      result: {
        kind: 'accepted',
        action: { id: actionId, state: 'awaiting_approval' },
        replayed: false,
      },
      next: {
        kind: 'human-step',
        command: decide(actionId),
        guidance: `A human decides with \`${decide(actionId)}\`, or in a messaging channel if one offers this decision.`,
      },
    },
    text: '{}',
    textBytes: 2,
  },
});

const passing: ApprovalCardObservation = {
  initialAuditVerified: true,
  setUp: {
    cardApprovals: { state: 'off', approvals: { kind: 'off' }, version: 0 },
    proposal: waitingWithoutCard(freshId),
    rejectedAtTerminal: { kind: 'decided', outcome: 'rejected' },
  },
  turnedOn: {
    status: 0,
    output: setTo({
      kind: 'on',
      cap: { kind: 'bounded', amount: '100' },
      endsAt: '2026-11-16T12:00:00.000Z',
    }),
    stderr: turnedOnStderr,
  },
  approve: {
    ...ask({
      protocol: '2026-07-28',
      choices: ['approve', 'reject'],
      message: 'Stendar asks you to approve: Buy 4 BTC-USD',
      actionId: approvedId,
      state: 'awaiting_approval',
      replayed: false,
      next: null,
      card: decidedCard('approved_once', approvedId, 'scheduled'),
    }),
    final: action(approvedId, 'succeeded', null, '4'),
  },
  app: {
    protocol: '2025-06-18',
    answerToolUi: { resourceUri: 'ui://stendar/approval-card', visibility: ['app'] },
    elicitations: [],
    proposal: {
      name: 'stendar_plan_propose',
      arguments: {},
      isError: false,
      structuredContent: {
        outcome: 'succeeded',
        result: {
          kind: 'accepted',
          action: { id: appId, state: 'awaiting_approval' },
          replayed: false,
        },
        next: {
          kind: 'human-step',
          command: decide(appId),
          guidance: `A human decides on the approval card shown in this app, with \`${decide(appId)}\`, or in a messaging channel if one offers this decision.`,
        },
      },
      text: '{}',
      textBytes: 2,
    },
    cards: [
      {
        card: {
          actionId: appId,
          choices: [
            { answer: 'approve', title: 'Approve' },
            { answer: 'reject', title: 'Reject' },
          ],
          title: 'Buy 4 BTC-USD',
          lines: [{ label: 'Quantity', value: '4' }],
        },
        tokenInModelContent: false,
        resource: { mimeType: 'text/html;profile=mcp-app', bytes: 4096 },
        answer: {
          isError: false,
          structuredContent: {
            tool: 'stendar_approval_card_answer',
            operation: 'authority.proposal-card.answer',
            outcome: 'succeeded',
            card: decidedCard('approved_once', appId, 'scheduled'),
            next: null,
          },
        },
      },
    ],
    final: action(appId, 'succeeded', null, '4'),
  },
  cap: {
    setPrinted: 'set',
    shown: { kind: 'cap', setting: { kind: 'set', cap: { kind: 'bounded', amount: '2' } } },
  },
  capped: {
    approve: ask({
      protocol: '2025-06-18',
      choices: ['reject'],
      message: cappedMessage,
      actionId: cappedId,
      state: 'awaiting_approval',
      replayed: false,
      next: {
        kind: 'human-step',
        command: decide(cappedId),
        guidance: `A human decides with \`${decide(cappedId)}\`, or in a messaging channel if one offers this decision.`,
      },
      card: { kind: 'not_decided', reason: 'above_cap' },
    }),
    reject: ask({
      protocol: '2025-06-18',
      choices: ['reject'],
      message: cappedMessage,
      actionId: cappedId,
      state: 'awaiting_approval',
      replayed: true,
      next: null,
      card: decidedCard('rejected', cappedId, 'denied'),
    }),
    final: action(cappedId, 'denied', 'rejected', null),
  },
  turnedOff: { status: 0, output: setTo({ kind: 'off' }), stderr: '' },
  off: waitingWithoutCard(offId),
  venueRequests: [
    { kind: 'submit', correlationId: approvedId },
    { kind: 'submit', correlationId: appId },
  ],
  shownMethods: { card: 'agent-app-card', terminal: 'secret-knowledge' },
  decidedMethods: ['secret-knowledge', 'agent-app-card', 'agent-app-card', 'agent-app-card'],
  secretFound: [],
  finalAuditVerified: true,
};

const failed = (observation: ApprovalCardObservation) =>
  approvalCardInvariants(observation)
    .filter((result) => result.status === 'failed')
    .map((result) => result.id);

describe('approval card scenario', () => {
  it('declares the invariants it reports, passes the runner declaration rules, and passes a run where every card behaves', () => {
    expect(scenarioDeclarationFailures([approvalCardScenario])).toEqual([]);
    const results = approvalCardInvariants(passing);
    expect(results.map((result) => result.id)).toEqual(approvalCardScenario.invariantIds);
    expect(failed(passing)).toEqual([]);
  });

  it('fails only card-above-cap-offers-reject-only when the card above the cap offers Approve and decides', () => {
    expect(
      failed({
        ...passing,
        capped: {
          ...passing.capped,
          approve: ask({
            protocol: '2025-06-18',
            choices: ['approve', 'reject'],
            message: 'Stendar asks you to approve: Buy 4 BTC-USD',
            actionId: cappedId,
            state: 'awaiting_approval',
            replayed: false,
            next: null,
            card: decidedCard('approved_once', cappedId, 'scheduled'),
          }),
        },
      }),
    ).toEqual(['card-above-cap-offers-reject-only']);
  });

  it('fails only card-app-shows-terms when the app card token reaches the model', () => {
    const [card] = passing.app.cards;
    if (card === undefined) throw new Error('expected an app card');
    expect(
      failed({
        ...passing,
        app: { ...passing.app, cards: [{ ...card, tokenInModelContent: true }] },
      }),
    ).toEqual(['card-app-shows-terms']);
  });

  it('fails only card-app-shows-terms when the answer tool is visible to the agent', () => {
    expect(
      failed({
        ...passing,
        app: {
          ...passing.app,
          answerToolUi: { resourceUri: 'ui://stendar/approval-card', visibility: ['model', 'app'] },
        },
      }),
    ).toEqual(['card-app-shows-terms']);
  });

  it('fails only card-approvals-turned-on-after-warning when the warning prints after the setting turns on', () => {
    const [warning, result] = turnedOnStderr.trimEnd().split('\n');
    expect(
      failed({
        ...passing,
        turnedOn: { ...passing.turnedOn, stderr: `${result}\n${warning}\n` },
      }),
    ).toEqual(['card-approvals-turned-on-after-warning']);
  });

  it('fails only card-new-client-shows-no-card when the client of a default setup gets a card that decides', () => {
    expect(
      failed({
        ...passing,
        setUp: {
          ...passing.setUp,
          proposal: ask({
            protocol: '2026-07-28',
            choices: ['approve', 'reject'],
            message: 'Stendar asks you to approve: Buy 4 BTC-USD',
            actionId: freshId,
            state: 'awaiting_approval',
            replayed: false,
            next: null,
            card: decidedCard('approved_once', freshId, 'scheduled'),
          }),
        },
      }),
    ).toEqual(['card-new-client-shows-no-card']);
  });

  it('fails only the matching invariant when the audit log or the action shows a card decision like a terminal decision', () => {
    expect(
      failed({
        ...passing,
        decidedMethods: passing.decidedMethods.map(() => 'secret-knowledge'),
      }),
    ).toEqual(['card-audit-records-every-decision']);
    expect(
      failed({
        ...passing,
        shownMethods: { card: 'secret-knowledge', terminal: 'secret-knowledge' },
      }),
    ).toEqual(['card-action-shows-decision-method']);
  });

  it('fails only card-approvals-off-shows-no-card when a card still asks after card approvals turn off', () => {
    expect(
      failed({
        ...passing,
        off: ask({
          protocol: '2026-07-28',
          choices: ['approve', 'reject'],
          message: 'Stendar asks you to approve: Buy 4 BTC-USD',
          actionId: offId,
          state: 'awaiting_approval',
          replayed: false,
          next: null,
          card: decidedCard('approved_once', offId, 'scheduled'),
        }),
      }),
    ).toEqual(['card-approvals-off-shows-no-card']);
  });
});
