import { Data, Effect } from 'effect';
import type { TelegramFixtureConfiguration, TelegramFixtureUser } from './configuration.js';
import {
  openTelegramFixtureStore,
  type TelegramFixtureMessageKey,
  type TelegramFixtureUnavailable,
} from './store.js';

export type { TelegramFixtureMessageKey } from './store.js';

export class TelegramFixtureInputRefused extends Data.TaggedError('TelegramFixtureInputRefused')<{
  readonly reason: 'user_unknown' | 'message_not_found' | 'button_not_found';
}> {}

export interface TelegramFixtureControl {
  readonly sendStart: (input: {
    readonly user: string;
    readonly payload?: string;
  }) => Effect.Effect<
    TelegramFixtureMessageKey & { readonly updateId: number },
    TelegramFixtureInputRefused
  >;
  readonly tapButton: (input: {
    readonly user: string;
    readonly message: TelegramFixtureMessageKey;
    readonly button: string;
    readonly deliveredOn?: TelegramFixtureMessageKey;
  }) => Effect.Effect<
    { readonly updateId: number; readonly callbackQueryId: string },
    TelegramFixtureInputRefused
  >;
  readonly setWebhook: (input: { readonly url: string }) => Effect.Effect<void>;
  readonly deleteWebhook: () => Effect.Effect<void>;
  readonly close: () => Effect.Effect<void>;
}

const startCommand = '/start';

const refused = (reason: TelegramFixtureInputRefused['reason']) =>
  Effect.fail(new TelegramFixtureInputRefused({ reason }));

export const openTelegramFixtureControl = ({
  stateDirectory,
  configuration,
  clock,
}: {
  readonly stateDirectory: string;
  readonly configuration: TelegramFixtureConfiguration;
  readonly clock: () => Date;
}): Effect.Effect<TelegramFixtureControl, TelegramFixtureUnavailable> =>
  Effect.map(openTelegramFixtureStore(stateDirectory), (store) => {
    const usersByName: ReadonlyMap<string, TelegramFixtureUser> = new Map(
      configuration.users.map((user) => [user.name, user]),
    );
    const namedUser = (
      name: string,
    ): Effect.Effect<TelegramFixtureUser, TelegramFixtureInputRefused> => {
      const user = usersByName.get(name);
      return user === undefined ? refused('user_unknown') : Effect.succeed(user);
    };
    return {
      sendStart: ({ user, payload }) =>
        Effect.flatMap(namedUser(user), ({ id }) =>
          Effect.sync(() =>
            store.transaction((transaction) => {
              const messageId = transaction.nextMessageId({ chatId: id, userId: id });
              const updateId = transaction.insertMessageUpdate({
                userId: id,
                chatId: id,
                messageId,
                text: payload === undefined ? startCommand : `${startCommand} ${payload}`,
                createdAt: clock().toISOString(),
              });
              return { updateId, chatId: id, messageId };
            }),
          ),
        ),
      tapButton: ({ user, message, button, deliveredOn = message }) =>
        Effect.flatMap(namedUser(user), ({ id }) =>
          Effect.suspend(() =>
            store.transaction((transaction) => {
              if (
                transaction.storedMessage(message) === null ||
                transaction.storedMessage(deliveredOn) === null
              ) {
                return refused('message_not_found');
              }
              const data = transaction.buttonData({ ...message, text: button });
              if (data === null) return refused('button_not_found');
              return Effect.succeed(
                transaction.insertCallbackUpdate({
                  userId: id,
                  chatId: deliveredOn.chatId,
                  messageId: deliveredOn.messageId,
                  data,
                  createdAt: clock().toISOString(),
                }),
              );
            }),
          ),
        ),
      setWebhook: ({ url }) =>
        Effect.sync(() =>
          store.transaction((transaction) => {
            transaction.setConditions({ ...transaction.conditions(), webhookUrl: url });
          }),
        ),
      deleteWebhook: () =>
        Effect.sync(() =>
          store.transaction((transaction) => {
            transaction.setConditions({ ...transaction.conditions(), webhookUrl: null });
          }),
        ),
      close: () => Effect.sync(() => store.close()),
    };
  });
