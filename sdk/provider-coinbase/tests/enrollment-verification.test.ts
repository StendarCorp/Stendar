import { generateKeyPairSync, sign } from 'node:crypto';
import { parseDecimal } from '@stendar/control/contracts';
import {
  ProtectedSecretMissing,
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  ResourceUnavailable,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  makeCoinbaseAuthorization,
  makeCoinbaseReadClient,
  verifyCoinbaseEnrollment,
  type CoinbaseSigner,
} from '@stendar/provider-coinbase/assembly';
import { inferCoinbaseSettlementAsset, type CoinbaseAccount } from '@stendar/provider-coinbase';

const KEY_NAME = 'organizations/test-org/apiKeys/test-key';
const PORTFOLIO_UUID = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';

type HeldCurrency = 'USD' | 'BTC' | 'USDC' | 'CAD';

type SettlementAssetChoice = Parameters<
  typeof verifyCoinbaseEnrollment
>[1]['confirmedSettlementAsset'];

const ACCOUNT_UUIDS: Readonly<Record<HeldCurrency, string>> = {
  USD: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  BTC: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
  USDC: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
  CAD: 'd4e5f6a7-b8c9-4d0e-9f2a-3b4c5d6e7f80',
};

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

const p256Signer: CoinbaseSigner = (payload) =>
  Effect.sync(() => sign('sha256', payload, { key: privateKey, dsaEncoding: 'ieee-p1363' }));

type Reply = Effect.Effect<
  ProviderHttpResponse,
  ProviderTransportNotSent | ProviderTransportUncertain
>;

const ok = (body: unknown): Reply =>
  Effect.succeed({ status: 200, headers: {}, body: JSON.stringify(body) });

const status = (code: number): Reply =>
  Effect.succeed({
    status: code,
    headers: {},
    body: '{"error":"x","code":0,"message":"x","details":[]}',
  });

const notSent: Reply = Effect.fail(
  new ProviderTransportNotSent({ reason: 'connect', host: 'api.coinbase.com' }),
);

const uncertain: Reply = Effect.fail(
  new ProviderTransportUncertain({ reason: 'timeout', host: 'api.coinbase.com' }),
);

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

const verify = (input: {
  readonly replies: ReadonlyArray<Reply>;
  readonly confirmedSettlementAsset: SettlementAssetChoice;
  readonly signer?: CoinbaseSigner;
}) => {
  const recording = makeRecordingTransport(input.replies);
  const client = makeCoinbaseReadClient({
    rail: 'live_rail',
    transport: recording.transport,
    authorization: makeCoinbaseAuthorization({
      keyName: KEY_NAME,
      signer: input.signer ?? p256Signer,
      nowMilliseconds: () => Effect.succeed(1_700_000_000_123),
    }),
  });
  return {
    program: verifyCoinbaseEnrollment(client, {
      confirmedSettlementAsset: input.confirmedSettlementAsset,
    }),
    requests: recording.requests,
  };
};

const keyPermissionsBody = (permissions: {
  readonly can_view: boolean;
  readonly can_trade: boolean;
  readonly can_transfer?: boolean;
}) => ({ ...permissions, portfolio_uuid: PORTFOLIO_UUID, portfolio_type: 'DEFAULT' });

const VIEW_AND_TRADE = keyPermissionsBody({ can_view: true, can_trade: true, can_transfer: false });

const wireAccount = (currency: HeldCurrency) => ({
  uuid: ACCOUNT_UUIDS[currency],
  name: `${currency} Wallet`,
  currency,
  available_balance: { value: '10.5', currency },
  default: currency === 'USD',
  active: true,
  created_at: '2026-01-05T10:00:00Z',
  updated_at: '2026-10-01T09:30:00Z',
  type: currency === 'USD' || currency === 'CAD' ? 'ACCOUNT_TYPE_FIAT' : 'ACCOUNT_TYPE_CRYPTO',
  ready: true,
  hold: { value: '0', currency },
  retail_portfolio_id: PORTFOLIO_UUID,
  platform: 'ACCOUNT_PLATFORM_CONSUMER',
});

const accountsPage = (...currencies: ReadonlyArray<HeldCurrency>) => ({
  accounts: currencies.map(wireAccount),
  has_next: false,
  cursor: '',
  size: currencies.length,
});

describe('Coinbase enrollment verification', () => {
  it('verifies a view-and-trade key with its portfolio, portfolio type, permissions, and the stated settlement asset', async () => {
    const { program } = verify({
      replies: [ok(VIEW_AND_TRADE), ok(accountsPage('USD', 'BTC'))],
      confirmedSettlementAsset: 'USD',
    });
    expect(await Effect.runPromise(program)).toEqual({
      kind: 'verified',
      portfolioUuid: PORTFOLIO_UUID,
      portfolioType: 'DEFAULT',
      settlementAsset: 'USD',
      permissions: { canView: true, canTrade: true, canTransfer: false },
    });
  });

  it('verifies a key that can transfer with its transfer permission recorded, leaving the refusal to the connections owner', async () => {
    const { program } = verify({
      replies: [
        ok(keyPermissionsBody({ can_view: true, can_trade: true, can_transfer: true })),
        ok(accountsPage('USD')),
      ],
      confirmedSettlementAsset: 'USD',
    });
    expect(await Effect.runPromise(program)).toEqual({
      kind: 'verified',
      portfolioUuid: PORTFOLIO_UUID,
      portfolioType: 'DEFAULT',
      settlementAsset: 'USD',
      permissions: { canView: true, canTrade: true, canTransfer: true },
    });
  });

  it('verifies a key whose transfer permission Coinbase does not report with that permission recorded as unknown', async () => {
    const { program } = verify({
      replies: [
        ok(keyPermissionsBody({ can_view: true, can_trade: true })),
        ok(accountsPage('USD')),
      ],
      confirmedSettlementAsset: 'USD',
    });
    expect(await Effect.runPromise(program)).toEqual({
      kind: 'verified',
      portfolioUuid: PORTFOLIO_UUID,
      portfolioType: 'DEFAULT',
      settlementAsset: 'USD',
      permissions: { canView: true, canTrade: true, canTransfer: null },
    });
  });

  it('fails a key that cannot view with credential_cannot_view and sends no accounts request', async () => {
    const { program, requests } = verify({
      replies: [
        ok(keyPermissionsBody({ can_view: false, can_trade: true, can_transfer: false })),
        ok(accountsPage('USD')),
      ],
      confirmedSettlementAsset: 'USD',
    });
    expect(await Effect.runPromise(program)).toEqual({
      kind: 'failed',
      reason: 'credential_cannot_view',
    });
    expect(requests.map(({ path }) => path)).toEqual(['/api/v3/brokerage/key_permissions']);
  });

  it.each([401, 403])(
    'fails with credential_rejected when the key permissions request answers %i, and sends no accounts request',
    async (code) => {
      const { program, requests } = verify({
        replies: [status(code), ok(accountsPage('USD'))],
        confirmedSettlementAsset: 'USD',
      });
      expect(await Effect.runPromise(program)).toEqual({
        kind: 'failed',
        reason: 'credential_rejected',
      });
      expect(requests).toHaveLength(1);
    },
  );

  it.each([401, 403])(
    'fails with credential_rejected when the first accounts page request answers %i',
    async (code) => {
      const { program } = verify({
        replies: [ok(VIEW_AND_TRADE), status(code)],
        confirmedSettlementAsset: 'USD',
      });
      expect(await Effect.runPromise(program)).toEqual({
        kind: 'failed',
        reason: 'credential_rejected',
      });
    },
  );

  it.each([
    ['not_sent', notSent],
    ['uncertain', uncertain],
    ['rate_limited', status(429)],
    ['provider_error', status(500)],
    ['response_invalid for status 404', status(404)],
    [
      'response_invalid for a portfolio UUID that is not a canonical UUID',
      ok({ ...VIEW_AND_TRADE, portfolio_uuid: 'MarketDataSyncAgent2' }),
    ],
  ] as const)(
    'fails with provider_unreachable when the key permissions request fails with %s, and sends no accounts request',
    async (_failure, reply) => {
      const { program, requests } = verify({
        replies: [reply, ok(accountsPage('USD'))],
        confirmedSettlementAsset: 'USD',
      });
      expect(await Effect.runPromise(program)).toEqual({
        kind: 'failed',
        reason: 'provider_unreachable',
      });
      expect(requests).toHaveLength(1);
    },
  );

  it.each([
    ['response_invalid for status 404', status(404)],
    [
      'response_invalid for a page that lists one account twice',
      ok({ ...accountsPage('USD'), accounts: [wireAccount('USD'), wireAccount('USD')] }),
    ],
  ] as const)(
    'fails with provider_unreachable when the first accounts page request fails with %s',
    async (_failure, reply) => {
      const { program } = verify({
        replies: [ok(VIEW_AND_TRADE), reply],
        confirmedSettlementAsset: 'USD',
      });
      expect(await Effect.runPromise(program)).toEqual({
        kind: 'failed',
        reason: 'provider_unreachable',
      });
    },
  );

  it('records a stated USDC settlement asset even when the portfolio holds a USD account', async () => {
    const { program } = verify({
      replies: [ok(VIEW_AND_TRADE), ok(accountsPage('USD', 'USDC'))],
      confirmedSettlementAsset: 'USDC',
    });
    expect(await Effect.runPromise(program)).toMatchObject({
      kind: 'verified',
      settlementAsset: 'USDC',
    });
  });

  it.each([
    [['USD', 'USDC'], 'USD'],
    [['CAD', 'USDC'], 'USDC'],
  ] as const)(
    'detects the settlement asset from accounts in %j as %s when the human asks Stendar to detect it',
    async (currencies, settlementAsset) => {
      const { program } = verify({
        replies: [ok(VIEW_AND_TRADE), ok(accountsPage(...currencies))],
        confirmedSettlementAsset: null,
      });
      expect(await Effect.runPromise(program)).toMatchObject({
        kind: 'verified',
        settlementAsset,
      });
    },
  );

  it('fails detection over accounts in CAD and BTC with settlement_asset_unknown and sends no request after the first accounts page', async () => {
    const { program, requests } = verify({
      replies: [ok(VIEW_AND_TRADE), ok(accountsPage('CAD', 'BTC')), ok(accountsPage('USD'))],
      confirmedSettlementAsset: null,
    });
    expect(await Effect.runPromise(program)).toEqual({
      kind: 'failed',
      reason: 'settlement_asset_unknown',
    });
    expect(requests.map(({ path }) => path)).toEqual([
      '/api/v3/brokerage/key_permissions',
      '/api/v3/brokerage/accounts',
    ]);
  });

  it("fails with the signer's ProtectedSecretMissing unchanged and sends no request", async () => {
    const missing = new ProtectedSecretMissing({
      purpose: 'provider-credential',
      handle: 'pcr_00112233445566778899aabbccddeeff',
    });
    const { program, requests } = verify({
      replies: [ok(VIEW_AND_TRADE), ok(accountsPage('USD'))],
      confirmedSettlementAsset: 'USD',
      signer: () => Effect.fail(missing),
    });
    expect(await Effect.runPromise(Effect.flip(program))).toBe(missing);
    expect(requests).toEqual([]);
  });

  it("fails with the signer's ResourceUnavailable unchanged when custody fails while signing the accounts request", async () => {
    const unavailable = new ResourceUnavailable({
      resource: 'protected-secret-custody',
      cause: 'custody locked',
    });
    let signatures = 0;
    const { program, requests } = verify({
      replies: [ok(VIEW_AND_TRADE), ok(accountsPage('USD'))],
      confirmedSettlementAsset: 'USD',
      signer: (payload) => {
        signatures += 1;
        return signatures === 1 ? p256Signer(payload) : Effect.fail(unavailable);
      },
    });
    expect(await Effect.runPromise(Effect.flip(program))).toBe(unavailable);
    expect(requests.map(({ path }) => path)).toEqual(['/api/v3/brokerage/key_permissions']);
  });

  it('sends exactly two requests on success: key permissions, then the first accounts page of the key portfolio', async () => {
    const { program, requests } = verify({
      replies: [ok(VIEW_AND_TRADE), ok(accountsPage('USD', 'BTC'))],
      confirmedSettlementAsset: 'USD',
    });
    expect((await Effect.runPromise(program)).kind).toBe('verified');
    expect(
      requests.map(({ method, path, query }) => ({
        method,
        path,
        portfolio: query.find(([name]) => name === 'retail_portfolio_id')?.[1] ?? null,
      })),
    ).toEqual([
      { method: 'GET', path: '/api/v3/brokerage/key_permissions', portfolio: null },
      { method: 'GET', path: '/api/v3/brokerage/accounts', portfolio: PORTFOLIO_UUID },
    ]);
  });
});

const heldAccount = (currency: HeldCurrency): CoinbaseAccount => ({
  accountUuid: ACCOUNT_UUIDS[currency],
  currency,
  available: parseDecimal('0'),
  hold: parseDecimal('0'),
  portfolioUuid: PORTFOLIO_UUID,
});

describe('Coinbase settlement asset detection', () => {
  it('detects USD when any account is in USD, otherwise USDC when any account is in USDC, otherwise nothing', () => {
    const cases: ReadonlyArray<
      readonly [ReadonlyArray<HeldCurrency>, ReturnType<typeof inferCoinbaseSettlementAsset>]
    > = [
      [['USDC', 'BTC', 'USD'], 'USD'],
      [['USD'], 'USD'],
      [['CAD', 'USDC'], 'USDC'],
      [['USDC'], 'USDC'],
      [['CAD', 'BTC'], null],
      [[], null],
    ];
    for (const [currencies, settlementAsset] of cases) {
      expect(inferCoinbaseSettlementAsset(currencies.map(heldAccount)), currencies.join(',')).toBe(
        settlementAsset,
      );
    }
  });
});
