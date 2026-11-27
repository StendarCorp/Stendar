import { z } from 'zod';

export const TELEGRAM_FIXTURE_CONFIGURATION_VARIABLE = 'STENDAR_VERIFICATION_TELEGRAM_CONFIG';
export const TELEGRAM_FIXTURE_STATE_FILE = 'verification-telegram.sqlite';
export const TELEGRAM_FIXTURE_METHODS = [
  'getMe',
  'getWebhookInfo',
  'getUpdates',
  'sendMessage',
  'editMessageText',
  'answerCallbackQuery',
] as const;
export const TELEGRAM_FIXTURE_RESPONSE_FAULT_KINDS = ['status_429', 'drop_response'] as const;
export const TELEGRAM_FIXTURE_CONDITION_KINDS = [
  'webhook_set',
  'webhook_delete',
  'competing_poller_start',
  'competing_poller_stop',
] as const;
export const TELEGRAM_FIXTURE_FAULT_KINDS = [
  ...TELEGRAM_FIXTURE_RESPONSE_FAULT_KINDS,
  ...TELEGRAM_FIXTURE_CONDITION_KINDS,
] as const;

export type TelegramFixtureMethod = (typeof TELEGRAM_FIXTURE_METHODS)[number];
export type TelegramFixtureFaultKind = (typeof TELEGRAM_FIXTURE_FAULT_KINDS)[number];

const maximumTokenDigests = 4;
const maximumUsers = 8;
const maximumFaults = 32;
const maximumRetryAfterSeconds = 3_600;
const maximumTelegramId = 2 ** 52;

const hasUniqueValues = (values: readonly (string | number)[]): boolean =>
  new Set(values).size === values.length;

const telegramId = z.number().int().positive().max(maximumTelegramId);
const displayName = z.string().min(1).max(64);
const username = z.string().regex(/^[A-Za-z0-9_]{5,32}$/);

const bot = z
  .object({
    id: telegramId,
    firstName: displayName,
    username,
    tokenSha256: z
      .array(z.string().regex(/^[0-9a-f]{64}$/))
      .min(1)
      .max(maximumTokenDigests)
      .refine(hasUniqueValues, { message: 'token digests must be unique' }),
  })
  .strict();

const user = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    id: telegramId,
    firstName: displayName,
    lastName: displayName.optional(),
    username: username.optional(),
  })
  .strict();

const selection = {
  method: z.enum(TELEGRAM_FIXTURE_METHODS),
  occurrence: z.number().int().positive(),
};

const fault = z.discriminatedUnion('kind', [
  z
    .object({
      ...selection,
      kind: z.literal('status_429'),
      retryAfterSeconds: z.number().int().positive().max(maximumRetryAfterSeconds),
    })
    .strict(),
  z.object({ ...selection, kind: z.literal('drop_response') }).strict(),
  z
    .object({
      ...selection,
      kind: z.literal('webhook_set'),
      url: z
        .string()
        .max(2_048)
        .regex(/^https:\/\/[!-~]+$/),
    })
    .strict(),
  z
    .object({
      ...selection,
      kind: z.enum(['webhook_delete', 'competing_poller_start', 'competing_poller_stop']),
    })
    .strict(),
]);

const configurationSchema = z
  .object({
    bot,
    users: z
      .array(user)
      .min(1)
      .max(maximumUsers)
      .refine((users) => hasUniqueValues(users.map(({ name }) => name)), {
        message: 'user names must be unique',
      })
      .refine((users) => hasUniqueValues(users.map(({ id }) => id)), {
        message: 'user IDs must be unique',
      }),
    faults: z
      .array(fault)
      .max(maximumFaults)
      .refine(
        (faults) =>
          hasUniqueValues(faults.map(({ method, occurrence }) => `${method}:${occurrence}`)),
        { message: 'each method and occurrence selects at most one entry' },
      )
      .default([]),
  })
  .strict()
  .refine(({ bot: { id }, users }) => users.every((entry) => entry.id !== id), {
    message: 'a user cannot have the bot ID',
    path: ['users'],
  });

export type TelegramFixtureConfiguration = z.output<typeof configurationSchema>;
export type TelegramFixtureConfigurationInput = z.input<typeof configurationSchema>;
export type TelegramFixtureUser = TelegramFixtureConfiguration['users'][number];
export type TelegramFixtureFault = TelegramFixtureConfiguration['faults'][number];

export const TelegramFixtureConfigurationSchema: z.ZodType<
  TelegramFixtureConfiguration,
  TelegramFixtureConfigurationInput
> = configurationSchema;
