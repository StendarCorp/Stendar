import { createHash } from 'node:crypto';
import {
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  providerRequestHost,
  type ProtectedBearerReadPort,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import { Duration, Effect } from 'effect';
import { z } from 'zod';
import {
  TELEGRAM_FIXTURE_METHODS,
  type TelegramFixtureConfiguration,
  type TelegramFixtureMethod,
  type TelegramFixtureUser,
} from './configuration.js';
import { conditionsAfter, conditionsDue, responseFaultAt } from './faults.js';
import {
  openTelegramFixtureStore,
  type TelegramFixtureConditions,
  type TelegramFixtureKeyboard,
  type TelegramFixtureMessageKey,
  type TelegramFixturePendingUpdate,
  type TelegramFixtureStoredMessage,
  type TelegramFixtureStore,
  type TelegramFixtureTransaction,
  type TelegramFixtureUnavailable,
} from './store.js';

export interface TelegramFixture {
  readonly transport: ProviderHttpTransport;
  readonly close: () => Effect.Effect<void>;
}

const pathSafeBotToken = /^[0-9]+:[A-Za-z0-9_-]+$/u;
const printableRequestPath = /^\/[!-~]*$/u;
const queryOrFragmentMarker = /[?#]/u;
const httpHeaderName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const httpHeaderValue = /^[\t\x20-\x7e\x80-\xff]*$/u;
const methodPath = /^\/([A-Za-z]+)$/u;
const longPollIntervalMilliseconds = 50;
const startCommandLength = '/start'.length;
const maximumTextLength = 4_096;
const maximumCallbackDataBytes = 64;
const webhookConflictDescription =
  "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first";
const pollerConflictDescription =
  'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running';
const notModifiedDescription =
  'message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message';

const servedMethods: ReadonlySet<string> = new Set(TELEGRAM_FIXTURE_METHODS);

const isServedMethod = (name: string): name is TelegramFixtureMethod => servedMethods.has(name);

const jsonResponse = (status: number, body: unknown): ProviderHttpResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const okResponse = (result: unknown): ProviderHttpResponse =>
  jsonResponse(200, { ok: true, result });

const errorResponse = (errorCode: number, description: string): ProviderHttpResponse =>
  jsonResponse(errorCode, { ok: false, error_code: errorCode, description });

const floodControlResponse = (retryAfterSeconds: number): ProviderHttpResponse =>
  jsonResponse(429, {
    ok: false,
    error_code: 429,
    description: `Too Many Requests: retry after ${retryAfterSeconds}`,
    parameters: { retry_after: retryAfterSeconds },
  });

const badRequest = (detail: string): ProviderHttpResponse =>
  errorResponse(400, `Bad Request: ${detail}`);

const routedMethod = (requestPath: string): TelegramFixtureMethod | null => {
  const name = methodPath.exec(requestPath)?.[1];
  return name !== undefined && isServedMethod(name) ? name : null;
};

const isValidRequestShape = (request: ProviderHttpRequest): boolean =>
  printableRequestPath.test(request.path) &&
  !queryOrFragmentMarker.test(request.path) &&
  Number.isSafeInteger(request.timeoutMilliseconds) &&
  request.timeoutMilliseconds > 0 &&
  Object.entries(request.headers).every(
    ([name, value]) => httpHeaderName.test(name) && httpHeaderValue.test(value),
  );

const bodyText = (body: ProviderHttpRequest['body']): string => {
  if (body === null) return '';
  return typeof body === 'string' ? body : new TextDecoder().decode(body);
};

const carriesToken = (request: ProviderHttpRequest, token: string): boolean =>
  [
    request.path,
    bodyText(request.body),
    ...request.query.flat(),
    ...Object.entries(request.headers).flat(),
  ].some((part) => part.includes(token));

const hasAuthorizationHeader = (request: ProviderHttpRequest): boolean =>
  Object.keys(request.headers).some((name) => name.toLowerCase() === 'authorization');

const tokenSha256 = (token: string): string => createHash('sha256').update(token).digest('hex');

const unixSeconds = (isoTime: string): number => Math.floor(Date.parse(isoTime) / 1000);

const jsonObject = z.record(z.string(), z.unknown());

type Parsed<Value> =
  | { readonly kind: 'parsed'; readonly value: Value }
  | { readonly kind: 'invalid'; readonly response: ProviderHttpResponse };

const parsedValue = <Value>(value: Value): Parsed<Value> => ({ kind: 'parsed', value });

const invalidRequest = <Value>(response: ProviderHttpResponse): Parsed<Value> => ({
  kind: 'invalid',
  response,
});

const requestParameters = (
  request: ProviderHttpRequest,
): Parsed<Readonly<Record<string, unknown>>> => {
  if (request.query.length > 0) {
    return invalidRequest(badRequest('parameters must be sent in a JSON body'));
  }
  if (request.body === null) return parsedValue({});
  let decoded: unknown;
  try {
    decoded = JSON.parse(bodyText(request.body));
  } catch {
    decoded = undefined;
  }
  const parsed = jsonObject.safeParse(decoded);
  return parsed.success
    ? parsedValue(parsed.data)
    : invalidRequest(badRequest("can't parse JSON object"));
};

const getUpdatesParameters = z.object({
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).default(100),
  timeout: z.number().int().nonnegative().default(0),
  allowed_updates: z.array(z.string()).optional(),
});

const chatIdParameter = z.union([
  z.number().int(),
  z
    .string()
    .regex(/^-?[0-9]+$/)
    .transform(Number),
]);

const sendMessageParameters = z.object({
  chat_id: chatIdParameter,
  text: z.string(),
  reply_markup: z.unknown().optional(),
  link_preview_options: z.object({ is_disabled: z.boolean().optional() }).optional(),
  protect_content: z.boolean().optional(),
});

const answerCallbackQueryParameters = z.object({
  callback_query_id: z.string().min(1),
  text: z.string().max(200).optional(),
  show_alert: z.boolean().optional(),
});

const editMessageTextParameters = z.object({
  chat_id: chatIdParameter,
  message_id: z.number().int().positive(),
  text: z.string(),
  reply_markup: z.unknown().optional(),
});

const inlineKeyboardMarkup = z.object({
  inline_keyboard: z.array(
    z.array(z.object({ text: z.string().min(1), callback_data: z.string() })),
  ),
});

const callbackDataFits = (data: string): boolean => {
  const bytes = Buffer.byteLength(data, 'utf8');
  return bytes >= 1 && bytes <= maximumCallbackDataBytes;
};

const requestKeyboard = (
  replyMarkup: unknown,
  omitted: TelegramFixtureKeyboard,
): Parsed<TelegramFixtureKeyboard> => {
  if (replyMarkup === undefined) return parsedValue(omitted);
  const parsed = inlineKeyboardMarkup.safeParse(replyMarkup);
  if (!parsed.success) {
    return invalidRequest(
      badRequest('the fixture accepts only an inline keyboard of callback buttons'),
    );
  }
  const keyboard = parsed.data.inline_keyboard
    .filter((row) => row.length > 0)
    .map((row) => row.map(({ text, callback_data }) => ({ text, callbackData: callback_data })));
  return keyboard.every((row) => row.every(({ callbackData }) => callbackDataFits(callbackData)))
    ? parsedValue(keyboard)
    : invalidRequest(badRequest('BUTTON_DATA_INVALID'));
};

const textProblem = (text: string): ProviderHttpResponse | null =>
  text.length === 0
    ? badRequest('message text is empty')
    : text.length > maximumTextLength
      ? badRequest('message is too long')
      : null;

const sameKeyboard = (left: TelegramFixtureKeyboard, right: TelegramFixtureKeyboard): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const userNames = (user: TelegramFixtureUser) => ({
  first_name: user.firstName,
  ...(user.lastName === undefined ? {} : { last_name: user.lastName }),
  ...(user.username === undefined ? {} : { username: user.username }),
});

const userObject = (user: TelegramFixtureUser) => ({
  id: user.id,
  is_bot: false,
  ...userNames(user),
});

const privateChatObject = (user: TelegramFixtureUser) => ({
  id: user.id,
  type: 'private',
  ...userNames(user),
});

interface BotObjects {
  readonly userById: (id: number) => TelegramFixtureUser;
  readonly botUser: Readonly<Record<string, unknown>>;
  readonly botId: number;
}

const botObjects = (configuration: TelegramFixtureConfiguration): BotObjects => {
  const usersById: ReadonlyMap<number, TelegramFixtureUser> = new Map(
    configuration.users.map((user) => [user.id, user]),
  );
  return {
    botId: configuration.bot.id,
    botUser: {
      id: configuration.bot.id,
      is_bot: true,
      first_name: configuration.bot.firstName,
      username: configuration.bot.username,
    },
    userById: (id) => {
      const user = usersById.get(id);
      if (user === undefined) {
        throw new Error(`fixture state names user ${id}, which the configuration does not list`);
      }
      return user;
    },
  };
};

const messageObject = (
  objects: BotObjects,
  { chatId, messageId }: TelegramFixtureMessageKey,
  message: TelegramFixtureStoredMessage,
) => ({
  message_id: messageId,
  from: objects.botUser,
  chat: privateChatObject(objects.userById(chatId)),
  date: unixSeconds(message.sentAt),
  ...(message.editedAt === null ? {} : { edit_date: unixSeconds(message.editedAt) }),
  text: message.text,
  ...(message.protectContent ? { has_protected_content: true } : {}),
  ...(message.linkPreviewDisabled === null
    ? {}
    : { link_preview_options: { is_disabled: message.linkPreviewDisabled } }),
  ...(message.keyboard.length === 0
    ? {}
    : {
        reply_markup: {
          inline_keyboard: message.keyboard.map((row) =>
            row.map(({ text, callbackData }) => ({ text, callback_data: callbackData })),
          ),
        },
      }),
});

const chatInstance = (botId: number, chatId: number): string =>
  createHash('sha256').update(`${botId}:${chatId}`).digest().readBigInt64BE(0).toString();

const updateObject = (
  { objects, transaction }: Pick<MethodContext, 'objects' | 'transaction'>,
  update: TelegramFixturePendingUpdate,
) => {
  const key: TelegramFixtureMessageKey = { chatId: update.chatId, messageId: update.messageId };
  switch (update.kind) {
    case 'message':
      return {
        update_id: update.updateId,
        message: {
          message_id: update.messageId,
          from: userObject(objects.userById(update.userId)),
          chat: privateChatObject(objects.userById(update.chatId)),
          date: unixSeconds(update.createdAt),
          text: update.text,
          entities: [{ type: 'bot_command', offset: 0, length: startCommandLength }],
        },
      };
    case 'callback_query': {
      const message = transaction.storedMessage(key);
      if (message === null || update.callbackQueryId === null || update.data === null) {
        throw new Error(`fixture callback update ${update.updateId} lost its message or query`);
      }
      return {
        update_id: update.updateId,
        callback_query: {
          id: update.callbackQueryId,
          from: userObject(objects.userById(update.userId)),
          message: messageObject(objects, key, message),
          chat_instance: chatInstance(objects.botId, update.chatId),
          data: update.data,
        },
      };
    }
  }
};

type Reply =
  | { readonly kind: 'respond'; readonly response: ProviderHttpResponse }
  | {
      readonly kind: 'poll';
      readonly limit: number;
      readonly timeoutMilliseconds: number;
    };

const respond = (response: ProviderHttpResponse): Reply => ({ kind: 'respond', response });

interface MethodContext {
  readonly configuration: TelegramFixtureConfiguration;
  readonly receivedAt: string;
  readonly objects: BotObjects;
  readonly transaction: TelegramFixtureTransaction;
  readonly parameters: Readonly<Record<string, unknown>>;
}

const pollConflict = ({
  webhookUrl,
  competingPoller,
}: TelegramFixtureConditions): ProviderHttpResponse | null =>
  webhookUrl !== null
    ? errorResponse(409, webhookConflictDescription)
    : competingPoller
      ? errorResponse(409, pollerConflictDescription)
      : null;

const getUpdatesReply = (context: MethodContext): Reply => {
  const { transaction, parameters } = context;
  const conflict = pollConflict(transaction.conditions());
  if (conflict !== null) return respond(conflict);
  const parsed = getUpdatesParameters.safeParse(parameters);
  if (!parsed.success) return respond(badRequest('invalid getUpdates parameters'));
  const { offset, limit, timeout } = parsed.data;
  if (offset !== undefined) transaction.confirmUpdatesBefore(offset);
  const pending = transaction.pendingUpdates(limit);
  return pending.length > 0 || timeout === 0
    ? respond(okResponse(pending.map((update) => updateObject(context, update))))
    : { kind: 'poll', limit, timeoutMilliseconds: timeout * 1000 };
};

const storedMessageResponse = (
  { objects, transaction }: MethodContext,
  key: TelegramFixtureMessageKey,
): ProviderHttpResponse => {
  const stored = transaction.storedMessage(key);
  if (stored === null) throw new Error('fixture message disappeared inside its own transaction');
  return okResponse(messageObject(objects, key, stored));
};

const sendMessageReply = (context: MethodContext): ProviderHttpResponse => {
  const { configuration, transaction, parameters, receivedAt } = context;
  const parsed = sendMessageParameters.safeParse(parameters);
  if (!parsed.success) return badRequest('invalid sendMessage parameters');
  const {
    chat_id: chatId,
    text,
    reply_markup,
    link_preview_options,
    protect_content,
  } = parsed.data;
  if (!transaction.chatExists(chatId)) {
    return configuration.users.some(({ id }) => id === chatId)
      ? errorResponse(403, "Forbidden: bot can't initiate conversation with a user")
      : badRequest('chat not found');
  }
  const problem = textProblem(text);
  if (problem !== null) return problem;
  const keyboard = requestKeyboard(reply_markup, []);
  if (keyboard.kind === 'invalid') return keyboard.response;
  const messageId = transaction.nextMessageId({ chatId, userId: chatId });
  transaction.insertMessage({
    chatId,
    messageId,
    text,
    protectContent: protect_content ?? false,
    linkPreviewDisabled: link_preview_options?.is_disabled ?? null,
    keyboard: keyboard.value,
    sentAt: receivedAt,
  });
  return storedMessageResponse(context, { chatId, messageId });
};

const editMessageTextReply = (context: MethodContext): ProviderHttpResponse => {
  const { transaction, parameters, receivedAt } = context;
  const parsed = editMessageTextParameters.safeParse(parameters);
  if (!parsed.success) return badRequest('invalid editMessageText parameters');
  const { chat_id: chatId, message_id: messageId, text, reply_markup } = parsed.data;
  const stored = transaction.storedMessage({ chatId, messageId });
  if (stored === null) return badRequest('message to edit not found');
  const problem = textProblem(text);
  if (problem !== null) return problem;
  const keyboard = requestKeyboard(reply_markup, stored.keyboard);
  if (keyboard.kind === 'invalid') return keyboard.response;
  if (stored.text === text && sameKeyboard(stored.keyboard, keyboard.value)) {
    return badRequest(notModifiedDescription);
  }
  transaction.editMessage({
    chatId,
    messageId,
    text,
    keyboard: keyboard.value,
    editedAt: receivedAt,
  });
  return storedMessageResponse(context, { chatId, messageId });
};

const answerCallbackQueryReply = ({
  transaction,
  parameters,
  receivedAt,
}: MethodContext): ProviderHttpResponse => {
  const parsed = answerCallbackQueryParameters.safeParse(parameters);
  if (!parsed.success) return badRequest('invalid answerCallbackQuery parameters');
  return transaction.answerCallbackQuery({
    callbackQueryId: parsed.data.callback_query_id,
    text: parsed.data.text ?? null,
    answeredAt: receivedAt,
  })
    ? okResponse(true)
    : badRequest('query is too old and response timeout expired or query ID is invalid');
};

const methodReply = (method: TelegramFixtureMethod, context: MethodContext): Reply => {
  const { transaction } = context;
  switch (method) {
    case 'getMe':
      return respond(
        okResponse({
          ...context.objects.botUser,
          can_join_groups: false,
          can_read_all_group_messages: false,
          supports_inline_queries: false,
        }),
      );
    case 'getWebhookInfo':
      return respond(
        okResponse({
          url: transaction.conditions().webhookUrl ?? '',
          has_custom_certificate: false,
          pending_update_count: transaction.pendingUpdateCount(),
        }),
      );
    case 'getUpdates':
      return getUpdatesReply(context);
    case 'sendMessage':
      return respond(sendMessageReply(context));
    case 'editMessageText':
      return respond(editMessageTextReply(context));
    case 'answerCallbackQuery':
      return respond(answerCallbackQueryReply(context));
  }
};

const handleRequest = ({
  store,
  configuration,
  objects,
  clock,
  request,
  authorized,
}: {
  readonly store: TelegramFixtureStore;
  readonly configuration: TelegramFixtureConfiguration;
  readonly objects: BotObjects;
  readonly clock: () => Date;
  readonly request: ProviderHttpRequest;
  readonly authorized: boolean;
}): { readonly sequence: number; readonly reply: Reply; readonly dropped: boolean } => {
  const receivedAt = clock().toISOString();
  const method = routedMethod(request.path);
  const parameters = requestParameters(request);
  return store.transaction((transaction) => {
    const routed =
      method === null ? null : { method, occurrence: transaction.nextOccurrence(method) };
    const selection =
      !authorized || routed === null
        ? { conditions: [], responseFault: null }
        : {
            conditions: conditionsDue({
              configuration,
              ...routed,
              fired: transaction.firedFaults(),
            }),
            responseFault: responseFaultAt({ configuration, ...routed }),
          };
    if (selection.conditions.length > 0) {
      transaction.setConditions(
        selection.conditions.reduce(
          (conditions, { fault }) => conditionsAfter(conditions, fault),
          transaction.conditions(),
        ),
      );
    }
    const responseFault = selection.responseFault?.fault ?? null;
    const reply = !authorized
      ? respond(errorResponse(401, 'Unauthorized'))
      : method === null
        ? respond(errorResponse(404, 'Not Found'))
        : responseFault?.kind === 'status_429'
          ? respond(floodControlResponse(responseFault.retryAfterSeconds))
          : parameters.kind === 'invalid'
            ? respond(parameters.response)
            : methodReply(method, {
                configuration,
                receivedAt,
                objects,
                transaction,
                parameters: parameters.value,
              });
    const dropped = responseFault?.kind === 'drop_response';
    const sequence = transaction.logRequest({
      method,
      httpMethod: request.method,
      path: request.path,
      authorized,
      status: reply.kind === 'respond' && !dropped ? reply.response.status : null,
      fault: responseFault?.kind ?? null,
      receivedAt,
    });
    for (const { faultIndex } of [
      ...selection.conditions,
      ...(selection.responseFault === null ? [] : [selection.responseFault]),
    ]) {
      transaction.recordFaultUse({ faultIndex, requestSequence: sequence });
    }
    return { sequence, reply, dropped };
  });
};

const longPoll = ({
  store,
  objects,
  sequence,
  limit,
  deadline,
  dropped,
}: {
  readonly store: TelegramFixtureStore;
  readonly objects: BotObjects;
  readonly sequence: number;
  readonly limit: number;
  readonly deadline: number;
  readonly dropped: boolean;
}): Effect.Effect<ProviderHttpResponse> =>
  Effect.suspend(() => {
    const response = store.transaction((transaction) => {
      const pending = transaction.pendingUpdates(limit);
      const conflict = pollConflict(transaction.conditions());
      if (conflict === null && pending.length === 0 && performance.now() < deadline) return null;
      const answered =
        conflict ??
        okResponse(pending.map((update) => updateObject({ objects, transaction }, update)));
      if (!dropped) transaction.completeRequest({ sequence, status: answered.status });
      return answered;
    });
    return response === null
      ? Effect.sleep(Duration.millis(longPollIntervalMilliseconds)).pipe(
          Effect.andThen(longPoll({ store, objects, sequence, limit, deadline, dropped })),
        )
      : Effect.succeed(response);
  });

const admittedToken = (
  request: ProviderHttpRequest,
  bearerReader: ProtectedBearerReadPort,
): Effect.Effect<string, ProviderTransportNotSent> => {
  const host = providerRequestHost(request.destination);
  const notSent = (reason: ProviderTransportNotSent['reason']) =>
    Effect.fail(new ProviderTransportNotSent({ reason, host }));
  if (request.destination.kind !== 'telegram') return notSent('host_not_allowed');
  if (!isValidRequestShape(request)) return notSent('request_invalid');
  switch (request.credential.kind) {
    case 'none':
      return notSent('request_invalid');
    case 'caller_signed':
      return notSent('credential_host_not_allowed');
    case 'opaque_bearer':
      break;
  }
  if (hasAuthorizationHeader(request)) return notSent('request_invalid');
  return bearerReader
    .readBearer({ purpose: 'messaging-credential', handle: request.credential.handle })
    .pipe(
      Effect.mapError(
        () => new ProviderTransportNotSent({ reason: 'credential_unavailable', host }),
      ),
      Effect.flatMap(({ value, destination }) =>
        destination.kind !== 'telegram'
          ? notSent('credential_host_not_allowed')
          : pathSafeBotToken.test(value) && !carriesToken(request, value)
            ? Effect.succeed(value)
            : notSent('request_invalid'),
      ),
    );
};

export const openTelegramFixture = ({
  stateDirectory,
  configuration,
  clock,
  bearerReader,
}: {
  readonly stateDirectory: string;
  readonly configuration: TelegramFixtureConfiguration;
  readonly clock: () => Date;
  readonly bearerReader: ProtectedBearerReadPort;
}): Effect.Effect<TelegramFixture, TelegramFixtureUnavailable> =>
  Effect.map(openTelegramFixtureStore(stateDirectory), (store) => {
    const acceptedDigests: ReadonlySet<string> = new Set(configuration.bot.tokenSha256);
    const objects = botObjects(configuration);
    const deliver = (
      request: ProviderHttpRequest,
      token: string,
    ): Effect.Effect<ProviderHttpResponse, ProviderTransportUncertain> =>
      Effect.flatMap(
        Effect.sync(() => ({
          started: performance.now(),
          ...handleRequest({
            store,
            configuration,
            objects,
            clock,
            request,
            authorized: acceptedDigests.has(tokenSha256(token)),
          }),
        })),
        ({ started, sequence, reply, dropped }) => {
          const host = providerRequestHost(request.destination);
          const answered = (
            response: ProviderHttpResponse,
          ): Effect.Effect<ProviderHttpResponse, ProviderTransportUncertain> =>
            dropped
              ? Effect.fail(new ProviderTransportUncertain({ reason: 'reset', host }))
              : Effect.succeed(response);
          switch (reply.kind) {
            case 'respond':
              return answered(reply.response);
            case 'poll':
              return longPoll({
                store,
                objects,
                sequence,
                limit: reply.limit,
                deadline: started + reply.timeoutMilliseconds,
                dropped,
              }).pipe(
                Effect.flatMap(answered),
                Effect.timeoutOrElse({
                  duration: Duration.millis(request.timeoutMilliseconds),
                  orElse: () =>
                    Effect.fail(new ProviderTransportUncertain({ reason: 'timeout', host })),
                }),
              );
          }
        },
      );
    return {
      transport: {
        send: (request) =>
          Effect.flatMap(admittedToken(request, bearerReader), (token) => deliver(request, token)),
      },
      close: () => Effect.sync(() => store.close()),
    };
  });
