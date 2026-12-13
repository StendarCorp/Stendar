import { Effect } from 'effect';
import { TelegramUserIdSchema } from '@stendar/control/authority/messaging';
import {
  type ProtectedBearerReadPort,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
  ProviderTransportNotSent,
  ProviderTransportUncertain,
} from '@stendar/control/resources';

export interface TelegramUserFixture {
  readonly id: number;
  readonly firstName: string;
  readonly lastName?: string;
}

export interface TelegramWorld {
  readonly sentAtMilliseconds: number;
  readonly acceptedTokens: Set<string>;
  webhookUrl: string;
  readonly updates: Record<string, unknown>[];
  nextUpdateId: number;
  nextMessageId: number;
  readonly requests: { readonly method: string; readonly body: unknown }[];
  readonly failingMethods: Set<string>;
  readonly unreachableTokens: Set<string>;
  pollConflict: boolean;
  onPoll?: () => void;
  onRequest?: (method: string, token: string) => Effect.Effect<void>;
}

export const botUserId = TelegramUserIdSchema.parse(7_000_001);
export const botUsername = 'stendar_test_bot';
export const botToken = `7000001:AAH${'q'.repeat(32)}`;
export const otherToken = `7000001:AAH${'z'.repeat(32)}`;
const foreignBotUserId = 7_000_002;
export const foreignBotToken = `7000002:AAH${'f'.repeat(32)}`;
export const enrolledUser: TelegramUserFixture = {
  id: 4_200_001,
  firstName: 'Ada',
  lastName: 'Lovelace',
};

export const telegramWorld = (sentAtMilliseconds: number): TelegramWorld => ({
  sentAtMilliseconds,
  acceptedTokens: new Set([botToken, otherToken, foreignBotToken]),
  webhookUrl: '',
  updates: [],
  nextUpdateId: 9_001,
  nextMessageId: 1,
  requests: [],
  failingMethods: new Set(),
  unreachableTokens: new Set(),
  pollConflict: false,
});

const jsonResponse = (status: number, body: unknown): ProviderHttpResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const telegramTransport = (
  world: TelegramWorld,
  custody: ProtectedBearerReadPort,
  emptyPollDelayMilliseconds = 0,
): ProviderHttpTransport => ({
  send: (request: ProviderHttpRequest) =>
    Effect.gen(function* () {
      const method = request.path.replace(/^\//u, '');
      const body: unknown = typeof request.body === 'string' ? JSON.parse(request.body) : null;
      world.requests.push({ method, body });
      if (request.destination.kind !== 'telegram' || request.credential.kind !== 'opaque_bearer') {
        return yield* Effect.fail(
          new ProviderTransportNotSent({ reason: 'request_invalid', host: 'api.telegram.org' }),
        );
      }
      if (world.failingMethods.has(method)) {
        return yield* Effect.fail(
          new ProviderTransportUncertain({ reason: 'timeout', host: 'api.telegram.org' }),
        );
      }
      const entry = yield* custody
        .readBearer({ purpose: 'messaging-credential', handle: request.credential.handle })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderTransportNotSent({
                reason: 'credential_unavailable',
                host: 'api.telegram.org',
              }),
          ),
        );
      yield* world.onRequest?.(method, entry.value) ?? Effect.void;
      if (world.unreachableTokens.has(entry.value)) {
        return yield* Effect.fail(
          new ProviderTransportUncertain({ reason: 'timeout', host: 'api.telegram.org' }),
        );
      }
      if (entry.destination.kind !== 'telegram' || !world.acceptedTokens.has(entry.value)) {
        return jsonResponse(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      }
      switch (method) {
        case 'getMe':
          return jsonResponse(200, {
            ok: true,
            result: {
              id: entry.value === foreignBotToken ? foreignBotUserId : botUserId,
              is_bot: true,
              first_name: 'Stendar test',
              username: entry.value === foreignBotToken ? 'another_test_bot' : botUsername,
            },
          });
        case 'getWebhookInfo':
          return jsonResponse(200, {
            ok: true,
            result: {
              url: world.webhookUrl,
              has_custom_certificate: false,
              pending_update_count: 0,
            },
          });
        case 'editMessageText':
          return jsonResponse(200, { ok: true, result: true });
        case 'getUpdates': {
          if (world.pollConflict) {
            return jsonResponse(409, {
              ok: false,
              error_code: 409,
              description: 'Conflict: terminated by other getUpdates request',
            });
          }
          const offset =
            typeof body === 'object' && body !== null && 'offset' in body ? Number(body.offset) : 0;
          const pending = world.updates.filter((update) => Number(update.update_id) >= offset);
          if (pending.length === 0 && emptyPollDelayMilliseconds > 0) {
            yield* Effect.sleep(emptyPollDelayMilliseconds);
          }
          world.onPoll?.();
          return jsonResponse(200, { ok: true, result: pending });
        }
        default:
          return jsonResponse(404, { ok: false, error_code: 404, description: 'Not Found' });
      }
    }),
});

export const sendStart = (
  world: TelegramWorld,
  user: TelegramUserFixture,
  text: string,
  chat: { readonly id: number; readonly type: string } = { id: user.id, type: 'private' },
): void => {
  world.updates.push({
    update_id: world.nextUpdateId++,
    message: {
      message_id: world.nextMessageId++,
      from: {
        id: user.id,
        is_bot: false,
        first_name: user.firstName,
        ...(user.lastName === undefined ? {} : { last_name: user.lastName }),
      },
      chat: { ...chat, first_name: user.firstName },
      date: Math.floor(world.sentAtMilliseconds / 1000),
      text,
    },
  });
};
