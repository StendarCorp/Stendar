import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import {
  TelegramCallbackQueryIdSchema,
  TelegramChatIdSchema,
  TelegramDecisionReferenceSchema,
  TelegramMessageIdSchema,
  TelegramUpdateIdSchema,
  answerCallbackQueryRequest,
  decisionCallbackData,
  editMessageTextRequest,
  getMeRequest,
  getUpdatesRequest,
  getWebhookInfoRequest,
  parseGetMeResponse,
  parseGetUpdatesResponse,
  parseGetWebhookInfoResponse,
  parseAnswerCallbackQueryResponse,
  parseEditMessageTextResponse,
  parseSendMessageResponse,
  proposalNoticeShowsEveryTermsLine,
  renderProposalDecisionNotice,
  renderProposalNotice,
  renderProposalNoticeDisconnected,
  renderProposalNoticeReplaced,
  renderProposalNoticeResult,
  sendMessageRequest,
  type ProposalNoticeMaterial,
  type TelegramTapAnswer,
  type TelegramRequest,
} from '../src/index.js';

const jsonBodyOf = (request: TelegramRequest): unknown => {
  if (request.kind !== 'post_json') {
    throw new Error(`expected a JSON POST request, got ${request.kind}`);
  }
  return JSON.parse(request.body);
};

describe('Telegram Bot API requests', () => {
  it('asks getMe without parameters, as the Bot API defines the method', () => {
    expect(getMeRequest()).toEqual({ kind: 'get', method: 'getMe' });
  });

  it('asks getWebhookInfo without parameters, as the Bot API defines the method', () => {
    expect(getWebhookInfoRequest()).toEqual({ kind: 'get', method: 'getWebhookInfo' });
  });

  it('long-polls getUpdates for 30 seconds for only message and callback_query updates, from the earliest unconfirmed update on the first poll', () => {
    const request = getUpdatesRequest({ afterUpdateId: null });
    expect(request.method).toBe('getUpdates');
    expect(jsonBodyOf(request)).toEqual({
      timeout: 30,
      allowed_updates: ['message', 'callback_query'],
    });
  });

  it('confirms every processed update by asking getUpdates for the offset one greater than the last processed update_id', () => {
    const request = getUpdatesRequest({
      afterUpdateId: TelegramUpdateIdSchema.parse(872_431_906),
    });
    expect(jsonBodyOf(request)).toEqual({
      offset: 872_431_907,
      timeout: 30,
      allowed_updates: ['message', 'callback_query'],
    });
  });
});

const getMeResult = {
  id: 7_123_456_789,
  is_bot: true,
  first_name: 'Stendar Test',
  username: 'stendar_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

describe('Telegram Bot API responses', () => {
  it('returns the bot user ID beyond 32 bits and the bot username from a successful getMe response', () => {
    expect(parseGetMeResponse(JSON.stringify({ ok: true, result: getMeResult }))).toEqual({
      kind: 'ok',
      result: { botUserId: 7_123_456_789, botUsername: 'stendar_test_bot' },
    });
  });

  it('reports a flood-control error with its error_code, description, and retry_after', () => {
    expect(
      parseGetMeResponse(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 14',
          parameters: { retry_after: 14 },
        }),
      ),
    ).toEqual({
      kind: 'api_error',
      errorCode: 429,
      description: 'Too Many Requests: retry after 14',
      retryAfterSeconds: 14,
    });
  });

  it('reports an error without parameters as having no retry_after', () => {
    expect(
      parseGetMeResponse(
        JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }),
      ),
    ).toEqual({
      kind: 'api_error',
      errorCode: 401,
      description: 'Unauthorized',
      retryAfterSeconds: null,
    });
  });

  it('removes C0, DEL and C1 control characters from an error description, so a caller that prints or logs it cannot have its terminal rewritten', () => {
    expect(
      parseGetMeResponse(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: 'Bad Request: \u001b]0;owned\u0007chat not\r\n\u007f found\u009b2J',
        }),
      ),
    ).toEqual({
      kind: 'api_error',
      errorCode: 400,
      description: 'Bad Request: ]0;ownedchat not found2J',
      retryAfterSeconds: null,
    });
  });

  it.each([
    ['text that is not JSON', '<html>502 Bad Gateway</html>'],
    ['an empty body', ''],
    ['JSON null', 'null'],
    ['a JSON array', '[]'],
    ['an object without ok', JSON.stringify({ result: getMeResult })],
    ['ok as a string', JSON.stringify({ ok: 'true', result: getMeResult })],
    ['ok true without result', JSON.stringify({ ok: true })],
    ['ok false without error_code', JSON.stringify({ ok: false, description: 'Unauthorized' })],
    [
      'a retry_after that is not a whole number',
      JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 'soon' } }),
    ],
  ])('treats %s as an invalid response', (_label, body) => {
    expect(parseGetMeResponse(body)).toEqual({ kind: 'invalid' });
  });

  it.each([
    ['a user that is not a bot', { ...getMeResult, is_bot: false }],
    ['a bot without a username', { ...getMeResult, username: undefined }],
    ['an ID given as a string', { ...getMeResult, id: '7123456789' }],
    [
      'an ID outside the safe integer range, where a double loses precision',
      { ...getMeResult, id: 2 ** 60 },
    ],
    ['a fractional ID', { ...getMeResult, id: 7_123_456_789.5 }],
  ])('treats a getMe result with %s as invalid', (_label, result) => {
    expect(parseGetMeResponse(JSON.stringify({ ok: true, result }))).toEqual({ kind: 'invalid' });
  });

  it.each([
    ['a path separator and query', 'evil/bot?start=x'],
    ['a space', 'stendar bot'],
    ['a terminal escape sequence', 'stendar\u001b[2Jbot'],
    ['an empty string', ''],
  ])(
    'treats a getMe username with %s as invalid, so a start link never carries it',
    (_label, username) => {
      expect(
        parseGetMeResponse(JSON.stringify({ ok: true, result: { ...getMeResult, username } })),
      ).toEqual({ kind: 'invalid' });
    },
  );
});

const pollingWebhookInfo = { url: '', has_custom_certificate: false, pending_update_count: 0 };

describe('Telegram webhook status', () => {
  it('reports polling when getWebhookInfo returns an empty url, as it does for a bot that uses getUpdates', () => {
    expect(
      parseGetWebhookInfoResponse(JSON.stringify({ ok: true, result: pollingWebhookInfo })),
    ).toEqual({ kind: 'ok', result: { kind: 'polling' } });
  });

  it('reports a webhook set, without its URL, when getWebhookInfo returns a url', () => {
    expect(
      parseGetWebhookInfoResponse(
        JSON.stringify({
          ok: true,
          result: {
            url: 'https://hooks.example.net/telegram',
            has_custom_certificate: false,
            pending_update_count: 3,
            ip_address: '203.0.113.7',
            max_connections: 40,
            allowed_updates: ['message'],
          },
        }),
      ),
    ).toEqual({ kind: 'ok', result: { kind: 'webhook_set' } });
  });

  it.each([
    ['without url', { has_custom_certificate: false, pending_update_count: 0 }],
    ['with a url that is not a string', { ...pollingWebhookInfo, url: null }],
    ['without has_custom_certificate', { url: '', pending_update_count: 0 }],
    ['without pending_update_count', { url: '', has_custom_certificate: false }],
  ])('treats a getWebhookInfo result %s as invalid', (_label, result) => {
    expect(parseGetWebhookInfoResponse(JSON.stringify({ ok: true, result }))).toEqual({
      kind: 'invalid',
    });
  });
});

const startCode = 'q3Fv-8Kd_2LmPz0xY7wT1A';
const ada = {
  id: 6_012_345_678,
  is_bot: false,
  first_name: 'Ada',
  last_name: 'Lovelace',
  username: 'ada_l',
  language_code: 'en',
};
const adaPrivateChat = {
  id: 6_012_345_678,
  first_name: 'Ada',
  last_name: 'Lovelace',
  username: 'ada_l',
  type: 'private',
};
const startMessage = {
  message_id: 41,
  from: ada,
  chat: adaPrivateChat,
  date: 1_792_818_000,
  text: `/start ${startCode}`,
  entities: [{ offset: 0, length: 6, type: 'bot_command' }],
};
const groupChat = { id: -4_123_456_789, title: 'Desk', type: 'group' };
const supergroupChat = { id: -1_001_987_654_321, title: 'Desk', type: 'supergroup' };
const { from: _omittedFrom, ...startMessageWithoutFrom } = startMessage;

const updatesBody = (result: unknown): string => JSON.stringify({ ok: true, result });

describe('Telegram update classification', () => {
  it('classifies /start with a start code in a private chat from the chat’s own user as a start-code message', () => {
    expect(
      parseGetUpdatesResponse(updatesBody([{ update_id: 872_431_907, message: startMessage }])),
    ).toEqual({
      kind: 'ok',
      result: [
        {
          kind: 'start_code',
          updateId: 872_431_907,
          code: startCode,
          platformUserId: 6_012_345_678,
          chatId: 6_012_345_678,
          displayName: 'Ada Lovelace',
        },
      ],
    });
  });

  it('uses the first name alone as the display name of a user without a last name', () => {
    const { last_name: _omittedLastName, ...adaWithoutLastName } = ada;
    const response = parseGetUpdatesResponse(
      updatesBody([
        { update_id: 872_431_907, message: { ...startMessage, from: adaWithoutLastName } },
      ]),
    );
    expect(response).toMatchObject({ kind: 'ok', result: [{ displayName: 'Ada' }] });
  });

  it('removes C0, DEL and C1 control characters from the display name and keeps every other character, so a hostile name cannot rewrite the confirmation the CLI prints', () => {
    const response = parseGetUpdatesResponse(
      updatesBody([
        {
          update_id: 872_431_907,
          message: {
            ...startMessage,
            from: {
              ...ada,
              first_name: 'Ada\u001b[2J\u0000\u007f',
              last_name: 'Lövelace\u009b31m\r\n',
            },
          },
        },
      ]),
    );
    expect(response).toMatchObject({
      kind: 'ok',
      result: [{ kind: 'start_code', displayName: 'Ada[2J Lövelace31m' }],
    });
  });

  it.each([
    ['a start message in a group chat', { message: { ...startMessage, chat: groupChat } }],
    ['a start message in a supergroup', { message: { ...startMessage, chat: supergroupChat } }],
    [
      'a start message in a group chat that carries the sender’s own ID',
      { message: { ...startMessage, chat: { ...groupChat, id: ada.id } } },
    ],
    [
      'the group deep link /start@bot with a start code',
      {
        message: {
          ...startMessage,
          chat: supergroupChat,
          text: `/start@stendar_test_bot ${startCode}`,
        },
      },
    ],
    [
      'the /start@bot form in a private chat',
      { message: { ...startMessage, text: `/start@stendar_test_bot ${startCode}` } },
    ],
    [
      'a private start message whose sender differs from the chat',
      { message: { ...startMessage, from: { ...ada, id: 6_099_999_999 } } },
    ],
    ['a private start message without from', { message: startMessageWithoutFrom }],
    ['/start without a code', { message: { ...startMessage, text: '/start' } }],
    [
      'a code one character short',
      { message: { ...startMessage, text: `/start ${startCode.slice(1)}` } },
    ],
    [
      'a code one character too long',
      { message: { ...startMessage, text: `/start ${startCode}A` } },
    ],
    [
      'a 64-character deep-link parameter',
      { message: { ...startMessage, text: `/start ${'A'.repeat(64)}` } },
    ],
    [
      'a 5,000-character message that begins with the start text',
      { message: { ...startMessage, text: `/start ${startCode} ${'x'.repeat(4_970)}` } },
    ],
    [
      'a code with base64 padding',
      { message: { ...startMessage, text: `/start ${startCode.slice(0, 20)}==` } },
    ],
    ['a code after two spaces', { message: { ...startMessage, text: `/start  ${startCode}` } }],
    ['a start message without text', { message: { ...startMessage, text: undefined } }],
    ['an edited start message', { edited_message: startMessage }],
    ['a message whose chat is missing', { message: { ...startMessage, chat: undefined } }],
    ['a message that is a string', { message: `/start ${startCode}` }],
    [
      'a sender ID given as a string',
      { message: { ...startMessage, from: { ...ada, id: '6012345678' } } },
    ],
    ['an update with no payload', {}],
  ])('classifies %s as ignored, keeping its update_id', (_label, payload) => {
    expect(parseGetUpdatesResponse(updatesBody([{ update_id: 872_431_907, ...payload }]))).toEqual({
      kind: 'ok',
      result: [{ kind: 'ignored', updateId: 872_431_907 }],
    });
  });

  it('returns every update of a batch in the order received', () => {
    expect(
      parseGetUpdatesResponse(
        updatesBody([
          { update_id: 872_431_907, message: { ...startMessage, chat: groupChat } },
          { update_id: 872_431_908, message: startMessage },
        ]),
      ),
    ).toMatchObject({
      kind: 'ok',
      result: [
        { kind: 'ignored', updateId: 872_431_907 },
        { kind: 'start_code', updateId: 872_431_908 },
      ],
    });
  });

  it('returns no updates for an empty batch', () => {
    expect(parseGetUpdatesResponse(updatesBody([]))).toEqual({ kind: 'ok', result: [] });
  });

  it.each([
    ['a result that is not an array', { update_id: 872_431_907, message: startMessage }],
    ['an update without update_id', [{ message: startMessage }]],
    ['an update_id of zero', [{ update_id: 0, message: startMessage }]],
    ['a negative update_id', [{ update_id: -5, message: startMessage }]],
    ['an update_id given as a string', [{ update_id: '872431907', message: startMessage }]],
    ['an update that is not an object', [`/start ${startCode}`]],
    [
      'more than the 100 updates getUpdates returns at most',
      Array.from({ length: 101 }, (_, index) => ({ update_id: 872_431_907 + index })),
    ],
  ])('treats a getUpdates batch with %s as invalid', (_label, result) => {
    expect(parseGetUpdatesResponse(updatesBody(result))).toEqual({ kind: 'invalid' });
  });
});

const adaChatId = TelegramChatIdSchema.parse(6_012_345_678);

const buyMaterial: ProposalNoticeMaterial = {
  title: 'Buy 0.5 BTC-USD',
  lines: [
    { label: 'Account', value: 'acct_7f3c2a91d04e', disclosureClass: 'identifier' },
    { label: 'Instrument', value: 'BTC-USD', disclosureClass: 'terms' },
    { label: 'Side', value: 'buy', disclosureClass: 'terms' },
    { label: 'Limit price', value: '64000.00 USD', disclosureClass: 'terms' },
    {
      label: 'Execution binding',
      value: 'bnd_coinbase_main revision 3',
      disclosureClass: 'identifier',
    },
    { label: 'Plan valid until', value: '2026-10-25T13:00:00.000Z', disclosureClass: 'terms' },
  ],
  expiresAt: '2026-10-25T13:00:00.000Z',
};

const shortenedBuyNotice = [
  'Stendar: a proposal waits for your decision',
  'Buy 0.5 BTC-USD',
  'The terms are too long to show here.',
  'Plan expires: 2026-10-25T13:00:00.000Z',
  'Decide with: stendar proposals list',
].join('\n');

const termsLine = (index: number, value: string) => ({
  label: `Term ${String(index).padStart(2, '0')}`,
  value,
  disclosureClass: 'terms' as const,
});

const materialOfExactLength = (length: number): ProposalNoticeMaterial => {
  const fixed = [
    'Stendar: a proposal waits for your decision',
    'Buy 0.5 BTC-USD',
    'Plan expires: 2026-10-25T13:00:00.000Z',
    'Decide with: stendar proposals list',
  ].join('\n');
  const lines: { label: string; value: string; disclosureClass: 'terms' }[] = [];
  let remaining = length - fixed.length;
  for (let index = 1; remaining > 0; index += 1) {
    const overhead = `\nTerm ${String(index).padStart(2, '0')}: `.length;
    const valueLength = Math.min(256, remaining - overhead);
    lines.push(termsLine(index, 'x'.repeat(valueLength)));
    remaining -= overhead + valueLength;
  }
  return { ...buyMaterial, lines };
};

describe('Telegram message requests', () => {
  it('sends a plain-text message with link previews disabled and content protected, and without a parse mode, buttons, or the removed disable_web_page_preview parameter', () => {
    const request = sendMessageRequest({
      chatId: adaChatId,
      text: renderProposalNotice(buyMaterial),
    });
    expect(request.method).toBe('sendMessage');
    expect(jsonBodyOf(request)).toEqual({
      chat_id: 6_012_345_678,
      text: [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        'Instrument: BTC-USD',
        'Side: buy',
        'Limit price: 64000.00 USD',
        'Plan valid until: 2026-10-25T13:00:00.000Z',
        'Plan expires: 2026-10-25T13:00:00.000Z',
        'Decide with: stendar proposals list',
      ].join('\n'),
      link_preview_options: { is_disabled: true },
      protect_content: true,
    });
  });

  it('removes every button from an edited message by sending an explicit empty inline keyboard, never ReplyKeyboardRemove', () => {
    const request = editMessageTextRequest({
      chatId: adaChatId,
      messageId: TelegramMessageIdSchema.parse(52),
      text: renderProposalNoticeResult({ title: 'Buy 0.5 BTC-USD', result: 'rejected' }),
      inlineKeyboard: [],
    });
    expect(request.method).toBe('editMessageText');
    expect(jsonBodyOf(request)).toEqual({
      chat_id: 6_012_345_678,
      message_id: 52,
      text: 'Stendar: this proposal no longer waits for your decision\nBuy 0.5 BTC-USD\nResult: Rejected',
      reply_markup: { inline_keyboard: [] },
    });
  });

  it('keeps the buttons an edited message carries by sending them as its inline keyboard', () => {
    const request = editMessageTextRequest({
      chatId: adaChatId,
      messageId: TelegramMessageIdSchema.parse(52),
      text: renderProposalNotice(buyMaterial),
      inlineKeyboard: [[{ text: 'Reject', callbackData: 'v1:AAAAAAAAAAAAAAAAAAAAAA' }]],
    });
    expect(jsonBodyOf(request)).toMatchObject({
      reply_markup: {
        inline_keyboard: [[{ text: 'Reject', callback_data: 'v1:AAAAAAAAAAAAAAAAAAAAAA' }]],
      },
    });
  });
});

const sentMessage = {
  message_id: 52,
  from: {
    id: 7_123_456_789,
    is_bot: true,
    first_name: 'Stendar Test',
    username: 'stendar_test_bot',
  },
  chat: adaPrivateChat,
  date: 1_792_818_000,
  text: 'Stendar: a proposal waits for your decision',
  has_protected_content: true,
};

describe('Telegram message responses', () => {
  it('returns the message_id of the message a successful sendMessage created', () => {
    expect(parseSendMessageResponse(JSON.stringify({ ok: true, result: sentMessage }))).toEqual({
      kind: 'ok',
      result: { messageId: 52 },
    });
  });

  it.each([
    ['without message_id', { ...sentMessage, message_id: undefined }],
    ['with a message_id of zero', { ...sentMessage, message_id: 0 }],
    ['with a message_id given as a string', { ...sentMessage, message_id: '52' }],
    ['that is true instead of a message', true],
  ])('treats a sendMessage result %s as invalid', (_label, result) => {
    expect(parseSendMessageResponse(JSON.stringify({ ok: true, result }))).toEqual({
      kind: 'invalid',
    });
  });

  it('reports an edit as done when editMessageText returns the edited message', () => {
    expect(
      parseEditMessageTextResponse(
        JSON.stringify({ ok: true, result: { ...sentMessage, edit_date: 1_792_818_060 } }),
      ),
    ).toEqual({ kind: 'ok', result: 'edited' });
  });

  it('reports an edit as done when editMessageText returns true, as it does for an inline message', () => {
    expect(parseEditMessageTextResponse(JSON.stringify({ ok: true, result: true }))).toEqual({
      kind: 'ok',
      result: 'edited',
    });
  });

  it.each([
    ['false', false],
    ['a message without message_id', { ...sentMessage, message_id: undefined }],
  ])('treats an editMessageText result of %s as invalid', (_label, result) => {
    expect(parseEditMessageTextResponse(JSON.stringify({ ok: true, result }))).toEqual({
      kind: 'invalid',
    });
  });
});

describe('Telegram proposal notice rendering', () => {
  it('shows the heading, the material title, every terms line, the plan expiry, and the list command, and leaves out the account and execution binding identifier lines', () => {
    const text = renderProposalNotice(buyMaterial);
    expect(text).toBe(
      [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        'Instrument: BTC-USD',
        'Side: buy',
        'Limit price: 64000.00 USD',
        'Plan valid until: 2026-10-25T13:00:00.000Z',
        'Plan expires: 2026-10-25T13:00:00.000Z',
        'Decide with: stendar proposals list',
      ].join('\n'),
    );
    expect(text).not.toContain('acct_7f3c2a91d04e');
    expect(text).not.toContain('bnd_coinbase_main');
    expect(text).not.toContain('Account');
  });

  it('drops every terms line of a 32-line material of 256-character values, which is over 4,096 characters, and keeps the heading, title, expiry, the too-long line, and the list command', () => {
    const material: ProposalNoticeMaterial = {
      ...buyMaterial,
      lines: Array.from({ length: 32 }, (_, index) =>
        termsLine(index + 1, String.fromCharCode(97 + (index % 26)).repeat(256)),
      ),
    };
    expect(renderProposalNotice(material)).toBe(shortenedBuyNotice);
  });

  it('shows every terms line when the full message is exactly 4,096 UTF-16 code units', () => {
    const material = materialOfExactLength(4_096);
    const text = renderProposalNotice(material);
    expect(text).toHaveLength(4_096);
    for (const line of material.lines) {
      expect(text).toContain(`${line.label}: ${line.value}`);
    }
  });

  it('drops every terms line when the full message is 4,097 UTF-16 code units, counting a character outside the Basic Multilingual Plane as two units though it is 4,096 code points', () => {
    const exact = materialOfExactLength(4_096);
    const [first, ...rest] = exact.lines;
    if (first === undefined) throw new Error('the boundary material has no terms line');
    const material: ProposalNoticeMaterial = {
      ...exact,
      lines: [{ ...first, value: `\u{1D54F}${first.value.slice(1)}` }, ...rest],
    };
    expect(renderProposalNotice(material)).toBe(shortenedBuyNotice);
  });

  it('shows the too-long line instead of a subset of terms lines or a truncated value', () => {
    const material: ProposalNoticeMaterial = {
      ...buyMaterial,
      lines: [
        { label: 'Instrument', value: 'BTC-USD', disclosureClass: 'terms' },
        ...Array.from({ length: 20 }, (_, index) => termsLine(index + 1, 'q'.repeat(256))),
      ],
    };
    const text = renderProposalNotice(material);
    expect(text).toBe(shortenedBuyNotice);
    expect(text).not.toContain('Instrument');
    expect(text).not.toContain('q');
  });

  it('shows the list command and no terms when every material line is an identifier', () => {
    expect(
      renderProposalNotice({
        ...buyMaterial,
        lines: buyMaterial.lines.filter((line) => line.disclosureClass === 'identifier'),
      }),
    ).toBe(
      [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        'Plan expires: 2026-10-25T13:00:00.000Z',
        'Decide with: stendar proposals list',
      ].join('\n'),
    );
  });

  it.each([
    ['approved', 'Approved'],
    ['rejected', 'Rejected'],
    ['changes_requested', 'Changes requested'],
    ['expired', 'Expired'],
    ['cancelled', 'Cancelled'],
    [
      'stopped',
      'Because of an emergency stop, this action never starts, even after someone lifts the stop. Propose it again after that if you still want it.\nWhile stendar proposals list still shows it, you can reject it with stendar proposals decide.',
    ],
    ['no_longer_waiting', 'No longer waits on you'],
  ] as const)('shows the %s result with the title and without the list command', (result, line) => {
    expect(renderProposalNoticeResult({ title: 'Buy 0.5 BTC-USD', result })).toBe(
      `Stendar: this proposal no longer waits for your decision\nBuy 0.5 BTC-USD\nResult: ${line}`,
    );
  });
});

const approveReference = TelegramDecisionReferenceSchema.parse('Zq3Fv8Kd_2LmPz0xY7wT1A');
const rejectReference = TelegramDecisionReferenceSchema.parse('Bn4-Hw7c9QeRt2Ys6Uv8Ia');
const approveData = decisionCallbackData(approveReference);
const rejectData = decisionCallbackData(rejectReference);

describe('Telegram decision references', () => {
  it('carries a 22-character reference as v1: callback data of 25 ASCII bytes, inside the 1 to 64 bytes the Bot API allows for callback_data', () => {
    expect(approveData).toBe('v1:Zq3Fv8Kd_2LmPz0xY7wT1A');
    expect(Buffer.byteLength(approveData, 'utf8')).toBe(25);
    expect(/^[\x20-\x7e]+$/u.test(approveData)).toBe(true);
    expect(Buffer.byteLength(approveData, 'utf8')).toBeGreaterThanOrEqual(1);
    expect(Buffer.byteLength(approveData, 'utf8')).toBeLessThanOrEqual(64);
  });

  it.each([
    ['21 characters', 'Zq3Fv8Kd_2LmPz0xY7wT1'],
    ['23 characters', 'Zq3Fv8Kd_2LmPz0xY7wT1AB'],
    ['a character outside base64url', 'Zq3Fv8Kd+2LmPz0xY7wT1A'],
  ])('refuses a decision reference of %s', (_label, value) => {
    expect(TelegramDecisionReferenceSchema.safeParse(value).success).toBe(false);
  });
});

const tapMessage = {
  message_id: 52,
  from: { id: 7_123_456_789, is_bot: true, first_name: 'Stendar Test' },
  chat: adaPrivateChat,
  date: 1_792_818_000,
  text: 'Stendar: a proposal waits for your decision',
};

const tapQuery = {
  id: '4382bfdwdsb323b2d9',
  from: ada,
  message: tapMessage,
  chat_instance: '-8457200284573561024',
  data: 'v1:Zq3Fv8Kd_2LmPz0xY7wT1A',
};

describe('Telegram tap classification', () => {
  it('classifies a callback query from a user on an accessible message with v1 reference data as a decision tap with the tapper, chat, message, and reference', () => {
    expect(
      parseGetUpdatesResponse(updatesBody([{ update_id: 872_431_910, callback_query: tapQuery }])),
    ).toEqual({
      kind: 'ok',
      result: [
        {
          kind: 'decision_tap',
          updateId: 872_431_910,
          callbackQueryId: '4382bfdwdsb323b2d9',
          platformUserId: 6_012_345_678,
          chatId: 6_012_345_678,
          messageId: 52,
          reference: 'Zq3Fv8Kd_2LmPz0xY7wT1A',
        },
      ],
    });
  });

  it.each([
    ['without a message', { ...tapQuery, message: undefined }],
    [
      'on an inaccessible message, whose date is always 0',
      { ...tapQuery, message: { chat: adaPrivateChat, message_id: 52, date: 0 } },
    ],
    ['with data of another version', { ...tapQuery, data: 'v2:Zq3Fv8Kd_2LmPz0xY7wT1A' }],
    ['with a reference one character short', { ...tapQuery, data: 'v1:Zq3Fv8Kd_2LmPz0xY7wT1' }],
    ['with data after the reference', { ...tapQuery, data: 'v1:Zq3Fv8Kd_2LmPz0xY7wT1A:x' }],
    [
      'with a game short name instead of data',
      { ...tapQuery, data: undefined, game_short_name: 'g' },
    ],
  ])(
    'classifies a callback query %s as an unusable tap that names only its query and tapper',
    (_label, query) => {
      expect(
        parseGetUpdatesResponse(updatesBody([{ update_id: 872_431_911, callback_query: query }])),
      ).toEqual({
        kind: 'ok',
        result: [
          {
            kind: 'unusable_tap',
            updateId: 872_431_911,
            callbackQueryId: '4382bfdwdsb323b2d9',
            platformUserId: 6_012_345_678,
          },
        ],
      });
    },
  );

  it.each([
    ['without from', { ...tapQuery, from: undefined }],
    ['without an id', { ...tapQuery, id: undefined }],
  ])('ignores a callback query %s, which the Bot API never sends', (_label, query) => {
    expect(
      parseGetUpdatesResponse(updatesBody([{ update_id: 872_431_912, callback_query: query }])),
    ).toEqual({ kind: 'ok', result: [{ kind: 'ignored', updateId: 872_431_912 }] });
  });
});

describe('Telegram callback answers', () => {
  it.each([
    ['approved', 'Approved.'],
    ['rejected', 'Rejected.'],
    ['already_decided', 'This proposal was already decided. Nothing changed.'],
    [
      'reference_retired',
      'This button no longer works. Use the newest message or stendar proposals list.',
    ],
    ['action_stale', 'This proposal changed or ended. Nothing was decided.'],
    ['approval_expired', 'This proposal expired. Nothing was decided.'],
    ['not_allowed', 'Your Telegram decision settings do not allow this. Nothing was decided.'],
    [
      'emergency_stop',
      'Because of an emergency stop, this action never starts, even after someone lifts the stop. Propose it again after that if you still want it.',
    ],
    ['unreadable', 'Stendar cannot read what it stored about this proposal. Nothing was decided.'],
    ['clock_uncertain', 'Stendar cannot trust its clock right now. Try again in a minute.'],
    ['refused', 'This button cannot decide anything.'],
  ] as const satisfies readonly (readonly [TelegramTapAnswer, string])[])(
    'answers a %s tap with one fixed notification text of at most 200 characters',
    (answer, text) => {
      const request = answerCallbackQueryRequest({
        callbackQueryId: TelegramCallbackQueryIdSchema.parse('4382bfdwdsb323b2d9'),
        answer,
      });
      expect(request.method).toBe('answerCallbackQuery');
      expect(jsonBodyOf(request)).toEqual({ callback_query_id: '4382bfdwdsb323b2d9', text });
      expect(text.length).toBeLessThanOrEqual(200);
    },
  );

  it('reports an answered callback query when answerCallbackQuery returns true', () => {
    expect(parseAnswerCallbackQueryResponse(JSON.stringify({ ok: true, result: true }))).toEqual({
      kind: 'ok',
      result: 'answered',
    });
  });

  it('treats an answerCallbackQuery result other than true as invalid', () => {
    expect(parseAnswerCallbackQueryResponse(JSON.stringify({ ok: true, result: false }))).toEqual({
      kind: 'invalid',
    });
  });
});

const buyTermsLines = [
  'Instrument: BTC-USD',
  'Side: buy',
  'Limit price: 64000.00 USD',
  'Plan valid until: 2026-10-25T13:00:00.000Z',
];

const approveAndRejectStep = 'Tap Approve or Reject, or decide with: stendar proposals list';
const rejectStep = 'Tap Reject, or decide with: stendar proposals list';

describe('Telegram decision notice rendering', () => {
  it('offers Approve and Reject on a notice that shows every terms line, each button carrying its own reference', () => {
    expect(
      renderProposalDecisionNotice(buyMaterial, {
        kind: 'approve_and_reject',
        approve: approveData,
        reject: rejectData,
      }),
    ).toEqual({
      text: [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        ...buyTermsLines,
        'Plan expires: 2026-10-25T13:00:00.000Z',
        approveAndRejectStep,
      ].join('\n'),
      inlineKeyboard: [
        [
          { text: 'Approve', callbackData: 'v1:Zq3Fv8Kd_2LmPz0xY7wT1A' },
          { text: 'Reject', callbackData: 'v1:Bn4-Hw7c9QeRt2Ys6Uv8Ia' },
        ],
      ],
    });
  });

  it('says why Approve is missing and which command decides a plan above the cap, and offers Reject only', () => {
    expect(
      renderProposalDecisionNotice(buyMaterial, {
        kind: 'reject',
        reject: rejectData,
        approve: 'above_cap',
      }),
    ).toEqual({
      text: [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        ...buyTermsLines,
        'Plan expires: 2026-10-25T13:00:00.000Z',
        'Approve is not offered here because this plan is above your Telegram approval cap.',
        rejectStep,
      ].join('\n'),
      inlineKeyboard: [[{ text: 'Reject', callbackData: 'v1:Bn4-Hw7c9QeRt2Ys6Uv8Ia' }]],
    });
  });

  it('offers Reject only, without a cap line, when the mode allows only rejection', () => {
    expect(
      renderProposalDecisionNotice(buyMaterial, {
        kind: 'reject',
        reject: rejectData,
        approve: 'not_offered',
      }).text,
    ).toBe(
      [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        ...buyTermsLines,
        'Plan expires: 2026-10-25T13:00:00.000Z',
        rejectStep,
      ].join('\n'),
    );
  });

  it('renders a notice without an offer as the notice without buttons and an empty keyboard', () => {
    expect(renderProposalDecisionNotice(buyMaterial, { kind: 'none' })).toEqual({
      text: renderProposalNotice(buyMaterial),
      inlineKeyboard: [],
    });
  });

  it('never carries Approve on a shortened notice and keeps Reject when the offer allows it', () => {
    const material: ProposalNoticeMaterial = {
      ...buyMaterial,
      lines: Array.from({ length: 32 }, (_, index) => termsLine(index + 1, 'z'.repeat(256))),
    };
    expect(
      renderProposalDecisionNotice(material, {
        kind: 'approve_and_reject',
        approve: approveData,
        reject: rejectData,
      }),
    ).toEqual({
      text: [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        'The terms are too long to show here.',
        'Plan expires: 2026-10-25T13:00:00.000Z',
        rejectStep,
      ].join('\n'),
      inlineKeyboard: [[{ text: 'Reject', callbackData: 'v1:Bn4-Hw7c9QeRt2Ys6Uv8Ia' }]],
    });
  });

  it('reports that an Approve notice shows every terms line at exactly 4,096 UTF-16 code units and not at 4,097', () => {
    const extraForApproveStep =
      approveAndRejectStep.length - 'Decide with: stendar proposals list'.length;
    const fits = materialOfExactLength(4_096 - extraForApproveStep);
    const over = materialOfExactLength(4_097 - extraForApproveStep);
    const offer = { kind: 'approve_and_reject', approve: approveData, reject: rejectData } as const;
    expect(renderProposalDecisionNotice(fits, offer).text).toHaveLength(4_096);
    expect(proposalNoticeShowsEveryTermsLine(fits)).toBe(true);
    const buttons = (material: ProposalNoticeMaterial) =>
      renderProposalDecisionNotice(material, offer).inlineKeyboard[0]?.map((button) => button.text);
    expect(buttons(fits)).toEqual(['Approve', 'Reject']);
    expect(proposalNoticeShowsEveryTermsLine(over)).toBe(false);
    expect(buttons(over)).toEqual(['Reject']);
  });

  it('sends a decision notice with its inline keyboard as reply_markup, still protected and without link previews', () => {
    const notice = renderProposalDecisionNotice(buyMaterial, {
      kind: 'reject',
      reject: rejectData,
      approve: 'not_offered',
    });
    expect(
      jsonBodyOf(
        sendMessageRequest({
          chatId: adaChatId,
          text: notice.text,
          inlineKeyboard: notice.inlineKeyboard,
        }),
      ),
    ).toEqual({
      chat_id: 6_012_345_678,
      text: notice.text,
      link_preview_options: { is_disabled: true },
      protect_content: true,
      reply_markup: {
        inline_keyboard: [[{ text: 'Reject', callback_data: 'v1:Bn4-Hw7c9QeRt2Ys6Uv8Ia' }]],
      },
    });
  });

  it('says that a newer message replaces a notice, with its title', () => {
    expect(renderProposalNoticeReplaced({ title: 'Buy 0.5 BTC-USD' })).toBe(
      'Stendar: a newer message replaces this one\nBuy 0.5 BTC-USD',
    );
  });

  it('renders a paused notice without buttons that says why decisions are paused, names the token replace step, and names the list command', () => {
    expect(renderProposalDecisionNotice(buyMaterial, { kind: 'paused' })).toEqual({
      text: [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        ...buyTermsLines,
        'Plan expires: 2026-10-25T13:00:00.000Z',
        "Telegram decisions are paused because someone else may hold this bot's token.",
        'Revoke the bot token in @BotFather, then run: stendar messaging telegram token replace',
        'Decide with: stendar proposals list',
      ].join('\n'),
      inlineKeyboard: [],
    });
  });

  it('drops every terms line of a paused notice that would exceed 4,096 UTF-16 code units and keeps the pause, token replace, and list command lines', () => {
    const material: ProposalNoticeMaterial = {
      ...buyMaterial,
      lines: Array.from({ length: 32 }, (_, index) => termsLine(index + 1, 'p'.repeat(256))),
    };
    expect(renderProposalDecisionNotice(material, { kind: 'paused' }).text).toBe(
      [
        'Stendar: a proposal waits for your decision',
        'Buy 0.5 BTC-USD',
        'The terms are too long to show here.',
        'Plan expires: 2026-10-25T13:00:00.000Z',
        "Telegram decisions are paused because someone else may hold this bot's token.",
        'Revoke the bot token in @BotFather, then run: stendar messaging telegram token replace',
        'Decide with: stendar proposals list',
      ].join('\n'),
    );
  });

  it('says that the messaging channel was disconnected, with the title and the list command where the proposal still waits', () => {
    expect(renderProposalNoticeDisconnected({ title: 'Buy 0.5 BTC-USD' })).toBe(
      [
        'Stendar: Telegram was disconnected, so this message has no buttons',
        'Buy 0.5 BTC-USD',
        'Decide with: stendar proposals list',
      ].join('\n'),
    );
  });
});
