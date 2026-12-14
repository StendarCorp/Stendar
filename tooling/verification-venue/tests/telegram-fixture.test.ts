import { createHash, randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
import path from 'node:path';
import {
  ProtectedSecretMissing,
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  type ProtectedBearerEntry,
  type ProtectedBearerReadPort,
  type ProviderHttpRequest,
} from '@stendar/control/resources';
import {
  TelegramFixtureConfigurationSchema,
  TelegramFixtureInputRefused,
  TelegramFixtureUnavailable,
  openTelegramFixture,
  openTelegramFixtureControl,
  readTelegramFixtureRecord,
  type TelegramFixture,
  type TelegramFixtureConfiguration,
  type TelegramFixtureConfigurationInput,
  type TelegramFixtureControl,
} from '@stendar/verification-venue/telegram';
import Database from 'better-sqlite3-multiple-ciphers';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { matching } from '../../../tests/matchers.js';

const waitForStorage = { timeout: 10_000 };

const botToken = (): string =>
  `${randomInt(100_000_000, 999_999_999)}:AA${randomBytes(33).toString('base64url').slice(0, 33)}`;

const tokenDigest = (token: string): string => createHash('sha256').update(token).digest('hex');

const enrolledUser = { name: 'enrolled', id: 5_550_001, firstName: 'Ada', lastName: 'Byron' };
const strangerUser = {
  name: 'stranger',
  id: 5_550_002,
  firstName: 'Mallory',
  username: 'mallory_x',
};
const botIdentity = { id: 7_770_001, firstName: 'Stendar Approvals', username: 'stendar_test_bot' };

const configurationInput = (
  tokens: readonly string[],
  overrides: Partial<TelegramFixtureConfigurationInput> = {},
): TelegramFixtureConfigurationInput => ({
  bot: { ...botIdentity, tokenSha256: tokens.map(tokenDigest) },
  users: [enrolledUser, strangerUser],
  ...overrides,
});

const stateDirectories: string[] = [];

afterEach(() => {
  for (const directory of stateDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const newStateDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-telegram-fixture-'));
  stateDirectories.push(directory);
  return directory;
};

describe('Telegram fixture source boundary', () => {
  const fixtureSourceDirectory = path.resolve(import.meta.dirname, '../src/telegram');
  const allowedExternalSpecifiers: ReadonlySet<string> = new Set([
    'node:crypto',
    'node:path',
    'better-sqlite3-multiple-ciphers',
    'effect',
    'zod',
    '@stendar/control/resources',
  ]);
  const importedSpecifier = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;

  it('imports only node:crypto, node:path, better-sqlite3-multiple-ciphers, effect, zod, the control resources contract, and other fixture sources, so no @stendar/messaging, harness messaging, or local-runtime code reaches it', () => {
    const sources = readdirSync(fixtureSourceDirectory).filter((file) => file.endsWith('.ts'));
    const disallowed = sources.flatMap((file) =>
      [...readFileSync(path.join(fixtureSourceDirectory, file), 'utf8').matchAll(importedSpecifier)]
        .map(([, specifier = '']) => specifier)
        .filter((specifier) =>
          specifier.startsWith('./')
            ? !existsSync(path.join(fixtureSourceDirectory, specifier.replace(/\.js$/, '.ts')))
            : !allowedExternalSpecifiers.has(specifier),
        )
        .map((specifier) => `${file}: ${specifier}`),
    );

    expect(sources).toContain('index.ts');
    expect(disallowed).toEqual([]);
  });
});

describe('Telegram fixture configuration', () => {
  it('accepts a bot with token digests and named users and defaults the faults to none', () => {
    const parsed = TelegramFixtureConfigurationSchema.parse(configurationInput([botToken()]));

    expect(parsed.faults).toEqual([]);
    expect(parsed.users.map(({ name }) => name)).toEqual(['enrolled', 'stranger']);
  });

  it('accepts every fault and condition kind selected by method and occurrence', () => {
    const faults: NonNullable<TelegramFixtureConfigurationInput['faults']> = [
      { method: 'sendMessage', occurrence: 1, kind: 'status_429', retryAfterSeconds: 3 },
      { method: 'editMessageText', occurrence: 1, kind: 'drop_response' },
      {
        method: 'getUpdates',
        occurrence: 2,
        kind: 'webhook_set',
        url: 'https://hooks.example/bot',
      },
      { method: 'getWebhookInfo', occurrence: 3, kind: 'webhook_delete' },
      { method: 'getUpdates', occurrence: 4, kind: 'competing_poller_start' },
      { method: 'getMe', occurrence: 2, kind: 'competing_poller_stop' },
    ];

    const parsed = TelegramFixtureConfigurationSchema.safeParse(
      configurationInput([botToken()], { faults }),
    );

    expect(parsed.success).toBe(true);
  });

  const rejectedConfigurations: ReadonlyArray<
    readonly [
      string,
      (input: TelegramFixtureConfigurationInput) => unknown,
      ReadonlyArray<string | number>,
    ]
  > = [
    ['an unknown top-level field', (input) => ({ ...input, apiHost: 'api.telegram.org' }), []],
    [
      'a raw bot token field on the bot',
      (input) => ({ ...input, bot: { ...input.bot, token: botToken() } }),
      ['bot'],
    ],
    [
      'a raw bot token in place of a digest',
      (input) => ({ ...input, bot: { ...input.bot, tokenSha256: [botToken()] } }),
      ['bot', 'tokenSha256', 0],
    ],
    [
      'an upper-case digest',
      (input) => ({
        ...input,
        bot: { ...input.bot, tokenSha256: [tokenDigest(botToken()).toUpperCase()] },
      }),
      ['bot', 'tokenSha256', 0],
    ],
    [
      'no token digest',
      (input) => ({ ...input, bot: { ...input.bot, tokenSha256: [] } }),
      ['bot', 'tokenSha256'],
    ],
    [
      'the same digest twice',
      (input) => {
        const digest = tokenDigest(botToken());
        return { ...input, bot: { ...input.bot, tokenSha256: [digest, digest] } };
      },
      ['bot', 'tokenSha256'],
    ],
    [
      'a bot username with a space',
      (input) => ({ ...input, bot: { ...input.bot, username: 'stendar bot' } }),
      ['bot', 'username'],
    ],
    ['no users', (input) => ({ ...input, users: [] }), ['users']],
    [
      'two users with the same name',
      (input) => ({ ...input, users: [enrolledUser, { ...strangerUser, name: 'enrolled' }] }),
      ['users'],
    ],
    [
      'two users with the same ID',
      (input) => ({ ...input, users: [enrolledUser, { ...strangerUser, id: enrolledUser.id }] }),
      ['users'],
    ],
    [
      'a user with the bot ID',
      (input) => ({ ...input, users: [{ ...enrolledUser, id: botIdentity.id }] }),
      ['users'],
    ],
    [
      'a user ID above 52 bits',
      (input) => ({ ...input, users: [{ ...enrolledUser, id: 2 ** 53 }] }),
      ['users', 0, 'id'],
    ],
    [
      'an unknown Bot API method',
      (input) => ({
        ...input,
        faults: [{ method: 'deleteWebhook', occurrence: 1, kind: 'drop_response' }],
      }),
      ['faults', 0, 'method'],
    ],
    [
      'an occurrence of zero',
      (input) => ({
        ...input,
        faults: [{ method: 'getMe', occurrence: 0, kind: 'drop_response' }],
      }),
      ['faults', 0, 'occurrence'],
    ],
    [
      'a 429 without retryAfterSeconds',
      (input) => ({ ...input, faults: [{ method: 'getMe', occurrence: 1, kind: 'status_429' }] }),
      ['faults', 0, 'retryAfterSeconds'],
    ],
    [
      'a webhook set without a URL',
      (input) => ({
        ...input,
        faults: [{ method: 'getUpdates', occurrence: 1, kind: 'webhook_set' }],
      }),
      ['faults', 0, 'url'],
    ],
    [
      'a webhook URL over plain HTTP',
      (input) => ({
        ...input,
        faults: [
          {
            method: 'getUpdates',
            occurrence: 1,
            kind: 'webhook_set',
            url: 'http://hooks.example/bot',
          },
        ],
      }),
      ['faults', 0, 'url'],
    ],
    [
      'two entries at the same method and occurrence',
      (input) => ({
        ...input,
        faults: [
          { method: 'getUpdates', occurrence: 1, kind: 'drop_response' },
          { method: 'getUpdates', occurrence: 1, kind: 'competing_poller_start' },
        ],
      }),
      ['faults'],
    ],
  ];

  it.each(rejectedConfigurations)(
    'rejects a configuration with %s at the offending field',
    (_case, mutate, expectedPath) => {
      const parsed = TelegramFixtureConfigurationSchema.safeParse(
        mutate(configurationInput([botToken()])),
      );

      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map(({ path: issuePath }) => issuePath)).toContainEqual(
        expectedPath,
      );
    },
  );
});

const fixtureNow = new Date('2026-10-25T12:00:00.000Z');
const telegramHandle = `mcr_${'a1'.repeat(16)}`;

interface RecordingBearerReader {
  readonly reader: ProtectedBearerReadPort;
  readonly reads: Array<{ readonly purpose: string; readonly handle: string }>;
}

const recordingBearerReader = (
  entries: Readonly<Record<string, ProtectedBearerEntry>>,
): RecordingBearerReader => {
  const reads: Array<{ readonly purpose: string; readonly handle: string }> = [];
  return {
    reads,
    reader: {
      readBearer: ({ purpose, handle }) => {
        reads.push({ purpose, handle });
        const entry = entries[handle];
        return entry === undefined
          ? Effect.fail(new ProtectedSecretMissing({ purpose, handle }))
          : Effect.succeed(entry);
      },
    },
  };
};

const telegramEntry = (value: string): ProtectedBearerEntry => ({
  kind: 'opaque_bearer',
  value,
  destination: { kind: 'telegram' },
});

const telegramRequest = ({
  method,
  parameters,
  httpMethod = parameters === undefined ? 'GET' : 'POST',
  ...overrides
}: {
  readonly method: string;
  readonly parameters?: unknown;
  readonly httpMethod?: ProviderHttpRequest['method'];
} & Partial<Omit<ProviderHttpRequest, 'method'>>): ProviderHttpRequest => ({
  destination: { kind: 'telegram' },
  method: httpMethod,
  path: `/${method}`,
  pathTemplate: `/${method}`,
  query: [],
  headers: parameters === undefined ? {} : { 'content-type': 'application/json' },
  body: parameters === undefined ? null : JSON.stringify(parameters),
  timeoutMilliseconds: 10_000,
  credential: { kind: 'opaque_bearer', handle: telegramHandle },
  ...overrides,
});

const openFixtures: TelegramFixture[] = [];

afterEach(async () => {
  for (const fixture of openFixtures.splice(0)) {
    await Effect.runPromise(fixture.close());
  }
});

const openFixture = async ({
  token = botToken(),
  acceptedTokens = [token],
  entries = { [telegramHandle]: telegramEntry(token) },
  overrides,
  stateDirectory = newStateDirectory(),
  clock = () => fixtureNow,
}: {
  readonly token?: string;
  readonly acceptedTokens?: readonly string[];
  readonly entries?: Readonly<Record<string, ProtectedBearerEntry>>;
  readonly overrides?: Partial<TelegramFixtureConfigurationInput>;
  readonly stateDirectory?: string;
  readonly clock?: () => Date;
} = {}) => {
  const bearer = recordingBearerReader(entries);
  const configuration = TelegramFixtureConfigurationSchema.parse(
    configurationInput(acceptedTokens, overrides),
  );
  const fixture = await Effect.runPromise(
    openTelegramFixture({ stateDirectory, configuration, clock, bearerReader: bearer.reader }),
  );
  openFixtures.push(fixture);
  return { fixture, stateDirectory, configuration, token, reads: bearer.reads };
};

const send = (fixture: TelegramFixture, request: ProviderHttpRequest) =>
  Effect.runPromise(fixture.transport.send(request));

const sendJson = async (fixture: TelegramFixture, request: ProviderHttpRequest) => {
  const response = await send(fixture, request);
  return {
    status: response.status,
    headers: response.headers,
    body: z.unknown().parse(JSON.parse(response.body)),
  };
};

const readRecord = (stateDirectory: string) =>
  Effect.runPromise(readTelegramFixtureRecord(stateDirectory));

const emptyCounters = {
  getMe: 0,
  getWebhookInfo: 0,
  getUpdates: 0,
  sendMessage: 0,
  editMessageText: 0,
  answerCallbackQuery: 0,
};

describe('Telegram fixture transport admission', () => {
  const refusals: ReadonlyArray<
    readonly [
      string,
      (token: string) => {
        readonly request?: Partial<ProviderHttpRequest>;
        readonly entries?: Readonly<Record<string, ProtectedBearerEntry>>;
      },
      ProviderTransportNotSent['reason'],
      string,
      number,
    ]
  > = [
    [
      'a connector rail destination',
      () => ({
        request: {
          destination: {
            kind: 'connector_rail',
            rail: 'verification_fixture',
            host: 'api.telegram.org',
          },
        },
      }),
      'host_not_allowed',
      'api.telegram.org',
      0,
    ],
    [
      'no credential',
      () => ({ request: { credential: { kind: 'none' } } }),
      'request_invalid',
      'api.telegram.org',
      0,
    ],
    [
      'a caller-signed credential',
      () => ({ request: { credential: { kind: 'caller_signed' } } }),
      'credential_host_not_allowed',
      'api.telegram.org',
      0,
    ],
    [
      'an Authorization header',
      () => ({ request: { headers: { AUTHORIZATION: 'Bearer anything' } } }),
      'request_invalid',
      'api.telegram.org',
      0,
    ],
    [
      'a handle with no custody entry',
      () => ({ entries: {} }),
      'credential_unavailable',
      'api.telegram.org',
      1,
    ],
    [
      'a custody entry bound to a connector rail',
      (token) => ({
        entries: {
          [telegramHandle]: {
            kind: 'opaque_bearer',
            value: token,
            destination: {
              kind: 'connector_rail',
              connectorId: 'jupiter',
              rail: 'live_rail',
              slot: 'api-key',
            },
          },
        },
      }),
      'credential_host_not_allowed',
      'api.telegram.org',
      1,
    ],
    [
      'a path with a query marker',
      () => ({ request: { path: '/getMe?offset=1' } }),
      'request_invalid',
      'api.telegram.org',
      0,
    ],
    [
      'a path with a non-printable character',
      () => ({ request: { path: '/get Me' } }),
      'request_invalid',
      'api.telegram.org',
      0,
    ],
    [
      'a request timeout of zero',
      () => ({ request: { timeoutMilliseconds: 0 } }),
      'request_invalid',
      'api.telegram.org',
      0,
    ],
    [
      'a header value with a line break',
      () => ({ request: { headers: { 'content-type': 'application/json\r\nx-injected: 1' } } }),
      'request_invalid',
      'api.telegram.org',
      0,
    ],
    [
      'the bot token in its path',
      (token) => ({ request: { path: `/bot${token}/getMe` } }),
      'request_invalid',
      'api.telegram.org',
      1,
    ],
    [
      'the bot token in its body',
      (token) => ({
        request: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: enrolledUser.id, text: `token ${token}` }),
        },
      }),
      'request_invalid',
      'api.telegram.org',
      1,
    ],
    [
      'the bot token in a header',
      (token) => ({ request: { headers: { 'x-telegram-bot-token': token } } }),
      'request_invalid',
      'api.telegram.org',
      1,
    ],
    [
      'a token that would change the request path',
      (token) => ({ entries: { [telegramHandle]: telegramEntry(`${token}/../getMe`) } }),
      'request_invalid',
      'api.telegram.org',
      1,
    ],
  ];

  it.each(refusals)(
    'refuses a request with %s as not sent, reads custody only after the request checks, and records no received request',
    async (_case, setup, reason, host, expectedReads) => {
      const token = botToken();
      const { request, entries } = setup(token);
      const { fixture, stateDirectory, reads } = await openFixture({
        token,
        ...(entries === undefined ? {} : { entries }),
      });

      const failure = await Effect.runPromise(
        Effect.flip(
          fixture.transport.send({ ...telegramRequest({ method: 'getMe' }), ...request }),
        ),
      );

      expect(failure).toBeInstanceOf(ProviderTransportNotSent);
      expect(failure).toMatchObject({ reason, host });
      expect(reads).toHaveLength(expectedReads);
      expect(reads.every(({ purpose }) => purpose === 'messaging-credential')).toBe(true);
      const record = await readRecord(stateDirectory);
      expect(record.requests).toEqual([]);
      expect(record.counters).toEqual(emptyCounters);
    },
  );
});

describe('Telegram fixture identity and webhook state', () => {
  it('answers getMe for a configured token with the bot user in the Bot API envelope and logs one authorized request', async () => {
    const { fixture, stateDirectory, reads } = await openFixture();

    const response = await sendJson(fixture, telegramRequest({ method: 'getMe' }));

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    expect(response.body).toEqual({
      ok: true,
      result: {
        id: botIdentity.id,
        is_bot: true,
        first_name: botIdentity.firstName,
        username: botIdentity.username,
        can_join_groups: false,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      },
    });
    expect(reads).toEqual([{ purpose: 'messaging-credential', handle: telegramHandle }]);
    const record = await readRecord(stateDirectory);
    expect(record.requests).toEqual([
      {
        sequence: 1,
        method: 'getMe',
        httpMethod: 'GET',
        path: '/getMe',
        authorized: true,
        status: 200,
        fault: null,
        receivedAt: fixtureNow.toISOString(),
      },
    ]);
    expect(record.counters).toEqual({ ...emptyCounters, getMe: 1 });
  });

  it('answers a token whose digest is not configured with 401 Unauthorized and logs the request as not authorized', async () => {
    const { fixture, stateDirectory } = await openFixture({ acceptedTokens: [botToken()] });

    const response = await sendJson(fixture, telegramRequest({ method: 'getMe' }));

    expect(response).toMatchObject({
      status: 401,
      body: { ok: false, error_code: 401, description: 'Unauthorized' },
    });
    const record = await readRecord(stateDirectory);
    expect(record.requests).toMatchObject([{ method: 'getMe', authorized: false, status: 401 }]);
    expect(record.counters.getMe).toBe(1);
  });

  it('accepts every configured token digest for the same bot, so a replaced token reaches the same bot', async () => {
    const original = botToken();
    const replacement = botToken();
    const { fixture } = await openFixture({
      token: replacement,
      acceptedTokens: [original, replacement],
    });

    const response = await sendJson(fixture, telegramRequest({ method: 'getMe' }));

    expect(response).toMatchObject({ status: 200, body: { result: { id: botIdentity.id } } });
  });

  it('answers a method the fixture does not serve with 404 Not Found and logs it without a method', async () => {
    const { fixture, stateDirectory } = await openFixture();

    const responses = [
      await sendJson(fixture, telegramRequest({ method: 'deleteWebhook' })),
      await sendJson(fixture, telegramRequest({ method: 'getMe', path: '/getMe/extra' })),
    ];

    expect(responses.map(({ status, body }) => ({ status, body }))).toEqual(
      Array.from({ length: 2 }, () => ({
        status: 404,
        body: { ok: false, error_code: 404, description: 'Not Found' },
      })),
    );
    const record = await readRecord(stateDirectory);
    expect(
      record.requests.map(({ method, path: requestPath, status }) => ({
        method,
        path: requestPath,
        status,
      })),
    ).toEqual([
      { method: null, path: '/deleteWebhook', status: 404 },
      { method: null, path: '/getMe/extra', status: 404 },
    ]);
    expect(record.counters).toEqual(emptyCounters);
  });

  it('reports no webhook and no pending updates from getWebhookInfo on a new fixture', async () => {
    const { fixture } = await openFixture();

    const response = await sendJson(fixture, telegramRequest({ method: 'getWebhookInfo' }));

    expect(response).toEqual({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        ok: true,
        result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
      },
    });
  });

  it('fails to open as unavailable on a state directory that does not exist', async () => {
    const configuration = TelegramFixtureConfigurationSchema.parse(
      configurationInput([botToken()]),
    );

    const failure = await Effect.runPromise(
      Effect.flip(
        openTelegramFixture({
          stateDirectory: path.join(newStateDirectory(), 'missing'),
          configuration,
          clock: () => fixtureNow,
          bearerReader: recordingBearerReader({}).reader,
        }),
      ),
    );

    expect(failure).toBeInstanceOf(TelegramFixtureUnavailable);
    expect(failure).toMatchObject({ operation: 'open' });
  });

  it('fails to read the record as unavailable when the fixture never opened on the state directory', async () => {
    const failure = await Effect.runPromise(
      Effect.flip(readTelegramFixtureRecord(newStateDirectory())),
    );

    expect(failure).toBeInstanceOf(TelegramFixtureUnavailable);
    expect(failure).toMatchObject({ operation: 'read' });
  });
});

const openControls: TelegramFixtureControl[] = [];

afterEach(async () => {
  for (const control of openControls.splice(0)) {
    await Effect.runPromise(control.close());
  }
});

const openControl = async ({
  stateDirectory,
  configuration,
  clock = () => fixtureNow,
}: {
  readonly stateDirectory: string;
  readonly configuration: TelegramFixtureConfiguration;
  readonly clock?: () => Date;
}) => {
  const control = await Effect.runPromise(
    openTelegramFixtureControl({ stateDirectory, configuration, clock }),
  );
  openControls.push(control);
  return control;
};

const openFixtureWithControl = async (options: Parameters<typeof openFixture>[0] = {}) => {
  const opened = await openFixture(options);
  const control = await openControl({
    stateDirectory: opened.stateDirectory,
    configuration: opened.configuration,
  });
  return { ...opened, control };
};

const fixtureNowSeconds = fixtureNow.getTime() / 1000;
const startCode = 'Zm9vYmFyYmF6cXV4MTIzNA';

const getUpdates = (
  parameters: Record<string, unknown> = {},
  overrides: Partial<ProviderHttpRequest> = {},
) =>
  telegramRequest({
    method: 'getUpdates',
    parameters: { timeout: 0, ...parameters },
    ...overrides,
  });

const okEnvelope = <Result extends z.ZodType>(result: Result) =>
  z.object({ ok: z.literal(true), result }).strict();

const updatesOf = (body: unknown): unknown[] => okEnvelope(z.array(z.unknown())).parse(body).result;

describe('Telegram fixture start messages and getUpdates', () => {
  it('delivers a start message from the named user as a private-chat message update with the /start command entity', async () => {
    const { fixture, control } = await openFixtureWithControl();

    const injected = await Effect.runPromise(
      control.sendStart({ user: 'enrolled', payload: startCode }),
    );
    const response = await sendJson(fixture, getUpdates());

    expect(injected).toEqual({ updateId: 1, chatId: enrolledUser.id, messageId: 1 });
    expect(updatesOf(response.body)).toEqual([
      {
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: enrolledUser.id, is_bot: false, first_name: 'Ada', last_name: 'Byron' },
          chat: { id: enrolledUser.id, type: 'private', first_name: 'Ada', last_name: 'Byron' },
          date: fixtureNowSeconds,
          text: `/start ${startCode}`,
          entities: [{ type: 'bot_command', offset: 0, length: 6 }],
        },
      },
    ]);
  });

  it('delivers a start without a payload as the bare /start command and carries a configured username', async () => {
    const { fixture, control } = await openFixtureWithControl();

    await Effect.runPromise(control.sendStart({ user: 'stranger' }));
    const [update] = updatesOf((await sendJson(fixture, getUpdates())).body);

    expect(update).toMatchObject({
      message: {
        from: { id: strangerUser.id, is_bot: false, first_name: 'Mallory', username: 'mallory_x' },
        chat: {
          id: strangerUser.id,
          type: 'private',
          first_name: 'Mallory',
          username: 'mallory_x',
        },
        text: '/start',
        entities: [{ type: 'bot_command', offset: 0, length: 6 }],
      },
    });
  });

  it('keeps an update pending and redelivers it until a later getUpdates confirms it with a higher offset', async () => {
    const { fixture, control, stateDirectory } = await openFixtureWithControl();
    await Effect.runPromise(control.sendStart({ user: 'enrolled', payload: startCode }));
    const pendingCount = async () =>
      z
        .object({ pending_update_count: z.number() })
        .parse(
          resultOf((await sendJson(fixture, telegramRequest({ method: 'getWebhookInfo' }))).body),
        ).pending_update_count;

    const first = updatesOf((await sendJson(fixture, getUpdates())).body);
    const repeated = updatesOf((await sendJson(fixture, getUpdates())).body);
    const pendingBeforeConfirm = await pendingCount();
    const afterConfirm = updatesOf((await sendJson(fixture, getUpdates({ offset: 2 }))).body);
    const pendingAfterConfirm = await pendingCount();

    expect(repeated).toEqual(first);
    expect(first).toHaveLength(1);
    expect(pendingBeforeConfirm).toBe(1);
    expect(afterConfirm).toEqual([]);
    expect(pendingAfterConfirm).toBe(0);
    expect((await readRecord(stateDirectory)).updates).toEqual([
      {
        updateId: 1,
        kind: 'message',
        userId: enrolledUser.id,
        chatId: enrolledUser.id,
        messageId: 1,
        confirmed: true,
      },
    ]);
  });

  it('returns at most limit updates in update order and numbers messages per chat', async () => {
    const { fixture, control } = await openFixtureWithControl();
    await Effect.runPromise(control.sendStart({ user: 'enrolled', payload: 'first' }));
    await Effect.runPromise(control.sendStart({ user: 'stranger', payload: 'second' }));
    await Effect.runPromise(control.sendStart({ user: 'enrolled', payload: 'third' }));

    const limited = updatesOf((await sendJson(fixture, getUpdates({ limit: 2 }))).body);
    const rest = updatesOf((await sendJson(fixture, getUpdates({ offset: 3 }))).body);

    expect(
      [...limited, ...rest].map((update) => {
        const { update_id, message } = z
          .object({
            update_id: z.number(),
            message: z.object({ message_id: z.number(), text: z.string() }),
          })
          .parse(update);
        return { update_id, message_id: message.message_id, text: message.text };
      }),
    ).toEqual([
      { update_id: 1, message_id: 1, text: '/start first' },
      { update_id: 2, message_id: 1, text: '/start second' },
      { update_id: 3, message_id: 2, text: '/start third' },
    ]);
  });

  it('holds a long poll with no pending update, logs it without a status, and answers as soon as a start message arrives', async () => {
    const { fixture, control, stateDirectory } = await openFixtureWithControl();

    const poll = Effect.runFork(
      fixture.transport.send(getUpdates({ timeout: 30 }, { timeoutMilliseconds: 40_000 })),
    );
    await vi.waitFor(async () => {
      expect((await readRecord(stateDirectory)).requests).toMatchObject([
        { method: 'getUpdates', status: null },
      ]);
    }, waitForStorage);
    expect(poll.pollUnsafe()).toBeUndefined();
    const started = performance.now();
    await Effect.runPromise(control.sendStart({ user: 'enrolled', payload: startCode }));
    const response = await Effect.runPromise(Fiber.join(poll));

    expect(performance.now() - started).toBeLessThan(10_000);
    expect(response.status).toBe(200);
    expect(updatesOf(JSON.parse(response.body))).toHaveLength(1);
    expect((await readRecord(stateDirectory)).requests).toMatchObject([
      { method: 'getUpdates', status: 200 },
    ]);
  });

  it('answers a long poll with an empty update list when its poll timeout passes with no update', async () => {
    const { fixture } = await openFixture();
    const started = performance.now();

    const response = await sendJson(fixture, getUpdates({ timeout: 1 }));

    expect(performance.now() - started).toBeGreaterThanOrEqual(900);
    expect(response).toMatchObject({ status: 200, body: { ok: true, result: [] } });
  });

  it('fails a long poll as uncertain with a timeout when the request timeout is shorter than the poll timeout', async () => {
    const { fixture } = await openFixture();

    const failure = await Effect.runPromise(
      Effect.flip(
        fixture.transport.send(getUpdates({ timeout: 30 }, { timeoutMilliseconds: 300 })),
      ),
    );

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'timeout', host: 'api.telegram.org' });
  });

  it('refuses a start message from a user the configuration does not name and stores nothing', async () => {
    const { control, stateDirectory } = await openFixtureWithControl();

    const failure = await Effect.runPromise(
      Effect.flip(control.sendStart({ user: 'nobody', payload: startCode })),
    );

    expect(failure).toBeInstanceOf(TelegramFixtureInputRefused);
    expect(failure).toMatchObject({ reason: 'user_unknown' });
    expect((await readRecord(stateDirectory)).updates).toEqual([]);
  });

  const malformedGetUpdates: ReadonlyArray<readonly [string, Partial<ProviderHttpRequest>]> = [
    ['a body that is not JSON', { body: '{"timeout":' }],
    ['a body that is a JSON array', { body: '[]' }],
    ['a limit of zero', { body: JSON.stringify({ limit: 0 }) }],
    ['a limit above 100', { body: JSON.stringify({ limit: 101 }) }],
    ['a negative timeout', { body: JSON.stringify({ timeout: -1 }) }],
    ['a fractional offset', { body: JSON.stringify({ offset: 1.5 }) }],
    [
      'allowed_updates that is not a list',
      { body: JSON.stringify({ allowed_updates: 'message' }) },
    ],
    ['parameters in the query string', { query: [['offset', '2']] }],
  ];

  it.each(malformedGetUpdates)(
    'answers getUpdates with %s with 400 and confirms no update',
    async (_case, overrides) => {
      const { fixture, control, stateDirectory } = await openFixtureWithControl();
      await Effect.runPromise(control.sendStart({ user: 'enrolled', payload: startCode }));

      const response = await sendJson(fixture, getUpdates({}, overrides));

      expect(response).toMatchObject({
        status: 400,
        body: {
          ok: false,
          error_code: 400,
          description: matching.stringMatching(/^Bad Request: /),
        },
      });
      expect((await readRecord(stateDirectory)).updates).toMatchObject([{ confirmed: false }]);
    },
  );
});

const botUserObject = {
  id: botIdentity.id,
  is_bot: true,
  first_name: botIdentity.firstName,
  username: botIdentity.username,
};
const enrolledChatObject = {
  id: enrolledUser.id,
  type: 'private',
  first_name: 'Ada',
  last_name: 'Byron',
};
const decisionKeyboard = {
  inline_keyboard: [
    [
      { text: 'Approve', callback_data: `v1:${'A'.repeat(22)}` },
      { text: 'Reject', callback_data: `v1:${'R'.repeat(22)}` },
    ],
  ],
};

const sendMessage = (parameters: Record<string, unknown>) =>
  telegramRequest({ method: 'sendMessage', parameters });

const editMessageText = (parameters: Record<string, unknown>) =>
  telegramRequest({ method: 'editMessageText', parameters });

const resultOf = (body: unknown): Record<string, unknown> =>
  okEnvelope(z.record(z.string(), z.unknown())).parse(body).result;

const startedFixture = async (options: Parameters<typeof openFixture>[0] = {}) => {
  const opened = await openFixtureWithControl(options);
  await Effect.runPromise(opened.control.sendStart({ user: 'enrolled', payload: startCode }));
  return opened;
};

describe('Telegram fixture sendMessage', () => {
  it('sends a message to a chat whose user started the bot and returns the Bot API message with its buttons, protection, and link preview setting', async () => {
    const { fixture, stateDirectory } = await startedFixture();

    const response = await sendJson(
      fixture,
      sendMessage({
        chat_id: enrolledUser.id,
        text: 'Proposal waiting\nBuy 0.01 BTC',
        reply_markup: decisionKeyboard,
        link_preview_options: { is_disabled: true },
        protect_content: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(resultOf(response.body)).toEqual({
      message_id: 2,
      from: botUserObject,
      chat: enrolledChatObject,
      date: fixtureNowSeconds,
      text: 'Proposal waiting\nBuy 0.01 BTC',
      has_protected_content: true,
      link_preview_options: { is_disabled: true },
      reply_markup: decisionKeyboard,
    });
    expect((await readRecord(stateDirectory)).messages).toEqual([
      {
        chatId: enrolledUser.id,
        messageId: 2,
        text: 'Proposal waiting\nBuy 0.01 BTC',
        buttons: [['Approve', 'Reject']],
        protectContent: true,
        linkPreviewDisabled: true,
        sentAt: fixtureNow.toISOString(),
        editedAt: null,
      },
    ]);
  });

  it('accepts a numeric string chat_id and omits optional message fields that the request did not set', async () => {
    const { fixture } = await startedFixture();

    const response = await sendJson(
      fixture,
      sendMessage({ chat_id: String(enrolledUser.id), text: 'Emergency stop placed' }),
    );

    expect(resultOf(response.body)).toEqual({
      message_id: 2,
      from: botUserObject,
      chat: enrolledChatObject,
      date: fixtureNowSeconds,
      text: 'Emergency stop placed',
    });
  });

  it.each([
    [
      'a configured user who never started the bot',
      strangerUser.id,
      403,
      "Forbidden: bot can't initiate conversation with a user",
    ],
    ['a chat the fixture does not know', 9_999_999, 400, 'Bad Request: chat not found'],
  ] as const)(
    'refuses a message to %s and stores nothing',
    async (_case, chatId, status, description) => {
      const { fixture, stateDirectory } = await startedFixture();

      const response = await sendJson(fixture, sendMessage({ chat_id: chatId, text: 'Hello' }));

      expect(response).toMatchObject({
        status,
        body: { ok: false, error_code: status, description },
      });
      expect((await readRecord(stateDirectory)).messages).toEqual([]);
    },
  );

  it.each([
    ['accepts 4,096 ASCII characters', 'a'.repeat(4_096), 200, null],
    ['accepts 2,048 emoji, which are 4,096 UTF-16 code units', '😀'.repeat(2_048), 200, null],
    ['refuses 4,097 ASCII characters', 'a'.repeat(4_097), 400, 'Bad Request: message is too long'],
    [
      'refuses 2,049 emoji, which are 4,098 UTF-16 code units',
      '😀'.repeat(2_049),
      400,
      'Bad Request: message is too long',
    ],
    ['refuses an empty text', '', 400, 'Bad Request: message text is empty'],
  ] as const)(
    'measures message text in UTF-16 code units against the 4,096 limit: %s',
    async (_case, text, status, description) => {
      const { fixture, stateDirectory } = await startedFixture();

      const response = await sendJson(fixture, sendMessage({ chat_id: enrolledUser.id, text }));

      expect(response.status).toBe(status);
      if (description !== null) {
        expect(response.body).toEqual({ ok: false, error_code: 400, description });
      }
      expect((await readRecord(stateDirectory)).messages).toHaveLength(status === 200 ? 1 : 0);
    },
  );

  it.each([
    ['accepts 64 ASCII bytes', 'x'.repeat(64), 200],
    ['refuses 65 ASCII bytes', 'x'.repeat(65), 400],
    ['refuses 33 two-byte characters, which are 66 bytes', 'é'.repeat(33), 400],
    ['refuses an empty string', '', 400],
  ] as const)(
    'measures callback_data in UTF-8 bytes against the 1 to 64 byte limit: %s',
    async (_case, callbackData, status) => {
      const { fixture, stateDirectory } = await startedFixture();

      const response = await sendJson(
        fixture,
        sendMessage({
          chat_id: enrolledUser.id,
          text: 'Proposal waiting',
          reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: callbackData }]] },
        }),
      );

      expect(response.status).toBe(status);
      if (status === 400) {
        expect(response.body).toEqual({
          ok: false,
          error_code: 400,
          description: 'Bad Request: BUTTON_DATA_INVALID',
        });
      }
      expect((await readRecord(stateDirectory)).messages).toHaveLength(status === 200 ? 1 : 0);
    },
  );

  it.each([
    ['a custom reply keyboard', { keyboard: [[{ text: 'Approve' }]] }],
    ['a reply keyboard removal', { remove_keyboard: true }],
    [
      'an inline button without callback_data',
      { inline_keyboard: [[{ text: 'Open', url: 'https://example.com' }]] },
    ],
    [
      'an inline button with empty text',
      { inline_keyboard: [[{ text: '', callback_data: 'v1:x' }]] },
    ],
  ] as const)(
    'answers a message with %s with 400 and stores nothing, because the fixture serves only inline callback keyboards',
    async (_case, replyMarkup) => {
      const { fixture, stateDirectory } = await startedFixture();

      const response = await sendJson(
        fixture,
        sendMessage({
          chat_id: enrolledUser.id,
          text: 'Proposal waiting',
          reply_markup: replyMarkup,
        }),
      );

      expect(response).toMatchObject({ status: 400, body: { ok: false, error_code: 400 } });
      expect((await readRecord(stateDirectory)).messages).toEqual([]);
    },
  );

  it.each([
    ['no chat_id', { text: 'Hello' }],
    ['a chat_id that is a username', { chat_id: '@someone', text: 'Hello' }],
    ['a text that is not a string', { chat_id: enrolledUser.id, text: 42 }],
    [
      'a protect_content that is not a boolean',
      { chat_id: enrolledUser.id, text: 'Hello', protect_content: 'yes' },
    ],
  ] as const)(
    'answers sendMessage with %s with 400 and stores nothing',
    async (_case, parameters) => {
      const { fixture, stateDirectory } = await startedFixture();

      const response = await sendJson(fixture, sendMessage(parameters));

      expect(response).toMatchObject({
        status: 400,
        body: {
          ok: false,
          error_code: 400,
          description: matching.stringMatching(/^Bad Request: /),
        },
      });
      expect((await readRecord(stateDirectory)).messages).toEqual([]);
    },
  );
});

describe('Telegram fixture editMessageText', () => {
  const editedAt = new Date('2026-10-25T12:00:30.000Z');

  const sentDecisionMessage = async () => {
    let now = fixtureNow;
    const opened = await startedFixture({ clock: () => now });
    const sent = await sendJson(
      opened.fixture,
      sendMessage({
        chat_id: enrolledUser.id,
        text: 'Proposal waiting',
        reply_markup: decisionKeyboard,
      }),
    );
    expect(sent.status).toBe(200);
    now = editedAt;
    return opened;
  };

  it('replaces the text and removes the buttons when the edit sends an explicit empty inline keyboard, and returns the message with its edit date', async () => {
    const { fixture, stateDirectory } = await sentDecisionMessage();

    const response = await sendJson(
      fixture,
      editMessageText({
        chat_id: enrolledUser.id,
        message_id: 2,
        text: 'Approved',
        reply_markup: { inline_keyboard: [] },
      }),
    );

    expect(resultOf(response.body)).toEqual({
      message_id: 2,
      from: botUserObject,
      chat: enrolledChatObject,
      date: fixtureNowSeconds,
      edit_date: editedAt.getTime() / 1000,
      text: 'Approved',
    });
    expect((await readRecord(stateDirectory)).messages).toMatchObject([
      { messageId: 2, text: 'Approved', buttons: [], editedAt: editedAt.toISOString() },
    ]);
  });

  it('keeps the buttons when an edit sends no reply_markup, so an adapter that omits it leaves the old buttons visible', async () => {
    const { fixture, stateDirectory } = await sentDecisionMessage();

    const response = await sendJson(
      fixture,
      editMessageText({ chat_id: enrolledUser.id, message_id: 2, text: 'Approved' }),
    );

    expect(resultOf(response.body)).toMatchObject({
      text: 'Approved',
      reply_markup: decisionKeyboard,
    });
    expect((await readRecord(stateDirectory)).messages).toMatchObject([
      { messageId: 2, text: 'Approved', buttons: [['Approve', 'Reject']] },
    ]);
  });

  it('keeps the buttons that the edit sends again', async () => {
    const { fixture, stateDirectory } = await sentDecisionMessage();

    const response = await sendJson(
      fixture,
      editMessageText({
        chat_id: enrolledUser.id,
        message_id: 2,
        text: 'Proposal waiting (updated)',
        reply_markup: decisionKeyboard,
      }),
    );

    expect(resultOf(response.body)).toMatchObject({ reply_markup: decisionKeyboard });
    expect((await readRecord(stateDirectory)).messages).toMatchObject([
      { buttons: [['Approve', 'Reject']] },
    ]);
  });

  it.each([
    [
      'the same text and buttons the message already has',
      {
        chat_id: enrolledUser.id,
        message_id: 2,
        text: 'Proposal waiting',
        reply_markup: decisionKeyboard,
      },
      'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message',
    ],
    [
      'a message ID the chat never had',
      {
        chat_id: enrolledUser.id,
        message_id: 99,
        text: 'Approved',
        reply_markup: { inline_keyboard: [] },
      },
      'Bad Request: message to edit not found',
    ],
    [
      "the user's own start message",
      {
        chat_id: enrolledUser.id,
        message_id: 1,
        text: 'Approved',
        reply_markup: { inline_keyboard: [] },
      },
      'Bad Request: message to edit not found',
    ],
    [
      'an empty text',
      { chat_id: enrolledUser.id, message_id: 2, text: '', reply_markup: { inline_keyboard: [] } },
      'Bad Request: message text is empty',
    ],
    [
      'a text over 4,096 UTF-16 code units',
      {
        chat_id: enrolledUser.id,
        message_id: 2,
        text: 'a'.repeat(4_097),
        reply_markup: { inline_keyboard: [] },
      },
      'Bad Request: message is too long',
    ],
    [
      'no message_id',
      { chat_id: enrolledUser.id, text: 'Approved', reply_markup: { inline_keyboard: [] } },
      matching.stringMatching(/^Bad Request: /),
    ],
  ] as const)(
    'answers an edit of %s with 400 and leaves the message unchanged',
    async (_case, parameters, description) => {
      const { fixture, stateDirectory } = await sentDecisionMessage();

      const response = await sendJson(fixture, editMessageText(parameters));

      expect(response).toMatchObject({
        status: 400,
        body: { ok: false, error_code: 400, description },
      });
      expect((await readRecord(stateDirectory)).messages).toMatchObject([
        {
          messageId: 2,
          text: 'Proposal waiting',
          buttons: [['Approve', 'Reject']],
          editedAt: null,
        },
      ]);
    },
  );
});

const answerCallbackQuery = (parameters: Record<string, unknown>) =>
  telegramRequest({ method: 'answerCallbackQuery', parameters });

const decisionMessageFixture = async () => {
  const opened = await startedFixture();
  const sent = await sendJson(
    opened.fixture,
    sendMessage({
      chat_id: enrolledUser.id,
      text: 'Proposal waiting',
      reply_markup: decisionKeyboard,
    }),
  );
  expect(sent.status).toBe(200);
  const confirmed = await sendJson(opened.fixture, getUpdates({ offset: 2 }));
  expect(updatesOf(confirmed.body)).toEqual([]);
  return opened;
};

const decisionMessageKey = { chatId: enrolledUser.id, messageId: 2 };

const callbackQueryOf = (update: unknown): Record<string, unknown> =>
  z
    .object({ update_id: z.number(), callback_query: z.record(z.string(), z.unknown()) })
    .strict()
    .parse(update).callback_query;

describe('Telegram fixture button taps and answerCallbackQuery', () => {
  it('delivers a tap by the named user as a callback query carrying the tapped button data and the message as it stands', async () => {
    const { fixture, control, stateDirectory } = await decisionMessageFixture();

    const tapped = await Effect.runPromise(
      control.tapButton({ user: 'enrolled', message: decisionMessageKey, button: 'Approve' }),
    );
    const updates = updatesOf((await sendJson(fixture, getUpdates({ offset: 2 }))).body);

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ update_id: tapped.updateId });
    expect(callbackQueryOf(updates[0])).toEqual({
      id: tapped.callbackQueryId,
      from: { id: enrolledUser.id, is_bot: false, first_name: 'Ada', last_name: 'Byron' },
      message: {
        message_id: 2,
        from: botUserObject,
        chat: enrolledChatObject,
        date: fixtureNowSeconds,
        text: 'Proposal waiting',
        reply_markup: decisionKeyboard,
      },
      chat_instance: matching.stringMatching(/^-?[0-9]+$/),
      data: `v1:${'A'.repeat(22)}`,
    });
    const record = await readRecord(stateDirectory);
    expect(record.updates.at(-1)).toEqual({
      updateId: tapped.updateId,
      kind: 'callback_query',
      userId: enrolledUser.id,
      chatId: enrolledUser.id,
      messageId: 2,
      confirmed: false,
    });
    expect(record.callbackQueries).toEqual([
      {
        callbackQueryId: tapped.callbackQueryId,
        userId: enrolledUser.id,
        chatId: enrolledUser.id,
        messageId: 2,
        answered: false,
        answerText: null,
      },
    ]);
  });

  it('records the answer text of a callback query once and refuses a second answer or an unknown query ID with the query-too-old error', async () => {
    const { fixture, control, stateDirectory } = await decisionMessageFixture();
    const { callbackQueryId } = await Effect.runPromise(
      control.tapButton({ user: 'enrolled', message: decisionMessageKey, button: 'Reject' }),
    );

    const first = await sendJson(
      fixture,
      answerCallbackQuery({ callback_query_id: callbackQueryId, text: 'Rejected' }),
    );
    const second = await sendJson(
      fixture,
      answerCallbackQuery({ callback_query_id: callbackQueryId, text: 'Rejected again' }),
    );
    const unknown = await sendJson(fixture, answerCallbackQuery({ callback_query_id: '12345' }));

    expect(first).toMatchObject({ status: 200, body: { ok: true, result: true } });
    const tooOld = {
      status: 400,
      body: {
        ok: false,
        error_code: 400,
        description:
          'Bad Request: query is too old and response timeout expired or query ID is invalid',
      },
    };
    expect(second).toMatchObject(tooOld);
    expect(unknown).toMatchObject(tooOld);
    expect((await readRecord(stateDirectory)).callbackQueries).toMatchObject([
      { callbackQueryId, answered: true, answerText: 'Rejected' },
    ]);
  });

  it('delivers a tap by another named user on the enrolled chat message with that user as the sender', async () => {
    const { fixture, control } = await decisionMessageFixture();

    await Effect.runPromise(
      control.tapButton({ user: 'stranger', message: decisionMessageKey, button: 'Approve' }),
    );
    const [update] = updatesOf((await sendJson(fixture, getUpdates({ offset: 2 }))).body);

    expect(callbackQueryOf(update)).toMatchObject({
      from: { id: strangerUser.id, is_bot: false, first_name: 'Mallory', username: 'mallory_x' },
      message: { message_id: 2, chat: enrolledChatObject },
      data: `v1:${'A'.repeat(22)}`,
    });
  });

  it('delivers a tap whose button data comes from one message on another message in the same chat', async () => {
    const { fixture, control } = await decisionMessageFixture();
    const other = await sendJson(
      fixture,
      sendMessage({
        chat_id: enrolledUser.id,
        text: 'Another proposal',
        reply_markup: { inline_keyboard: [[{ text: 'Reject', callback_data: 'v1:other' }]] },
      }),
    );
    expect(resultOf(other.body)).toMatchObject({ message_id: 3 });

    await Effect.runPromise(
      control.tapButton({
        user: 'enrolled',
        message: decisionMessageKey,
        button: 'Approve',
        deliveredOn: { chatId: enrolledUser.id, messageId: 3 },
      }),
    );
    await Effect.runPromise(
      control.tapButton({ user: 'enrolled', message: decisionMessageKey, button: 'Approve' }),
    );
    const [moved, original] = updatesOf(
      (await sendJson(fixture, getUpdates({ offset: 2 }))).body,
    ).map(callbackQueryOf);

    expect(moved).toMatchObject({
      message: { message_id: 3, text: 'Another proposal' },
      data: `v1:${'A'.repeat(22)}`,
    });
    expect(original).toMatchObject({ message: { message_id: 2 }, data: `v1:${'A'.repeat(22)}` });
    expect(moved?.chat_instance).toBe(original?.chat_instance);
  });

  it('delivers a tap on a button that an edit already removed, as a phone with a stale view sends it, with the message as it stands now', async () => {
    const { fixture, control } = await decisionMessageFixture();
    const edited = await sendJson(
      fixture,
      editMessageText({
        ...{ chat_id: enrolledUser.id, message_id: 2 },
        text: 'Approved',
        reply_markup: { inline_keyboard: [] },
      }),
    );
    expect(edited.status).toBe(200);

    await Effect.runPromise(
      control.tapButton({ user: 'enrolled', message: decisionMessageKey, button: 'Approve' }),
    );
    const [update] = updatesOf((await sendJson(fixture, getUpdates({ offset: 2 }))).body);

    const query = callbackQueryOf(update);
    expect(query).toMatchObject({ data: `v1:${'A'.repeat(22)}`, message: { text: 'Approved' } });
    expect(query.message).not.toHaveProperty('reply_markup');
  });

  it.each([
    [
      'a user the configuration does not name',
      { user: 'nobody', message: decisionMessageKey, button: 'Approve' },
      'user_unknown',
    ],
    [
      'a message the chat never had',
      { user: 'enrolled', message: { chatId: enrolledUser.id, messageId: 99 }, button: 'Approve' },
      'message_not_found',
    ],
    [
      'a button text the message never carried',
      { user: 'enrolled', message: decisionMessageKey, button: 'Narrow' },
      'button_not_found',
    ],
    [
      'a delivery message that does not exist',
      {
        user: 'enrolled',
        message: decisionMessageKey,
        button: 'Approve',
        deliveredOn: { chatId: enrolledUser.id, messageId: 99 },
      },
      'message_not_found',
    ],
  ] as const)(
    'refuses a tap with %s and stores no update or callback query',
    async (_case, input, reason) => {
      const { control, stateDirectory } = await decisionMessageFixture();
      const before = await readRecord(stateDirectory);

      const failure = await Effect.runPromise(Effect.flip(control.tapButton(input)));

      expect(failure).toBeInstanceOf(TelegramFixtureInputRefused);
      expect(failure).toMatchObject({ reason });
      const after = await readRecord(stateDirectory);
      expect(after.updates).toEqual(before.updates);
      expect(after.callbackQueries).toEqual([]);
    },
  );

  it.each([
    ['no callback_query_id', { text: 'Approved' }],
    ['an answer text over 200 characters', { callback_query_id: 'any', text: 'a'.repeat(201) }],
  ] as const)(
    'answers answerCallbackQuery with %s with 400 and answers no query',
    async (_case, parameters) => {
      const { fixture, control, stateDirectory } = await decisionMessageFixture();
      const { callbackQueryId } = await Effect.runPromise(
        control.tapButton({ user: 'enrolled', message: decisionMessageKey, button: 'Approve' }),
      );

      const response = await sendJson(
        fixture,
        answerCallbackQuery(
          'callback_query_id' in parameters
            ? { ...parameters, callback_query_id: callbackQueryId }
            : parameters,
        ),
      );

      expect(response).toMatchObject({
        status: 400,
        body: {
          ok: false,
          error_code: 400,
          description: matching.stringMatching(/^Bad Request: /),
        },
      });
      expect((await readRecord(stateDirectory)).callbackQueries).toMatchObject([
        { answered: false },
      ]);
    },
  );
});

const webhookConflict = {
  ok: false,
  error_code: 409,
  description:
    "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first",
};
const pollerConflict = {
  ok: false,
  error_code: 409,
  description:
    'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running',
};
const webhookUrl = 'https://hooks.example/telegram/7770001';

const webhookUrlOf = async (fixture: TelegramFixture) =>
  z
    .object({ url: z.string() })
    .parse(resultOf((await sendJson(fixture, telegramRequest({ method: 'getWebhookInfo' }))).body))
    .url;

describe('Telegram fixture configured faults and conditions', () => {
  it('answers the configured sendMessage occurrence with 429 and retry_after, applies nothing for it, and serves the next occurrence', async () => {
    const { fixture, stateDirectory } = await startedFixture({
      overrides: {
        faults: [
          { method: 'sendMessage', occurrence: 2, kind: 'status_429', retryAfterSeconds: 7 },
        ],
      },
    });
    const message = (text: string) => sendMessage({ chat_id: enrolledUser.id, text });

    const responses = [
      await sendJson(fixture, message('first')),
      await sendJson(fixture, message('second')),
      await sendJson(fixture, message('third')),
    ];

    expect(responses.map(({ status }) => status)).toEqual([200, 429, 200]);
    expect(responses[1]?.body).toEqual({
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 7',
      parameters: { retry_after: 7 },
    });
    const record = await readRecord(stateDirectory);
    expect(record.messages.map(({ messageId, text }) => ({ messageId, text }))).toEqual([
      { messageId: 2, text: 'first' },
      { messageId: 3, text: 'third' },
    ]);
    expect(record.requests.map(({ status, fault }) => ({ status, fault }))).toEqual([
      { status: 200, fault: null },
      { status: 429, fault: 'status_429' },
      { status: 200, fault: null },
    ]);
    expect(record.faultUses).toEqual([{ faultIndex: 0, requestSequence: 2 }]);
  });

  it('applies a sendMessage whose response the configuration drops and fails the request as uncertain with a reset', async () => {
    const { fixture, stateDirectory } = await startedFixture({
      overrides: { faults: [{ method: 'sendMessage', occurrence: 1, kind: 'drop_response' }] },
    });

    const failure = await Effect.runPromise(
      Effect.flip(
        fixture.transport.send(sendMessage({ chat_id: enrolledUser.id, text: 'Proposal waiting' })),
      ),
    );
    const retried = await sendJson(
      fixture,
      sendMessage({ chat_id: enrolledUser.id, text: 'Proposal waiting' }),
    );

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'reset', host: 'api.telegram.org' });
    expect(resultOf(retried.body)).toMatchObject({ message_id: 3 });
    const record = await readRecord(stateDirectory);
    expect(record.messages.map(({ messageId }) => messageId)).toEqual([2, 3]);
    expect(record.requests.map(({ status, fault }) => ({ status, fault }))).toEqual([
      { status: null, fault: 'drop_response' },
      { status: 200, fault: null },
    ]);
  });

  it('confirms the offset that a getUpdates with a dropped response carried', async () => {
    const { fixture, control, stateDirectory } = await openFixtureWithControl({
      overrides: { faults: [{ method: 'getUpdates', occurrence: 1, kind: 'drop_response' }] },
    });
    await Effect.runPromise(control.sendStart({ user: 'enrolled', payload: startCode }));

    const failure = await Effect.runPromise(
      Effect.flip(fixture.transport.send(getUpdates({ offset: 2 }))),
    );

    expect(failure).toMatchObject({ _tag: 'ProviderTransportUncertain', reason: 'reset' });
    expect((await readRecord(stateDirectory)).updates).toMatchObject([{ confirmed: true }]);
  });

  it('sets a webhook from its getUpdates occurrence on, so getUpdates answers 409 and getWebhookInfo reports the URL until the configured delete', async () => {
    const { fixture, stateDirectory } = await openFixture({
      overrides: {
        faults: [
          { method: 'getUpdates', occurrence: 2, kind: 'webhook_set', url: webhookUrl },
          { method: 'getWebhookInfo', occurrence: 2, kind: 'webhook_delete' },
        ],
      },
    });

    const firstPoll = await sendJson(fixture, getUpdates());
    const conflictedPoll = await sendJson(fixture, getUpdates());
    const urlWhileSet = await webhookUrlOf(fixture);
    const stillConflicted = await sendJson(fixture, getUpdates());
    const conditionsWhileSet = (await readRecord(stateDirectory)).conditions;
    const urlAfterDelete = await webhookUrlOf(fixture);
    const resumedPoll = await sendJson(fixture, getUpdates());

    expect(firstPoll.status).toBe(200);
    expect(conflictedPoll).toMatchObject({ status: 409, body: webhookConflict });
    expect(urlWhileSet).toBe(webhookUrl);
    expect(stillConflicted).toMatchObject({ status: 409, body: webhookConflict });
    expect(conditionsWhileSet).toEqual({ webhookUrl, competingPoller: false });
    expect(urlAfterDelete).toBe('');
    expect(resumedPoll.status).toBe(200);
    const record = await readRecord(stateDirectory);
    expect(record.conditions).toEqual({ webhookUrl: null, competingPoller: false });
    expect(record.faultUses).toEqual([
      { faultIndex: 0, requestSequence: 2 },
      { faultIndex: 1, requestSequence: 5 },
    ]);
  });

  it('sets a webhook through the control at the moment a scenario chooses, so getUpdates answers 409 and getWebhookInfo reports the URL until the control deletes it, with no configured fault', async () => {
    const { fixture, control, stateDirectory } = await openFixtureWithControl();

    const beforeSet = await sendJson(fixture, getUpdates());
    await Effect.runPromise(control.setWebhook({ url: webhookUrl }));
    const conflictedPoll = await sendJson(fixture, getUpdates());
    const urlWhileSet = await webhookUrlOf(fixture);
    const conditionsWhileSet = (await readRecord(stateDirectory)).conditions;
    await Effect.runPromise(control.deleteWebhook());
    const urlAfterDelete = await webhookUrlOf(fixture);
    const resumedPoll = await sendJson(fixture, getUpdates());

    expect(beforeSet.status).toBe(200);
    expect(conflictedPoll).toMatchObject({ status: 409, body: webhookConflict });
    expect(urlWhileSet).toBe(webhookUrl);
    expect(conditionsWhileSet).toEqual({ webhookUrl, competingPoller: false });
    expect(urlAfterDelete).toBe('');
    expect(resumedPoll.status).toBe(200);
    expect((await readRecord(stateDirectory)).faultUses).toEqual([]);
  });

  it.each([
    {
      condition: 'a webhook set through the control',
      faults: [],
      begin: (control: TelegramFixtureControl) =>
        Effect.runPromise(control.setWebhook({ url: webhookUrl })),
      conflict: webhookConflict,
    },
    {
      condition: 'a competing poller started by another request',
      faults: [{ method: 'getWebhookInfo', occurrence: 1, kind: 'competing_poller_start' }],
      begin: async (_control: TelegramFixtureControl, fixture: TelegramFixture) => {
        await sendJson(fixture, telegramRequest({ method: 'getWebhookInfo' }));
      },
      conflict: pollerConflict,
    },
  ] satisfies {
    condition: string;
    faults: TelegramFixtureConfigurationInput['faults'];
    begin: (control: TelegramFixtureControl, fixture: TelegramFixture) => Promise<void>;
    conflict: unknown;
  }[])(
    'answers a long poll that was already waiting with the 409 conflict as soon as $condition, as a new getUpdates would be answered',
    async ({ faults, begin, conflict }) => {
      const { fixture, control, stateDirectory } = await openFixtureWithControl({
        overrides: { faults },
      });
      const poll = Effect.runFork(
        fixture.transport.send(getUpdates({ timeout: 30 }, { timeoutMilliseconds: 40_000 })),
      );
      await vi.waitFor(async () => {
        expect((await readRecord(stateDirectory)).requests).toMatchObject([
          { method: 'getUpdates', status: null },
        ]);
      }, waitForStorage);

      const started = performance.now();
      await begin(control, fixture);
      const response = await Effect.runPromise(Fiber.join(poll));

      expect(performance.now() - started).toBeLessThan(10_000);
      expect({
        status: response.status,
        body: z.unknown().parse(JSON.parse(response.body)),
      }).toEqual({
        status: 409,
        body: conflict,
      });
      expect(
        (await readRecord(stateDirectory)).requests.filter(({ method }) => method === 'getUpdates'),
      ).toMatchObject([{ status: 409 }]);
    },
  );

  it('runs a competing poller from its start occurrence to its stop occurrence, answering getUpdates with 409 and confirming no update meanwhile', async () => {
    const { fixture, control, stateDirectory } = await openFixtureWithControl({
      overrides: {
        faults: [
          { method: 'getUpdates', occurrence: 2, kind: 'competing_poller_start' },
          { method: 'getUpdates', occurrence: 4, kind: 'competing_poller_stop' },
        ],
      },
    });
    await Effect.runPromise(control.sendStart({ user: 'enrolled', payload: startCode }));

    const responses = [
      await sendJson(fixture, getUpdates()),
      await sendJson(fixture, getUpdates({ offset: 2 })),
      await sendJson(fixture, getUpdates({ offset: 2 })),
    ];
    const updatesDuringConflict = (await readRecord(stateDirectory)).updates;
    const webhookDuringConflict = await webhookUrlOf(fixture);
    responses.push(await sendJson(fixture, getUpdates({ offset: 2 })));

    expect(responses.map(({ status }) => status)).toEqual([200, 409, 409, 200]);
    expect(responses[1]?.body).toEqual(pollerConflict);
    expect(updatesDuringConflict).toMatchObject([{ confirmed: false }]);
    expect(webhookDuringConflict).toBe('');
    expect((await readRecord(stateDirectory)).updates).toMatchObject([{ confirmed: true }]);
  });

  it('fires a condition on the first authorized request at or after its occurrence and never fires a response fault whose occurrence was unauthorized', async () => {
    const token = botToken();
    const rejectedHandle = `mcr_${'b2'.repeat(16)}`;
    const { fixture, stateDirectory } = await openFixture({
      token,
      entries: {
        [telegramHandle]: telegramEntry(token),
        [rejectedHandle]: telegramEntry(botToken()),
      },
      overrides: {
        faults: [
          { method: 'getMe', occurrence: 1, kind: 'status_429', retryAfterSeconds: 3 },
          { method: 'getUpdates', occurrence: 1, kind: 'webhook_set', url: webhookUrl },
        ],
      },
    });
    const rejected = { credential: { kind: 'opaque_bearer', handle: rejectedHandle } } as const;

    const statuses = [
      (await send(fixture, telegramRequest({ method: 'getMe', ...rejected }))).status,
      (await send(fixture, telegramRequest({ method: 'getMe' }))).status,
      (await send(fixture, getUpdates({}, rejected))).status,
      (await send(fixture, getUpdates())).status,
    ];

    expect(statuses).toEqual([401, 200, 401, 409]);
    expect((await readRecord(stateDirectory)).faultUses).toEqual([
      { faultIndex: 1, requestSequence: 4 },
    ]);
  });
});

describe('Telegram fixture durability and secrecy', () => {
  it('continues method occurrences, message IDs, pending updates, and conditions after a close and reopen on the same state directory', async () => {
    const stateDirectory = newStateDirectory();
    const token = botToken();
    const overrides: Partial<TelegramFixtureConfigurationInput> = {
      faults: [
        { method: 'sendMessage', occurrence: 2, kind: 'status_429', retryAfterSeconds: 2 },
        { method: 'getUpdates', occurrence: 1, kind: 'webhook_set', url: webhookUrl },
      ],
    };
    const first = await openFixtureWithControl({ stateDirectory, token, overrides });
    await Effect.runPromise(first.control.sendStart({ user: 'enrolled', payload: startCode }));
    const firstSend = await sendJson(
      first.fixture,
      sendMessage({ chat_id: enrolledUser.id, text: 'one' }),
    );
    const firstPoll = await sendJson(first.fixture, getUpdates());
    await Effect.runPromise(first.fixture.close());
    await Effect.runPromise(first.control.close());
    openFixtures.splice(openFixtures.indexOf(first.fixture), 1);
    openControls.splice(openControls.indexOf(first.control), 1);

    const second = await openFixtureWithControl({ stateDirectory, token, overrides });
    const throttled = await sendJson(
      second.fixture,
      sendMessage({ chat_id: enrolledUser.id, text: 'two' }),
    );
    const afterThrottle = await sendJson(
      second.fixture,
      sendMessage({ chat_id: enrolledUser.id, text: 'three' }),
    );
    const secondPoll = await sendJson(second.fixture, getUpdates());
    const webhook = await webhookUrlOf(second.fixture);

    expect(resultOf(firstSend.body)).toMatchObject({ message_id: 2 });
    expect(firstPoll.status).toBe(409);
    expect(throttled.status).toBe(429);
    expect(resultOf(afterThrottle.body)).toMatchObject({ message_id: 3 });
    expect(secondPoll.status).toBe(409);
    expect(webhook).toBe(webhookUrl);
    const record = await readRecord(stateDirectory);
    expect(record.counters).toMatchObject({ sendMessage: 3, getUpdates: 2, getWebhookInfo: 1 });
    expect(record.updates).toMatchObject([{ updateId: 1, confirmed: false }]);
    expect(record.faultUses).toEqual([
      { faultIndex: 1, requestSequence: 2 },
      { faultIndex: 0, requestSequence: 3 },
    ]);
  });

  it('writes neither an accepted nor a rejected bot token to its state file, its record, or the errors it returns', async () => {
    const token = botToken();
    const rejectedToken = botToken();
    const rejectedHandle = `mcr_${'c3'.repeat(16)}`;
    const { fixture, control, stateDirectory } = await openFixtureWithControl({
      token,
      entries: {
        [telegramHandle]: telegramEntry(token),
        [rejectedHandle]: telegramEntry(rejectedToken),
      },
      overrides: { faults: [{ method: 'editMessageText', occurrence: 1, kind: 'drop_response' }] },
    });

    await send(fixture, telegramRequest({ method: 'getMe' }));
    await send(
      fixture,
      telegramRequest({
        method: 'getMe',
        credential: { kind: 'opaque_bearer', handle: rejectedHandle },
      }),
    );
    await send(fixture, telegramRequest({ method: 'getWebhookInfo' }));
    await Effect.runPromise(control.sendStart({ user: 'enrolled', payload: startCode }));
    await send(fixture, getUpdates());
    await send(
      fixture,
      sendMessage({
        chat_id: enrolledUser.id,
        text: 'Proposal waiting',
        reply_markup: decisionKeyboard,
      }),
    );
    await Effect.runPromise(
      control.tapButton({ user: 'enrolled', message: decisionMessageKey, button: 'Approve' }),
    );
    const [tap] = updatesOf((await sendJson(fixture, getUpdates({ offset: 2 }))).body).map(
      callbackQueryOf,
    );
    await send(
      fixture,
      answerCallbackQuery({ callback_query_id: String(tap?.id), text: 'Approved' }),
    );
    const errors = [
      await Effect.runPromise(
        Effect.flip(
          fixture.transport.send(
            editMessageText({
              chat_id: enrolledUser.id,
              message_id: 2,
              text: 'Approved',
              reply_markup: { inline_keyboard: [] },
            }),
          ),
        ),
      ),
      await Effect.runPromise(
        Effect.flip(
          fixture.transport.send(
            telegramRequest({ method: 'getMe', credential: { kind: 'none' } }),
          ),
        ),
      ),
    ];
    const stateFiles = readdirSync(stateDirectory).map((file) =>
      readFileSync(path.join(stateDirectory, file)).toString('latin1'),
    );
    const record = await readRecord(stateDirectory);

    expect(stateFiles.length).toBeGreaterThan(0);
    for (const secret of [
      token,
      token.split(':')[1] ?? token,
      rejectedToken,
      rejectedToken.split(':')[1] ?? rejectedToken,
    ]) {
      for (const stateFile of stateFiles) {
        expect(stateFile.includes(secret)).toBe(false);
      }
      expect(JSON.stringify(record)).not.toContain(secret);
      for (const error of errors) {
        expect(
          `${inspect(error, { depth: null, showHidden: true })}${JSON.stringify(error)}`,
        ).not.toContain(secret);
      }
    }
  });

  it('fails a request as a defect and rolls back its message, message ID, and occurrence when a storage fault stops the request log write', async () => {
    const { fixture, stateDirectory } = await startedFixture({
      overrides: {
        faults: [
          { method: 'sendMessage', occurrence: 2, kind: 'status_429', retryAfterSeconds: 1 },
        ],
      },
    });
    const database = new Database(path.join(stateDirectory, 'verification-telegram.sqlite'));
    try {
      database.exec(
        "CREATE TRIGGER fixture_log_fault BEFORE INSERT ON telegram_requests BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const exit = await Effect.runPromiseExit(
        fixture.transport.send(sendMessage({ chat_id: enrolledUser.id, text: 'Proposal waiting' })),
      );

      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      const record = await readRecord(stateDirectory);
      expect(record.messages).toEqual([]);
      expect(record.requests).toEqual([]);
      expect(record.counters.sendMessage).toBe(0);
      database.exec('DROP TRIGGER fixture_log_fault');
    } finally {
      database.close();
    }
    const retried = await sendJson(
      fixture,
      sendMessage({ chat_id: enrolledUser.id, text: 'Proposal waiting' }),
    );
    expect(resultOf(retried.body)).toMatchObject({ message_id: 2 });
  });

  it('fails a start message as a defect and keeps no chat, message ID, or update when a storage fault stops the update write', async () => {
    const { fixture, control, stateDirectory } = await openFixtureWithControl();
    const database = new Database(path.join(stateDirectory, 'verification-telegram.sqlite'));
    try {
      database.exec(
        "CREATE TRIGGER fixture_update_fault BEFORE INSERT ON telegram_updates BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const exit = await Effect.runPromiseExit(
        control.sendStart({ user: 'enrolled', payload: startCode }),
      );

      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      database.exec('DROP TRIGGER fixture_update_fault');
    } finally {
      database.close();
    }
    const unstarted = await sendJson(
      fixture,
      sendMessage({ chat_id: enrolledUser.id, text: 'Hello' }),
    );
    const started = await Effect.runPromise(
      control.sendStart({ user: 'enrolled', payload: startCode }),
    );

    expect(unstarted.status).toBe(403);
    expect(started).toEqual({ updateId: 1, chatId: enrolledUser.id, messageId: 1 });
    expect((await readRecord(stateDirectory)).updates).toHaveLength(1);
  });
});
