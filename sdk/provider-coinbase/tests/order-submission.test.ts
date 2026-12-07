import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { parseDecimal } from '@stendar/control/contracts';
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
  makeCoinbaseAuthorization,
  makeCoinbaseTradeClient,
  type CoinbaseSigner,
} from '@stendar/provider-coinbase/assembly';
import {
  coinbaseCreateOrderBody,
  coinbaseOrderConfiguration,
  coinbasePreviewOrderBody,
  type CoinbaseRail,
} from '@stendar/provider-coinbase';
import { matching } from '../../../tests/matchers.js';

const PORTFOLIO_UUID = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';
const CLIENT_ORDER_ID = '7b2a1d4f-3c5e-4d9f-8a21-4b6c8d0e2f3a';

const marketBuyConfiguration = () =>
  coinbaseOrderConfiguration({
    orderType: 'market',
    baseSize: parseDecimal('0.001'),
    worstPrice: parseDecimal('61000'),
  });

const CAPPED_MARKET_CONFIGURATION = {
  sor_limit_ioc: { base_size: '0.001', limit_price: '61000' },
};

describe('Coinbase order bodies', () => {
  it('builds a market buy of 0.001 as an immediate-or-cancel limit capped at the worst price, sor_limit_ioc with base_size and limit_price', () => {
    expect(
      coinbaseCreateOrderBody({
        clientOrderId: CLIENT_ORDER_ID,
        productId: 'BTC-USD',
        side: 'buy',
        configuration: marketBuyConfiguration(),
        portfolioUuid: PORTFOLIO_UUID,
      }),
    ).toStrictEqual({
      client_order_id: CLIENT_ORDER_ID,
      product_id: 'BTC-USD',
      side: 'BUY',
      order_configuration: CAPPED_MARKET_CONFIGURATION,
      retail_portfolio_id: PORTFOLIO_UUID,
    });
  });

  it('builds a market sell as sor_limit_ioc whose limit_price is the worst price, so the sell never executes below it', () => {
    expect(
      coinbaseCreateOrderBody({
        clientOrderId: CLIENT_ORDER_ID,
        productId: 'BTC-USD',
        side: 'sell',
        configuration: coinbaseOrderConfiguration({
          orderType: 'market',
          baseSize: parseDecimal('0.001'),
          worstPrice: parseDecimal('59000.5'),
        }),
        portfolioUuid: PORTFOLIO_UUID,
      }),
    ).toStrictEqual({
      client_order_id: CLIENT_ORDER_ID,
      product_id: 'BTC-USD',
      side: 'SELL',
      order_configuration: { sor_limit_ioc: { base_size: '0.001', limit_price: '59000.5' } },
      retail_portfolio_id: PORTFOLIO_UUID,
    });
  });

  it('builds a limit sell as limit_limit_gtc with base_size, limit_price, and post_only false', () => {
    expect(
      coinbaseCreateOrderBody({
        clientOrderId: CLIENT_ORDER_ID,
        productId: 'BTC-USD',
        side: 'sell',
        configuration: coinbaseOrderConfiguration({
          orderType: 'limit',
          baseSize: parseDecimal('0.001'),
          limitPrice: parseDecimal('60000'),
        }),
        portfolioUuid: PORTFOLIO_UUID,
      }),
    ).toStrictEqual({
      client_order_id: CLIENT_ORDER_ID,
      product_id: 'BTC-USD',
      side: 'SELL',
      order_configuration: {
        limit_limit_gtc: { base_size: '0.001', limit_price: '60000', post_only: false },
      },
      retail_portfolio_id: PORTFOLIO_UUID,
    });
  });

  it('builds the preview body for the same order without client_order_id, so a preview never binds the correlation ID', () => {
    expect(
      coinbasePreviewOrderBody({
        productId: 'BTC-USD',
        side: 'buy',
        configuration: marketBuyConfiguration(),
        portfolioUuid: PORTFOLIO_UUID,
      }),
    ).toStrictEqual({
      product_id: 'BTC-USD',
      side: 'BUY',
      order_configuration: CAPPED_MARKET_CONFIGURATION,
      retail_portfolio_id: PORTFOLIO_UUID,
    });
  });
});

const orderBodyInput = (overrides: {
  readonly productId?: string;
  readonly portfolioUuid?: string;
}) => ({
  productId: overrides.productId ?? 'BTC-USD',
  side: 'buy' as const,
  configuration: marketBuyConfiguration(),
  portfolioUuid: overrides.portfolioUuid ?? PORTFOLIO_UUID,
});

describe('Coinbase order bodies refuse input that could send a different order than the plan', () => {
  it('throws TypeError for a zero base size on either order shape, so no order of nothing is sent', () => {
    expect(() =>
      coinbaseOrderConfiguration({
        orderType: 'market',
        baseSize: parseDecimal('0'),
        worstPrice: parseDecimal('61000'),
      }),
    ).toThrow(new TypeError('a Coinbase order base size must be greater than zero'));
    expect(() =>
      coinbaseOrderConfiguration({
        orderType: 'limit',
        baseSize: parseDecimal('0'),
        limitPrice: parseDecimal('60000'),
      }),
    ).toThrow(new TypeError('a Coinbase order base size must be greater than zero'));
  });

  it('throws TypeError for a zero worst price, so a market order is never sent without a price cap', () => {
    expect(() =>
      coinbaseOrderConfiguration({
        orderType: 'market',
        baseSize: parseDecimal('0.001'),
        worstPrice: parseDecimal('0'),
      }),
    ).toThrow(new TypeError('a Coinbase worst price must be greater than zero'));
  });

  it('throws TypeError for a zero limit price, so a limit order never rests at no price', () => {
    expect(() =>
      coinbaseOrderConfiguration({
        orderType: 'limit',
        baseSize: parseDecimal('0.001'),
        limitPrice: parseDecimal('0'),
      }),
    ).toThrow(new TypeError('a Coinbase limit price must be greater than zero'));
  });

  it.each(['btc-usd', 'BTC', 'BTC-USD/../orders', 'BTC-USD?limit=1', 'BTC-USD ', '-USD', ''])(
    'throws TypeError for the product ID %j on preview and create bodies, so no other path or product is reached',
    (productId) => {
      const expected = new TypeError(
        'a Coinbase product ID must be two uppercase symbols joined by a hyphen',
      );
      expect(() => coinbasePreviewOrderBody(orderBodyInput({ productId }))).toThrow(expected);
      expect(() =>
        coinbaseCreateOrderBody({
          ...orderBodyInput({ productId }),
          clientOrderId: CLIENT_ORDER_ID,
        }),
      ).toThrow(expected);
    },
  );

  it.each(['3f8e1c2a7b4d4e6f9a1b2c3d4e5f6a7b', '3F8E1C2A-7b4d-4e6f-9a1b-2c3d4e5f6a7b', ''])(
    'throws TypeError for the non-canonical portfolio UUID %j on preview and create bodies',
    (portfolioUuid) => {
      const expected = new TypeError('a Coinbase portfolio UUID must be a canonical UUID');
      expect(() => coinbasePreviewOrderBody(orderBodyInput({ portfolioUuid }))).toThrow(expected);
      expect(() =>
        coinbaseCreateOrderBody({
          ...orderBodyInput({ portfolioUuid }),
          clientOrderId: CLIENT_ORDER_ID,
        }),
      ).toThrow(expected);
    },
  );

  it.each(['', ' act_1', 'act/1', 'act 1', `a${'b'.repeat(128)}`])(
    'throws TypeError for the client order ID %j, so the create body always carries the action correlation token',
    (clientOrderId) => {
      expect(() => coinbaseCreateOrderBody({ ...orderBodyInput({}), clientOrderId })).toThrow(
        new TypeError('a Coinbase client order ID must be an action correlation token'),
      );
    },
  );

  it('accepts an action ID with an attempt ordinal as the client order ID, as the actions owner forms correlation IDs', () => {
    const clientOrderId = `act_${'0123456789abcdef'.repeat(2)}:1`;
    expect(coinbaseCreateOrderBody({ ...orderBodyInput({}), clientOrderId }).client_order_id).toBe(
      clientOrderId,
    );
  });
});

const KEY_NAME = 'organizations/test-org/apiKeys/test-key';
const NONCE = '00112233445566778899aabbccddeeff';
const NOW_MILLISECONDS = 1_700_000_000_123;
const ORDER_ID = 'e5f6a7b8-c9d0-4e1f-9a2b-3c4d5e6f7a81';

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

const tradeClientFor = (input: {
  readonly replies: ReadonlyArray<Reply>;
  readonly rail?: CoinbaseRail;
  readonly signer?: CoinbaseSigner;
  readonly timeoutMilliseconds?: number;
}) => {
  const recording = makeRecordingTransport(input.replies);
  const client = makeCoinbaseTradeClient({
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

const defectOf = async <A, E>(program: Effect.Effect<A, E>): Promise<unknown> => {
  const exit = await Effect.runPromiseExit(program);
  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
  return Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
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

const MARKET_BUY_CREATE_BODY = {
  client_order_id: CLIENT_ORDER_ID,
  product_id: 'BTC-USD',
  side: 'BUY',
  order_configuration: CAPPED_MARKET_CONFIGURATION,
  retail_portfolio_id: PORTFOLIO_UUID,
};

const marketBuyCreateBody = () =>
  coinbaseCreateOrderBody({
    clientOrderId: CLIENT_ORDER_ID,
    productId: 'BTC-USD',
    side: 'buy',
    configuration: marketBuyConfiguration(),
    portfolioUuid: PORTFOLIO_UUID,
  });

const CREATE_SUCCESS_BODY = {
  success: true,
  success_response: {
    order_id: ORDER_ID,
    product_id: 'BTC-USD',
    side: 'BUY',
    client_order_id: CLIENT_ORDER_ID,
  },
  order_configuration: { sor_limit_ioc: { base_size: '0.0010', limit_price: '61000.00' } },
};

const CREATE_REJECTED_BODY = {
  success: false,
  error_response: {
    message: 'Insufficient balance in source account',
    error_details: 'Insufficient balance in source account',
    new_order_failure_reason: 'INSUFFICIENT_FUND',
  },
  order_configuration: { sor_limit_ioc: { base_size: '0.0010', limit_price: '61000.00' } },
};

describe('Coinbase trade client createOrder', () => {
  it('sends one credential-bearing POST of the built JSON body to the brokerage orders path with a JWT whose uri names that method, host, and path', async () => {
    const { client, requests } = tradeClientFor({ replies: [ok(CREATE_SUCCESS_BODY)] });
    await Effect.runPromise(client.createOrder(marketBuyCreateBody()));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toEqual({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'POST',
      path: '/api/v3/brokerage/orders',
      pathTemplate: '/api/v3/brokerage/orders',
      query: [],
      headers: {
        authorization: matching.stringMatching(/^Bearer /u),
        'content-type': 'application/json',
      },
      body: matching.any(String),
      timeoutMilliseconds: 10_000,
      credential: { kind: 'caller_signed' },
    });
    expect(JSON.parse(typeof request?.body === 'string' ? request.body : 'null')).toStrictEqual(
      MARKET_BUY_CREATE_BODY,
    );
    expect(verifiedClaims(request?.headers.authorization)).toEqual({
      iss: 'cdp',
      sub: KEY_NAME,
      nbf: 1_700_000_000,
      exp: 1_700_000_120,
      uri: 'POST api.coinbase.com/api/v3/brokerage/orders',
    });
  });

  it('parses the documented success response to a success with the order ID and the echoed client order ID', async () => {
    const { client } = tradeClientFor({ replies: [ok(CREATE_SUCCESS_BODY)] });
    expect(await Effect.runPromise(client.createOrder(marketBuyCreateBody()))).toStrictEqual({
      kind: 'success',
      orderId: ORDER_ID,
      clientOrderId: CLIENT_ORDER_ID,
    });
  });
});

describe('Coinbase trade client createOrder response parsing', () => {
  it('parses the documented failure response with success false to a failure with its new_order_failure_reason', async () => {
    const { client } = tradeClientFor({ replies: [ok(CREATE_REJECTED_BODY)] });
    expect(await Effect.runPromise(client.createOrder(marketBuyCreateBody()))).toStrictEqual({
      kind: 'failure',
      failureReason: 'INSUFFICIENT_FUND',
    });
  });

  it('keeps DUPLICATE_CLIENT_ORDER_ID as the failure reason, so the binding can classify it as uncertainty rather than proven rejection', async () => {
    const { client } = tradeClientFor({
      replies: [
        ok({
          ...CREATE_REJECTED_BODY,
          error_response: { new_order_failure_reason: 'DUPLICATE_CLIENT_ORDER_ID' },
        }),
      ],
    });
    expect(await Effect.runPromise(client.createOrder(marketBuyCreateBody()))).toStrictEqual({
      kind: 'failure',
      failureReason: 'DUPLICATE_CLIENT_ORDER_ID',
    });
  });

  it('parses a success whose success_response omits client_order_id to a null echo, which the schema allows and the binding treats as uncertainty', async () => {
    const { client } = tradeClientFor({
      replies: [
        ok({
          ...CREATE_SUCCESS_BODY,
          success_response: { order_id: ORDER_ID, product_id: 'BTC-USD', side: 'BUY' },
        }),
      ],
    });
    expect(await Effect.runPromise(client.createOrder(marketBuyCreateBody()))).toStrictEqual({
      kind: 'success',
      orderId: ORDER_ID,
      clientOrderId: null,
    });
  });

  it('lets success decide when a successful create also carries the top-level failure_reason and order_id that the FAQ example shows', async () => {
    const { client } = tradeClientFor({
      replies: [
        ok({
          ...CREATE_SUCCESS_BODY,
          failure_reason: 'UNKNOWN_FAILURE_REASON',
          order_id: ORDER_ID,
        }),
      ],
    });
    expect(await Effect.runPromise(client.createOrder(marketBuyCreateBody()))).toStrictEqual({
      kind: 'success',
      orderId: ORDER_ID,
      clientOrderId: CLIENT_ORDER_ID,
    });
  });

  it.each([
    ['success true without success_response', { success: true }],
    [
      'success true without an order ID',
      { success: true, success_response: { client_order_id: CLIENT_ORDER_ID } },
    ],
    ['success true with an empty order ID', { success: true, success_response: { order_id: '' } }],
    ['success false without error_response', { success: false }],
    [
      'success false without a failure reason',
      { success: false, error_response: { message: 'x' } },
    ],
    ['no success field', { success_response: { order_id: ORDER_ID } }],
    ['success as a string', { success: 'true', success_response: { order_id: ORDER_ID } }],
  ])(
    'fails with response_invalid and the 200 status for %s, so an unproven create is never read as accepted or rejected',
    async (_label, body) => {
      const { client } = tradeClientFor({ replies: [ok(body)] });
      const failure = await failureOf(client.createOrder(marketBuyCreateBody()));
      expect(failure).toBeInstanceOf(CoinbaseRequestFailed);
      expect(failure).toMatchObject({ reason: 'response_invalid', status: 200 });
    },
  );
});

describe('Coinbase trade client createOrder failures', () => {
  it('maps ProviderTransportNotSent on create to not_sent with no status, which the binding records as proven non-submission', async () => {
    const { client } = tradeClientFor({
      replies: [
        Effect.fail(new ProviderTransportNotSent({ reason: 'connect', host: 'api.coinbase.com' })),
      ],
    });
    const failure = await failureOf(client.createOrder(marketBuyCreateBody()));
    expect(failure).toBeInstanceOf(CoinbaseRequestFailed);
    expect(failure).toMatchObject({ reason: 'not_sent', status: null });
  });

  it('maps ProviderTransportUncertain on create to uncertain with no status, never to not_sent', async () => {
    const { client } = tradeClientFor({
      replies: [
        Effect.fail(
          new ProviderTransportUncertain({ reason: 'timeout', host: 'api.coinbase.com' }),
        ),
      ],
    });
    const failure = await failureOf(client.createOrder(marketBuyCreateBody()));
    expect(failure).toBeInstanceOf(CoinbaseRequestFailed);
    expect(failure).toMatchObject({ reason: 'uncertain', status: null });
  });

  it.each([
    [401, 'credential_rejected'],
    [403, 'credential_rejected'],
    [429, 'rate_limited'],
    [500, 'provider_error'],
    [400, 'response_invalid'],
  ] as const)(
    'maps a create answered with HTTP %i to %s with that status, as the M4 read client does',
    async (code, reason) => {
      const { client } = tradeClientFor({ replies: [status(code)] });
      const failure = await failureOf(client.createOrder(marketBuyCreateBody()));
      expect(failure).toBeInstanceOf(CoinbaseRequestFailed);
      expect(failure).toMatchObject({ reason, status: code });
    },
  );

  it('fails a 200 create whose body is not JSON with response_invalid', async () => {
    const { client } = tradeClientFor({ replies: [status(200, '<html>')] });
    expect(await failureOf(client.createOrder(marketBuyCreateBody()))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });

  it('fails with the signer error and sends nothing when the signing key is missing, so an unsigned create never leaves the process', async () => {
    const missing = new ProtectedSecretMissing({ purpose: 'provider-credential', handle: 'h' });
    const { client, requests } = tradeClientFor({
      replies: [ok(CREATE_SUCCESS_BODY)],
      signer: () => Effect.fail(missing),
    });
    expect(await failureOf(client.createOrder(marketBuyCreateBody()))).toBe(missing);
    expect(requests).toHaveLength(0);
  });
});

const marketBuyPreviewBody = () =>
  coinbasePreviewOrderBody({
    productId: 'BTC-USD',
    side: 'buy',
    configuration: marketBuyConfiguration(),
    portfolioUuid: PORTFOLIO_UUID,
  });

const PREVIEW_BODY = {
  order_total: '60.36',
  commission_total: '0.36',
  errs: [],
  warning: ['UNKNOWN'],
  quote_size: '60.00',
  base_size: '0.0010',
  best_bid: '59999.00',
  best_ask: '60000.00',
  is_max: false,
  est_average_filled_price: '60000.00',
};

describe('Coinbase trade client previewOrder', () => {
  it('sends one credential-bearing POST of the preview body to the brokerage orders/preview path with a JWT whose uri names that method, host, and path', async () => {
    const { client, requests } = tradeClientFor({ replies: [ok(PREVIEW_BODY)] });
    await Effect.runPromise(client.previewOrder(marketBuyPreviewBody()));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toMatchObject({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'POST',
      path: '/api/v3/brokerage/orders/preview',
      pathTemplate: '/api/v3/brokerage/orders/preview',
      query: [],
      credential: { kind: 'caller_signed' },
    });
    expect(JSON.parse(typeof request?.body === 'string' ? request.body : 'null')).toStrictEqual({
      product_id: 'BTC-USD',
      side: 'BUY',
      order_configuration: CAPPED_MARKET_CONFIGURATION,
      retail_portfolio_id: PORTFOLIO_UUID,
    });
    expect(verifiedClaims(request?.headers.authorization).uri).toBe(
      'POST api.coinbase.com/api/v3/brokerage/orders/preview',
    );
  });

  it('parses the estimated average price and estimated fee as canonical decimals and an empty errs list as no errors', async () => {
    const { client } = tradeClientFor({ replies: [ok(PREVIEW_BODY)] });
    expect(await Effect.runPromise(client.previewOrder(marketBuyPreviewBody()))).toStrictEqual({
      estimatedAveragePrice: '60000',
      estimatedFee: '0.36',
      errors: [],
    });
  });

  it('keeps every preview failure reason in errs, so a preview that would fail is never read as clean', async () => {
    const { client } = tradeClientFor({
      replies: [
        ok({
          ...PREVIEW_BODY,
          errs: ['PREVIEW_INVALID_BASE_SIZE_TOO_SMALL', 'PREVIEW_INSUFFICIENT_FUND'],
        }),
      ],
    });
    expect(
      (await Effect.runPromise(client.previewOrder(marketBuyPreviewBody()))).errors,
    ).toStrictEqual(['PREVIEW_INVALID_BASE_SIZE_TOO_SMALL', 'PREVIEW_INSUFFICIENT_FUND']);
  });

  it('reads an absent est_average_filled_price, which the schema does not require, as a null estimate', async () => {
    const { est_average_filled_price: _absent, ...body } = PREVIEW_BODY;
    const { client } = tradeClientFor({ replies: [ok(body)] });
    expect(
      (await Effect.runPromise(client.previewOrder(marketBuyPreviewBody()))).estimatedAveragePrice,
    ).toBeNull();
  });

  it.each([
    ['no commission_total', { ...PREVIEW_BODY, commission_total: undefined }],
    ['no errs', { ...PREVIEW_BODY, errs: undefined }],
    ['a negative commission_total', { ...PREVIEW_BODY, commission_total: '-0.36' }],
    ['an exponent average price', { ...PREVIEW_BODY, est_average_filled_price: '6e4' }],
    ['a numeric commission_total', { ...PREVIEW_BODY, commission_total: 0.36 }],
    ['a non-string errs entry', { ...PREVIEW_BODY, errs: [7] }],
  ])('fails with response_invalid for a preview with %s', async (_label, body) => {
    const { client } = tradeClientFor({ replies: [ok(body)] });
    expect(await failureOf(client.previewOrder(marketBuyPreviewBody()))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });
});

const TRANSACTION_SUMMARY_BODY = {
  total_fees: 25,
  fee_tier: {
    pricing_tier: 'Advanced 1',
    taker_fee_rate: '0.0060',
    maker_fee_rate: '0.0040',
    aop_from: '0',
    aop_to: '10000',
  },
  has_cost_plus_commission: false,
};

describe('Coinbase trade client transactionSummary', () => {
  it('sends one credential-bearing GET with no body to the brokerage transaction_summary path with a JWT whose uri names that method, host, and path', async () => {
    const { client, requests } = tradeClientFor({ replies: [ok(TRANSACTION_SUMMARY_BODY)] });
    await Effect.runPromise(client.transactionSummary());
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'GET',
      path: '/api/v3/brokerage/transaction_summary',
      pathTemplate: '/api/v3/brokerage/transaction_summary',
      query: [],
      body: null,
      credential: { kind: 'caller_signed' },
    });
    expect(verifiedClaims(requests[0]?.headers.authorization).uri).toBe(
      'GET api.coinbase.com/api/v3/brokerage/transaction_summary',
    );
  });

  it('parses the fee tier maker rate 0.0040 and taker rate 0.0060 to the canonical rates 0.004 and 0.006', async () => {
    const { client } = tradeClientFor({ replies: [ok(TRANSACTION_SUMMARY_BODY)] });
    expect(await Effect.runPromise(client.transactionSummary())).toStrictEqual({
      makerFeeRate: '0.004',
      takerFeeRate: '0.006',
    });
  });

  it.each([
    ['no fee_tier', { total_fees: 25 }],
    ['no taker rate', { fee_tier: { maker_fee_rate: '0.0040' } }],
    ['a negative maker rate', { fee_tier: { maker_fee_rate: '-0.004', taker_fee_rate: '0.006' } }],
    ['a numeric taker rate', { fee_tier: { maker_fee_rate: '0.004', taker_fee_rate: 0.006 } }],
  ])('fails with response_invalid for a transaction summary with %s', async (_label, body) => {
    const { client } = tradeClientFor({ replies: [ok(body)] });
    expect(await failureOf(client.transactionSummary())).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });
});

const PRODUCT_BODY = {
  product_id: 'BTC-USD',
  price: '60000.00',
  base_increment: '0.00000001',
  base_min_size: '0.00000010',
  base_max_size: '3400',
  quote_increment: '0.01',
  quote_min_size: '1',
  quote_max_size: '150000000',
  price_increment: '0.10',
  status: 'online',
  trading_disabled: false,
  is_disabled: false,
  cancel_only: false,
  limit_only: false,
  post_only: false,
  base_currency_id: 'BTC',
  quote_currency_id: 'USD',
};

const DOCUMENTED_REQUIRED_PRODUCT_BODY = {
  product_id: 'BTC-USD',
  price: '60000.00',
  volume_24h: '1250.5',
  price_percentage_change_24h: '-1.2',
  volume_percentage_change_24h: '3.4',
  base_increment: '0.00000001',
  quote_increment: '0.01',
  quote_min_size: '1',
  quote_max_size: '150000000',
  base_min_size: '0.00000010',
  base_max_size: '3400',
  base_name: 'Bitcoin',
  quote_name: 'US Dollar',
  watched: false,
  is_disabled: false,
  new: false,
  status: 'online',
  cancel_only: false,
  limit_only: false,
  post_only: false,
  trading_disabled: false,
  auction_mode: false,
  base_display_symbol: 'BTC',
  quote_display_symbol: 'USD',
};

describe('Coinbase trade client product', () => {
  it('sends one credential-bearing GET to the brokerage product path with the product ID replaced by a placeholder in the path template', async () => {
    const { client, requests } = tradeClientFor({ replies: [ok(PRODUCT_BODY)] });
    await Effect.runPromise(client.product('BTC-USD'));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'GET',
      path: '/api/v3/brokerage/products/BTC-USD',
      pathTemplate: '/api/v3/brokerage/products/{product_id}',
      query: [],
      body: null,
      credential: { kind: 'caller_signed' },
    });
    expect(verifiedClaims(requests[0]?.headers.authorization).uri).toBe(
      'GET api.coinbase.com/api/v3/brokerage/products/BTC-USD',
    );
  });

  it('parses the base increment, minimum base size, price increment, and status to canonical size and price rules, taking the price step from price_increment and not quote_increment', async () => {
    const { client } = tradeClientFor({ replies: [ok(PRODUCT_BODY)] });
    expect(await Effect.runPromise(client.product('BTC-USD'))).toStrictEqual({
      baseIncrement: '0.00000001',
      baseMinSize: '0.0000001',
      priceIncrement: '0.1',
      status: 'online',
    });
  });

  it('parses a product body that holds only the fields the Get Product reference marks required, with no price increment, so a product without price_increment still sizes orders', async () => {
    const { client } = tradeClientFor({ replies: [ok(DOCUMENTED_REQUIRED_PRODUCT_BODY)] });
    expect(await Effect.runPromise(client.product('BTC-USD'))).toStrictEqual({
      baseIncrement: '0.00000001',
      baseMinSize: '0.0000001',
      priceIncrement: null,
      status: 'online',
    });
  });

  it.each([
    ['a zero base increment', { ...PRODUCT_BODY, base_increment: '0.000' }],
    ['a zero price increment', { ...PRODUCT_BODY, price_increment: '0' }],
    ['no base_min_size', { ...PRODUCT_BODY, base_min_size: undefined }],
    ['no status', { ...PRODUCT_BODY, status: undefined }],
    ['an exponent base increment', { ...PRODUCT_BODY, base_increment: '1e-8' }],
  ])(
    'fails with response_invalid for a product with %s, so neither sizing nor a worst price rounds to a missing or zero step',
    async (_label, body) => {
      const { client } = tradeClientFor({ replies: [ok(body)] });
      expect(await failureOf(client.product('BTC-USD'))).toMatchObject({
        reason: 'response_invalid',
        status: 200,
      });
    },
  );

  it.each(['btc-usd', 'BTC-USD/../../orders', 'BTC-USD?x=1', 'BTC-USD#', ''])(
    'dies with TypeError before signing or sending for the product ID %j, so no other brokerage path is signed',
    async (productId) => {
      let signed = 0;
      const { client, requests } = tradeClientFor({
        replies: [ok(PRODUCT_BODY)],
        signer: (payload) => {
          signed += 1;
          return p256Signer(payload);
        },
      });
      const defect = await defectOf(client.product(productId));
      expect(defect).toBeInstanceOf(TypeError);
      expect(defect).toMatchObject({
        message: 'a Coinbase product ID must be two uppercase symbols joined by a hyphen',
      });
      expect(signed).toBe(0);
      expect(requests).toHaveLength(0);
    },
  );
});

const TICKER_BODY = {
  trade_id: 86326522,
  price: '6268.48',
  size: '0.00698254',
  time: '2020-03-20T00:22:57.833Z',
  bid: '6265.15',
  ask: '6267.71',
  volume: '53602.03940154',
};

describe('Coinbase trade client ticker', () => {
  it('sends one GET to the live public market-data host ticker path without an authorization header, with credentialBearing false, and never calls the signer', async () => {
    let signed = 0;
    const { client, requests } = tradeClientFor({
      replies: [ok(TICKER_BODY)],
      signer: (payload) => {
        signed += 1;
        return p256Signer(payload);
      },
    });
    await Effect.runPromise(client.ticker('BTC-USD'));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toEqual({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.exchange.coinbase.com' },
      method: 'GET',
      path: '/products/BTC-USD/ticker',
      pathTemplate: '/products/{product_id}/ticker',
      query: [],
      headers: {},
      body: null,
      timeoutMilliseconds: 10_000,
      credential: { kind: 'none' },
    });
    expect(signed).toBe(0);
  });

  it('sends a verification_fixture ticker request to the fixture host under its market-data prefix', async () => {
    const { client, requests } = tradeClientFor({
      replies: [ok(TICKER_BODY)],
      rail: 'verification_fixture',
    });
    await Effect.runPromise(client.ticker('BTC-USD'));
    expect(requests[0]).toMatchObject({
      destination: {
        kind: 'connector_rail',
        rail: 'verification_fixture',
        host: 'coinbase.verification.invalid',
      },
      path: '/market-data/products/BTC-USD/ticker',
      pathTemplate: '/market-data/products/{product_id}/ticker',
      headers: {},
      credential: { kind: 'none' },
    });
  });

  it('succeeds when the signer would fail, because the ticker carries no credential', async () => {
    const { client } = tradeClientFor({
      replies: [ok(TICKER_BODY)],
      signer: () =>
        Effect.fail(new ProtectedSecretMissing({ purpose: 'provider-credential', handle: 'h' })),
    });
    expect(await Effect.runPromise(client.ticker('BTC-USD'))).toMatchObject({ bid: '6265.15' });
  });

  it('parses the documented ticker example to its bid, ask, time, and trade ID', async () => {
    const { client } = tradeClientFor({ replies: [ok(TICKER_BODY)] });
    expect(await Effect.runPromise(client.ticker('BTC-USD'))).toStrictEqual({
      bid: '6265.15',
      ask: '6267.71',
      time: '2020-03-20T00:22:57.833Z',
      tradeId: 86326522,
    });
  });

  it.each([
    ['no bid', { ...TICKER_BODY, bid: undefined }],
    ['a numeric ask', { ...TICKER_BODY, ask: 6267.71 }],
    ['a time that is not a date-time', { ...TICKER_BODY, time: 'yesterday' }],
    ['no time', { ...TICKER_BODY, time: undefined }],
    ['no trade ID', { ...TICKER_BODY, trade_id: undefined }],
    ['a string trade ID', { ...TICKER_BODY, trade_id: '86326522' }],
    ['a fractional trade ID', { ...TICKER_BODY, trade_id: 86326522.5 }],
  ])('fails with response_invalid for a ticker with %s', async (_label, body) => {
    const { client } = tradeClientFor({ replies: [ok(body)] });
    expect(await failureOf(client.ticker('BTC-USD'))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });

  it('maps a ticker transport failure and a 5xx status to CoinbaseRequestFailed as the M4 read client does', async () => {
    const { client } = tradeClientFor({
      replies: [
        Effect.fail(
          new ProviderTransportNotSent({ reason: 'dns', host: 'api.exchange.coinbase.com' }),
        ),
        status(503),
      ],
    });
    expect(await failureOf(client.ticker('BTC-USD'))).toMatchObject({
      reason: 'not_sent',
      status: null,
    });
    expect(await failureOf(client.ticker('BTC-USD'))).toMatchObject({
      reason: 'provider_error',
      status: 503,
    });
  });

  it.each(['btc-usd', 'BTC-USD/../../orders', ''])(
    'dies with TypeError before sending for the product ID %j',
    async (productId) => {
      const { client, requests } = tradeClientFor({ replies: [ok(TICKER_BODY)] });
      expect(await defectOf(client.ticker(productId))).toBeInstanceOf(TypeError);
      expect(requests).toHaveLength(0);
    },
  );
});
