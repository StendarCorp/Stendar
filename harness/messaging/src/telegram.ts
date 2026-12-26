import { z } from 'zod';

export const TELEGRAM_POLL_TIMEOUT_SECONDS = 30;
const TELEGRAM_ALLOWED_UPDATES = ['message', 'callback_query'] as const;

export const TelegramUpdateIdSchema = z.int().positive().brand<'TelegramUpdateId'>();
export type TelegramUpdateId = z.infer<typeof TelegramUpdateIdSchema>;
export const TelegramUserIdSchema = z.int().brand<'TelegramUserId'>();
export type TelegramUserId = z.infer<typeof TelegramUserIdSchema>;
export const TelegramChatIdSchema = z.int().brand<'TelegramChatId'>();
export type TelegramChatId = z.infer<typeof TelegramChatIdSchema>;
export const TelegramStartCodeSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{22}$/)
  .brand<'TelegramStartCode'>();
export type TelegramStartCode = z.infer<typeof TelegramStartCodeSchema>;
export const TelegramMessageIdSchema = z.int().positive().brand<'TelegramMessageId'>();
export type TelegramMessageId = z.infer<typeof TelegramMessageIdSchema>;

export const TelegramDecisionReferenceSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{22}$/)
  .brand<'TelegramDecisionReference'>();
export type TelegramDecisionReference = z.infer<typeof TelegramDecisionReferenceSchema>;
export const TelegramCallbackQueryIdSchema = z.string().min(1).brand<'TelegramCallbackQueryId'>();
export type TelegramCallbackQueryId = z.infer<typeof TelegramCallbackQueryIdSchema>;

const TelegramCallbackDataSchema = z.string().brand<'TelegramCallbackData'>();
export type TelegramCallbackData = z.infer<typeof TelegramCallbackDataSchema>;

const DECISION_CALLBACK_PREFIX = 'v1:';

export const decisionCallbackData = (reference: TelegramDecisionReference): TelegramCallbackData =>
  TelegramCallbackDataSchema.parse(`${DECISION_CALLBACK_PREFIX}${reference}`);

const TELEGRAM_MESSAGE_TEXT_MAXIMUM_LENGTH = 4_096;

const TelegramMessageTextSchema = z
  .string()
  .min(1)
  .max(TELEGRAM_MESSAGE_TEXT_MAXIMUM_LENGTH)
  .brand<'TelegramMessageText'>();
export type TelegramMessageText = z.infer<typeof TelegramMessageTextSchema>;

export type TelegramInlineKeyboard = ReadonlyArray<
  ReadonlyArray<{ readonly text: string; readonly callbackData: string }>
>;

export type TelegramRequest =
  | {
      readonly kind: 'get';
      readonly method: 'getMe' | 'getWebhookInfo';
    }
  | {
      readonly kind: 'post_json';
      readonly method: 'getUpdates' | 'sendMessage' | 'editMessageText' | 'answerCallbackQuery';
      readonly body: string;
    };

export type TelegramResponse<Result> =
  | { readonly kind: 'ok'; readonly result: Result }
  | {
      readonly kind: 'api_error';
      readonly errorCode: number;
      readonly description: string | null;
      readonly retryAfterSeconds: number | null;
    }
  | { readonly kind: 'invalid' };

export interface TelegramBotIdentity {
  readonly botUserId: TelegramUserId;
  readonly botUsername: string;
}

export type TelegramWebhookState = { readonly kind: 'polling' } | { readonly kind: 'webhook_set' };

export type TelegramUpdate =
  | {
      readonly kind: 'start_code';
      readonly updateId: TelegramUpdateId;
      readonly code: TelegramStartCode;
      readonly platformUserId: TelegramUserId;
      readonly chatId: TelegramChatId;
      readonly displayName: string;
    }
  | {
      readonly kind: 'decision_tap';
      readonly updateId: TelegramUpdateId;
      readonly callbackQueryId: TelegramCallbackQueryId;
      readonly platformUserId: TelegramUserId;
      readonly chatId: TelegramChatId;
      readonly messageId: TelegramMessageId;
      readonly reference: TelegramDecisionReference;
    }
  | {
      readonly kind: 'unusable_tap';
      readonly updateId: TelegramUpdateId;
      readonly callbackQueryId: TelegramCallbackQueryId;
      readonly platformUserId: TelegramUserId;
    }
  | { readonly kind: 'ignored'; readonly updateId: TelegramUpdateId };

export const getMeRequest = (): TelegramRequest => ({ kind: 'get', method: 'getMe' });

export const getWebhookInfoRequest = (): TelegramRequest => ({
  kind: 'get',
  method: 'getWebhookInfo',
});

export const getUpdatesRequest = (input: {
  readonly afterUpdateId: TelegramUpdateId | null;
}): TelegramRequest => ({
  kind: 'post_json',
  method: 'getUpdates',
  body: JSON.stringify({
    ...(input.afterUpdateId === null ? {} : { offset: input.afterUpdateId + 1 }),
    timeout: TELEGRAM_POLL_TIMEOUT_SECONDS,
    allowed_updates: TELEGRAM_ALLOWED_UPDATES,
  }),
});

const ControlStrippedTextSchema = z.string().transform((text) => text.replace(/\p{Cc}/gu, ''));

const ResponseEnvelopeSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    ok: z.literal(false),
    error_code: z.int(),
    description: ControlStrippedTextSchema.optional(),
    parameters: z.object({ retry_after: z.int().nonnegative().optional() }).optional(),
  }),
]);

const parseResponse = <Result>(
  body: string,
  resultSchema: z.ZodType<Result>,
): TelegramResponse<Result> => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    return { kind: 'invalid' };
  }
  const envelope = ResponseEnvelopeSchema.safeParse(decoded);
  if (!envelope.success) {
    return { kind: 'invalid' };
  }
  if (!envelope.data.ok) {
    return {
      kind: 'api_error',
      errorCode: envelope.data.error_code,
      description: envelope.data.description ?? null,
      retryAfterSeconds: envelope.data.parameters?.retry_after ?? null,
    };
  }
  const result = resultSchema.safeParse(envelope.data.result);
  return result.success ? { kind: 'ok', result: result.data } : { kind: 'invalid' };
};

const GetMeResultSchema = z
  .object({
    id: TelegramUserIdSchema,
    is_bot: z.literal(true),
    username: z.string().regex(/^[A-Za-z0-9_]+$/),
  })
  .transform((user): TelegramBotIdentity => ({ botUserId: user.id, botUsername: user.username }));

export const parseGetMeResponse = (body: string): TelegramResponse<TelegramBotIdentity> =>
  parseResponse(body, GetMeResultSchema);

const WebhookInfoResultSchema = z
  .object({
    url: z.string(),
    has_custom_certificate: z.boolean(),
    pending_update_count: z.int().nonnegative(),
  })
  .transform(
    (info): TelegramWebhookState =>
      info.url === '' ? { kind: 'polling' } : { kind: 'webhook_set' },
  );

export const parseGetWebhookInfoResponse = (body: string): TelegramResponse<TelegramWebhookState> =>
  parseResponse(body, WebhookInfoResultSchema);

const START_COMMAND = '/start ';

const StartCodeUpdateSchema = z.object({
  message: z
    .object({
      from: z.object({
        id: TelegramUserIdSchema,
        first_name: ControlStrippedTextSchema,
        last_name: ControlStrippedTextSchema.optional(),
      }),
      chat: z.object({ id: TelegramChatIdSchema, type: z.literal('private') }),
      text: z
        .string()
        .startsWith(START_COMMAND)
        .transform((text) => text.slice(START_COMMAND.length))
        .pipe(TelegramStartCodeSchema),
    })
    .refine((message) => Object.is(message.from.id, message.chat.id)),
});

const CallbackQueryUpdateSchema = z.object({
  callback_query: z.object({
    id: TelegramCallbackQueryIdSchema,
    from: z.object({ id: TelegramUserIdSchema }),
    message: z.unknown().optional(),
    data: z.unknown().optional(),
  }),
});

const DecisionTapSchema = z.object({
  message: z.object({
    message_id: TelegramMessageIdSchema,
    chat: z.object({ id: TelegramChatIdSchema }),
    date: z.int().positive(),
  }),
  data: z
    .string()
    .startsWith(DECISION_CALLBACK_PREFIX)
    .transform((data) => data.slice(DECISION_CALLBACK_PREFIX.length))
    .pipe(TelegramDecisionReferenceSchema),
});

const classifyCallbackQuery = (
  updateId: TelegramUpdateId,
  query: z.infer<typeof CallbackQueryUpdateSchema>['callback_query'],
): TelegramUpdate => {
  const tap = DecisionTapSchema.safeParse(query);
  if (!tap.success) {
    return {
      kind: 'unusable_tap',
      updateId,
      callbackQueryId: query.id,
      platformUserId: query.from.id,
    };
  }
  return {
    kind: 'decision_tap',
    updateId,
    callbackQueryId: query.id,
    platformUserId: query.from.id,
    chatId: tap.data.message.chat.id,
    messageId: tap.data.message.message_id,
    reference: tap.data.data,
  };
};

const classifyUpdate = (update: {
  readonly update_id: TelegramUpdateId;
  readonly [field: string]: unknown;
}): TelegramUpdate => {
  const callback = CallbackQueryUpdateSchema.safeParse(update);
  if (callback.success) {
    return classifyCallbackQuery(update.update_id, callback.data.callback_query);
  }
  const start = StartCodeUpdateSchema.safeParse(update);
  if (!start.success) {
    return { kind: 'ignored', updateId: update.update_id };
  }
  const { from, chat, text: code } = start.data.message;
  return {
    kind: 'start_code',
    updateId: update.update_id,
    code,
    platformUserId: from.id,
    chatId: chat.id,
    displayName:
      from.last_name === undefined ? from.first_name : `${from.first_name} ${from.last_name}`,
  };
};

const GetUpdatesResultSchema = z
  .array(z.looseObject({ update_id: TelegramUpdateIdSchema }))
  .max(100)
  .transform((updates): ReadonlyArray<TelegramUpdate> => updates.map(classifyUpdate));

export const parseGetUpdatesResponse = (
  body: string,
): TelegramResponse<ReadonlyArray<TelegramUpdate>> => parseResponse(body, GetUpdatesResultSchema);

const messageText = (text: string): TelegramMessageText => TelegramMessageTextSchema.parse(text);

const replyMarkup = (inlineKeyboard: TelegramInlineKeyboard) => ({
  inline_keyboard: inlineKeyboard.map((row) =>
    row.map((button) => ({ text: button.text, callback_data: button.callbackData })),
  ),
});

export const sendMessageRequest = (input: {
  readonly chatId: TelegramChatId;
  readonly text: TelegramMessageText;
  readonly inlineKeyboard?: TelegramInlineKeyboard;
}): TelegramRequest => ({
  kind: 'post_json',
  method: 'sendMessage',
  body: JSON.stringify({
    chat_id: input.chatId,
    text: input.text,
    link_preview_options: { is_disabled: true },
    protect_content: true,
    ...(input.inlineKeyboard === undefined || input.inlineKeyboard.length === 0
      ? {}
      : { reply_markup: replyMarkup(input.inlineKeyboard) }),
  }),
});

export const editMessageTextRequest = (input: {
  readonly chatId: TelegramChatId;
  readonly messageId: TelegramMessageId;
  readonly text: TelegramMessageText;
  readonly inlineKeyboard: TelegramInlineKeyboard;
}): TelegramRequest => ({
  kind: 'post_json',
  method: 'editMessageText',
  body: JSON.stringify({
    chat_id: input.chatId,
    message_id: input.messageId,
    text: input.text,
    reply_markup: replyMarkup(input.inlineKeyboard),
  }),
});

const SentMessageSchema = z.looseObject({ message_id: TelegramMessageIdSchema });

export const parseSendMessageResponse = (
  body: string,
): TelegramResponse<{ readonly messageId: TelegramMessageId }> =>
  parseResponse(
    body,
    SentMessageSchema.transform((message) => ({ messageId: message.message_id })),
  );

export const parseEditMessageTextResponse = (body: string): TelegramResponse<'edited'> =>
  parseResponse(
    body,
    z.union([SentMessageSchema, z.literal(true)]).transform((): 'edited' => 'edited'),
  );

export interface ProposalNoticeMaterial {
  readonly title: string;
  readonly lines: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly disclosureClass: 'terms' | 'identifier';
  }>;
  readonly expiresAt: string;
}

export type ProposalNoticeResult =
  | 'approved'
  | 'rejected'
  | 'changes_requested'
  | 'expired'
  | 'cancelled'
  | 'stopped'
  | 'no_longer_waiting';

const proposalNoticeHeading = 'Stendar: a proposal waits for your decision';
const proposalNoticeEndedHeading = 'Stendar: this proposal no longer waits for your decision';
const termsTooLongLine = 'The terms are too long to show here.';
const proposalListCommandLine = 'Decide with: stendar proposals list';

const heldActionText =
  'Because of an emergency stop, this action never starts, even after someone lifts the stop. Propose it again after that if you still want it.';
const rejectHeldLine =
  'While stendar proposals list still shows it, you can reject it with stendar proposals decide.';

const proposalNoticeResultLines: Readonly<Record<ProposalNoticeResult, string>> = {
  approved: 'Approved',
  rejected: 'Rejected',
  changes_requested: 'Changes requested',
  expired: 'Expired',
  cancelled: 'Cancelled',
  stopped: `${heldActionText}\n${rejectHeldLine}`,
  no_longer_waiting: 'No longer waits on you',
};

const noticeText = (
  material: ProposalNoticeMaterial,
  terms: readonly string[],
  nextStep: readonly string[],
): string =>
  [
    proposalNoticeHeading,
    material.title,
    ...terms,
    `Plan expires: ${material.expiresAt}`,
    ...nextStep,
  ].join('\n');

const termsLinesOf = (material: ProposalNoticeMaterial): readonly string[] =>
  material.lines
    .filter((line) => line.disclosureClass === 'terms')
    .map((line) => `${line.label}: ${line.value}`);

const fitsTelegram = (text: string): boolean => text.length <= TELEGRAM_MESSAGE_TEXT_MAXIMUM_LENGTH;

const renderNotice = (material: ProposalNoticeMaterial, nextStep: readonly string[]) => {
  const full = noticeText(material, termsLinesOf(material), nextStep);
  return fitsTelegram(full)
    ? { text: messageText(full), shortened: false }
    : { text: messageText(noticeText(material, [termsTooLongLine], nextStep)), shortened: true };
};

export const renderProposalNotice = (material: ProposalNoticeMaterial): TelegramMessageText =>
  renderNotice(material, [proposalListCommandLine]).text;

export const renderProposalNoticeResult = (input: {
  readonly title: string;
  readonly result: ProposalNoticeResult;
}): TelegramMessageText =>
  messageText(
    [
      proposalNoticeEndedHeading,
      input.title,
      `Result: ${proposalNoticeResultLines[input.result]}`,
    ].join('\n'),
  );

export type TelegramTapAnswer =
  | 'approved'
  | 'rejected'
  | 'already_decided'
  | 'reference_retired'
  | 'action_stale'
  | 'approval_expired'
  | 'not_allowed'
  | 'emergency_stop'
  | 'unreadable'
  | 'clock_uncertain'
  | 'refused';

const TelegramCallbackAnswerTextSchema = z
  .string()
  .min(1)
  .max(200)
  .brand<'TelegramCallbackAnswerText'>();

const tapAnswerTexts: Readonly<Record<TelegramTapAnswer, string>> = {
  approved: 'Approved.',
  rejected: 'Rejected.',
  already_decided: 'This proposal was already decided. Nothing changed.',
  reference_retired:
    'This button no longer works. Use the newest message or stendar proposals list.',
  action_stale: 'This proposal changed or ended. Nothing was decided.',
  approval_expired: 'This proposal expired. Nothing was decided.',
  not_allowed: 'Your Telegram decision settings do not allow this. Nothing was decided.',
  emergency_stop: heldActionText,
  unreadable: 'Stendar cannot read what it stored about this proposal. Nothing was decided.',
  clock_uncertain: 'Stendar cannot trust its clock right now. Try again in a minute.',
  refused: 'This button cannot decide anything.',
};

export const answerCallbackQueryRequest = (input: {
  readonly callbackQueryId: TelegramCallbackQueryId;
  readonly answer: TelegramTapAnswer;
}): TelegramRequest => ({
  kind: 'post_json',
  method: 'answerCallbackQuery',
  body: JSON.stringify({
    callback_query_id: input.callbackQueryId,
    text: TelegramCallbackAnswerTextSchema.parse(tapAnswerTexts[input.answer]),
  }),
});

export const parseAnswerCallbackQueryResponse = (body: string): TelegramResponse<'answered'> =>
  parseResponse(
    body,
    z.literal(true).transform((): 'answered' => 'answered'),
  );

export type ProposalNoticeOffer =
  | { readonly kind: 'none' }
  | { readonly kind: 'paused' }
  | {
      readonly kind: 'reject';
      readonly reject: TelegramCallbackData;
      readonly approve: 'not_offered' | 'above_cap';
    }
  | {
      readonly kind: 'approve_and_reject';
      readonly approve: TelegramCallbackData;
      readonly reject: TelegramCallbackData;
    };

export interface ProposalDecisionNotice {
  readonly text: TelegramMessageText;
  readonly inlineKeyboard: TelegramInlineKeyboard;
}

const approveAndRejectStep = 'Tap Approve or Reject, or decide with: stendar proposals list';
const rejectStep = 'Tap Reject, or decide with: stendar proposals list';
const aboveCapLine =
  'Approve is not offered here because this plan is above your Telegram approval cap.';
const pausedLines = [
  "Telegram decisions are paused because someone else may hold this bot's token.",
  'Revoke the bot token in @BotFather, then run: stendar messaging telegram token replace',
];

export const proposalNoticeShowsEveryTermsLine = (material: ProposalNoticeMaterial): boolean =>
  !renderNotice(material, [approveAndRejectStep]).shortened;

export const renderProposalDecisionNotice = (
  material: ProposalNoticeMaterial,
  offer: ProposalNoticeOffer,
): ProposalDecisionNotice => {
  const rejectOnly = (nextStep: readonly string[], reject: TelegramCallbackData) => ({
    text: renderNotice(material, nextStep).text,
    inlineKeyboard: [[{ text: 'Reject', callbackData: reject }]],
  });
  switch (offer.kind) {
    case 'none':
      return { text: renderProposalNotice(material), inlineKeyboard: [] };
    case 'paused':
      return {
        text: renderNotice(material, [...pausedLines, proposalListCommandLine]).text,
        inlineKeyboard: [],
      };
    case 'reject':
      return rejectOnly(
        offer.approve === 'above_cap' ? [aboveCapLine, rejectStep] : [rejectStep],
        offer.reject,
      );
    case 'approve_and_reject': {
      const notice = renderNotice(material, [approveAndRejectStep]);
      if (notice.shortened) return rejectOnly([rejectStep], offer.reject);
      return {
        text: notice.text,
        inlineKeyboard: [
          [
            { text: 'Approve', callbackData: offer.approve },
            { text: 'Reject', callbackData: offer.reject },
          ],
        ],
      };
    }
  }
};

const replacedHeading = 'Stendar: a newer message replaces this one';

export const renderProposalNoticeReplaced = (input: {
  readonly title: string;
}): TelegramMessageText => messageText([replacedHeading, input.title].join('\n'));

const disconnectedHeading = 'Stendar: Telegram was disconnected, so this message has no buttons';

export const renderProposalNoticeDisconnected = (input: {
  readonly title: string;
}): TelegramMessageText =>
  messageText([disconnectedHeading, input.title, proposalListCommandLine].join('\n'));
