import { describe, expect, it, vi } from 'vitest';

import { APP_CARD_HTML } from '../src/approval-card-app.js';
import { appCardMeta, type CardOutcome } from '../src/approval-card.js';
import { matching } from '../../../tests/matchers.js';
import { openCardPage, toolResultNotice, type CardPageHost } from './card-page.js';
import { compileFailures } from './compile-fail.js';

const ACTION_ID = `act_${'2'.repeat(32)}`;
const OTHER_ACTION_ID = `act_${'3'.repeat(32)}`;
const showCommand = `stendar actions show ${ACTION_ID}`;
const decideCommand = `stendar proposals decide ${ACTION_ID}`;

const SENDING = `Sending your answer. If this does not change, run \`${showCommand}\` to see whether it decided the action.`;
const UNCERTAIN = `Stendar could not confirm your answer, so it may have been recorded. Run \`${showCommand}\` to see whether it decided the action.`;
const AGAIN = `Stendar reported no decision for this answer. You can answer again, or decide with \`${decideCommand}\`.`;
const APPROVED = 'Approved. Stendar runs this action once.';
const REJECTED = 'Rejected. Stendar will not run this action.';
const CARD_IS_OVER = `This card can no longer decide this action. Run \`${showCommand}\` to see where it stands. If it still waits for you, decide with \`${decideCommand}\`.`;
const DECIDE_ELSEWHERE = `This answer decided nothing. Decide with \`${decideCommand}\` or in your messaging channel.`;
const ABOVE_CAP = `This trade is above your card approval cap. To approve it, run \`${decideCommand}\` or use your messaging channel.`;

const cardResult = (actionId = ACTION_ID) => ({
  content: [],
  _meta: appCardMeta(
    {
      state: {
        idempotencyKey: 'propose-1',
        binding: {
          actionId,
          planDigest: 'a'.repeat(64),
          materialDigest: 'b'.repeat(64),
          assignmentVersion: 1,
        },
        offer: 'offered',
        host: { name: 'card-app', version: '3.1.0' },
        proposal: { kind: 'rejected', reason: 'plan-expired' },
      },
      material: {
        revision: 'decision-material.v1',
        effectType: 'exchange_order',
        title: `Buy 10 VTK for ${actionId}`,
        lines: [{ label: 'Account', value: 'acct_1', disclosureClass: 'identifier' }],
        consequences: 'Debits up to 15.00 USD.',
        feeExplanation: 'The venue fee applies.',
        expiresAt: '2026-10-26T07:00:00.000Z',
      },
    },
    `token-for-${actionId}`,
  ),
});

const decided = (outcome: 'approved_once' | 'rejected', actionId = ACTION_ID): CardOutcome => ({
  kind: 'decided',
  outcome,
  action: { actionId, version: 2, state: outcome === 'rejected' ? 'denied' : 'scheduled' },
});

type NotDecidedReason = Extract<CardOutcome, { readonly kind: 'not_decided' }>['reason'];

const notDecided = (reason: NotDecidedReason): CardOutcome => ({ kind: 'not_decided', reason });

const answerResult = (card: unknown, actionId = ACTION_ID) => ({
  content: [],
  structuredContent: {
    tool: 'stendar_approval_card_answer',
    operation: 'authority.proposal-card.answer',
    outcome: 'succeeded',
    card,
    next:
      typeof card === 'object' && card !== null && 'kind' in card && card.kind === 'decided'
        ? null
        : {
            kind: 'human-step',
            command: `stendar proposals decide ${actionId}`,
            guidance: 'A human decides.',
          },
  },
});

const answered = (card: unknown, actionId = ACTION_ID) => ({
  result: answerResult(card, actionId),
});

const openPage = (options: Partial<CardPageHost> = {}) =>
  openCardPage({ toolResult: cardResult(), called: () => undefined, ...options });

type CardPage = ReturnType<typeof openPage>;

const openCard = async (options: Partial<CardPageHost> = {}): Promise<CardPage> => {
  const page = openPage(options);
  await vi.waitFor(() => page.button('approve'));
  return page;
};

const reply = (page: CardPage, body: object, call = page.calls.length - 1) =>
  page.deliver({ jsonrpc: '2.0', id: page.calls[call]?.id, ...body });

const decisionsSent = (page: CardPage) => page.calls.map(({ params }) => params.arguments.decision);

const afterClickingAgain = (page: CardPage) => {
  const buttons = [page.button('approve'), page.button('reject')];
  const advice = page.statusText();
  const disabled = buttons.map((button) => button.disabled);
  for (const button of buttons) button.click();
  return { advice, disabled, decisionsSent: decisionsSent(page) };
};

const closed = (advice: string, ...decisions: readonly string[]) => ({
  advice,
  disabled: [true, true],
  decisionsSent: decisions,
});

describe('approval card page', () => {
  it.each<[string, object]>([
    ['a host error', { error: { code: -32_000, message: 'the host lost the answer' } }],
    ['an empty host error beside a result', { error: null, ...answered(notDecided('not_sent')) }],
    [
      'a host error beside a result',
      { error: { code: -32_000 }, ...answered(notDecided('not_sent')) },
    ],
    ['neither a result nor an error', {}],
    ['a result with no structured content', { result: { content: [] } }],
    [
      'a tool error, even one that carries a retryable refusal',
      { result: { ...answerResult(notDecided('not_sent')), isError: true } },
    ],
    ['no card outcome', answered(undefined)],
    ['a card outcome this page does not know', answered({ kind: 'maybe' })],
    [
      'a reason this page does not know',
      answered({ kind: 'not_decided', reason: 'a_later_reason' }),
    ],
    [
      'a reason that names a property of every object',
      answered({ kind: 'not_decided', reason: 'toString' }),
    ],
    ['a decision on another action', answered(decided('approved_once', OTHER_ACTION_ID))],
    ['the opposite decision', answered(decided('rejected'))],
    [
      'an outcome this page does not know',
      answered({ ...decided('approved_once'), outcome: 'approved_forever' }),
    ],
    ['a retryable refusal about another action', answered(notDecided('not_sent'), OTHER_ACTION_ID)],
    [
      "another tool's result",
      {
        result: {
          structuredContent: {
            ...answerResult(notDecided('not_sent')).structuredContent,
            tool: 'stendar_query',
          },
        },
      },
    ],
    ['an outcome Stendar itself could not confirm', answered({ kind: 'outcome_unknown' })],
  ])(
    'leaves a recorded decision uncertain and takes no second answer when the reply is %s',
    async (_reply, body) => {
      const recorded: unknown[] = [];
      const page = await openCard({
        called: ({ id, params }, deliver) => {
          recorded.push(params.arguments.decision);
          deliver({ jsonrpc: '2.0', id, ...body });
        },
      });

      page.button('approve').click();

      await vi.waitFor(() => expect(page.statusText()).toBe(UNCERTAIN));
      expect(afterClickingAgain(page)).toEqual(closed(UNCERTAIN, 'approve'));
      expect(recorded).toEqual(['approve']);
      expect(page.posted.at(-1)).toBe('ui/notifications/size-changed');
    },
  );

  it('says how to check the action while no reply has come, however often the app shows the result again', async () => {
    const page = await openCard();

    page.button('approve').click();
    page.deliver(toolResultNotice(cardResult()));
    page.deliver(toolResultNotice(answerResult(decided('approved_once'))));
    page.deliver(toolResultNotice(cardResult(OTHER_ACTION_ID)));

    expect(afterClickingAgain(page)).toEqual(closed(SENDING, 'approve'));
    expect(page.root.text()).toContain(`Buy 10 VTK for ${ACTION_ID}`);
  });

  it('keeps an uncertain answer closed when a retryable refusal or a decision arrives after the host error', async () => {
    const page = await openCard();
    page.button('approve').click();
    reply(page, { error: { code: -32_000 } });

    reply(page, answered(notDecided('not_sent')));
    reply(page, answered(decided('approved_once')));

    expect(afterClickingAgain(page)).toEqual(closed(UNCERTAIN, 'approve'));
  });

  it.each(['not_sent', 'clock_uncertain', 'unknown'] as const)(
    'takes one deliberate retry after Stendar reports %s, and settles it only with its own reply',
    async (reason) => {
      const page = await openCard();
      page.button('approve').click();
      reply(page, answered(notDecided(reason)));
      expect(page.statusText()).toBe(AGAIN);
      expect(page.calls).toHaveLength(1);

      page.button('reject').click();
      reply(page, answered(notDecided(reason)), 0);
      expect(page.statusText()).toBe(SENDING);
      reply(page, answered(decided('rejected')));

      expect(afterClickingAgain(page)).toEqual(closed(REJECTED, 'approve', 'reject'));
    },
  );

  it.each([
    ['approve', decided('approved_once'), APPROVED],
    ['reject', decided('rejected'), REJECTED],
    ['approve', notDecided('not_asking'), CARD_IS_OVER],
    ['approve', notDecided('stale'), DECIDE_ELSEWHERE],
    ['approve', notDecided('emergency_stop'), DECIDE_ELSEWHERE],
    ['approve', notDecided('policy_denied'), DECIDE_ELSEWHERE],
    ['approve', notDecided('above_cap'), ABOVE_CAP],
  ] as const)('settles %s for good on %j', async (decision, outcome, advice) => {
    const page = await openCard();

    page.button(decision).click();
    reply(page, answered(outcome));

    expect(afterClickingAgain(page)).toEqual(closed(advice, decision));
  });

  it('settles for good on a card that Stendar did not show, whose answer names no next step', async () => {
    const page = await openCard();

    page.button('approve').click();
    const { structuredContent } = answerResult(notDecided('not_shown'));
    reply(page, { result: { structuredContent: { ...structuredContent, next: null } } });

    expect(afterClickingAgain(page)).toEqual(closed(CARD_IS_OVER, 'approve'));
  });

  it('believes a decision from a host that marks the result as no error', async () => {
    const page = await openCard();

    page.button('approve').click();
    reply(page, { result: { ...answerResult(decided('approved_once')), isError: false } });

    expect(afterClickingAgain(page)).toEqual(closed(APPROVED, 'approve'));
  });

  it('sends one answer for quick clicks on both buttons', async () => {
    const page = await openCard();

    page.button('approve').click();
    page.button('approve').click();
    page.button('reject').click();

    expect(decisionsSent(page)).toEqual(['approve']);
  });

  it('does not take the second click of a double click as a retry', async () => {
    const page = await openCard();

    page.button('approve').click();
    reply(page, answered(notDecided('not_sent')));
    page.button('approve').click(2);

    expect(page.statusText()).toBe(AGAIN);
    expect(decisionsSent(page)).toEqual(['approve']);
  });

  it("ignores the reply to another card's answer", async () => {
    const page = await openCard();
    const other = await openCard({ toolResult: cardResult(OTHER_ACTION_ID) });
    page.button('approve').click();
    other.button('approve').click();

    page.deliver({
      jsonrpc: '2.0',
      id: other.calls[0]?.id,
      ...answered(notDecided('not_sent')),
    });

    expect(afterClickingAgain(page)).toEqual(closed(SENDING, 'approve'));
  });

  it('ignores a reply that does not come from the host window', async () => {
    const page = await openCard();
    page.button('approve').click();

    page.deliverFrom(
      {},
      {
        jsonrpc: '2.0',
        id: page.calls[0]?.id,
        ...answered(notDecided('not_sent')),
      },
    );

    expect(afterClickingAgain(page)).toEqual(closed(SENDING, 'approve'));
  });

  it('keeps the advice when the host refuses the start of the app after it showed the card', () => {
    const page = openPage({ answersInitialize: false });
    page.deliver(toolResultNotice(cardResult()));
    page.button('approve').click();

    page.deliver({ jsonrpc: '2.0', id: page.initializeIds[0], error: { code: -32_000 } });

    expect(afterClickingAgain(page)).toEqual(closed(SENDING, 'approve'));
  });

  it('says that it cannot show a card it cannot read, and still shows one that follows', () => {
    const page = openPage({
      toolResult: { _meta: { 'stendar/approval-card': { token: 'only-a-token' } } },
    });
    expect(page.statusText()).toBe('This app could not show the approval card.');

    page.deliver(toolResultNotice(cardResult()));

    expect(page.button('approve').disabled).toBe(false);
  });

  it('sends an app only the messages that MCP Apps hosts accept', async () => {
    const page = await openCard();
    page.button('approve').click();
    const sizeChanged = {
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { width: 320, height: 480 },
    };

    expect(page.messages).toEqual([
      {
        jsonrpc: '2.0',
        id: matching.any(String),
        method: 'ui/initialize',
        params: {
          protocolVersion: '2026-01-26',
          appCapabilities: {},
          appInfo: { name: 'stendar-approval-card', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} },
      sizeChanged,
      sizeChanged,
      {
        jsonrpc: '2.0',
        id: matching.any(String),
        method: 'tools/call',
        params: {
          name: 'stendar_approval_card_answer',
          arguments: {
            card: `token-for-${ACTION_ID}`,
            actionId: ACTION_ID,
            planDigest: 'a'.repeat(64),
            materialDigest: 'b'.repeat(64),
            decision: 'approve',
          },
        },
      },
    ]);
  });

  it('ends its script only where the page ends it', () => {
    expect(APP_CARD_HTML.match(/<\/script/giu)).toHaveLength(1);
    expect(APP_CARD_HTML).not.toContain('<!--');
  });
});

describe('approval card rulings', () => {
  it('compile only when Stendar alone can reopen a card and every reason has its ruling', () => {
    expect(
      compileFailures('approval-card-compile-fail').toSorted((left, right) =>
        left.file.localeCompare(right.file),
      ),
    ).toEqual([
      { code: 2345, file: 'card-reopened-on-host-error.ts' },
      { code: 2322, file: 'final-refusal-reopens.ts' },
      { code: 2741, file: 'reason-without-ruling.ts' },
      { code: 2322, file: 'reply-built-on-host-error.ts' },
      { code: 2322, file: 'ruling-built-on-host-error.ts' },
      { code: 2322, file: 'uncertain-outcome-reopens.ts' },
    ]);
  }, 35_000);
});
