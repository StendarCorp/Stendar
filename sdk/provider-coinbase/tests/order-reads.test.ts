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
  makeCoinbaseAuthorization,
  makeCoinbaseTradeClient,
  type CoinbaseSigner,
} from '@stendar/provider-coinbase/assembly';
import type { CoinbaseAdjustedFillTradeType, CoinbaseRail } from '@stendar/provider-coinbase';
import { matching } from '../../../tests/matchers.js';

const KEY_NAME = 'organizations/test-org/apiKeys/test-key';
const NONCE = '00112233445566778899aabbccddeeff';
const NOW_MILLISECONDS = 1_700_000_000_123;
const PORTFOLIO_UUID = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';
const USER_ID = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f';
const LIMIT_ORDER_ID = 'd4e5f6a7-b8c9-4d0e-8f1a-2b3c4d5e6f70';
const LIMIT_CLIENT_ORDER_ID = '6a1f0c3e-2b4d-4c8e-9f10-3a5b7c9d1e2f';
const MARKET_ORDER_ID = 'e5f6a7b8-c9d0-4e1f-9a2b-3c4d5e6f7a81';
const MARKET_CLIENT_ORDER_ID = '7b2a1d4f-3c5e-4d9f-8a21-4b6c8d0e2f3a';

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

const CANCELLED_LIMIT_ORDER = {
  order_id: LIMIT_ORDER_ID,
  product_id: 'BTC-USD',
  user_id: USER_ID,
  order_configuration: {
    limit_limit_gtc: { base_size: '0.0010', limit_price: '60000.00', post_only: false },
  },
  side: 'BUY',
  client_order_id: LIMIT_CLIENT_ORDER_ID,
  status: 'CANCELLED',
  time_in_force: 'GOOD_UNTIL_CANCELLED',
  created_time: '2026-11-12T15:00:00Z',
  completion_percentage: '60',
  filled_size: '0.0006',
  average_filled_price: '60000.00',
  number_of_fills: '2',
  filled_value: '36.00',
  pending_cancel: false,
  size_in_quote: false,
  total_fees: '0.144',
  size_inclusive_of_fees: false,
  total_value_after_fees: '36.144',
  order_type: 'LIMIT',
  settled: false,
  last_fill_time: '2026-11-12T15:00:05Z',
  retail_portfolio_id: PORTFOLIO_UUID,
};

const CAPPED_MARKET_CONFIGURATION = {
  sor_limit_ioc: { base_size: '0.0010', limit_price: '61000.00' },
};

const FILLED_MARKET_ORDER = {
  order_id: MARKET_ORDER_ID,
  product_id: 'BTC-USD',
  user_id: USER_ID,
  order_configuration: { market_market_ioc: { base_size: '0.0010' } },
  side: 'BUY',
  client_order_id: MARKET_CLIENT_ORDER_ID,
  status: 'FILLED',
  time_in_force: 'IMMEDIATE_OR_CANCEL',
  created_time: '2026-11-12T16:00:00Z',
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
  last_fill_time: '2026-11-12T16:00:00Z',
  retail_portfolio_id: PORTFOLIO_UUID,
};

const PARSED_CANCELLED_LIMIT_ORDER = {
  orderId: LIMIT_ORDER_ID,
  clientOrderId: LIMIT_CLIENT_ORDER_ID,
  productId: 'BTC-USD',
  side: 'buy',
  status: 'CANCELLED',
  filledSize: '0.0006',
  averageFilledPrice: '60000',
  totalFees: '0.144',
  baseSize: '0.001',
};

const PARSED_FILLED_MARKET_ORDER = {
  orderId: MARKET_ORDER_ID,
  clientOrderId: MARKET_CLIENT_ORDER_ID,
  productId: 'BTC-USD',
  side: 'buy',
  status: 'FILLED',
  filledSize: '0.001',
  averageFilledPrice: '60000',
  totalFees: '0.36',
  baseSize: '0.001',
};

const withoutField = (record: Record<string, unknown>, field: string) =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== field));

describe('Coinbase trade client historicalOrder', () => {
  it('sends one credential-bearing GET to the brokerage historical order path for the order ID, with an {order_id} template and a JWT uri naming that path', async () => {
    const { client, requests } = tradeClientFor({
      replies: [ok({ order: CANCELLED_LIMIT_ORDER })],
    });
    await Effect.runPromise(client.historicalOrder(LIMIT_ORDER_ID));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toEqual({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'GET',
      path: `/api/v3/brokerage/orders/historical/${LIMIT_ORDER_ID}`,
      pathTemplate: '/api/v3/brokerage/orders/historical/{order_id}',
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
      uri: `GET api.coinbase.com/api/v3/brokerage/orders/historical/${LIMIT_ORDER_ID}`,
    });
  });

  it('parses the documented partly filled, cancelled limit order to its IDs, product, side, status, filled size, average price, total fees, and base size as canonical decimals', async () => {
    const { client } = tradeClientFor({ replies: [ok({ order: CANCELLED_LIMIT_ORDER })] });
    expect(await Effect.runPromise(client.historicalOrder(LIMIT_ORDER_ID))).toStrictEqual(
      PARSED_CANCELLED_LIMIT_ORDER,
    );
  });

  it('reads the base size of a market_market_ioc order from its configuration', async () => {
    const { client } = tradeClientFor({ replies: [ok({ order: FILLED_MARKET_ORDER })] });
    expect(await Effect.runPromise(client.historicalOrder(MARKET_ORDER_ID))).toStrictEqual(
      PARSED_FILLED_MARKET_ORDER,
    );
  });

  it('reads the base size of a market order sent as sor_limit_ioc, the immediate-or-cancel limit capped at the worst price', async () => {
    const { client } = tradeClientFor({
      replies: [
        ok({ order: { ...FILLED_MARKET_ORDER, order_configuration: CAPPED_MARKET_CONFIGURATION } }),
      ],
    });
    expect(await Effect.runPromise(client.historicalOrder(MARKET_ORDER_ID))).toStrictEqual(
      PARSED_FILLED_MARKET_ORDER,
    );
  });

  it('reads an sor_limit_ioc order that filled partly and cancelled its remainder to its filled size and CANCELLED status', async () => {
    const { client } = tradeClientFor({
      replies: [
        ok({
          order: {
            ...FILLED_MARKET_ORDER,
            order_configuration: CAPPED_MARKET_CONFIGURATION,
            status: 'CANCELLED',
            completion_percentage: '60',
            filled_size: '0.0006',
            filled_value: '36.00',
          },
        }),
      ],
    });
    expect(await Effect.runPromise(client.historicalOrder(MARKET_ORDER_ID))).toStrictEqual({
      ...PARSED_FILLED_MARKET_ORDER,
      status: 'CANCELLED',
      filledSize: '0.0006',
    });
  });

  it('takes the order fees from total_fees and ignores the deprecated fee field', async () => {
    const { client } = tradeClientFor({
      replies: [ok({ order: { ...CANCELLED_LIMIT_ORDER, fee: '9.99' } })],
    });
    expect((await Effect.runPromise(client.historicalOrder(LIMIT_ORDER_ID))).totalFees).toBe(
      '0.144',
    );
  });

  it('fails with response_invalid when total_fees is absent, even if the deprecated fee field is present', async () => {
    const { client } = tradeClientFor({
      replies: [
        ok({ order: { ...withoutField(CANCELLED_LIMIT_ORDER, 'total_fees'), fee: '0.144' } }),
      ],
    });
    expect(await failureOf(client.historicalOrder(LIMIT_ORDER_ID))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });

  it('reads an absent filled_size, which the record marks optional, as null rather than inventing zero', async () => {
    const { client } = tradeClientFor({
      replies: [ok({ order: withoutField(CANCELLED_LIMIT_ORDER, 'filled_size') })],
    });
    expect((await Effect.runPromise(client.historicalOrder(LIMIT_ORDER_ID))).filledSize).toBeNull();
  });

  it.each([
    ['another order ID than the one requested', { order_id: MARKET_ORDER_ID }],
    ['a status outside OrderExecutionStatus', { status: 'DONE' }],
    ['a side other than BUY or SELL', { side: 'UNKNOWN_ORDER_SIDE' }],
    [
      'a configuration with no base size',
      { order_configuration: { market_market_ioc: { quote_size: '60.00' } } },
    ],
    [
      'a quote-sized sor_limit_ioc configuration with no base size',
      { order_configuration: { sor_limit_ioc: { quote_size: '60.00', limit_price: '61000.00' } } },
    ],
    ['a negative total_fees', { total_fees: '-0.144' }],
    ['an exponent filled_size', { filled_size: '6e-4' }],
    ['no client_order_id', { client_order_id: undefined }],
    ['no average_filled_price', { average_filled_price: undefined }],
  ])(
    'fails with response_invalid and status 200 for an order with %s, so no unproven order state reaches the binding',
    async (_label, override) => {
      const { client } = tradeClientFor({
        replies: [ok({ order: { ...CANCELLED_LIMIT_ORDER, ...override } })],
      });
      const failure = await failureOf(client.historicalOrder(LIMIT_ORDER_ID));
      expect(failure).toBeInstanceOf(CoinbaseRequestFailed);
      expect(failure).toMatchObject({ reason: 'response_invalid', status: 200 });
    },
  );

  it('fails with response_invalid for a body without the order wrapper', async () => {
    const { client } = tradeClientFor({ replies: [ok(CANCELLED_LIMIT_ORDER)] });
    expect(await failureOf(client.historicalOrder(LIMIT_ORDER_ID))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });

  it.each([
    '',
    '../accounts',
    `${LIMIT_ORDER_ID}/fills`,
    `${LIMIT_ORDER_ID}?x=1`,
    ' a',
    'a'.repeat(129),
  ])(
    'dies with a TypeError and sends no request for the order ID %j, so no other brokerage path is reached',
    async (orderId) => {
      const { client, requests } = tradeClientFor({ replies: [] });
      expect(await defectOf(client.historicalOrder(orderId))).toStrictEqual(
        new TypeError('a Coinbase order ID must be letters, digits, and hyphens'),
      );
      expect(requests).toHaveLength(0);
    },
  );

  it.each([
    [401, 'credential_rejected'],
    [404, 'response_invalid'],
  ] as const)(
    'maps a historical order read answered with HTTP %i to %s with that status',
    async (code, reason) => {
      const { client } = tradeClientFor({ replies: [status(code)] });
      expect(await failureOf(client.historicalOrder(LIMIT_ORDER_ID))).toMatchObject({
        reason,
        status: code,
      });
    },
  );

  it('maps ProviderTransportUncertain on a historical order read to uncertain with no status', async () => {
    const { client } = tradeClientFor({
      replies: [
        Effect.fail(
          new ProviderTransportUncertain({ reason: 'timeout', host: 'api.coinbase.com' }),
        ),
      ],
    });
    expect(await failureOf(client.historicalOrder(LIMIT_ORDER_ID))).toMatchObject({
      reason: 'uncertain',
      status: null,
    });
  });
});

const SEARCH_START_MILLISECONDS = Date.UTC(2026, 10, 12, 15, 55, 0);
const SEARCH_END_MILLISECONDS = Date.UTC(2026, 10, 12, 16, 10, 0);
const SEARCH_INPUT = {
  productId: 'BTC-USD',
  startMilliseconds: SEARCH_START_MILLISECONDS,
  endMilliseconds: SEARCH_END_MILLISECONDS,
  clientOrderId: MARKET_CLIENT_ORDER_ID,
};
const SEARCH_WINDOW_QUERY = [
  ['product_ids', 'BTC-USD'],
  ['start_date', '2026-11-12T15:55:00Z'],
  ['end_date', '2026-11-12T16:10:00Z'],
];

const otherOrder = (index: number) => ({
  ...FILLED_MARKET_ORDER,
  order_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  client_order_id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
});

const searchPage = (
  orders: ReadonlyArray<unknown>,
  next: { readonly hasNext: boolean; readonly cursor: string },
) => ok({ orders, has_next: next.hasNext, cursor: next.cursor });

const continuingPages = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) =>
    searchPage([otherOrder(from + index)], { hasNext: true, cursor: `cursor-${from + index + 1}` }),
  );

describe('Coinbase trade client searchOrders', () => {
  it('sends one credential-bearing GET to the brokerage historical batch path with the product, the RFC 3339 window, no cursor on the first page, and a JWT uri without the query', async () => {
    const { client, requests } = tradeClientFor({
      replies: [searchPage([FILLED_MARKET_ORDER], { hasNext: false, cursor: '' })],
    });
    await Effect.runPromise(client.searchOrders(SEARCH_INPUT));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toMatchObject({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'GET',
      path: '/api/v3/brokerage/orders/historical/batch',
      pathTemplate: '/api/v3/brokerage/orders/historical/batch',
      query: SEARCH_WINDOW_QUERY,
      body: null,
      credential: { kind: 'caller_signed' },
    });
    expect(verifiedClaims(request?.headers.authorization).uri).toBe(
      'GET api.coinbase.com/api/v3/brokerage/orders/historical/batch',
    );
  });

  it('finds the order whose client order ID matches on page 2 of 3, returns it parsed, and requests no third page', async () => {
    const { client, requests } = tradeClientFor({
      replies: [
        searchPage([otherOrder(1), otherOrder(2)], { hasNext: true, cursor: 'cursor-a' }),
        searchPage([otherOrder(3), FILLED_MARKET_ORDER], { hasNext: true, cursor: 'cursor-b' }),
        searchPage([otherOrder(4)], { hasNext: false, cursor: '' }),
      ],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'found',
      order: PARSED_FILLED_MARKET_ORDER,
    });
    expect(requests).toHaveLength(2);
  });

  it('carries the product and the given time window on every page and follows each cursor', async () => {
    const { client, requests } = tradeClientFor({
      replies: [
        searchPage([otherOrder(1)], { hasNext: true, cursor: 'cursor-a' }),
        searchPage([otherOrder(2)], { hasNext: true, cursor: 'cursor-b' }),
        searchPage([otherOrder(3)], { hasNext: false, cursor: '' }),
      ],
    });
    await Effect.runPromise(client.searchOrders(SEARCH_INPUT));
    expect(requests.map((request) => request.query)).toEqual([
      SEARCH_WINDOW_QUERY,
      [...SEARCH_WINDOW_QUERY, ['cursor', 'cursor-a']],
      [...SEARCH_WINDOW_QUERY, ['cursor', 'cursor-b']],
    ]);
  });

  it('returns not_found after reading the last of three pages without a match', async () => {
    const { client, requests } = tradeClientFor({
      replies: [
        searchPage([otherOrder(1)], { hasNext: true, cursor: 'cursor-a' }),
        searchPage([otherOrder(2)], { hasNext: true, cursor: 'cursor-b' }),
        searchPage([otherOrder(3)], { hasNext: false, cursor: '' }),
      ],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'not_found',
    });
    expect(requests).toHaveLength(3);
  });

  it('returns incomplete after ten requests when eleven pages hold no match, so the page limit is never read as not_found', async () => {
    const { client, requests } = tradeClientFor({
      replies: [
        ...continuingPages(10),
        searchPage([otherOrder(10)], { hasNext: false, cursor: '' }),
      ],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'incomplete',
    });
    expect(requests).toHaveLength(10);
  });

  it('returns not_found when the tenth page is the last page and holds no match', async () => {
    const { client, requests } = tradeClientFor({
      replies: [...continuingPages(9), searchPage([otherOrder(9)], { hasNext: false, cursor: '' })],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'not_found',
    });
    expect(requests).toHaveLength(10);
  });

  it('returns found when the match is on the tenth page', async () => {
    const { client } = tradeClientFor({
      replies: [
        ...continuingPages(9),
        searchPage([FILLED_MARKET_ORDER], { hasNext: true, cursor: 'x' }),
      ],
    });
    expect((await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).kind).toBe('found');
  });

  it('returns incomplete after ten requests when every page is empty and names another cursor, so an answer that makes no progress still ends', async () => {
    const { client, requests } = tradeClientFor({
      replies: Array.from({ length: 11 }, (_, page) =>
        searchPage([], { hasNext: true, cursor: `cursor-${page + 1}` }),
      ),
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'incomplete',
    });
    expect(requests).toHaveLength(10);
  });

  it('returns not_found for an empty last page', async () => {
    const { client } = tradeClientFor({
      replies: [searchPage([], { hasNext: false, cursor: '' })],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'not_found',
    });
  });

  it('skips other orders on the product that it cannot read, such as a quote-sized order placed in the Coinbase app or a new status, so they never block finding the action order', async () => {
    const quoteSized = {
      ...otherOrder(1),
      order_configuration: { market_market_ioc: { quote_size: '50.00' } },
    };
    const newStatus = { ...otherOrder(2), status: 'NEW_STATUS' };
    const { client } = tradeClientFor({
      replies: [
        searchPage([quoteSized, newStatus, FILLED_MARKET_ORDER], { hasNext: false, cursor: '' }),
      ],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'found',
      order: PARSED_FILLED_MARKET_ORDER,
    });
  });

  it('finds the action order sent as sor_limit_ioc, so a search for a capped market order never fails as unreadable', async () => {
    const capped = { ...FILLED_MARKET_ORDER, order_configuration: CAPPED_MARKET_CONFIGURATION };
    const { client } = tradeClientFor({
      replies: [searchPage([capped], { hasNext: false, cursor: '' })],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'found',
      order: PARSED_FILLED_MARKET_ORDER,
    });
  });

  it('returns not_found when the only other orders cannot be read', async () => {
    const quoteSized = {
      ...otherOrder(1),
      order_configuration: { market_market_ioc: { quote_size: '50.00' } },
    };
    const { client } = tradeClientFor({
      replies: [searchPage([quoteSized], { hasNext: false, cursor: '' })],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'not_found',
    });
  });

  it('fails with response_invalid and status 200 when the order carrying the action client order ID cannot be read, so the action order is never reported missing', async () => {
    const { client } = tradeClientFor({
      replies: [
        searchPage([{ ...FILLED_MARKET_ORDER, status: 'NEW_STATUS' }], {
          hasNext: false,
          cursor: '',
        }),
      ],
    });
    expect(await failureOf(client.searchOrders(SEARCH_INPUT))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });

  it('matches the client order ID exactly, so an order whose ID differs only in case is not the action order', async () => {
    const { client } = tradeClientFor({
      replies: [
        searchPage(
          [{ ...FILLED_MARKET_ORDER, client_order_id: MARKET_CLIENT_ORDER_ID.toUpperCase() }],
          {
            hasNext: false,
            cursor: '',
          },
        ),
      ],
    });
    expect(await Effect.runPromise(client.searchOrders(SEARCH_INPUT))).toStrictEqual({
      kind: 'not_found',
    });
  });

  it.each([
    ['has_next true with an empty cursor', { orders: [], has_next: true, cursor: '' }],
    ['has_next true with no cursor', { orders: [], has_next: true }],
    ['no has_next', { orders: [] }],
    ['no orders list', { has_next: false, cursor: '' }],
    ['an order without client_order_id', { orders: [{ order_id: 'x' }], has_next: false }],
  ])('fails with response_invalid and status 200 for a page with %s', async (_label, body) => {
    const { client } = tradeClientFor({ replies: [ok(body)] });
    expect(await failureOf(client.searchOrders(SEARCH_INPUT))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });

  it('fails with provider_error and status 500 when the second page fails, and returns no result for the first page', async () => {
    const { client, requests } = tradeClientFor({
      replies: [searchPage([otherOrder(1)], { hasNext: true, cursor: 'cursor-a' }), status(500)],
    });
    expect(await failureOf(client.searchOrders(SEARCH_INPUT))).toMatchObject({
      reason: 'provider_error',
      status: 500,
    });
    expect(requests).toHaveLength(2);
  });

  it('writes a window with milliseconds as RFC 3339 with milliseconds, so the window never narrows', async () => {
    const { client, requests } = tradeClientFor({
      replies: [searchPage([], { hasNext: false, cursor: '' })],
    });
    await Effect.runPromise(
      client.searchOrders({
        ...SEARCH_INPUT,
        startMilliseconds: 1_700_000_000_123,
        endMilliseconds: 1_700_000_000_124,
      }),
    );
    expect(requests[0]?.query).toEqual([
      ['product_ids', 'BTC-USD'],
      ['start_date', '2023-11-14T22:13:20.123Z'],
      ['end_date', '2023-11-14T22:13:20.124Z'],
    ]);
  });

  it.each([
    [
      'an empty client order ID, which would match orders placed without one',
      { clientOrderId: '' },
    ],
    ['a client order ID that is not a correlation token', { clientOrderId: 'act 1' }],
  ])('dies with a TypeError and sends no request for %s', async (_label, override) => {
    const { client, requests } = tradeClientFor({ replies: [] });
    expect(await defectOf(client.searchOrders({ ...SEARCH_INPUT, ...override }))).toStrictEqual(
      new TypeError('a Coinbase client order ID must be an action correlation token'),
    );
    expect(requests).toHaveLength(0);
  });

  it.each(['btc-usd', 'BTC-USD&order_ids=x', ''])(
    'dies with a TypeError and sends no request for the product ID %j',
    async (productId) => {
      const { client, requests } = tradeClientFor({ replies: [] });
      expect(await defectOf(client.searchOrders({ ...SEARCH_INPUT, productId }))).toStrictEqual(
        new TypeError('a Coinbase product ID must be two uppercase symbols joined by a hyphen'),
      );
      expect(requests).toHaveLength(0);
    },
  );

  it.each([
    ['a start equal to the end', { startMilliseconds: SEARCH_END_MILLISECONDS }],
    ['a start after the end', { startMilliseconds: SEARCH_END_MILLISECONDS + 1 }],
    ['a fractional start', { startMilliseconds: SEARCH_START_MILLISECONDS + 0.5 }],
    ['a negative start', { startMilliseconds: -1 }],
    ['an end past year 9999', { endMilliseconds: 253_402_300_800_000 }],
    ['a non-finite end', { endMilliseconds: Number.POSITIVE_INFINITY }],
  ])('dies with a TypeError and sends no request for %s', async (_label, override) => {
    const { client, requests } = tradeClientFor({ replies: [] });
    expect(await defectOf(client.searchOrders({ ...SEARCH_INPUT, ...override }))).toStrictEqual(
      new TypeError(
        'a Coinbase order search window must be whole milliseconds with start before end',
      ),
    );
    expect(requests).toHaveLength(0);
  });
});

const FILL_ORDER_ID = LIMIT_ORDER_ID;

const fillEntryIdOf = (index: number) =>
  `0e1f2a3b-4c5d-4e6f-8a7b-${String(index).padStart(12, '0')}`;
const fillTradeIdOf = (index: number) =>
  `1f2a3b4c-5d6e-4f70-9b8c-${String(index).padStart(12, '0')}`;

const fill = (index: number, override: Record<string, unknown> = {}) => ({
  entry_id: fillEntryIdOf(index),
  trade_id: fillTradeIdOf(index),
  order_id: FILL_ORDER_ID,
  trade_time: '2026-11-12T15:00:01Z',
  trade_type: 'FILL',
  price: '60000.00',
  size: '0.0001',
  commission: '0.024',
  product_id: 'BTC-USD',
  sequence_timestamp: '2026-11-12T15:00:01Z',
  liquidity_indicator: 'MAKER',
  size_in_quote: false,
  side: 'BUY',
  retail_portfolio_id: PORTFOLIO_UUID,
  ...override,
});

const parsedFill = (index: number, override: Record<string, unknown> = {}) => ({
  entryId: fillEntryIdOf(index),
  tradeId: fillTradeIdOf(index),
  tradeType: 'FILL',
  orderId: FILL_ORDER_ID,
  size: '0.0001',
  price: '60000',
  commission: '0.024',
  ...override,
});

const adjustedFill = (index: number, tradeType: CoinbaseAdjustedFillTradeType) => ({
  entryId: fillEntryIdOf(index),
  tradeId: fillTradeIdOf(index),
  tradeType,
  orderId: FILL_ORDER_ID,
});

const fillsPage = (fills: ReadonlyArray<unknown>, cursor: string) => ok({ fills, cursor });

const fillRange = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => fill(from + index));

describe('Coinbase trade client listFills', () => {
  it('sends one credential-bearing GET to the brokerage fills path filtered by the order ID, with no cursor on the first page and a JWT uri without the query', async () => {
    const { client, requests } = tradeClientFor({ replies: [fillsPage([fill(1)], '')] });
    await Effect.runPromise(client.listFills(FILL_ORDER_ID));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toMatchObject({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'GET',
      path: '/api/v3/brokerage/orders/historical/fills',
      pathTemplate: '/api/v3/brokerage/orders/historical/fills',
      query: [['order_ids', FILL_ORDER_ID]],
      body: null,
      credential: { kind: 'caller_signed' },
    });
    expect(verifiedClaims(request?.headers.authorization).uri).toBe(
      'GET api.coinbase.com/api/v3/brokerage/orders/historical/fills',
    );
  });

  it('returns six fills across two pages in page order, a regular fill with its entry ID, trade ID, trade type, order ID, size, price, and commission and an adjusted fill without amounts, following the cursor', async () => {
    const { client, requests } = tradeClientFor({
      replies: [
        fillsPage(
          [
            fill(1, { size: '0.0004', commission: '0.096' }),
            fill(2, { size: '0.0002', commission: '0.048' }),
            fill(3),
            fill(4, { trade_type: 'CORRECTION' }),
          ],
          'fills-cursor-1',
        ),
        fillsPage([fill(5, { trade_type: 'REVERSAL' }), fill(6, { trade_type: 'SYNTHETIC' })], ''),
      ],
    });
    expect(await Effect.runPromise(client.listFills(FILL_ORDER_ID))).toStrictEqual([
      parsedFill(1, { size: '0.0004', commission: '0.096' }),
      parsedFill(2, { size: '0.0002', commission: '0.048' }),
      parsedFill(3),
      adjustedFill(4, 'CORRECTION'),
      adjustedFill(5, 'REVERSAL'),
      adjustedFill(6, 'SYNTHETIC'),
    ]);
    expect(requests.map((request) => request.query)).toEqual([
      [['order_ids', FILL_ORDER_ID]],
      [
        ['order_ids', FILL_ORDER_ID],
        ['cursor', 'fills-cursor-1'],
      ],
    ]);
  });

  it('parses adjusted fills with negative, missing, or malformed amounts as amount-free entries and keeps the regular fills beside them whole', async () => {
    const { client } = tradeClientFor({
      replies: [
        fillsPage(
          [
            fill(1),
            fill(2, { trade_type: 'CORRECTION', size: '-0.0001', commission: '-0.024' }),
            fill(3, { trade_type: 'REVERSAL', size: '-0.0001', price: '-60000.00' }),
            fill(4, {
              trade_type: 'SYNTHETIC',
              size: undefined,
              price: '6e4',
              commission: null,
            }),
          ],
          '',
        ),
      ],
    });
    expect(await Effect.runPromise(client.listFills(FILL_ORDER_ID))).toStrictEqual([
      parsedFill(1),
      adjustedFill(2, 'CORRECTION'),
      adjustedFill(3, 'REVERSAL'),
      adjustedFill(4, 'SYNTHETIC'),
    ]);
  });

  it('stops after a page with no cursor field, as well as after an empty cursor', async () => {
    const { client, requests } = tradeClientFor({ replies: [ok({ fills: [fill(1)] })] });
    expect(await Effect.runPromise(client.listFills(FILL_ORDER_ID))).toStrictEqual([parsedFill(1)]);
    expect(requests).toHaveLength(1);
  });

  it('returns an empty list for an order with no fills', async () => {
    const { client } = tradeClientFor({ replies: [fillsPage([], '')] });
    expect(await Effect.runPromise(client.listFills(FILL_ORDER_ID))).toStrictEqual([]);
  });

  it('returns exactly 1,000 fills across pages', async () => {
    const { client } = tradeClientFor({
      replies: [fillsPage(fillRange(0, 500), 'c1'), fillsPage(fillRange(500, 500), '')],
    });
    expect(await Effect.runPromise(client.listFills(FILL_ORDER_ID))).toHaveLength(1_000);
  });

  it('returns all 1,000 fills when Coinbase lists one fill on each page, so the fill cap and not a page count ends the listing', async () => {
    const { client, requests } = tradeClientFor({
      replies: Array.from({ length: 1_000 }, (_, page) =>
        fillsPage([fill(page)], page === 999 ? '' : `c${page + 1}`),
      ),
    });
    expect(await Effect.runPromise(client.listFills(FILL_ORDER_ID))).toHaveLength(1_000);
    expect(requests).toHaveLength(1_000);
  });

  it('fails with CoinbaseFillsLimitExceeded once one fill on each page passes 1,000 fills, and requests no further page', async () => {
    const { client, requests } = tradeClientFor({
      replies: Array.from({ length: 1_002 }, (_, page) => fillsPage([fill(page)], `c${page + 1}`)),
    });
    const failure = await failureOf(client.listFills(FILL_ORDER_ID));
    expect(failure).toMatchObject({ _tag: 'CoinbaseFillsLimitExceeded', fillCount: 1_001 });
    expect(requests).toHaveLength(1_001);
  });

  it('fails with CoinbaseFillsLimitExceeded for 1,001 fills and requests no page after the count passes 1,000', async () => {
    const { client, requests } = tradeClientFor({
      replies: [
        fillsPage(fillRange(0, 500), 'c1'),
        fillsPage(fillRange(500, 501), 'c2'),
        fillsPage([fill(1_001)], ''),
      ],
    });
    const failure = await failureOf(client.listFills(FILL_ORDER_ID));
    expect(failure).toMatchObject({ _tag: 'CoinbaseFillsLimitExceeded', fillCount: 1_001 });
    expect(requests).toHaveLength(2);
  });

  it.each([
    ['a fill of another order', [fill(1, { order_id: MARKET_ORDER_ID })]],
    ['an entry ID listed twice', [fill(1), fill(1, { trade_id: 'other-trade' })]],
    ['an unknown trade type', [fill(1, { trade_type: 'ADJUSTMENT' })]],
    ['no commission', [fill(1, { commission: undefined })]],
    ['no entry ID', [fill(1, { entry_id: undefined })]],
    ['an empty entry ID', [fill(1, { entry_id: '' })]],
    ['a negative size', [fill(1, { size: '-0.0001' })]],
    ['a regular fill with a negative commission', [fill(1, { commission: '-0.024' })]],
    [
      'an adjusted fill of another order',
      [fill(1, { trade_type: 'REVERSAL', order_id: MARKET_ORDER_ID, size: '-0.0001' })],
    ],
    [
      'an adjusted fill repeating an entry ID',
      [fill(1), fill(1, { trade_type: 'CORRECTION', size: '-0.0001' })],
    ],
    [
      'an adjusted fill with no entry ID',
      [fill(1, { trade_type: 'CORRECTION', entry_id: undefined })],
    ],
    [
      'an adjusted fill with no trade ID',
      [fill(1, { trade_type: 'SYNTHETIC', trade_id: undefined })],
    ],
    ['a price with an exponent', [fill(1, { price: '6e4' })]],
  ])(
    'fails with response_invalid and status 200 for a page with %s, so no fill is recorded wrongly or twice',
    async (_label, fills) => {
      const { client } = tradeClientFor({ replies: [fillsPage(fills, '')] });
      const failure = await failureOf(client.listFills(FILL_ORDER_ID));
      expect(failure).toBeInstanceOf(CoinbaseRequestFailed);
      expect(failure).toMatchObject({ reason: 'response_invalid', status: 200 });
    },
  );

  it('fails with response_invalid when a later page repeats an entry ID from an earlier page', async () => {
    const { client } = tradeClientFor({
      replies: [fillsPage([fill(1), fill(2)], 'c1'), fillsPage([fill(2)], '')],
    });
    expect(await failureOf(client.listFills(FILL_ORDER_ID))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });

  it('fails with response_invalid for a page with a cursor and no fills, so every continuing page adds a fill and paging always ends', async () => {
    const { client, requests } = tradeClientFor({
      replies: [fillsPage([fill(1)], 'c1'), fillsPage([], 'c2')],
    });
    expect(await failureOf(client.listFills(FILL_ORDER_ID))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
    expect(requests).toHaveLength(2);
  });

  it('fails with rate_limited and status 429 when the second page is refused, and returns no partial list', async () => {
    const { client } = tradeClientFor({ replies: [fillsPage([fill(1)], 'c1'), status(429)] });
    expect(await failureOf(client.listFills(FILL_ORDER_ID))).toMatchObject({
      reason: 'rate_limited',
      status: 429,
    });
  });

  it("fails with the signer's ProtectedSecretMissing unchanged and sends no request", async () => {
    const missing = new ProtectedSecretMissing({ purpose: 'provider-credential', handle: 'h' });
    const { client, requests } = tradeClientFor({
      replies: [fillsPage([fill(1)], '')],
      signer: () => Effect.fail(missing),
    });
    expect(await failureOf(client.listFills(FILL_ORDER_ID))).toBe(missing);
    expect(requests).toHaveLength(0);
  });

  it.each(['', '../accounts', 'a b'])(
    'dies with a TypeError and sends no request for the order ID %j',
    async (orderId) => {
      const { client, requests } = tradeClientFor({ replies: [] });
      expect(await defectOf(client.listFills(orderId))).toStrictEqual(
        new TypeError('a Coinbase order ID must be letters, digits, and hyphens'),
      );
      expect(requests).toHaveLength(0);
    },
  );
});

const SECOND_CANCEL_ORDER_ID = 'f6a7b8c9-d0e1-4f2a-8b3c-4d5e6f7a8b92';

const cancelResult = (orderId: string, success: boolean, failureReason: string) => ({
  success,
  failure_reason: failureReason,
  order_id: orderId,
});

describe('Coinbase trade client batchCancel', () => {
  it('sends one credential-bearing POST of exactly the order_ids body to the brokerage batch_cancel path with a JWT whose uri names that method, host, and path', async () => {
    const { client, requests } = tradeClientFor({
      replies: [
        ok({ results: [cancelResult(LIMIT_ORDER_ID, true, 'UNKNOWN_CANCEL_FAILURE_REASON')] }),
      ],
    });
    await Effect.runPromise(client.batchCancel([LIMIT_ORDER_ID]));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toEqual({
      destination: { kind: 'connector_rail', rail: 'live_rail', host: 'api.coinbase.com' },
      method: 'POST',
      path: '/api/v3/brokerage/orders/batch_cancel',
      pathTemplate: '/api/v3/brokerage/orders/batch_cancel',
      query: [],
      headers: {
        authorization: matching.stringMatching(/^Bearer /u),
        'content-type': 'application/json',
      },
      body: matching.any(String),
      timeoutMilliseconds: 10_000,
      credential: { kind: 'caller_signed' },
    });
    expect(JSON.parse(typeof request?.body === 'string' ? request.body : 'null')).toStrictEqual({
      order_ids: [LIMIT_ORDER_ID],
    });
    expect(verifiedClaims(request?.headers.authorization).uri).toBe(
      'POST api.coinbase.com/api/v3/brokerage/orders/batch_cancel',
    );
  });

  it('parses a submitted cancel, an already-done failure, and another failure in one response, keeping each failure reason and ignoring the reason that a success carries', async () => {
    const { client, requests } = tradeClientFor({
      replies: [
        ok({
          results: [
            cancelResult(LIMIT_ORDER_ID, true, 'UNKNOWN_CANCEL_FAILURE_REASON'),
            cancelResult(MARKET_ORDER_ID, false, 'ORDER_IS_FULLY_FILLED'),
            cancelResult(SECOND_CANCEL_ORDER_ID, false, 'NOT_ALLOWED_TO_CANCEL'),
          ],
        }),
      ],
    });
    expect(
      await Effect.runPromise(
        client.batchCancel([LIMIT_ORDER_ID, MARKET_ORDER_ID, SECOND_CANCEL_ORDER_ID]),
      ),
    ).toStrictEqual({
      results: [
        { kind: 'success', orderId: LIMIT_ORDER_ID },
        { kind: 'failure', orderId: MARKET_ORDER_ID, failureReason: 'ORDER_IS_FULLY_FILLED' },
        {
          kind: 'failure',
          orderId: SECOND_CANCEL_ORDER_ID,
          failureReason: 'NOT_ALLOWED_TO_CANCEL',
        },
      ],
    });
    expect(requests).toHaveLength(1);
  });

  it('accepts a success without failure_reason, because success alone decides a submitted cancel', async () => {
    const { client } = tradeClientFor({
      replies: [ok({ results: [{ success: true, order_id: LIMIT_ORDER_ID }] })],
    });
    expect(await Effect.runPromise(client.batchCancel([LIMIT_ORDER_ID]))).toStrictEqual({
      results: [{ kind: 'success', orderId: LIMIT_ORDER_ID }],
    });
  });

  it.each([
    ['a result for an order that was not requested', [cancelResult(MARKET_ORDER_ID, true, '')]],
    ['no result for a requested order', []],
    [
      'two results for the same order',
      [
        cancelResult(LIMIT_ORDER_ID, true, 'UNKNOWN_CANCEL_FAILURE_REASON'),
        cancelResult(LIMIT_ORDER_ID, false, 'DUPLICATE_CANCEL_REQUEST'),
      ],
    ],
    ['a failure without a reason', [{ success: false, order_id: LIMIT_ORDER_ID }]],
    ['a failure with an empty reason', [cancelResult(LIMIT_ORDER_ID, false, '')]],
    ['success as a string', [{ ...cancelResult(LIMIT_ORDER_ID, true, ''), success: 'true' }]],
    ['no order ID', [{ success: true, failure_reason: 'UNKNOWN_CANCEL_FAILURE_REASON' }]],
  ])(
    'fails with response_invalid and status 200 for %s, so every requested order gets exactly one proven result',
    async (_label, results) => {
      const { client } = tradeClientFor({ replies: [ok({ results })] });
      const failure = await failureOf(client.batchCancel([LIMIT_ORDER_ID]));
      expect(failure).toBeInstanceOf(CoinbaseRequestFailed);
      expect(failure).toMatchObject({ reason: 'response_invalid', status: 200 });
    },
  );

  it('fails with response_invalid for a body without results', async () => {
    const { client } = tradeClientFor({ replies: [ok({})] });
    expect(await failureOf(client.batchCancel([LIMIT_ORDER_ID]))).toMatchObject({
      reason: 'response_invalid',
      status: 200,
    });
  });

  it('maps ProviderTransportUncertain on a cancel to uncertain and ProviderTransportNotSent to not_sent, with no status', async () => {
    const uncertain = tradeClientFor({
      replies: [
        Effect.fail(
          new ProviderTransportUncertain({ reason: 'timeout', host: 'api.coinbase.com' }),
        ),
      ],
    });
    expect(await failureOf(uncertain.client.batchCancel([LIMIT_ORDER_ID]))).toMatchObject({
      reason: 'uncertain',
      status: null,
    });
    const notSent = tradeClientFor({
      replies: [
        Effect.fail(new ProviderTransportNotSent({ reason: 'connect', host: 'api.coinbase.com' })),
      ],
    });
    expect(await failureOf(notSent.client.batchCancel([LIMIT_ORDER_ID]))).toMatchObject({
      reason: 'not_sent',
      status: null,
    });
  });

  it('maps a cancel answered with HTTP 403 to credential_rejected with that status', async () => {
    const { client } = tradeClientFor({ replies: [status(403)] });
    expect(await failureOf(client.batchCancel([LIMIT_ORDER_ID]))).toMatchObject({
      reason: 'credential_rejected',
      status: 403,
    });
  });

  it('dies with a TypeError and sends no request for an empty order ID list that escaped the type', async () => {
    const { client, requests } = tradeClientFor({ replies: [] });
    const orderIds = JSON.parse('[]') as [string];
    expect(await defectOf(client.batchCancel(orderIds))).toStrictEqual(
      new TypeError('a Coinbase batch cancel needs one or more distinct order IDs'),
    );
    expect(requests).toHaveLength(0);
  });

  it('dies with a TypeError and sends no request for an order ID listed twice', async () => {
    const { client, requests } = tradeClientFor({ replies: [] });
    expect(await defectOf(client.batchCancel([LIMIT_ORDER_ID, LIMIT_ORDER_ID]))).toStrictEqual(
      new TypeError('a Coinbase batch cancel needs one or more distinct order IDs'),
    );
    expect(requests).toHaveLength(0);
  });

  it.each(['', 'a b', '../x'])(
    'dies with a TypeError and sends no request for the order ID %j',
    async (orderId) => {
      const { client, requests } = tradeClientFor({ replies: [] });
      expect(await defectOf(client.batchCancel([LIMIT_ORDER_ID, orderId]))).toStrictEqual(
        new TypeError('a Coinbase order ID must be letters, digits, and hyphens'),
      );
      expect(requests).toHaveLength(0);
    },
  );
});
