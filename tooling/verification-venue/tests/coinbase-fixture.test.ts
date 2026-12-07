import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  type ProviderHttpRequest,
} from '@stendar/control/resources';
import {
  CoinbaseFixtureConfigurationSchema,
  CoinbaseFixtureUnavailable,
  openCoinbaseFixture,
  readCoinbaseFixtureOrders,
  readCoinbaseFixtureRecord,
  type CoinbaseFixture,
  type CoinbaseFixtureConfigurationInput,
} from '@stendar/verification-venue/coinbase';
import Database from 'better-sqlite3-multiple-ciphers';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { matching } from '../../../tests/matchers.js';

const waitForStorage = { timeout: 10_000 };

const fixtureHost = 'coinbase.verification.invalid';
const keyPermissionsPath = '/api/v3/brokerage/key_permissions';
const accountsPath = '/api/v3/brokerage/accounts';
const recordPortfolioUuid = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';
const fixtureNow = new Date('2026-10-20T12:00:00.000Z');
const fixtureNowSeconds = fixtureNow.getTime() / 1000;
const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const balanceAmount = z.object({ value: z.string(), currency: z.string() }).strict();
const accountsPage = z
  .object({
    accounts: z.array(
      z
        .object({
          uuid: z.string(),
          name: z.string(),
          currency: z.string(),
          available_balance: balanceAmount,
          default: z.boolean(),
          active: z.boolean(),
          created_at: z.string(),
          updated_at: z.string(),
          type: z.string(),
          ready: z.boolean(),
          hold: balanceAmount,
          retail_portfolio_id: z.string(),
          platform: z.string(),
        })
        .strict(),
    ),
    has_next: z.boolean(),
    cursor: z.string(),
    size: z.number(),
  })
  .strict();

interface SyntheticKey {
  readonly keyName: string;
  readonly publicKeyPem: string;
  readonly privateKey: KeyObject;
}

const generateSyntheticKey = (): SyntheticKey => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    keyName: `organizations/${randomUUID()}/apiKeys/${randomUUID()}`,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
};

const base64UrlJson = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const signToken = ({
  key,
  uri,
  kid = key.keyName,
  nbf = fixtureNowSeconds,
  exp = fixtureNowSeconds + 120,
}: {
  readonly key: SyntheticKey;
  readonly uri: string;
  readonly kid?: string;
  readonly nbf?: number;
  readonly exp?: number;
}): string => {
  const header = base64UrlJson({
    alg: 'ES256',
    kid,
    nonce: randomBytes(16).toString('hex'),
    typ: 'JWT',
  });
  const claims = base64UrlJson({ iss: 'cdp', sub: kid, nbf, exp, uri });
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${header}.${claims}.${signature.toString('base64url')}`;
};

const fixtureRequest = ({
  key,
  path: requestPath,
  query = [],
  method = 'GET',
  rail = 'verification_fixture',
  host = fixtureHost,
  token,
}: {
  readonly key: SyntheticKey;
  readonly path: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly method?: ProviderHttpRequest['method'];
  readonly rail?: Extract<
    ProviderHttpRequest['destination'],
    { readonly kind: 'connector_rail' }
  >['rail'];
  readonly host?: string;
  readonly token?: string;
}): ProviderHttpRequest => ({
  destination: { kind: 'connector_rail', rail, host },
  method,
  path: requestPath,
  pathTemplate: requestPath,
  query,
  headers: {
    authorization: `Bearer ${token ?? signToken({ key, uri: `${method} ${fixtureHost}${requestPath}` })}`,
    'content-type': 'application/json',
  },
  body: null,
  timeoutMilliseconds: 10_000,
  credential: { kind: 'caller_signed' },
});

const stateDirectories: string[] = [];
const openFixtures: CoinbaseFixture[] = [];

afterEach(async () => {
  for (const fixture of openFixtures.splice(0)) {
    await Effect.runPromise(fixture.close());
  }
  for (const directory of stateDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const newStateDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-coinbase-fixture-'));
  stateDirectories.push(directory);
  return directory;
};

const fixtureConfiguration = (
  keys: readonly SyntheticKey[],
  overrides: Partial<CoinbaseFixtureConfigurationInput> = {},
) =>
  CoinbaseFixtureConfigurationSchema.parse({
    keys: keys.map(({ keyName, publicKeyPem }) => ({ keyName, publicKeyPem })),
    portfolio: { uuid: recordPortfolioUuid, type: 'DEFAULT' },
    permissions: { canView: true, canTrade: true, canTransfer: false },
    balances: [[{ currency: 'USD', available: '1250.50', hold: '0' }]],
    ...overrides,
  });

const openFixture = async ({
  stateDirectory = newStateDirectory(),
  keys,
  overrides,
  clock = () => fixtureNow,
}: {
  readonly stateDirectory?: string;
  readonly keys: readonly SyntheticKey[];
  readonly overrides?: Partial<CoinbaseFixtureConfigurationInput>;
  readonly clock?: () => Date;
}) => {
  const fixture = await Effect.runPromise(
    openCoinbaseFixture({
      stateDirectory,
      configuration: fixtureConfiguration(keys, overrides),
      clock,
    }),
  );
  openFixtures.push(fixture);
  return { fixture, stateDirectory };
};

const send = (fixture: CoinbaseFixture, request: ProviderHttpRequest) =>
  Effect.runPromise(fixture.transport.send(request));

const readRecord = (stateDirectory: string) =>
  Effect.runPromise(readCoinbaseFixtureRecord(stateDirectory));

describe('Coinbase fixture source boundary', () => {
  const fixtureSourceDirectory = path.resolve(import.meta.dirname, '../src/coinbase');
  const allowedExternalSpecifiers: ReadonlySet<string> = new Set([
    'node:crypto',
    'node:fs',
    'node:path',
    'better-sqlite3-multiple-ciphers',
    'effect',
    'zod',
    '@stendar/control/resources',
  ]);
  const importedSpecifier = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;

  it('imports only node:crypto, node:fs, node:path, better-sqlite3-multiple-ciphers, effect, zod, the control resources contract, and other fixture sources, so no production Coinbase, connections, or local-runtime code reaches it', () => {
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

describe('Coinbase fixture configuration', () => {
  const validInput = (): Record<string, unknown> => {
    const key = generateSyntheticKey();
    return {
      keys: [{ keyName: key.keyName, publicKeyPem: key.publicKeyPem }],
      portfolio: { uuid: recordPortfolioUuid, type: 'DEFAULT' },
      permissions: { canView: true, canTrade: false, canTransfer: false },
      balances: [[{ currency: 'USD', available: '1250.50', hold: '0' }]],
    };
  };

  it('accepts a configuration with run-time keys and defaults the page size to 250 and the faults to none', () => {
    const parsed = CoinbaseFixtureConfigurationSchema.parse(validInput());

    expect(parsed.pageSize).toBe(250);
    expect(parsed.faults).toEqual([]);
  });

  const publicKeyPem = (type: 'ec' | 'ed25519', namedCurve?: string): string =>
    (type === 'ec'
      ? generateKeyPairSync('ec', { namedCurve: namedCurve ?? 'P-256' }).publicKey
      : generateKeyPairSync('ed25519').publicKey
    )
      .export({ type: 'spki', format: 'pem' })
      .toString();
  const firstKey = (input: Record<string, unknown>) =>
    z.array(z.object({ keyName: z.string(), publicKeyPem: z.string() })).parse(input.keys)[0];

  const rejectedConfigurations: ReadonlyArray<
    readonly [string, (input: Record<string, unknown>) => Record<string, unknown>]
  > = [
    ['an unknown top-level field', (input) => ({ ...input, baseUrl: 'https://api.coinbase.com' })],
    ['no keys', (input) => ({ ...input, keys: [] })],
    [
      'five keys',
      (input) => ({
        ...input,
        keys: Array.from({ length: 5 }, () => {
          const key = generateSyntheticKey();
          return { keyName: key.keyName, publicKeyPem: key.publicKeyPem };
        }),
      }),
    ],
    [
      'two keys with the same key name',
      (input) => ({
        ...input,
        keys: [
          firstKey(input),
          { keyName: firstKey(input)?.keyName, publicKeyPem: publicKeyPem('ec') },
        ],
      }),
    ],
    [
      'a public key that is not PEM',
      (input) => ({
        ...input,
        keys: [{ keyName: firstKey(input)?.keyName, publicKeyPem: 'not a key' }],
      }),
    ],
    [
      'a P-384 public key',
      (input) => ({
        ...input,
        keys: [{ keyName: firstKey(input)?.keyName, publicKeyPem: publicKeyPem('ec', 'P-384') }],
      }),
    ],
    [
      'an Ed25519 public key',
      (input) => ({
        ...input,
        keys: [{ keyName: firstKey(input)?.keyName, publicKeyPem: publicKeyPem('ed25519') }],
      }),
    ],
    [
      'a portfolio UUID that is a bare 20-character token',
      (input) => ({ ...input, portfolio: { uuid: 'a'.repeat(20), type: 'DEFAULT' } }),
    ],
    [
      'an upper-case portfolio UUID',
      (input) => ({
        ...input,
        portfolio: { uuid: recordPortfolioUuid.toUpperCase(), type: 'DEFAULT' },
      }),
    ],
    ['no balance snapshots', (input) => ({ ...input, balances: [] })],
    [
      'an amount in exponent form',
      (input) => ({ ...input, balances: [[{ currency: 'USD', available: '1e3', hold: '0' }]] }),
    ],
    [
      'a negative amount',
      (input) => ({ ...input, balances: [[{ currency: 'USD', available: '1', hold: '-1' }]] }),
    ],
    [
      'a currency that appears twice in one snapshot',
      (input) => ({
        ...input,
        balances: [
          [
            { currency: 'USD', available: '1', hold: '0' },
            { currency: 'USD', available: '2', hold: '0' },
          ],
        ],
      }),
    ],
    ['a page size above the Coinbase maximum of 250', (input) => ({ ...input, pageSize: 251 })],
    [
      'an occurrence of zero',
      (input) => ({ ...input, faults: [{ endpoint: 'accounts', occurrence: 0, kind: 'hold' }] }),
    ],
    [
      'a page on a key-permissions fault',
      (input) => ({
        ...input,
        faults: [{ endpoint: 'key_permissions', occurrence: 1, page: 1, kind: 'status_500' }],
      }),
    ],
    [
      'a portfolio change on the accounts endpoint',
      (input) => ({
        ...input,
        portfolio: {
          uuid: recordPortfolioUuid,
          type: 'DEFAULT',
          changedPortfolioUuid: randomUUID(),
        },
        faults: [{ endpoint: 'accounts', occurrence: 1, kind: 'portfolio_change' }],
      }),
    ],
    [
      'a portfolio change without a changed portfolio UUID',
      (input) => ({
        ...input,
        faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'portfolio_change' }],
      }),
    ],
  ];

  it.each(rejectedConfigurations)('rejects a configuration with %s', (_case, mutate) => {
    expect(CoinbaseFixtureConfigurationSchema.safeParse(mutate(validInput())).success).toBe(false);
  });
});

describe('Coinbase protocol fixture', () => {
  it('answers a correctly signed key-permissions request with the configured portfolio and permissions in the record format and logs one verified request', async () => {
    const key = generateSyntheticKey();
    const { fixture, stateDirectory } = await openFixture({ keys: [key] });

    const response = await send(fixture, fixtureRequest({ key, path: keyPermissionsPath }));

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      can_view: true,
      can_trade: true,
      can_transfer: false,
      portfolio_uuid: recordPortfolioUuid,
      portfolio_type: 'DEFAULT',
    });
    const record = await readRecord(stateDirectory);
    expect(record.requests).toEqual([
      {
        sequence: 1,
        endpoint: 'key_permissions',
        method: 'GET',
        path: keyPermissionsPath,
        query: [],
        kid: key.keyName,
        jwtVerified: true,
        status: 200,
        fault: null,
        receivedAt: fixtureNow.toISOString(),
      },
    ]);
  });

  it('pages accounts by the record cursor format and starts the next balance snapshot on the next request without a cursor', async () => {
    const key = generateSyntheticKey();
    const firstSnapshot = [
      { currency: 'USD', available: '1250.50', hold: '0' },
      { currency: 'BTC', available: '0.015', hold: '0.001' },
      { currency: 'USDC', available: '300.00', hold: '0' },
      { currency: 'ETH', available: '2.5000', hold: '0.0100' },
      { currency: 'SOL', available: '12', hold: '0' },
    ];
    const secondSnapshot = [{ currency: 'USD', available: '1300.00', hold: '0' }];
    const { fixture, stateDirectory } = await openFixture({
      keys: [key],
      overrides: { pageSize: 2, balances: [firstSnapshot, secondSnapshot] },
    });
    const readPage = async (cursor?: string) => {
      const response = await send(
        fixture,
        fixtureRequest({
          key,
          path: accountsPath,
          query:
            cursor === undefined
              ? [['limit', '250']]
              : [
                  ['limit', '250'],
                  ['cursor', cursor],
                ],
        }),
      );
      expect(response.status).toBe(200);
      return accountsPage.parse(JSON.parse(response.body));
    };

    const firstPage = await readPage();
    const secondPage = await readPage(firstPage.cursor);
    const thirdPage = await readPage(secondPage.cursor);
    const nextSnapshot = await readPage();

    expect(
      [firstPage, secondPage, thirdPage].map(({ has_next, cursor, size }) => ({
        has_next,
        cursor,
        size,
      })),
    ).toEqual([
      { has_next: true, cursor: '789100', size: 2 },
      { has_next: true, cursor: '789101', size: 2 },
      { has_next: false, cursor: '', size: 1 },
    ]);
    const accounts = [firstPage, secondPage, thirdPage].flatMap((page) => page.accounts);
    expect(
      accounts.map(({ currency, available_balance, hold }) => ({
        currency,
        available: available_balance,
        hold,
      })),
    ).toEqual(
      firstSnapshot.map(({ currency, available, hold }) => ({
        currency,
        available: { value: available, currency },
        hold: { value: hold, currency },
      })),
    );
    expect(accounts[0]).toEqual({
      uuid: matching.stringMatching(canonicalUuid),
      name: 'USD Wallet',
      currency: 'USD',
      available_balance: { value: '1250.50', currency: 'USD' },
      default: true,
      active: true,
      created_at: '2026-01-05T10:00:00Z',
      updated_at: '2026-10-01T09:30:00Z',
      type: 'ACCOUNT_TYPE_FIAT',
      ready: true,
      hold: { value: '0', currency: 'USD' },
      retail_portfolio_id: recordPortfolioUuid,
      platform: 'ACCOUNT_PLATFORM_CONSUMER',
    });
    expect(accounts[1]).toMatchObject({ default: false, type: 'ACCOUNT_TYPE_CRYPTO' });
    expect(new Set(accounts.map(({ uuid }) => uuid)).size).toBe(firstSnapshot.length);
    expect(nextSnapshot).toMatchObject({ has_next: false, cursor: '', size: 1 });
    expect(nextSnapshot.accounts).toEqual([
      {
        ...accounts[0],
        available_balance: { value: '1300.00', currency: 'USD' },
      },
    ]);
    const record = await readRecord(stateDirectory);
    expect(
      record.requests.map(({ endpoint, query, jwtVerified, status }) => ({
        endpoint,
        query,
        jwtVerified,
        status,
      })),
    ).toEqual([
      { endpoint: 'accounts', query: [['limit', '250']], jwtVerified: true, status: 200 },
      {
        endpoint: 'accounts',
        query: [
          ['limit', '250'],
          ['cursor', '789100'],
        ],
        jwtVerified: true,
        status: 200,
      },
      {
        endpoint: 'accounts',
        query: [
          ['limit', '250'],
          ['cursor', '789101'],
        ],
        jwtVerified: true,
        status: 200,
      },
      { endpoint: 'accounts', query: [['limit', '250']], jwtVerified: true, status: 200 },
    ]);
    expect(record.counters).toEqual({ keyPermissions: 0, accounts: 4, snapshotsStarted: 2 });
  });

  it('answers a repeated read of the same balance snapshot with an identical accounts body at a later clock time', async () => {
    const key = generateSyntheticKey();
    let now = fixtureNow;
    const { fixture } = await openFixture({ keys: [key], clock: () => now });
    const readBody = async () => {
      const exp = now.getTime() / 1000 + 120;
      const token = signToken({
        key,
        uri: `GET ${fixtureHost}${accountsPath}`,
        nbf: now.getTime() / 1000,
        exp,
      });
      return (await send(fixture, fixtureRequest({ key, path: accountsPath, token }))).body;
    };

    const first = await readBody();
    now = new Date(fixtureNow.getTime() + 60_000);
    const repeated = await readBody();

    expect(repeated).toBe(first);
  });

  it('verifies a token from either of two configured keys and logs the kid that signed it', async () => {
    const firstKey = generateSyntheticKey();
    const secondKey = generateSyntheticKey();
    const { fixture, stateDirectory } = await openFixture({ keys: [firstKey, secondKey] });

    const responses = [
      await send(fixture, fixtureRequest({ key: firstKey, path: keyPermissionsPath })),
      await send(fixture, fixtureRequest({ key: secondKey, path: keyPermissionsPath })),
    ];

    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    const record = await readRecord(stateDirectory);
    expect(record.requests.map(({ kid, jwtVerified }) => ({ kid, jwtVerified }))).toEqual([
      { kid: firstKey.keyName, jwtVerified: true },
      { kid: secondKey.keyName, jwtVerified: true },
    ]);
  });

  it.each([
    ['the live rail', { rail: 'live_rail' }, 'rail_not_allowed', fixtureHost],
    ['another host', { host: 'api.coinbase.com' }, 'host_not_allowed', 'api.coinbase.com'],
  ] as const)(
    'refuses a request for %s as not sent and records no received request',
    async (_case, target, reason, host) => {
      const key = generateSyntheticKey();
      const { fixture, stateDirectory } = await openFixture({ keys: [key] });

      const failure = await Effect.runPromise(
        Effect.flip(
          fixture.transport.send(fixtureRequest({ key, path: keyPermissionsPath, ...target })),
        ),
      );

      expect(failure).toBeInstanceOf(ProviderTransportNotSent);
      expect(failure).toMatchObject({ reason, host });
      expect(await readRecord(stateDirectory)).toEqual({
        requests: [],
        counters: { keyPermissions: 0, accounts: 0, snapshotsStarted: 0 },
      });
    },
  );

  it('answers an unrouted request and an accounts cursor that names no page with the 404 error body', async () => {
    const key = generateSyntheticKey();
    const { fixture, stateDirectory } = await openFixture({
      keys: [key],
      overrides: {
        pageSize: 1,
        balances: [
          [
            { currency: 'USD', available: '1', hold: '0' },
            { currency: 'BTC', available: '1', hold: '0' },
          ],
        ],
      },
    });
    const cursorRequest = (cursor: string) =>
      fixtureRequest({ key, path: accountsPath, query: [['cursor', cursor]] });

    const responses = [
      await send(fixture, cursorRequest('789100')),
      await send(fixture, fixtureRequest({ key, path: '/api/v3/brokerage/portfolios' })),
      await send(fixture, fixtureRequest({ key, path: keyPermissionsPath, method: 'POST' })),
      await send(fixture, fixtureRequest({ key, path: accountsPath })),
      await send(fixture, cursorRequest('789101')),
      await send(fixture, cursorRequest('789099')),
      await send(fixture, cursorRequest('next')),
    ];

    expect(responses.map(({ status }) => status)).toEqual([404, 404, 404, 200, 404, 404, 404]);
    expect(
      responses.filter(({ status }) => status === 404).map(({ body }): unknown => JSON.parse(body)),
    ).toEqual(
      Array.from({ length: 6 }, () => ({
        error: 'not_found',
        code: 404,
        message: 'Not Found',
        details: [],
      })),
    );
    const record = await readRecord(stateDirectory);
    expect(record.requests.map(({ endpoint, jwtVerified }) => ({ endpoint, jwtVerified }))).toEqual(
      [
        { endpoint: 'accounts', jwtVerified: true },
        { endpoint: null, jwtVerified: true },
        { endpoint: null, jwtVerified: true },
        { endpoint: 'accounts', jwtVerified: true },
        { endpoint: 'accounts', jwtVerified: true },
        { endpoint: 'accounts', jwtVerified: true },
        { endpoint: 'accounts', jwtVerified: true },
      ],
    );
    expect(record.counters.snapshotsStarted).toBe(1);
  });

  it('continues the endpoint and snapshot counters and keeps every logged request after a close and reopen on the same state directory', async () => {
    const key = generateSyntheticKey();
    const stateDirectory = newStateDirectory();
    const overrides: Partial<CoinbaseFixtureConfigurationInput> = {
      balances: [
        [{ currency: 'USD', available: '1.00', hold: '0' }],
        [{ currency: 'USD', available: '2.00', hold: '0' }],
        [{ currency: 'USD', available: '3.00', hold: '0' }],
      ],
      faults: [{ endpoint: 'key_permissions', occurrence: 2, kind: 'status_500' }],
    };
    const readSession = async (fixture: CoinbaseFixture) => ({
      keyPermissions: (await send(fixture, fixtureRequest({ key, path: keyPermissionsPath })))
        .status,
      balance: accountsPage
        .parse(JSON.parse((await send(fixture, fixtureRequest({ key, path: accountsPath }))).body))
        .accounts.map(({ available_balance }) => available_balance.value),
    });

    const first = await openFixture({ stateDirectory, keys: [key], overrides });
    const beforeRestart = await readSession(first.fixture);
    await Effect.runPromise(first.fixture.close());
    openFixtures.splice(openFixtures.indexOf(first.fixture), 1);
    const second = await openFixture({ stateDirectory, keys: [key], overrides });
    const afterRestart = await readSession(second.fixture);

    expect(beforeRestart).toEqual({ keyPermissions: 200, balance: ['1.00'] });
    expect(afterRestart).toEqual({ keyPermissions: 500, balance: ['2.00'] });
    const record = await readRecord(stateDirectory);
    expect(
      record.requests.map(({ sequence, endpoint, status }) => ({ sequence, endpoint, status })),
    ).toEqual([
      { sequence: 1, endpoint: 'key_permissions', status: 200 },
      { sequence: 2, endpoint: 'accounts', status: 200 },
      { sequence: 3, endpoint: 'key_permissions', status: 500 },
      { sequence: 4, endpoint: 'accounts', status: 200 },
    ]);
    expect(record.counters).toEqual({ keyPermissions: 2, accounts: 2, snapshotsStarted: 2 });
  });

  it.each([
    ['no authorization header', null],
    ['a Basic authorization scheme', 'Basic dXNlcjpwYXNz'],
    ['a token with two segments', `Bearer ${base64UrlJson({ alg: 'ES256' })}.${base64UrlJson({})}`],
    ['segments that are not JSON', 'Bearer bm90LWpzb24.bm90LWpzb24.c2ln'],
    [
      'a header without a kid',
      `Bearer ${base64UrlJson({ alg: 'ES256' })}.${base64UrlJson({})}.c2ln`,
    ],
  ] as const)(
    'answers a request with %s with 401 and logs it as not verified',
    async (_case, authorization) => {
      const key = generateSyntheticKey();
      const { fixture, stateDirectory } = await openFixture({ keys: [key] });
      const request = fixtureRequest({ key, path: keyPermissionsPath });
      const headers: Readonly<Record<string, string>> =
        authorization === null ? { 'content-type': 'application/json' } : { authorization };

      const response = await send(fixture, { ...request, headers });

      expect(response.status).toBe(401);
      const [logged] = (await readRecord(stateDirectory)).requests;
      expect(logged).toMatchObject({ kid: null, jwtVerified: false, status: 401 });
    },
  );

  it('answers a signature of the wrong length with 401 and logs the token kid as not verified', async () => {
    const key = generateSyntheticKey();
    const { fixture, stateDirectory } = await openFixture({ keys: [key] });
    const [header, claims] = signToken({
      key,
      uri: `GET ${fixtureHost}${keyPermissionsPath}`,
    }).split('.');

    const response = await send(
      fixture,
      fixtureRequest({
        key,
        path: keyPermissionsPath,
        token: `${header}.${claims}.${Buffer.from('short').toString('base64url')}`,
      }),
    );

    expect(response.status).toBe(401);
    const [logged] = (await readRecord(stateDirectory)).requests;
    expect(logged).toMatchObject({ kid: key.keyName, jwtVerified: false, status: 401 });
  });

  it('accepts the authorization header under any letter case', async () => {
    const key = generateSyntheticKey();
    const { fixture } = await openFixture({ keys: [key] });
    const request = fixtureRequest({ key, path: keyPermissionsPath });

    const response = await send(fixture, {
      ...request,
      headers: { Authorization: request.headers.authorization ?? '' },
    });

    expect(response.status).toBe(200);
  });

  it('fails a request as a defect and keeps the log, endpoint counter, and snapshot unchanged when a storage fault stops the request log write', async () => {
    const key = generateSyntheticKey();
    const { fixture, stateDirectory } = await openFixture({
      keys: [key],
      overrides: {
        balances: [
          [{ currency: 'USD', available: '1.00', hold: '0' }],
          [{ currency: 'USD', available: '2.00', hold: '0' }],
        ],
      },
    });
    const database = new Database(path.join(stateDirectory, 'verification-coinbase.sqlite'));
    try {
      database.exec(
        "CREATE TRIGGER fixture_log_fault BEFORE INSERT ON coinbase_requests BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const exit = await Effect.runPromiseExit(
        fixture.transport.send(fixtureRequest({ key, path: accountsPath })),
      );

      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      expect(await readRecord(stateDirectory)).toEqual({
        requests: [],
        counters: { keyPermissions: 0, accounts: 0, snapshotsStarted: 0 },
      });
      database.exec('DROP TRIGGER fixture_log_fault');
    } finally {
      database.close();
    }
    const response = await send(fixture, fixtureRequest({ key, path: accountsPath }));
    expect(
      accountsPage
        .parse(JSON.parse(response.body))
        .accounts.map(({ available_balance }) => available_balance.value),
    ).toEqual(['1.00']);
  });

  it('fails to open as unavailable on a state directory that does not exist', async () => {
    const failure = await Effect.runPromise(
      Effect.flip(
        openCoinbaseFixture({
          stateDirectory: path.join(newStateDirectory(), 'missing'),
          configuration: fixtureConfiguration([generateSyntheticKey()]),
          clock: () => fixtureNow,
        }),
      ),
    );

    expect(failure).toBeInstanceOf(CoinbaseFixtureUnavailable);
    expect(failure).toMatchObject({ operation: 'open' });
  });

  it('fails to read the record as unavailable when the fixture never opened on the state directory', async () => {
    const failure = await Effect.runPromise(
      Effect.flip(readCoinbaseFixtureRecord(newStateDirectory())),
    );

    expect(failure).toBeInstanceOf(CoinbaseFixtureUnavailable);
    expect(failure).toMatchObject({ operation: 'read' });
  });

  describe('faults', () => {
    const faultRows = async (stateDirectory: string) =>
      (await readRecord(stateDirectory)).requests.map(({ endpoint, status, fault }) => ({
        endpoint,
        status,
        fault,
      }));

    it('records a held request and never answers it until the request is interrupted', async () => {
      const key = generateSyntheticKey();
      const { fixture, stateDirectory } = await openFixture({
        keys: [key],
        overrides: { faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'hold' }] },
      });

      const held = Effect.runFork(
        fixture.transport.send(fixtureRequest({ key, path: keyPermissionsPath })),
      );
      await vi.waitFor(async () => {
        expect(await faultRows(stateDirectory)).toEqual([
          { endpoint: 'key_permissions', status: null, fault: 'hold' },
        ]);
      }, waitForStorage);
      expect(held.pollUnsafe()).toBeUndefined();
      const exit = await Effect.runPromise(
        Fiber.interrupt(held).pipe(Effect.andThen(Fiber.await(held))),
      );

      expect(Exit.hasInterrupts(exit)).toBe(true);
      const next = await send(fixture, fixtureRequest({ key, path: keyPermissionsPath }));
      expect(next.status).toBe(200);
    });

    it('records the request and then fails as uncertain with a reset for reset_after_write', async () => {
      const key = generateSyntheticKey();
      const { fixture, stateDirectory } = await openFixture({
        keys: [key],
        overrides: {
          faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'reset_after_write' }],
        },
      });

      const failure = await Effect.runPromise(
        Effect.flip(fixture.transport.send(fixtureRequest({ key, path: keyPermissionsPath }))),
      );

      expect(failure).toBeInstanceOf(ProviderTransportUncertain);
      expect(failure).toMatchObject({ reason: 'reset', host: fixtureHost });
      expect(await faultRows(stateDirectory)).toEqual([
        { endpoint: 'key_permissions', status: null, fault: 'reset_after_write' },
      ]);
    });

    it('answers the documented 401 and 500 bodies at the configured occurrence and only on the configured accounts page', async () => {
      const key = generateSyntheticKey();
      const { fixture, stateDirectory } = await openFixture({
        keys: [key],
        overrides: {
          pageSize: 1,
          balances: [
            [
              { currency: 'USD', available: '1', hold: '0' },
              { currency: 'BTC', available: '1', hold: '0' },
            ],
          ],
          faults: [
            { endpoint: 'key_permissions', occurrence: 1, kind: 'status_401' },
            { endpoint: 'accounts', occurrence: 1, page: 2, kind: 'status_500' },
            { endpoint: 'accounts', occurrence: 2, page: 2, kind: 'status_500' },
          ],
        },
      });

      const keyPermissions = await send(fixture, fixtureRequest({ key, path: keyPermissionsPath }));
      const firstPage = await send(fixture, fixtureRequest({ key, path: accountsPath }));
      const secondPageRequest = fixtureRequest({
        key,
        path: accountsPath,
        query: [['cursor', '789100']],
      });
      const failedSecondPage = await send(fixture, secondPageRequest);
      const retriedSecondPage = await send(fixture, secondPageRequest);

      expect(keyPermissions.status).toBe(401);
      expect(JSON.parse(keyPermissions.body)).toEqual({
        error: 'authentication_error',
        code: 401,
        message: "Couldn't authenticate your request",
        details: [],
      });
      expect(firstPage.status).toBe(200);
      expect(failedSecondPage.status).toBe(500);
      expect(JSON.parse(failedSecondPage.body)).toEqual({
        error: 'internal_server_error',
        code: 500,
        message: 'Something went wrong',
        details: [],
      });
      expect(retriedSecondPage.status).toBe(200);
      expect(await faultRows(stateDirectory)).toEqual([
        { endpoint: 'key_permissions', status: 401, fault: 'status_401' },
        { endpoint: 'accounts', status: 200, fault: null },
        { endpoint: 'accounts', status: 500, fault: 'status_500' },
        { endpoint: 'accounts', status: 200, fault: null },
      ]);
    });

    it('names the changed portfolio in every key-permissions response from the portfolio_change occurrence on', async () => {
      const key = generateSyntheticKey();
      const changedPortfolioUuid = randomUUID();
      const { fixture, stateDirectory } = await openFixture({
        keys: [key],
        overrides: {
          portfolio: { uuid: recordPortfolioUuid, type: 'DEFAULT', changedPortfolioUuid },
          faults: [{ endpoint: 'key_permissions', occurrence: 2, kind: 'portfolio_change' }],
        },
      });

      const portfolios: unknown[] = [];
      for (let call = 0; call < 3; call += 1) {
        const response = await send(fixture, fixtureRequest({ key, path: keyPermissionsPath }));
        portfolios.push(
          z.object({ portfolio_uuid: z.string() }).parse(JSON.parse(response.body)).portfolio_uuid,
        );
      }

      expect(portfolios).toEqual([recordPortfolioUuid, changedPortfolioUuid, changedPortfolioUuid]);
      expect(await faultRows(stateDirectory)).toEqual([
        { endpoint: 'key_permissions', status: 200, fault: null },
        { endpoint: 'key_permissions', status: 200, fault: 'portfolio_change' },
        { endpoint: 'key_permissions', status: 200, fault: 'portfolio_change' },
      ]);
    });

    it('starts no balance snapshot when a fault answers the first accounts page', async () => {
      const key = generateSyntheticKey();
      const { fixture, stateDirectory } = await openFixture({
        keys: [key],
        overrides: {
          balances: [
            [{ currency: 'USD', available: '1.00', hold: '0' }],
            [{ currency: 'USD', available: '2.00', hold: '0' }],
          ],
          faults: [{ endpoint: 'accounts', occurrence: 1, kind: 'status_500' }],
        },
      });

      const statuses: number[] = [];
      const amounts: string[] = [];
      for (let call = 0; call < 3; call += 1) {
        const response = await send(fixture, fixtureRequest({ key, path: accountsPath }));
        statuses.push(response.status);
        if (response.status === 200) {
          amounts.push(
            ...accountsPage
              .parse(JSON.parse(response.body))
              .accounts.map(({ available_balance }) => available_balance.value),
          );
        }
      }

      expect(statuses).toEqual([500, 200, 200]);
      expect(amounts).toEqual(['1.00', '2.00']);
      expect((await readRecord(stateDirectory)).counters).toEqual({
        keyPermissions: 0,
        accounts: 3,
        snapshotsStarted: 2,
      });
    });

    it('counts a request whose token fails verification as an occurrence and fires no fault on it', async () => {
      const key = generateSyntheticKey();
      const { fixture, stateDirectory } = await openFixture({
        keys: [key],
        overrides: {
          faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'status_500' }],
        },
      });

      const rejected = await send(
        fixture,
        fixtureRequest({
          key,
          path: keyPermissionsPath,
          token: signToken({ key, uri: `GET ${fixtureHost}${accountsPath}` }),
        }),
      );
      const accepted = await send(fixture, fixtureRequest({ key, path: keyPermissionsPath }));

      expect([rejected.status, accepted.status]).toEqual([401, 200]);
      const record = await readRecord(stateDirectory);
      expect(record.requests.map(({ jwtVerified, fault }) => ({ jwtVerified, fault }))).toEqual([
        { jwtVerified: false, fault: null },
        { jwtVerified: true, fault: null },
      ]);
      expect(record.counters.keyPermissions).toBe(2);
    });
  });

  const keyPermissionsUri = `GET ${fixtureHost}${keyPermissionsPath}`;
  const rejectedTokens: ReadonlyArray<
    readonly [string, (key: SyntheticKey, otherKey: SyntheticKey) => string]
  > = [
    [
      'a signature from another key',
      (key, otherKey) => signToken({ key: otherKey, kid: key.keyName, uri: keyPermissionsUri }),
    ],
    [
      'a kid that names no configured key',
      (_key, otherKey) => signToken({ key: otherKey, uri: keyPermissionsUri }),
    ],
    [
      'a uri for another path',
      (key) => signToken({ key, uri: `GET ${fixtureHost}${accountsPath}` }),
    ],
    [
      'a uri that carries the query string',
      (key) => signToken({ key, uri: `${keyPermissionsUri}?limit=250` }),
    ],
    [
      'an exp at the fixture clock',
      (key) => signToken({ key, uri: keyPermissionsUri, exp: fixtureNowSeconds }),
    ],
    [
      'an nbf after the fixture clock',
      (key) => signToken({ key, uri: keyPermissionsUri, nbf: fixtureNowSeconds + 1 }),
    ],
  ];

  it.each(rejectedTokens)(
    'answers a token with %s with the documented 401 error body and logs the request as not verified',
    async (_case, tokenFor) => {
      const key = generateSyntheticKey();
      const otherKey = generateSyntheticKey();
      const { fixture, stateDirectory } = await openFixture({ keys: [key] });

      const response = await send(
        fixture,
        fixtureRequest({ key, path: keyPermissionsPath, token: tokenFor(key, otherKey) }),
      );

      expect(response.status).toBe(401);
      expect(JSON.parse(response.body)).toEqual({
        error: 'authentication_error',
        code: 401,
        message: "Couldn't authenticate your request",
        details: [],
      });
      const record = await readRecord(stateDirectory);
      expect(record.requests).toHaveLength(1);
      expect(record.requests[0]).toMatchObject({
        endpoint: 'key_permissions',
        jwtVerified: false,
        status: 401,
        fault: null,
      });
    },
  );
});

describe('Coinbase fixture order configuration', () => {
  const orderInput = (overrides: Record<string, unknown>): Record<string, unknown> => {
    const key = generateSyntheticKey();
    return {
      keys: [{ keyName: key.keyName, publicKeyPem: key.publicKeyPem }],
      portfolio: { uuid: recordPortfolioUuid, type: 'DEFAULT' },
      permissions: { canView: true, canTrade: true, canTransfer: false },
      balances: [[{ currency: 'USDC', available: '1000', hold: '0' }]],
      ...overrides,
    };
  };

  it('accepts the order additions, defaults a fill trade type to FILL and the cancellation mode to confirm, and leaves an M4 configuration without them valid', () => {
    const parsed = CoinbaseFixtureConfigurationSchema.parse(
      orderInput({
        products: [
          {
            productId: 'BTC-USD',
            baseIncrement: '0.00000001',
            baseMinimumSize: '0.00000001',
            quoteIncrement: '0.01',
            priceIncrement: '0.01',
          },
        ],
        feeRates: { maker: '0.004', taker: '0.006' },
        tickers: { 'BTC-USD': { bid: '59990.00', ask: '60010.00' } },
        orders: [
          {
            fills: [{ size: '0.0004', price: '60000.00', commission: '0.096' }],
            finalStatus: 'OPEN',
            lateFillAfterCancel: {
              size: '0.0001',
              price: '60000.00',
              commission: '0.024',
              tradeType: 'CORRECTION',
            },
          },
        ],
        faults: [
          { endpoint: 'create_order', occurrence: 1, kind: 'drop_response' },
          { endpoint: 'create_order', occurrence: 2, kind: 'drop_request' },
          { endpoint: 'create_order', occurrence: 3, kind: 'reject' },
          { endpoint: 'create_order', occurrence: 4, kind: 'hold' },
          { endpoint: 'search_orders', kind: 'hide_from_search', createOccurrence: 1, searches: 2 },
        ],
      }),
    );
    const m4 = CoinbaseFixtureConfigurationSchema.parse(orderInput({}));

    expect(parsed.orders[0]?.fills[0]?.tradeType).toBe('FILL');
    expect(parsed.orders[0]?.lateFillAfterCancel?.tradeType).toBe('CORRECTION');
    expect(parsed.cancellation).toBe('confirm');
    expect(m4.cancellation).toBe('confirm');
    expect(m4.orders).toEqual([]);
  });

  const outcome = { fills: [], finalStatus: 'FILLED' };
  const rejectedOrderConfigurations: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['an unknown cancellation mode', { cancellation: 'ignore' }],
    ['an unknown final status', { orders: [{ ...outcome, finalStatus: 'EXPIRED' }] }],
    [
      'a late fill on an outcome that does not stay open',
      {
        orders: [
          {
            ...outcome,
            lateFillAfterCancel: { size: '1', price: '1', commission: '0' },
          },
        ],
      },
    ],
    [
      'a fill trade type Coinbase does not document',
      {
        orders: [
          { ...outcome, fills: [{ size: '1', price: '1', commission: '0', tradeType: 'BONUS' }] },
        ],
      },
    ],
    [
      'a fill with a negative size',
      { orders: [{ ...outcome, fills: [{ size: '-1', price: '1', commission: '0' }] }] },
    ],
    [
      'a product ID that is not two symbols joined by a hyphen',
      {
        products: [
          {
            productId: 'btc_usd',
            baseIncrement: '0.01',
            baseMinimumSize: '0.01',
            quoteIncrement: '0.01',
            priceIncrement: '0.01',
          },
        ],
      },
    ],
    [
      'a duplicate product',
      {
        products: Array.from({ length: 2 }, () => ({
          productId: 'BTC-USD',
          baseIncrement: '0.01',
          baseMinimumSize: '0.01',
          quoteIncrement: '0.01',
          priceIncrement: '0.01',
        })),
      },
    ],
    ['a ticker for a malformed product ID', { tickers: { BTC: { bid: '1', ask: '2' } } }],
    [
      'a create fault kind that belongs to another endpoint',
      { faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'status_500' }] },
    ],
    [
      'a key-permissions fault with an order fault kind',
      { faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'drop_request' }] },
    ],
    [
      'a search fault without a search count',
      { faults: [{ endpoint: 'search_orders', kind: 'hide_from_search', createOccurrence: 1 }] },
    ],
    [
      'a search fault with a zero create occurrence',
      {
        faults: [
          { endpoint: 'search_orders', kind: 'hide_from_search', createOccurrence: 0, searches: 1 },
        ],
      },
    ],
  ];

  it.each(rejectedOrderConfigurations)(
    'rejects an order configuration with %s',
    (_case, overrides) => {
      expect(CoinbaseFixtureConfigurationSchema.safeParse(orderInput(overrides)).success).toBe(
        false,
      );
    },
  );
});

describe('Coinbase fixture order behavior', () => {
  const recordNow = new Date('2026-11-12T15:00:00.000Z');
  const recordDayStartSeconds = Date.parse('2026-11-12T00:00:00.000Z') / 1000;
  const ordersPath = '/api/v3/brokerage/orders';
  const previewPath = '/api/v3/brokerage/orders/preview';
  const searchPath = '/api/v3/brokerage/orders/historical/batch';
  const fillsPath = '/api/v3/brokerage/orders/historical/fills';
  const cancelPath = '/api/v3/brokerage/orders/batch_cancel';
  const historicalPath = (orderId: string) => `/api/v3/brokerage/orders/historical/${orderId}`;
  const limitConfiguration = {
    limit_limit_gtc: { base_size: '0.0010', limit_price: '60000.00', post_only: false },
  };
  const marketConfiguration = { market_market_ioc: { base_size: '0.0010' } };
  const recordLimitClientOrderId = '6a1f0c3e-2b4d-4c8e-9f10-3a5b7c9d1e2f';
  const recordMarketClientOrderId = '7b2a1d4f-3c5e-4d9f-8a21-4b6c8d0e2f3a';
  const tenthFill = { size: '0.0001', price: '60000.00', commission: '0.024' };
  const sixOfTen = {
    fills: Array.from({ length: 6 }, () => tenthFill),
    finalStatus: 'OPEN' as const,
  };

  const orderRequest = ({
    key,
    method = 'GET',
    path: requestPath,
    query = [],
    body = null,
  }: {
    readonly key: SyntheticKey;
    readonly method?: ProviderHttpRequest['method'];
    readonly path: string;
    readonly query?: ReadonlyArray<readonly [string, string]>;
    readonly body?: unknown;
  }): ProviderHttpRequest => ({
    ...fixtureRequest({
      key,
      method,
      path: requestPath,
      query,
      token: signToken({
        key,
        uri: `${method} ${fixtureHost}${requestPath}`,
        nbf: recordDayStartSeconds,
        exp: recordDayStartSeconds + 86_400,
      }),
    }),
    body: body === null ? null : JSON.stringify(body),
  });

  const createBody = (clientOrderId: string, orderConfiguration: object = limitConfiguration) => ({
    client_order_id: clientOrderId,
    product_id: 'BTC-USD',
    side: 'BUY',
    order_configuration: orderConfiguration,
    retail_portfolio_id: recordPortfolioUuid,
  });

  const json = (response: { readonly body: string }): unknown => JSON.parse(response.body);

  const createSuccess = z
    .object({
      success: z.literal(true),
      success_response: z
        .object({
          order_id: z.string().regex(canonicalUuid),
          product_id: z.string(),
          side: z.string(),
          client_order_id: z.string(),
        })
        .strict(),
      order_configuration: z.unknown(),
    })
    .strict();

  const fillBody = z
    .object({
      entry_id: z.string().regex(canonicalUuid),
      trade_id: z.string().regex(canonicalUuid),
      order_id: z.string(),
      trade_time: z.string(),
      trade_type: z.string(),
      price: z.string(),
      size: z.string(),
      commission: z.string(),
      product_id: z.string(),
      sequence_timestamp: z.string(),
      liquidity_indicator: z.string(),
      size_in_quote: z.boolean(),
      side: z.string(),
      retail_portfolio_id: z.string(),
    })
    .strict();
  const fillsPage = z.object({ fills: z.array(fillBody), cursor: z.string() }).strict();
  const orderBody = z
    .object({ order_id: z.string(), user_id: z.string().regex(canonicalUuid) })
    .loose();
  const searchPage = z
    .object({ orders: z.array(orderBody), has_next: z.boolean(), cursor: z.string() })
    .strict();

  const orderFixture = async ({
    overrides = {},
    stateDirectory,
    clock = () => recordNow,
  }: {
    readonly overrides?: Partial<CoinbaseFixtureConfigurationInput>;
    readonly stateDirectory?: string;
    readonly clock?: () => Date;
  } = {}) => {
    const key = generateSyntheticKey();
    const opened = await openFixture({
      keys: [key],
      clock,
      overrides,
      ...(stateDirectory === undefined ? {} : { stateDirectory }),
    });
    return { key, ...opened };
  };

  const create = async (
    fixture: CoinbaseFixture,
    key: SyntheticKey,
    clientOrderId: string,
    orderConfiguration: object = limitConfiguration,
  ) =>
    send(
      fixture,
      orderRequest({
        key,
        method: 'POST',
        path: ordersPath,
        body: createBody(clientOrderId, orderConfiguration),
      }),
    );

  const createdOrderId = async (
    fixture: CoinbaseFixture,
    key: SyntheticKey,
    clientOrderId: string,
    orderConfiguration: object = limitConfiguration,
  ) =>
    createSuccess.parse(json(await create(fixture, key, clientOrderId, orderConfiguration)))
      .success_response.order_id;

  const readFills = async (fixture: CoinbaseFixture, key: SyntheticKey, orderId: string) =>
    fillsPage.parse(
      json(
        await send(
          fixture,
          orderRequest({ key, path: fillsPath, query: [['order_ids', orderId]] }),
        ),
      ),
    );

  const readOrder = async (fixture: CoinbaseFixture, key: SyntheticKey, orderId: string) => {
    const response = await send(fixture, orderRequest({ key, path: historicalPath(orderId) }));
    expect(response.status).toBe(200);
    return z.object({ order: orderBody }).strict().parse(json(response)).order;
  };

  const search = async (
    fixture: CoinbaseFixture,
    key: SyntheticKey,
    query: ReadonlyArray<readonly [string, string]> = [
      ['product_ids', 'BTC-USD'],
      ['start_date', '2026-11-12T14:55:00Z'],
    ],
  ) => searchPage.parse(json(await send(fixture, orderRequest({ key, path: searchPath, query }))));

  it('answers a create with the record success body that echoes the client order ID and reads back a six-of-ten fill as six fills in the record format, each with its own entry_id and a commission', async () => {
    const { fixture, key } = await orderFixture({ overrides: { orders: [sixOfTen] } });

    const response = await create(fixture, key, recordLimitClientOrderId);

    expect(response.status).toBe(200);
    const created = createSuccess.parse(json(response));
    const orderId = created.success_response.order_id;
    expect(created).toEqual({
      success: true,
      success_response: {
        order_id: orderId,
        product_id: 'BTC-USD',
        side: 'BUY',
        client_order_id: recordLimitClientOrderId,
      },
      order_configuration: limitConfiguration,
    });
    const { fills, cursor } = await readFills(fixture, key, orderId);
    expect(cursor).toBe('');
    expect(fills).toHaveLength(6);
    expect(new Set(fills.map((fill) => fill.entry_id)).size).toBe(6);
    expect(fills.map(({ entry_id: _entry, trade_id: _trade, ...fill }) => fill)).toEqual(
      Array.from({ length: 6 }, () => ({
        order_id: orderId,
        trade_time: '2026-11-12T15:00:00.000Z',
        trade_type: 'FILL',
        price: '60000.00',
        size: '0.0001',
        commission: '0.024',
        product_id: 'BTC-USD',
        sequence_timestamp: '2026-11-12T15:00:00.000Z',
        liquidity_indicator: 'MAKER',
        size_in_quote: false,
        side: 'BUY',
        retail_portfolio_id: recordPortfolioUuid,
      })),
    );
  });

  it('reads an open partly filled limit order by ID in the record order format with the fill totals, fees, and completion of its fills', async () => {
    const { fixture, key } = await orderFixture({ overrides: { orders: [sixOfTen] } });
    const orderId = await createdOrderId(fixture, key, recordLimitClientOrderId);

    const order = await readOrder(fixture, key, orderId);

    expect(order).toEqual({
      order_id: orderId,
      product_id: 'BTC-USD',
      user_id: order.user_id,
      order_configuration: limitConfiguration,
      side: 'BUY',
      client_order_id: recordLimitClientOrderId,
      status: 'OPEN',
      time_in_force: 'GOOD_UNTIL_CANCELLED',
      created_time: '2026-11-12T15:00:00.000Z',
      completion_percentage: '60',
      filled_size: '0.0006',
      average_filled_price: '60000.00',
      number_of_fills: '6',
      filled_value: '36.00',
      pending_cancel: false,
      size_in_quote: false,
      total_fees: '0.144',
      size_inclusive_of_fees: false,
      total_value_after_fees: '36.144',
      order_type: 'LIMIT',
      settled: false,
      last_fill_time: '2026-11-12T15:00:00.000Z',
      retail_portfolio_id: recordPortfolioUuid,
    });
  });

  const filledMarket = {
    fills: [{ size: '0.0010', price: '60000.00', commission: '0.36' }],
    finalStatus: 'FILLED' as const,
  };
  const marketNow = new Date('2026-11-12T16:00:00.000Z');
  const readOrders = (stateDirectory: string) =>
    Effect.runPromise(readCoinbaseFixtureOrders(stateDirectory));
  const createFaultRows = async (stateDirectory: string) =>
    (await readRecord(stateDirectory)).requests
      .filter(({ endpoint }) => endpoint === 'create_order')
      .map(({ status, fault }) => ({ status, fault }));

  it('creates the order and then fails the request as uncertain with a reset for drop_response, and a later search by product and start date returns the order in the record search format with its client order ID', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({
      clock: () => marketNow,
      overrides: {
        orders: [filledMarket],
        faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'drop_response' }],
      },
    });

    const failure = await Effect.runPromise(
      Effect.flip(
        fixture.transport.send(
          orderRequest({
            key,
            method: 'POST',
            path: ordersPath,
            body: createBody(recordMarketClientOrderId, marketConfiguration),
          }),
        ),
      ),
    );

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'reset', host: fixtureHost });
    expect(await createFaultRows(stateDirectory)).toEqual([
      { status: null, fault: 'drop_response' },
    ]);
    const page = await search(fixture, key, [
      ['product_ids', 'BTC-USD'],
      ['start_date', '2026-11-12T15:55:00Z'],
    ]);
    const [found] = page.orders;
    expect(page).toEqual({
      orders: [
        {
          order_id: found?.order_id,
          product_id: 'BTC-USD',
          user_id: found?.user_id,
          order_configuration: marketConfiguration,
          side: 'BUY',
          client_order_id: recordMarketClientOrderId,
          status: 'FILLED',
          time_in_force: 'IMMEDIATE_OR_CANCEL',
          created_time: '2026-11-12T16:00:00.000Z',
          completion_percentage: '100',
          filled_size: '0.0010',
          average_filled_price: '60000.00',
          number_of_fills: '1',
          filled_value: '60.00',
          pending_cancel: false,
          size_in_quote: false,
          total_fees: '0.36',
          size_inclusive_of_fees: false,
          total_value_after_fees: '60.36',
          order_type: 'MARKET',
          settled: true,
          last_fill_time: '2026-11-12T16:00:00.000Z',
          retail_portfolio_id: recordPortfolioUuid,
        },
      ],
      has_next: false,
      cursor: '',
    });
    expect(found?.order_id).toMatch(canonicalUuid);
  });

  it('records a drop_request create and creates nothing, so a later search finds nothing, the durable record shows one create request and zero orders, and the next order still takes the first outcome', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({
      clock: () => marketNow,
      overrides: {
        orders: [filledMarket],
        faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'drop_request' }],
      },
    });

    const failure = await Effect.runPromise(
      Effect.flip(
        fixture.transport.send(
          orderRequest({
            key,
            method: 'POST',
            path: ordersPath,
            body: createBody(recordMarketClientOrderId, marketConfiguration),
          }),
        ),
      ),
    );

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'reset', host: fixtureHost });
    expect(await createFaultRows(stateDirectory)).toEqual([
      { status: null, fault: 'drop_request' },
    ]);
    expect(await search(fixture, key)).toEqual({ orders: [], has_next: false, cursor: '' });
    expect(await readOrders(stateDirectory)).toEqual({ orders: [], createRequests: 1 });
    const nextOrderId = await createdOrderId(fixture, key, randomUUID(), marketConfiguration);
    expect(await readOrder(fixture, key, nextOrderId)).toMatchObject({
      status: 'FILLED',
      number_of_fills: '1',
    });
  });

  it('answers a reject create with the record success false body and the documented INSUFFICIENT_FUND reason and creates nothing', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({
      clock: () => marketNow,
      overrides: {
        orders: [filledMarket],
        faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'reject' }],
      },
    });

    const response = await create(fixture, key, recordMarketClientOrderId, marketConfiguration);

    expect(response.status).toBe(200);
    expect(json(response)).toEqual({
      success: false,
      error_response: {
        message: 'Insufficient balance in source account',
        error_details: 'Insufficient balance in source account',
        new_order_failure_reason: 'INSUFFICIENT_FUND',
      },
      order_configuration: marketConfiguration,
    });
    expect(await createFaultRows(stateDirectory)).toEqual([{ status: 200, fault: 'reject' }]);
    expect(await readOrders(stateDirectory)).toEqual({ orders: [], createRequests: 1 });
    expect(await search(fixture, key)).toEqual({ orders: [], has_next: false, cursor: '' });
  });

  it('creates the order for a held create and never answers it until the request is interrupted', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({
      clock: () => marketNow,
      overrides: {
        orders: [filledMarket],
        faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'hold' }],
      },
    });

    const held = Effect.runFork(
      fixture.transport.send(
        orderRequest({
          key,
          method: 'POST',
          path: ordersPath,
          body: createBody(recordMarketClientOrderId, marketConfiguration),
        }),
      ),
    );
    await vi.waitFor(async () => {
      expect(await createFaultRows(stateDirectory)).toEqual([{ status: null, fault: 'hold' }]);
    }, waitForStorage);
    expect(held.pollUnsafe()).toBeUndefined();
    const exit = await Effect.runPromise(
      Fiber.interrupt(held).pipe(Effect.andThen(Fiber.await(held))),
    );

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(await readOrders(stateDirectory)).toEqual({
      orders: [
        {
          orderId: matching.stringMatching(canonicalUuid),
          clientOrderId: recordMarketClientOrderId,
          productId: 'BTC-USD',
          side: 'BUY',
          orderType: 'MARKET',
          size: '0.0010',
          limitPrice: null,
          createdAt: '2026-11-12T16:00:00.000Z',
        },
      ],
      createRequests: 1,
    });
  });

  it('answers a second create with the same client order ID with the existing order, adds no second order row, and takes no outcome for it', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({
      overrides: { orders: [sixOfTen, filledMarket] },
    });

    const first = await createdOrderId(fixture, key, recordLimitClientOrderId);
    const second = await create(fixture, key, recordLimitClientOrderId);
    const other = await createdOrderId(
      fixture,
      key,
      recordMarketClientOrderId,
      marketConfiguration,
    );

    expect(createSuccess.parse(json(second)).success_response).toEqual({
      order_id: first,
      product_id: 'BTC-USD',
      side: 'BUY',
      client_order_id: recordLimitClientOrderId,
    });
    expect(await readOrder(fixture, key, other)).toMatchObject({ status: 'FILLED' });
    const record = await readOrders(stateDirectory);
    expect(record.createRequests).toBe(3);
    expect(record.orders.map(({ orderId, clientOrderId }) => ({ orderId, clientOrderId }))).toEqual(
      [
        { orderId: first, clientOrderId: recordLimitClientOrderId },
        { orderId: other, clientOrderId: recordMarketClientOrderId },
      ],
    );
  });

  it('records the order type and the limit price that each create request sent, with no limit price for a plain market order', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({
      overrides: { orders: [filledMarket, filledMarket] },
    });

    await createdOrderId(fixture, key, recordLimitClientOrderId, {
      sor_limit_ioc: { base_size: '0.0010', limit_price: '60100.00' },
    });
    await createdOrderId(fixture, key, recordMarketClientOrderId, marketConfiguration);

    expect(
      (await readOrders(stateDirectory)).orders.map(({ clientOrderId, orderType, limitPrice }) => ({
        clientOrderId,
        orderType,
        limitPrice,
      })),
    ).toEqual([
      {
        clientOrderId: recordLimitClientOrderId,
        orderType: 'SOR_LIMIT_IOC',
        limitPrice: '60100.00',
      },
      { clientOrderId: recordMarketClientOrderId, orderType: 'MARKET', limitPrice: null },
    ]);
  });

  it('omits the order of the named create call from the configured number of matching searches and then returns it, while the historical read by ID always returns it', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({
      clock: () => marketNow,
      overrides: {
        orders: [filledMarket, filledMarket],
        faults: [
          { endpoint: 'search_orders', kind: 'hide_from_search', createOccurrence: 2, searches: 2 },
        ],
      },
    });
    const visible = await createdOrderId(fixture, key, randomUUID(), marketConfiguration);
    const hidden = await createdOrderId(
      fixture,
      key,
      recordMarketClientOrderId,
      marketConfiguration,
    );
    const searchedIds = async (productId = 'BTC-USD') =>
      (
        await search(fixture, key, [
          ['product_ids', productId],
          ['start_date', '2026-11-12T15:55:00Z'],
        ])
      ).orders.map((order) => order.order_id);

    const firstSearch = await searchedIds();
    const otherProductSearch = await searchedIds('ETH-USD');
    expect((await readOrder(fixture, key, hidden)).order_id).toBe(hidden);
    const secondSearch = await searchedIds();
    const thirdSearch = await searchedIds();
    const fourthSearch = await searchedIds();

    expect(firstSearch).toEqual([visible]);
    expect(otherProductSearch).toEqual([]);
    expect(secondSearch).toEqual([visible]);
    expect(thirdSearch).toEqual([visible, hidden]);
    expect(fourthSearch).toEqual([visible, hidden]);
    expect(
      (await readRecord(stateDirectory)).requests
        .filter(({ endpoint }) => endpoint === 'search_orders')
        .map(({ fault }) => fault),
    ).toEqual(['hide_from_search', null, 'hide_from_search', null, null]);
  });

  it('filters the search by product and by a start date that includes and an end date that excludes the creation time, and pages the matches by limit and cursor until has_next is false', async () => {
    let now = new Date('2026-11-12T16:00:00.000Z');
    const { fixture, key } = await orderFixture({ clock: () => now });
    const orderAt = async (time: string, productId = 'BTC-USD') => {
      now = new Date(time);
      return createSuccess.parse(
        json(
          await send(
            fixture,
            orderRequest({
              key,
              method: 'POST',
              path: ordersPath,
              body: { ...createBody(randomUUID(), marketConfiguration), product_id: productId },
            }),
          ),
        ),
      ).success_response.order_id;
    };
    const before = await orderAt('2026-11-12T15:59:59.000Z');
    const atStart = await orderAt('2026-11-12T16:00:00.000Z');
    const otherProduct = await orderAt('2026-11-12T16:00:01.000Z', 'ETH-USD');
    const inside = await orderAt('2026-11-12T16:00:02.000Z');
    const second = await orderAt('2026-11-12T16:00:03.000Z');
    const atEnd = await orderAt('2026-11-12T16:00:04.000Z');
    const window: ReadonlyArray<readonly [string, string]> = [
      ['product_ids', 'BTC-USD'],
      ['start_date', '2026-11-12T16:00:00Z'],
      ['end_date', '2026-11-12T16:00:04Z'],
      ['limit', '2'],
    ];

    const firstPage = await search(fixture, key, window);
    const secondPage = await search(fixture, key, [...window, ['cursor', firstPage.cursor]]);
    const allProducts = await search(fixture, key, [['start_date', '2026-11-12T16:00:01Z']]);

    expect(firstPage.orders.map((order) => order.order_id)).toEqual([atStart, inside]);
    expect(firstPage.has_next).toBe(true);
    expect(firstPage.cursor).not.toBe('');
    expect(secondPage).toMatchObject({ has_next: false, cursor: '' });
    expect(secondPage.orders.map((order) => order.order_id)).toEqual([second]);
    expect(allProducts.orders.map((order) => order.order_id)).toEqual([
      otherProduct,
      inside,
      second,
      atEnd,
    ]);
    expect([before, atEnd]).not.toContain(firstPage.orders[0]?.order_id);
  });

  const cancelResults = z
    .object({
      results: z.array(
        z
          .object({ success: z.boolean(), failure_reason: z.string(), order_id: z.string() })
          .strict(),
      ),
    })
    .strict();
  const cancel = async (
    fixture: CoinbaseFixture,
    key: SyntheticKey,
    orderIds: readonly string[],
  ) => {
    const response = await send(
      fixture,
      orderRequest({ key, method: 'POST', path: cancelPath, body: { order_ids: orderIds } }),
    );
    expect(response.status).toBe(200);
    return cancelResults.parse(json(response)).results;
  };
  const lateFill = {
    size: '0.0001',
    price: '60000.00',
    commission: '0.024',
    tradeType: 'FILL' as const,
  };

  it('confirms a cancellation in confirm mode with the record cancel result, after which the order reads CANCELLED in the record format with its fills kept', async () => {
    const { fixture, key } = await orderFixture({ overrides: { orders: [sixOfTen] } });
    const orderId = await createdOrderId(fixture, key, recordLimitClientOrderId);

    const results = await cancel(fixture, key, [orderId]);
    const order = await readOrder(fixture, key, orderId);

    expect(results).toEqual([
      { success: true, failure_reason: 'UNKNOWN_CANCEL_FAILURE_REASON', order_id: orderId },
    ]);
    expect(order).toMatchObject({
      status: 'CANCELLED',
      pending_cancel: false,
      completion_percentage: '60',
      filled_size: '0.0006',
      number_of_fills: '6',
      filled_value: '36.00',
      total_fees: '0.144',
      total_value_after_fees: '36.144',
      settled: false,
    });
    expect((await readFills(fixture, key, orderId)).fills).toHaveLength(6);
  });

  it('keeps a cancellation pending in hold mode through the first historical read and searches, and confirms it on the next historical read', async () => {
    const { fixture, key } = await orderFixture({
      overrides: { orders: [sixOfTen], cancellation: 'hold' },
    });
    const orderId = await createdOrderId(fixture, key, recordLimitClientOrderId);

    const results = await cancel(fixture, key, [orderId]);
    const searched = (await search(fixture, key)).orders[0];
    const firstRead = await readOrder(fixture, key, orderId);
    const searchedAgain = (await search(fixture, key)).orders[0];
    const secondRead = await readOrder(fixture, key, orderId);
    const thirdRead = await readOrder(fixture, key, orderId);

    expect(results).toEqual([
      { success: true, failure_reason: 'UNKNOWN_CANCEL_FAILURE_REASON', order_id: orderId },
    ]);
    expect(searched).toMatchObject({ status: 'OPEN', pending_cancel: true });
    expect(firstRead).toMatchObject({ status: 'OPEN', pending_cancel: true });
    expect(searchedAgain).toMatchObject({ status: 'OPEN', pending_cancel: true });
    expect(secondRead).toMatchObject({
      status: 'CANCELLED',
      pending_cancel: false,
      number_of_fills: '6',
    });
    expect(thirdRead).toMatchObject({ status: 'CANCELLED', pending_cancel: false });
  });

  it('reports the documented ORDER_IS_FULLY_FILLED failure in already_done mode and leaves the order unchanged', async () => {
    const { fixture, key } = await orderFixture({
      overrides: { orders: [sixOfTen], cancellation: 'already_done' },
    });
    const orderId = await createdOrderId(fixture, key, recordLimitClientOrderId);

    const results = await cancel(fixture, key, [orderId]);

    expect(results).toEqual([
      { success: false, failure_reason: 'ORDER_IS_FULLY_FILLED', order_id: orderId },
    ]);
    expect(await readOrder(fixture, key, orderId)).toMatchObject({
      status: 'OPEN',
      pending_cancel: false,
    });
  });

  it('rejects a cancellation in reject mode with COMMANDER_REJECTED_CANCEL_ORDER and leaves the order open', async () => {
    const { fixture, key } = await orderFixture({
      overrides: { orders: [sixOfTen], cancellation: 'reject' },
    });
    const orderId = await createdOrderId(fixture, key, recordLimitClientOrderId);

    const results = await cancel(fixture, key, [orderId]);

    expect(results).toEqual([
      { success: false, failure_reason: 'COMMANDER_REJECTED_CANCEL_ORDER', order_id: orderId },
    ]);
    expect(await readOrder(fixture, key, orderId)).toMatchObject({
      status: 'OPEN',
      pending_cancel: false,
    });
  });

  it('answers a cancellation of a filled order with ORDER_IS_FULLY_FILLED and of an unknown order with UNKNOWN_CANCEL_ORDER in confirm mode, and changes neither', async () => {
    const { fixture, key } = await orderFixture({ overrides: { orders: [filledMarket] } });
    const filled = await createdOrderId(
      fixture,
      key,
      recordMarketClientOrderId,
      marketConfiguration,
    );
    const unknown = randomUUID();

    const results = await cancel(fixture, key, [filled, unknown]);

    expect(results).toEqual([
      { success: false, failure_reason: 'ORDER_IS_FULLY_FILLED', order_id: filled },
      { success: false, failure_reason: 'UNKNOWN_CANCEL_ORDER', order_id: unknown },
    ]);
    expect(await readOrder(fixture, key, filled)).toMatchObject({ status: 'FILLED' });
    const missing = await send(fixture, orderRequest({ key, path: historicalPath(unknown) }));
    expect(missing.status).toBe(404);
  });

  it('posts the late fill once, on the first fills read after a confirmed cancellation, and keeps it with the same entry_id on later reads', async () => {
    const { fixture, key } = await orderFixture({
      overrides: { orders: [{ ...sixOfTen, lateFillAfterCancel: lateFill }] },
    });
    const orderId = await createdOrderId(fixture, key, recordLimitClientOrderId);
    const beforeCancel = await readFills(fixture, key, orderId);

    await cancel(fixture, key, [orderId]);
    const firstAfter = await readFills(fixture, key, orderId);
    const secondAfter = await readFills(fixture, key, orderId);

    expect(beforeCancel.fills).toHaveLength(6);
    expect(firstAfter.fills).toHaveLength(7);
    expect(firstAfter.fills[6]).toMatchObject({
      size: '0.0001',
      commission: '0.024',
      trade_type: 'FILL',
    });
    expect(firstAfter.fills.slice(0, 6)).toEqual(beforeCancel.fills);
    expect(secondAfter).toEqual(firstAfter);
    expect(await readOrder(fixture, key, orderId)).toMatchObject({
      status: 'CANCELLED',
      filled_size: '0.0007',
      number_of_fills: '7',
    });
  });

  it('holds the late fill back while a held cancellation is pending and posts it on the first fills read after the confirming historical read', async () => {
    const { fixture, key } = await orderFixture({
      overrides: { orders: [{ ...sixOfTen, lateFillAfterCancel: lateFill }], cancellation: 'hold' },
    });
    const orderId = await createdOrderId(fixture, key, recordLimitClientOrderId);

    await cancel(fixture, key, [orderId]);
    const whilePending = await readFills(fixture, key, orderId);
    await readOrder(fixture, key, orderId);
    const afterPendingRead = await readFills(fixture, key, orderId);
    await readOrder(fixture, key, orderId);
    const afterConfirmation = await readFills(fixture, key, orderId);

    expect(whilePending.fills).toHaveLength(6);
    expect(afterPendingRead.fills).toHaveLength(6);
    expect(afterConfirmation.fills).toHaveLength(7);
  });

  const pricing = {
    products: [
      {
        productId: 'BTC-USD',
        baseIncrement: '0.00000001',
        baseMinimumSize: '0.00000001',
        quoteIncrement: '0.01',
        priceIncrement: '0.05',
      },
    ],
    feeRates: { maker: '0.004', taker: '0.006' },
    tickers: { 'BTC-USD': { bid: '59990.00', ask: '60010.00' } },
  };
  const preview = async (fixture: CoinbaseFixture, key: SyntheticKey, body: object) =>
    send(fixture, orderRequest({ key, method: 'POST', path: previewPath, body }));
  const previewBody = (
    side: 'BUY' | 'SELL',
    orderConfiguration: object,
    productId = 'BTC-USD',
  ) => ({
    product_id: productId,
    side,
    order_configuration: orderConfiguration,
    retail_portfolio_id: recordPortfolioUuid,
  });

  it('previews a limit buy at its limit price with the maker rate and a market buy at the ask and a market sell at the bid with the taker rate, in the record preview format', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({ overrides: pricing });

    const limitBuy = await preview(fixture, key, previewBody('BUY', limitConfiguration));
    const marketBuy = await preview(fixture, key, previewBody('BUY', marketConfiguration));
    const marketSell = await preview(fixture, key, previewBody('SELL', marketConfiguration));

    expect([limitBuy.status, marketBuy.status, marketSell.status]).toEqual([200, 200, 200]);
    const limitPreview = z
      .object({ preview_id: z.string().regex(canonicalUuid) })
      .loose()
      .parse(json(limitBuy));
    expect(limitPreview).toEqual({
      order_total: '60.24',
      commission_total: '0.24',
      errs: [],
      warning: [],
      quote_size: '60.00',
      base_size: '0.0010',
      best_bid: '59990.00',
      best_ask: '60010.00',
      is_max: false,
      preview_id: limitPreview.preview_id,
      slippage: '0',
      est_average_filled_price: '60000.00',
      commission_detail_total: { total_commission: '0.24' },
    });
    expect(json(marketBuy)).toMatchObject({
      order_total: '60.37006',
      commission_total: '0.36006',
      quote_size: '60.01',
      est_average_filled_price: '60010.00',
    });
    expect(json(marketSell)).toMatchObject({
      order_total: '59.63006',
      commission_total: '0.35994',
      quote_size: '59.99',
      est_average_filled_price: '59990.00',
    });
    expect(await readOrders(stateDirectory)).toEqual({ orders: [], createRequests: 0 });
  });

  const cappedConfiguration = { sor_limit_ioc: { base_size: '0.0010', limit_price: '60100.00' } };
  const cappedClientOrderId = '8c3b2e5a-4d6f-4ea0-9b32-5c7d9e1f3a4b';

  it('previews a capped IOC limit buy at the ask with the taker rate, not at its price cap, and stores no order', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({ overrides: pricing });

    const capped = await preview(fixture, key, previewBody('BUY', cappedConfiguration));

    expect(capped.status).toBe(200);
    expect(json(capped)).toMatchObject({
      order_total: '60.37006',
      commission_total: '0.36006',
      quote_size: '60.01',
      est_average_filled_price: '60010.00',
    });
    expect(await readOrders(stateDirectory)).toEqual({ orders: [], createRequests: 0 });
  });

  it('creates a capped IOC limit order that echoes its sor_limit_ioc configuration and reads back as a LIMIT order with immediate-or-cancel time in force and taker fills', async () => {
    const { fixture, key } = await orderFixture({
      overrides: {
        orders: [
          {
            fills: [{ size: '0.0010', price: '60010.00', commission: '0.36006' }],
            finalStatus: 'FILLED' as const,
          },
        ],
      },
    });

    const response = await create(fixture, key, cappedClientOrderId, cappedConfiguration);

    expect(response.status).toBe(200);
    const created = createSuccess.parse(json(response));
    expect(created.order_configuration).toEqual(cappedConfiguration);
    const orderId = created.success_response.order_id;
    expect(await readOrder(fixture, key, orderId)).toMatchObject({
      order_configuration: cappedConfiguration,
      client_order_id: cappedClientOrderId,
      status: 'FILLED',
      time_in_force: 'IMMEDIATE_OR_CANCEL',
      order_type: 'LIMIT',
      filled_size: '0.0010',
    });
    const { fills } = await readFills(fixture, key, orderId);
    expect(fills.map((fill) => fill.liquidity_indicator)).toEqual(['TAKER']);
  });

  it('answers a capped IOC limit create whose price cap is not positive with the 400 error body and creates nothing', async () => {
    const { fixture, key, stateDirectory } = await orderFixture();

    const response = await create(fixture, key, cappedClientOrderId, {
      sor_limit_ioc: { base_size: '0.0010', limit_price: '0' },
    });

    expect(response.status).toBe(400);
    expect((await readOrders(stateDirectory)).orders).toEqual([]);
  });

  it('answers the transaction summary with the configured maker and taker rates and the product read with the configured sizing rules and a price increment apart from the quote increment', async () => {
    const { fixture, key } = await orderFixture({ overrides: pricing });

    const summary = await send(
      fixture,
      orderRequest({ key, path: '/api/v3/brokerage/transaction_summary' }),
    );
    const product = await send(
      fixture,
      orderRequest({ key, path: '/api/v3/brokerage/products/BTC-USD' }),
    );

    expect(summary.status).toBe(200);
    expect(json(summary)).toMatchObject({
      total_fees: 0,
      fee_tier: { maker_fee_rate: '0.004', taker_fee_rate: '0.006' },
      has_cost_plus_commission: false,
    });
    expect(product.status).toBe(200);
    expect(json(product)).toMatchObject({
      product_id: 'BTC-USD',
      base_increment: '0.00000001',
      base_min_size: '0.00000001',
      quote_increment: '0.01',
      price_increment: '0.05',
      base_currency_id: 'BTC',
      quote_currency_id: 'USD',
      status: 'online',
      trading_disabled: false,
      is_disabled: false,
      cancel_only: false,
      limit_only: false,
    });
  });

  it('answers the ticker under the market-data prefix without a JWT and logs the request as unauthenticated', async () => {
    const { fixture, stateDirectory } = await orderFixture({ overrides: pricing });
    const tickerPath = '/market-data/products/BTC-USD/ticker';

    const response = await send(fixture, {
      destination: { kind: 'connector_rail', rail: 'verification_fixture', host: fixtureHost },
      method: 'GET',
      path: tickerPath,
      pathTemplate: '/market-data/products/{product_id}/ticker',
      query: [],
      headers: {},
      body: null,
      timeoutMilliseconds: 10_000,
      credential: { kind: 'none' },
    });

    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({
      bid: '59990.00',
      ask: '60010.00',
      time: '2026-11-12T15:00:00.000Z',
    });
    expect((await readRecord(stateDirectory)).requests).toMatchObject([
      { endpoint: 'ticker', path: tickerPath, jwtVerified: false, status: 200 },
    ]);
  });

  it('answers 404 for a preview, product, ticker, or transaction summary the configuration has no product, ticker, or fee rates for', async () => {
    const { fixture, key } = await orderFixture();
    const unauthenticated = (requestPath: string): ProviderHttpRequest => ({
      ...orderRequest({ key, path: requestPath }),
      headers: {},
      credential: { kind: 'none' },
    });

    const statuses = [
      (await preview(fixture, key, previewBody('BUY', marketConfiguration))).status,
      (await send(fixture, orderRequest({ key, path: '/api/v3/brokerage/products/BTC-USD' })))
        .status,
      (await send(fixture, unauthenticated('/market-data/products/BTC-USD/ticker'))).status,
      (await send(fixture, orderRequest({ key, path: '/api/v3/brokerage/transaction_summary' })))
        .status,
    ];

    expect(statuses).toEqual([404, 404, 404, 404]);
  });

  it('answers 400 for a create, preview, or cancel body that is not JSON or not in the record request format, and creates nothing', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({ overrides: pricing });
    const raw = (requestPath: string, body: string): ProviderHttpRequest => ({
      ...orderRequest({ key, method: 'POST', path: requestPath }),
      body,
    });

    const statuses = [
      (await send(fixture, raw(ordersPath, '{'))).status,
      (
        await send(
          fixture,
          raw(ordersPath, JSON.stringify({ ...createBody(''), client_order_id: '' })),
        )
      ).status,
      (
        await send(
          fixture,
          raw(
            ordersPath,
            JSON.stringify(createBody(randomUUID(), { market_market_ioc: { quote_size: '10' } })),
          ),
        )
      ).status,
      (
        await send(
          fixture,
          raw(
            ordersPath,
            JSON.stringify(createBody(randomUUID(), { market_market_ioc: { base_size: '0' } })),
          ),
        )
      ).status,
      (await send(fixture, raw(previewPath, JSON.stringify({ product_id: 'BTC-USD' })))).status,
      (await send(fixture, raw(cancelPath, JSON.stringify({ order_ids: [] })))).status,
    ];

    expect(statuses).toEqual([400, 400, 400, 400, 400, 400]);
    expect(await readOrders(stateDirectory)).toEqual({ orders: [], createRequests: 4 });
  });

  it('pages a fills read by limit and cursor, ending with an empty cursor, and filters it by order ID', async () => {
    const manyFills = {
      fills: Array.from({ length: 5 }, () => tenthFill),
      finalStatus: 'OPEN' as const,
    };
    const { fixture, key } = await orderFixture({
      overrides: { orders: [manyFills, filledMarket] },
    });
    const orderId = await createdOrderId(fixture, key, recordLimitClientOrderId);
    await createdOrderId(fixture, key, recordMarketClientOrderId, marketConfiguration);
    const page = async (cursor: string | null) =>
      fillsPage.parse(
        json(
          await send(
            fixture,
            orderRequest({
              key,
              path: fillsPath,
              query: [
                ['order_ids', orderId],
                ['limit', '2'],
                ...(cursor === null ? [] : ([['cursor', cursor]] as const)),
              ],
            }),
          ),
        ),
      );

    const first = await page(null);
    const second = await page(first.cursor);
    const third = await page(second.cursor);

    expect([first, second, third].map((read) => read.fills.length)).toEqual([2, 2, 1]);
    expect(first.cursor).not.toBe('');
    expect(second.cursor).not.toBe('');
    expect(third.cursor).toBe('');
    const entries = [first, second, third].flatMap((read) => read.fills);
    expect(new Set(entries.map((fill) => fill.entry_id)).size).toBe(5);
    expect(entries.every((fill) => fill.order_id === orderId)).toBe(true);
  });

  it('keeps the orders, the create request count, the next outcome, and the remaining search hides after a close and reopen on the same state directory', async () => {
    const stateDirectory = newStateDirectory();
    const overrides: Partial<CoinbaseFixtureConfigurationInput> = {
      orders: [sixOfTen, filledMarket],
      faults: [
        { endpoint: 'search_orders', kind: 'hide_from_search', createOccurrence: 1, searches: 2 },
      ],
    };
    const first = await orderFixture({ overrides, stateDirectory });
    const firstOrder = await createdOrderId(first.fixture, first.key, recordLimitClientOrderId);
    expect((await search(first.fixture, first.key)).orders).toEqual([]);
    await Effect.runPromise(first.fixture.close());
    openFixtures.splice(openFixtures.indexOf(first.fixture), 1);

    const second = await orderFixture({ overrides, stateDirectory });
    const secondOrder = await createdOrderId(
      second.fixture,
      second.key,
      recordMarketClientOrderId,
      marketConfiguration,
    );
    const hiddenSearch = await search(second.fixture, second.key);
    const visibleSearch = await search(second.fixture, second.key);

    expect(await readOrder(second.fixture, second.key, secondOrder)).toMatchObject({
      status: 'FILLED',
    });
    expect(hiddenSearch.orders.map((order) => order.order_id)).toEqual([secondOrder]);
    expect(visibleSearch.orders.map((order) => order.order_id)).toEqual([firstOrder, secondOrder]);
    const record = await readOrders(stateDirectory);
    expect(record.createRequests).toBe(2);
    expect(record.orders.map((order) => order.orderId)).toEqual([firstOrder, secondOrder]);
  });

  it('fails a create as a defect and leaves no order, no fill, no logged request, and no counted create when a storage fault stops the fill write', async () => {
    const { fixture, key, stateDirectory } = await orderFixture({
      overrides: { orders: [sixOfTen] },
    });
    await createdOrderId(fixture, key, randomUUID(), marketConfiguration);
    const before = await readOrders(stateDirectory);
    const beforeRequests = (await readRecord(stateDirectory)).requests.length;
    const database = new Database(path.join(stateDirectory, 'verification-coinbase.sqlite'));
    try {
      database.exec(
        "CREATE TRIGGER fixture_fill_fault BEFORE INSERT ON coinbase_fills BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      await Effect.runPromise(fixture.close());
      openFixtures.splice(openFixtures.indexOf(fixture), 1);
      const reopened = await orderFixture({
        overrides: { orders: [sixOfTen, sixOfTen] },
        stateDirectory,
      });

      const exit = await Effect.runPromiseExit(
        reopened.fixture.transport.send(
          orderRequest({
            key: reopened.key,
            method: 'POST',
            path: ordersPath,
            body: createBody(recordLimitClientOrderId),
          }),
        ),
      );

      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      expect(await readOrders(stateDirectory)).toEqual(before);
      expect((await readRecord(stateDirectory)).requests).toHaveLength(beforeRequests);
      expect(database.prepare('SELECT COUNT(*) FROM coinbase_fills').pluck().get()).toBe(6);
    } finally {
      database.close();
    }
  });
});
