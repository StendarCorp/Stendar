import { generateKeyPairSync, sign, verify } from 'node:crypto';
import {
  ProtectedSecretMissing,
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  CoinbaseRequestFailed,
  CoinbaseSnapshotTooLarge,
  makeCoinbaseAuthorization,
  makeCoinbaseReadClient,
  type CoinbaseSigner,
} from '@stendar/provider-coinbase/assembly';
import { interpretCoinbaseStatus, type CoinbaseRail } from '@stendar/provider-coinbase';
import { matching } from '../../../tests/matchers.js';

const KEY_NAME = 'organizations/test-org/apiKeys/test-key';
const NONCE = '00112233445566778899aabbccddeeff';
const NOW_MILLISECONDS = 1_700_000_000_123;
const PORTFOLIO_UUID = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';
const OTHER_PORTFOLIO_UUID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

const p256Signer: CoinbaseSigner = (payload) =>
  Effect.sync(() => sign('sha256', payload, { key: privateKey, dsaEncoding: 'ieee-p1363' }));

type Reply = Effect.Effect<
  ProviderHttpResponse,
  ProviderTransportNotSent | ProviderTransportUncertain
>;

const ok = (body: unknown): Reply =>
  Effect.succeed({ status: 200, headers: {}, body: JSON.stringify(body) });

const status = (code: number, body = '{"error":"x","code":0,"message":"x","details":[]}'): Reply =>
  Effect.succeed({ status: code, headers: {}, body });

const makeRecordingTransport = (replies: ReadonlyArray<Reply>) => {
  const requests: ProviderHttpRequest[] = [];
  const transport: ProviderHttpTransport = {
    send: (request) =>
      Effect.suspend(() => {
        const reply = replies[requests.length];
        requests.push(request);
        return reply ?? Effect.die(`no reply recorded for request ${requests.length}`);
      }),
  };
  return { transport, requests };
};

const clientFor = (input: {
  readonly replies: ReadonlyArray<Reply>;
  readonly rail?: CoinbaseRail;
  readonly signer?: CoinbaseSigner;
  readonly timeoutMilliseconds?: number;
}) => {
  const recording = makeRecordingTransport(input.replies);
  const client = makeCoinbaseReadClient({
    rail: input.rail ?? 'live_rail',
    transport: recording.transport,
    authorization: makeCoinbaseAuthorization({
      keyName: KEY_NAME,
      signer: input.signer ?? p256Signer,
      nowMilliseconds: () => Effect.succeed(NOW_MILLISECONDS),
      nonce: () => NONCE,
    }),
    ...(input.timeoutMilliseconds === undefined
      ? {}
      : { timeoutMilliseconds: input.timeoutMilliseconds }),
  });
  return { client, requests: recording.requests };
};

const failureOf = <A, E>(program: Effect.Effect<A, E>): Promise<E> =>
  Effect.runPromise(Effect.flip(program));

const defectOf = async <A, E>(program: Effect.Effect<A, E>, label: string): Promise<unknown> => {
  const exit = await Effect.runPromiseExit(program);
  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause), label).toBe(true);
  return Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
};

const NON_CANONICAL_UUIDS = [
  '3f8e1c2a7b4d4e6f9a1b2c3d4e5f6a7b',
  'MarketDataSyncAgent2',
  '3F8E1C2A-7b4d-4e6f-9a1b-2c3d4e5f6a7b',
  '',
];

const expectNonCanonicalPortfolioTypeError = (defect: unknown, label: string) => {
  expect(defect, label).toBeInstanceOf(TypeError);
  expect(defect, label).toMatchObject({
    message: 'a Coinbase portfolio UUID must be a canonical UUID',
  });
};

const verifiedClaims = (authorization: string | undefined): Record<string, unknown> => {
  expect(authorization?.startsWith('Bearer ')).toBe(true);
  const [header = '', claims = '', signature = ''] = (authorization ?? '')
    .slice('Bearer '.length)
    .split('.');
  expect(
    verify(
      'sha256',
      Buffer.from(`${header}.${claims}`, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    ),
  ).toBe(true);
  return JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<string, unknown>;
};

const KEY_PERMISSIONS_BODY = {
  can_view: true,
  can_trade: true,
  can_transfer: false,
  portfolio_uuid: PORTFOLIO_UUID,
  portfolio_type: 'DEFAULT',
};

const withoutField = (body: Readonly<Record<string, unknown>>, field: string) =>
  Object.fromEntries(Object.entries(body).filter(([name]) => name !== field));

describe('Coinbase read client key permissions', () => {
  it('sends one credential-bearing GET to the brokerage key_permissions path with the JSON content type, a null body, the default timeout, and a JWT whose uri names that method, host, and path', async () => {
    const { client, requests } = clientFor({ replies: [ok(KEY_PERMISSIONS_BODY)] });
    await Effect.runPromise(client.keyPermissions());
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toEqual({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'GET',
      path: '/api/v3/brokerage/key_permissions',
      pathTemplate: '/api/v3/brokerage/key_permissions',
      query: [],
      headers: {
        authorization: matching.stringMatching(/^Bearer /u),
        'content-type': 'application/json',
      },
      body: null,
      timeoutMilliseconds: 10_000,
      credential: { kind: 'caller_signed' },
    });
    expect(verifiedClaims(request?.headers.authorization)).toEqual({
      iss: 'cdp',
      sub: KEY_NAME,
      nbf: 1_700_000_000,
      exp: 1_700_000_120,
      uri: 'GET api.coinbase.com/api/v3/brokerage/key_permissions',
    });
  });

  it('sends a verification_fixture request to the reserved fixture host and signs that host into the JWT uri', async () => {
    const { client, requests } = clientFor({
      replies: [ok(KEY_PERMISSIONS_BODY)],
      rail: 'verification_fixture',
    });
    await Effect.runPromise(client.keyPermissions());
    expect(requests[0]?.destination).toEqual({
      kind: 'connector_rail',
      rail: 'verification_fixture',
      host: 'coinbase.verification.invalid',
    });
    expect(verifiedClaims(requests[0]?.headers.authorization).uri).toBe(
      'GET coinbase.verification.invalid/api/v3/brokerage/key_permissions',
    );
  });

  it('sends the injected timeout in place of the default', async () => {
    const { client, requests } = clientFor({
      replies: [ok(KEY_PERMISSIONS_BODY)],
      timeoutMilliseconds: 2_500,
    });
    await Effect.runPromise(client.keyPermissions());
    expect(requests[0]?.timeoutMilliseconds).toBe(2_500);
  });

  it('parses the documented key permissions body into the camel-case permissions, portfolio, and portfolio type', async () => {
    const { client } = clientFor({ replies: [ok(KEY_PERMISSIONS_BODY)] });
    expect(await Effect.runPromise(client.keyPermissions())).toEqual({
      canView: true,
      canTrade: true,
      canTransfer: false,
      portfolioUuid: PORTFOLIO_UUID,
      portfolioType: 'DEFAULT',
    });
  });

  it('reads an absent portfolio_type as the documented default UNDEFINED', async () => {
    const { client } = clientFor({
      replies: [ok(withoutField(KEY_PERMISSIONS_BODY, 'portfolio_type'))],
    });
    expect((await Effect.runPromise(client.keyPermissions())).portfolioType).toBe('UNDEFINED');
  });

  it.each(['can_view', 'can_trade', 'portfolio_uuid'])(
    'fails with response_invalid and status 200 when %s is absent, so no permission is assumed',
    async (field) => {
      const { client } = clientFor({ replies: [ok(withoutField(KEY_PERMISSIONS_BODY, field))] });
      expect(await failureOf(client.keyPermissions())).toEqual(
        new CoinbaseRequestFailed({ reason: 'response_invalid', status: 200 }),
      );
    },
  );

  it('fails with response_invalid for a portfolio_uuid that is not a canonical UUID', async () => {
    for (const portfolio of ['3f8e1c2a7b4d4e6f9a1b2c3d4e5f6a7b', 'MarketDataSyncAgent2']) {
      const { client } = clientFor({
        replies: [ok({ ...KEY_PERMISSIONS_BODY, portfolio_uuid: portfolio })],
      });
      expect(await failureOf(client.keyPermissions()), portfolio).toEqual(
        new CoinbaseRequestFailed({ reason: 'response_invalid', status: 200 }),
      );
    }
  });

  it('reads an absent or null can_transfer as an unknown transfer permission, never as a key that cannot transfer', async () => {
    for (const body of [
      withoutField(KEY_PERMISSIONS_BODY, 'can_transfer'),
      { ...KEY_PERMISSIONS_BODY, can_transfer: null },
    ]) {
      const { client } = clientFor({ replies: [ok(body)] });
      expect(await Effect.runPromise(client.keyPermissions()), JSON.stringify(body)).toEqual({
        canView: true,
        canTrade: true,
        canTransfer: null,
        portfolioUuid: PORTFOLIO_UUID,
        portfolioType: 'DEFAULT',
      });
    }
  });

  it('fails with response_invalid for a can_transfer that is present but not a JSON boolean or null, so a misreported transfer permission is not read as unknown', async () => {
    for (const value of ['false', 'true', 0, 1, {}, []]) {
      const { client } = clientFor({
        replies: [ok({ ...KEY_PERMISSIONS_BODY, can_transfer: value })],
      });
      expect(await failureOf(client.keyPermissions()), JSON.stringify(value)).toEqual(
        new CoinbaseRequestFailed({ reason: 'response_invalid', status: 200 }),
      );
    }
  });

  it('fails with response_invalid for a null or non-boolean can_view or can_trade', async () => {
    for (const field of ['can_view', 'can_trade']) {
      for (const value of [null, 'true', 1]) {
        const { client } = clientFor({
          replies: [ok({ ...KEY_PERMISSIONS_BODY, [field]: value })],
        });
        expect(await failureOf(client.keyPermissions()), `${field} ${String(value)}`).toEqual(
          new CoinbaseRequestFailed({ reason: 'response_invalid', status: 200 }),
        );
      }
    }
  });
});

describe('Coinbase status interpretation', () => {
  it('reads 2xx as ok, 401 and 403 as credential_rejected, 429 as rate_limited, 5xx as provider_error, and every other status as response_invalid', () => {
    const cases: ReadonlyArray<readonly [number, string]> = [
      [100, 'response_invalid'],
      [199, 'response_invalid'],
      [200, 'ok'],
      [204, 'ok'],
      [299, 'ok'],
      [300, 'response_invalid'],
      [302, 'response_invalid'],
      [400, 'response_invalid'],
      [401, 'credential_rejected'],
      [403, 'credential_rejected'],
      [404, 'response_invalid'],
      [428, 'response_invalid'],
      [429, 'rate_limited'],
      [430, 'response_invalid'],
      [499, 'response_invalid'],
      [500, 'provider_error'],
      [503, 'provider_error'],
      [599, 'provider_error'],
      [600, 'response_invalid'],
    ];
    for (const [code, meaning] of cases) {
      expect(interpretCoinbaseStatus(code), String(code)).toBe(meaning);
    }
  });
});

describe('Coinbase read client failures', () => {
  const LEAK_MARKER = 'leak-marker-7c1e';

  it.each([
    [401, 'credential_rejected'],
    [403, 'credential_rejected'],
    [429, 'rate_limited'],
    [500, 'provider_error'],
    [503, 'provider_error'],
    [404, 'response_invalid'],
  ] as const)(
    'fails a %i response with %s and that status, carrying no body, header, or token',
    async (code, reason) => {
      const { client, requests } = clientFor({
        replies: [status(code, JSON.stringify({ ...KEY_PERMISSIONS_BODY, message: LEAK_MARKER }))],
      });
      const failure = await failureOf(client.keyPermissions());
      expect(failure).toEqual(new CoinbaseRequestFailed({ reason, status: code }));
      const authorization = requests[0]?.headers.authorization ?? '';
      const token = authorization.slice('Bearer '.length);
      for (const text of [
        JSON.stringify(failure),
        String(failure),
        Object.values(failure).join(' '),
      ]) {
        expect(text).not.toContain(LEAK_MARKER);
        expect(text).not.toContain(token);
        expect(text).not.toContain('Bearer');
      }
    },
  );

  it.each([
    [new ProviderTransportNotSent({ reason: 'connect', host: 'api.coinbase.com' }), 'not_sent'],
    [new ProviderTransportUncertain({ reason: 'timeout', host: 'api.coinbase.com' }), 'uncertain'],
  ] as const)('fails %s with %s, a null status, and no host', async (transportFailure, reason) => {
    const { client } = clientFor({ replies: [Effect.fail(transportFailure)] });
    const failure = await failureOf(client.keyPermissions());
    expect(failure).toEqual(new CoinbaseRequestFailed({ reason, status: null }));
    expect(JSON.stringify(failure)).not.toContain('api.coinbase.com');
  });

  it("fails with the signer's ProtectedSecretMissing unchanged and sends no request", async () => {
    const missing = new ProtectedSecretMissing({
      purpose: 'provider-credential',
      handle: 'pcr_00112233445566778899aabbccddeeff',
    });
    const { client, requests } = clientFor({
      replies: [ok(KEY_PERMISSIONS_BODY)],
      signer: () => Effect.fail(missing),
    });
    expect(await failureOf(client.keyPermissions())).toBe(missing);
    expect(requests).toEqual([]);
  });

  it('fails a 200 response whose body is not JSON with response_invalid and status 200', async () => {
    const { client } = clientFor({ replies: [status(200, `{"can_view": tru ${LEAK_MARKER}`)] });
    const failure = await failureOf(client.keyPermissions());
    expect(failure).toEqual(new CoinbaseRequestFailed({ reason: 'response_invalid', status: 200 }));
    expect(JSON.stringify(failure)).not.toContain(LEAK_MARKER);
  });
});

const account = (input: {
  readonly uuid: string;
  readonly currency: string;
  readonly available: string;
  readonly hold: string;
  readonly portfolio?: string;
}) => ({
  uuid: input.uuid,
  name: `${input.currency} Wallet`,
  currency: input.currency,
  available_balance: { value: input.available, currency: input.currency },
  default: false,
  active: true,
  created_at: '2026-01-05T10:00:00Z',
  updated_at: '2026-10-01T09:30:00Z',
  type: 'ACCOUNT_TYPE_CRYPTO',
  ready: true,
  hold: { value: input.hold, currency: input.currency },
  retail_portfolio_id: input.portfolio ?? PORTFOLIO_UUID,
  platform: 'ACCOUNT_PLATFORM_CONSUMER',
});

const FIRST_PAGE_BODY = {
  accounts: [
    {
      uuid: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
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
      retail_portfolio_id: PORTFOLIO_UUID,
      platform: 'ACCOUNT_PLATFORM_CONSUMER',
    },
    {
      uuid: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
      name: 'BTC Wallet',
      currency: 'BTC',
      available_balance: { value: '0.015', currency: 'BTC' },
      default: false,
      active: true,
      created_at: '2026-01-05T10:00:00Z',
      updated_at: '2026-10-01T09:30:00Z',
      type: 'ACCOUNT_TYPE_CRYPTO',
      ready: true,
      hold: { value: '0.001', currency: 'BTC' },
      retail_portfolio_id: PORTFOLIO_UUID,
      platform: 'ACCOUNT_PLATFORM_CONSUMER',
    },
  ],
  has_next: true,
  cursor: '789100',
  size: 2,
};

const singlePage = (accounts: ReadonlyArray<unknown>) => ({
  accounts,
  has_next: false,
  cursor: '',
  size: accounts.length,
});

const usdcAccount = (available: string, hold = '0') =>
  account({
    uuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
    currency: 'USDC',
    available,
    hold,
  });

const RESPONSE_INVALID_200 = new CoinbaseRequestFailed({ reason: 'response_invalid', status: 200 });

describe('Coinbase read client first accounts page', () => {
  it('sends one credential-bearing GET to the brokerage accounts path with limit 250 and the portfolio filter, no cursor, and a JWT uri without the query', async () => {
    const { client, requests } = clientFor({ replies: [ok(FIRST_PAGE_BODY)] });
    await Effect.runPromise(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'GET',
      path: '/api/v3/brokerage/accounts',
      pathTemplate: '/api/v3/brokerage/accounts',
      query: [
        ['limit', '250'],
        ['retail_portfolio_id', PORTFOLIO_UUID],
      ],
      headers: {
        authorization: matching.stringMatching(/^Bearer /u),
        'content-type': 'application/json',
      },
      body: null,
      timeoutMilliseconds: 10_000,
      credential: { kind: 'caller_signed' },
    });
    expect(verifiedClaims(requests[0]?.headers.authorization).uri).toBe(
      'GET api.coinbase.com/api/v3/brokerage/accounts',
    );
  });

  it('parses the documented first page into camel-case accounts with canonical balances, has_next, and the cursor', async () => {
    const { client } = clientFor({ replies: [ok(FIRST_PAGE_BODY)] });
    expect(
      await Effect.runPromise(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
    ).toEqual({
      accounts: [
        {
          accountUuid: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          currency: 'USD',
          available: '1250.5',
          hold: '0',
          portfolioUuid: PORTFOLIO_UUID,
        },
        {
          accountUuid: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
          currency: 'BTC',
          available: '0.015',
          hold: '0.001',
          portfolioUuid: PORTFOLIO_UUID,
        },
      ],
      hasNext: true,
      cursor: '789100',
    });
  });

  it('reads an empty or absent cursor on the last page as null', async () => {
    const { cursor: _cursor, ...withoutCursor } = singlePage([usdcAccount('300.00')]);
    for (const body of [singlePage([usdcAccount('300.00')]), withoutCursor]) {
      const { client } = clientFor({ replies: [ok(body)] });
      const page = await Effect.runPromise(
        client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }),
      );
      expect(page.hasNext).toBe(false);
      expect(page.cursor).toBeNull();
    }
  });

  it('canonicalizes balances by removing trailing fractional zeros and a trailing point', async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['1.2300', '1.23'],
      ['0.0000', '0'],
      ['5', '5'],
      ['7.', '7'],
      ['1250.50', '1250.5'],
      ['1.0000000000000000000', '1'],
      ['999999999999999999.000000000000000001', '999999999999999999.000000000000000001'],
    ];
    for (const [wire, canonical] of cases) {
      const { client } = clientFor({ replies: [ok(singlePage([usdcAccount(wire, wire)]))] });
      const page = await Effect.runPromise(
        client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }),
      );
      expect(page.accounts[0]?.available, wire).toBe(canonical);
      expect(page.accounts[0]?.hold, wire).toBe(canonical);
    }
  });

  it('fails with response_invalid for a negative, exponent, signed, malformed, or over-long available or hold balance', async () => {
    for (const value of [
      '-1',
      '-0',
      '+1',
      '1e3',
      '1E3',
      '0.1234567890123456789',
      '1234567890123456789',
      '01.5',
      '.5',
      '1.2.3',
      ' 1',
      '',
      'NaN',
    ]) {
      for (const body of [
        singlePage([usdcAccount(value)]),
        singlePage([usdcAccount('1', value)]),
      ]) {
        const { client } = clientFor({ replies: [ok(body)] });
        expect(
          await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
          JSON.stringify(value),
        ).toEqual(RESPONSE_INVALID_200);
      }
    }
  });

  it('accepts a currency of 1 to 16 uppercase letters or digits', async () => {
    for (const currency of ['USDC', 'X', '1INCH', 'ABCDEFGHIJKLMNOP']) {
      const { client } = clientFor({
        replies: [
          ok(
            singlePage([
              account({
                uuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
                currency,
                available: '1',
                hold: '0',
              }),
            ]),
          ),
        ],
      });
      const page = await Effect.runPromise(
        client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }),
      );
      expect(page.accounts[0]?.currency).toBe(currency);
    }
  });

  it('fails with response_invalid for a currency that is not 1 to 16 uppercase letters or digits', async () => {
    for (const currency of ['usdc', '', 'ABCDEFGHIJKLMNOPQ', 'US D', 'USD-C']) {
      const { client } = clientFor({
        replies: [
          ok(
            singlePage([
              account({
                uuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
                currency,
                available: '1',
                hold: '0',
              }),
            ]),
          ),
        ],
      });
      expect(
        await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
        JSON.stringify(currency),
      ).toEqual(RESPONSE_INVALID_200);
    }
  });

  it.each(['uuid', 'currency', 'available_balance', 'hold', 'retail_portfolio_id'])(
    'fails with response_invalid when an account has no %s',
    async (field) => {
      const { client } = clientFor({
        replies: [ok(singlePage([withoutField(usdcAccount('1'), field)]))],
      });
      expect(await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
        RESPONSE_INVALID_200,
      );
    },
  );

  it('fails with response_invalid for an account uuid that is not a canonical UUID', async () => {
    for (const uuid of NON_CANONICAL_UUIDS) {
      const { client } = clientFor({ replies: [ok(singlePage([{ ...usdcAccount('1'), uuid }]))] });
      expect(
        await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
        uuid,
      ).toEqual(RESPONSE_INVALID_200);
    }
  });

  it('fails with response_invalid when an available_balance currency is missing or differs from the account currency', async () => {
    for (const availableBalance of [
      { value: '1' },
      { value: '1', currency: 'USD' },
      { value: '1', currency: 'usdc' },
    ]) {
      const { client } = clientFor({
        replies: [ok(singlePage([{ ...usdcAccount('1'), available_balance: availableBalance }]))],
      });
      expect(
        await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
        JSON.stringify(availableBalance),
      ).toEqual(RESPONSE_INVALID_200);
    }
  });

  it('fails with response_invalid when a hold currency is missing or differs from the account currency', async () => {
    for (const hold of [
      { value: '0' },
      { value: '0', currency: 'USD' },
      { value: '0', currency: 'usdc' },
    ]) {
      const { client } = clientFor({
        replies: [ok(singlePage([{ ...usdcAccount('1'), hold }]))],
      });
      expect(
        await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
        JSON.stringify(hold),
      ).toEqual(RESPONSE_INVALID_200);
    }
  });

  it('fails with response_invalid when has_next is absent', async () => {
    const { has_next: _hasNext, ...withoutHasNext } = FIRST_PAGE_BODY;
    const { client } = clientFor({ replies: [ok(withoutHasNext)] });
    expect(await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
      RESPONSE_INVALID_200,
    );
  });

  it('fails with response_invalid when has_next is true and the cursor is empty or absent', async () => {
    const { cursor: _cursor, ...withoutCursor } = FIRST_PAGE_BODY;
    for (const body of [withoutCursor, { ...FIRST_PAGE_BODY, cursor: '' }]) {
      const { client } = clientFor({ replies: [ok(body)] });
      expect(await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
        RESPONSE_INVALID_200,
      );
    }
  });

  it('fails with response_invalid for a page with has_next true and no accounts, so every continuing page adds an account', async () => {
    const { client } = clientFor({ replies: [ok({ ...FIRST_PAGE_BODY, accounts: [], size: 0 })] });
    expect(await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
      RESPONSE_INVALID_200,
    );
  });

  it('accepts a last page with no accounts', async () => {
    const { client } = clientFor({ replies: [ok(singlePage([]))] });
    expect(
      await Effect.runPromise(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
    ).toEqual({ accounts: [], hasNext: false, cursor: null });
  });

  it('accepts an account whose portfolio is the requested UUID written in uppercase, because UUID hex compares without case', async () => {
    const { client } = clientFor({
      replies: [
        ok(
          singlePage([{ ...usdcAccount('1'), retail_portfolio_id: PORTFOLIO_UUID.toUpperCase() }]),
        ),
      ],
    });
    const page = await Effect.runPromise(
      client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID }),
    );
    expect(page.accounts).toHaveLength(1);
  });

  it('fails with response_invalid when any account names another portfolio or a portfolio that is not a canonical UUID', async () => {
    for (const portfolio of [OTHER_PORTFOLIO_UUID, 'MarketDataSyncAgent2']) {
      const { client } = clientFor({
        replies: [
          ok({
            ...FIRST_PAGE_BODY,
            accounts: [
              ...FIRST_PAGE_BODY.accounts,
              { ...usdcAccount('1'), retail_portfolio_id: portfolio },
            ],
          }),
        ],
      });
      expect(
        await failureOf(client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
        portfolio,
      ).toEqual(RESPONSE_INVALID_200);
    }
  });

  it('dies with a TypeError and sends no request when the portfolioUuid argument is not a canonical UUID', async () => {
    for (const portfolioUuid of NON_CANONICAL_UUIDS) {
      const { client, requests } = clientFor({ replies: [ok(singlePage([]))] });
      expectNonCanonicalPortfolioTypeError(
        await defectOf(client.firstAccountsPage({ portfolioUuid }), portfolioUuid),
        portfolioUuid,
      );
      expect(requests, portfolioUuid).toEqual([]);
    }
  });
});

const numberedAccount = (index: number) =>
  account({
    uuid: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    currency: `A${index}`,
    available: `${index}.50`,
    hold: '0',
  });

const numberedPages = (sizes: ReadonlyArray<number>, lastHasNext = false) => {
  let next = 0;
  return sizes.map((size, page) => {
    const accounts = Array.from({ length: size }, () => numberedAccount(next++));
    const hasNext = page < sizes.length - 1 || lastHasNext;
    return {
      accounts,
      has_next: hasNext,
      cursor: hasNext ? `cursor-${page + 1}` : '',
      size,
    };
  });
};

const cursorsSent = (requests: ReadonlyArray<ProviderHttpRequest>) =>
  requests.map((request) => request.query.find(([name]) => name === 'cursor')?.[1] ?? null);

describe('Coinbase read client account listing', () => {
  it('follows each cursor over three pages, sends limit 250 and the portfolio filter on every page, and returns a listing of the requested portfolio that holds every account once in page order', async () => {
    const { client, requests } = clientFor({
      replies: [
        ok(FIRST_PAGE_BODY),
        ok({
          accounts: [
            account({
              uuid: 'd4e5f6a7-b8c9-4d0e-8f1a-2b3c4d5e6f7a',
              currency: 'ETH',
              available: '2.5000',
              hold: '0.0000',
            }),
          ],
          has_next: true,
          cursor: '789101',
          size: 1,
        }),
        ok(singlePage([usdcAccount('300.00')])),
      ],
    });
    const listing = await Effect.runPromise(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }));
    expect(listing.portfolioUuid).toBe(PORTFOLIO_UUID);
    expect(listing.accounts).toEqual([
      {
        accountUuid: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        currency: 'USD',
        available: '1250.5',
        hold: '0',
        portfolioUuid: PORTFOLIO_UUID,
      },
      {
        accountUuid: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
        currency: 'BTC',
        available: '0.015',
        hold: '0.001',
        portfolioUuid: PORTFOLIO_UUID,
      },
      {
        accountUuid: 'd4e5f6a7-b8c9-4d0e-8f1a-2b3c4d5e6f7a',
        currency: 'ETH',
        available: '2.5',
        hold: '0',
        portfolioUuid: PORTFOLIO_UUID,
      },
      {
        accountUuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
        currency: 'USDC',
        available: '300',
        hold: '0',
        portfolioUuid: PORTFOLIO_UUID,
      },
    ]);
    expect(requests.map((request) => request.query)).toEqual([
      [
        ['limit', '250'],
        ['retail_portfolio_id', PORTFOLIO_UUID],
      ],
      [
        ['limit', '250'],
        ['retail_portfolio_id', PORTFOLIO_UUID],
        ['cursor', '789100'],
      ],
      [
        ['limit', '250'],
        ['retail_portfolio_id', PORTFOLIO_UUID],
        ['cursor', '789101'],
      ],
    ]);
    for (const request of requests) {
      expect(request.path).toBe('/api/v3/brokerage/accounts');
      expect(request.credential).toEqual({ kind: 'caller_signed' });
      expect(verifiedClaims(request.headers.authorization).uri).toBe(
        'GET api.coinbase.com/api/v3/brokerage/accounts',
      );
    }
  });

  it('fails with provider_error and status 500 when the fourth page fails after three cursors were followed', async () => {
    const { client, requests } = clientFor({
      replies: [...numberedPages([2, 2, 2], true).map(ok), status(500)],
    });
    expect(await failureOf(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
      new CoinbaseRequestFailed({ reason: 'provider_error', status: 500 }),
    );
    expect(cursorsSent(requests)).toEqual([null, 'cursor-1', 'cursor-2', 'cursor-3']);
  });

  it('returns exactly 1,000 accounts across pages', async () => {
    const { client } = clientFor({ replies: numberedPages([250, 250, 250, 250]).map(ok) });
    const listing = await Effect.runPromise(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }));
    expect(listing.accounts).toHaveLength(1_000);
    expect(new Set(listing.accounts.map((entry) => entry.accountUuid)).size).toBe(1_000);
  });

  it('returns all 1,000 accounts when Coinbase lists one account on each page, so the account cap and not a page count ends the listing', async () => {
    const { client, requests } = clientFor({
      replies: numberedPages(Array.from({ length: 1_000 }, () => 1)).map(ok),
    });
    const listing = await Effect.runPromise(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }));
    expect(listing.accounts).toHaveLength(1_000);
    expect(requests).toHaveLength(1_000);
  });

  it('fails with CoinbaseSnapshotTooLarge once one account on each page passes 1,000 accounts, and requests no further page', async () => {
    const { client, requests } = clientFor({
      replies: numberedPages(
        Array.from({ length: 1_002 }, () => 1),
        true,
      ).map(ok),
    });
    expect(await failureOf(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
      new CoinbaseSnapshotTooLarge({ accountCount: 1_001 }),
    );
    expect(requests).toHaveLength(1_001);
  });

  it('fails with CoinbaseSnapshotTooLarge for 1,001 accounts across pages and requests no page after the count passes 1,000', async () => {
    const { client, requests } = clientFor({
      replies: numberedPages([250, 250, 250, 250, 1, 5], true).map(ok),
    });
    expect(await failureOf(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
      new CoinbaseSnapshotTooLarge({ accountCount: 1_001 }),
    );
    expect(requests).toHaveLength(5);
  });

  it('fails with response_invalid when a later page names another portfolio', async () => {
    const [first, second] = numberedPages([2, 1]);
    const { client } = clientFor({
      replies: [
        ok(first),
        ok({
          ...second,
          accounts: [{ ...numberedAccount(9), retail_portfolio_id: OTHER_PORTFOLIO_UUID }],
        }),
      ],
    });
    expect(await failureOf(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
      RESPONSE_INVALID_200,
    );
  });

  it('fails with response_invalid and status 200 when a later page repeats an account UUID from an earlier page, compared without case, so no account is counted twice', async () => {
    const repeatedUuid = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
    for (const uuid of [repeatedUuid, repeatedUuid.toUpperCase()]) {
      const { client, requests } = clientFor({
        replies: [ok(FIRST_PAGE_BODY), ok(singlePage([{ ...numberedAccount(9), uuid }]))],
      });
      expect(await failureOf(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID })), uuid).toEqual(
        RESPONSE_INVALID_200,
      );
      expect(requests).toHaveLength(2);
    }
  });

  it('fails both the listing and the first page with response_invalid and status 200 when one page lists an account UUID twice, compared without case', async () => {
    const repeated = usdcAccount('1');
    for (const uuid of [repeated.uuid, repeated.uuid.toUpperCase()]) {
      const body = singlePage([repeated, { ...usdcAccount('2'), uuid }]);
      const listing = clientFor({ replies: [ok(body)] });
      expect(
        await failureOf(listing.client.listAccounts({ portfolioUuid: PORTFOLIO_UUID })),
        uuid,
      ).toEqual(RESPONSE_INVALID_200);
      const firstPage = clientFor({ replies: [ok(body)] });
      expect(
        await failureOf(firstPage.client.firstAccountsPage({ portfolioUuid: PORTFOLIO_UUID })),
        uuid,
      ).toEqual(RESPONSE_INVALID_200);
    }
  });

  it('fails with response_invalid when a page after the first has has_next true and no accounts', async () => {
    const { client, requests } = clientFor({
      replies: [
        ...numberedPages([2], true).map(ok),
        ok({ accounts: [], has_next: true, cursor: 'cursor-2', size: 0 }),
        ok(singlePage([usdcAccount('1')])),
      ],
    });
    expect(await failureOf(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }))).toEqual(
      RESPONSE_INVALID_200,
    );
    expect(requests).toHaveLength(2);
  });

  it("fails with the signer's ProtectedSecretMissing unchanged and sends no further request when signing a later page fails", async () => {
    const missing = new ProtectedSecretMissing({
      purpose: 'provider-credential',
      handle: 'pcr_00112233445566778899aabbccddeeff',
    });
    let signatures = 0;
    const { client, requests } = clientFor({
      replies: numberedPages([2, 1]).map(ok),
      signer: (payload) => (signatures++ === 0 ? p256Signer(payload) : Effect.fail(missing)),
    });
    expect(await failureOf(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }))).toBe(missing);
    expect(requests).toHaveLength(1);
  });

  it('dies with a TypeError and sends no request when the portfolioUuid argument is not a canonical UUID', async () => {
    for (const portfolioUuid of NON_CANONICAL_UUIDS) {
      const { client, requests } = clientFor({ replies: [ok(singlePage([]))] });
      expectNonCanonicalPortfolioTypeError(
        await defectOf(client.listAccounts({ portfolioUuid }), portfolioUuid),
        portfolioUuid,
      );
      expect(requests, portfolioUuid).toEqual([]);
    }
  });

  it('accepts a portfolioUuid argument written as an uppercase canonical UUID and records that argument as the listing portfolio', async () => {
    const { client, requests } = clientFor({ replies: [ok(singlePage([usdcAccount('1')]))] });
    const listing = await Effect.runPromise(
      client.listAccounts({ portfolioUuid: PORTFOLIO_UUID.toUpperCase() }),
    );
    expect(listing.portfolioUuid).toBe(PORTFOLIO_UUID.toUpperCase());
    expect(listing.accounts).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  it('returns a listing whose portfolio, account list, and every account refuse changes after the read, so the listing keeps the values Coinbase returned', async () => {
    const { client } = clientFor({ replies: [ok(singlePage([usdcAccount('300.00', '1.5')]))] });
    const listing = await Effect.runPromise(client.listAccounts({ portfolioUuid: PORTFOLIO_UUID }));
    const listed = listing.accounts[0] ?? {};
    expect(Reflect.set(listing, 'portfolioUuid', OTHER_PORTFOLIO_UUID)).toBe(false);
    expect(Reflect.set(listing.accounts, 1, listed)).toBe(false);
    expect(Reflect.set(listed, 'available', '999999')).toBe(false);
    expect(Reflect.defineProperty(listed, 'hold', { value: '0' })).toBe(false);
    expect(Reflect.deleteProperty(listed, 'currency')).toBe(false);
    expect(listing).toEqual({
      rail: 'live_rail',
      portfolioUuid: PORTFOLIO_UUID,
      accounts: [
        {
          accountUuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
          currency: 'USDC',
          available: '300',
          hold: '1.5',
          portfolioUuid: PORTFOLIO_UUID,
        },
      ],
    });
  });
});
