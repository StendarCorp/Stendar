import { createPublicKey, randomUUID, type KeyObject } from 'node:crypto';
import {
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  providerRequestHost,
  type ProviderHttpMethod,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import { Effect } from 'effect';
import {
  COINBASE_FIXTURE_HOST,
  type CoinbaseFixtureConfiguration,
  type CoinbaseFixtureEndpoint,
  type CoinbaseFixtureLoggedFaultKind,
  type CoinbaseFixtureResponseFaultKind,
} from './configuration.js';
import {
  changedPortfolioUuidAt,
  createFaultFor,
  responseFaultFor,
  searchHidesFor,
} from './faults.js';
import { verifyCoinbaseJwt } from './jwt.js';
import {
  CancelOrdersRequestSchema,
  CreateOrderRequestSchema,
  PreviewOrderRequestSchema,
  createRejectedBody,
  createSuccessBody,
  derivedUuid,
  fillBody,
  orderBody,
  previewBody,
  productBody,
  tickerBody,
  transactionSummaryBody,
} from './orders.js';
import {
  openCoinbaseFixtureStore,
  type CoinbaseFixtureOrderRow,
  type CoinbaseFixtureStore,
  type CoinbaseFixtureTransaction,
  type CoinbaseFixtureUnavailable,
} from './store.js';

export interface CoinbaseFixture {
  readonly transport: ProviderHttpTransport;
  readonly close: () => Effect.Effect<void>;
}

export interface CoinbaseExchangeRequest {
  readonly host: string;
  readonly method: ProviderHttpMethod;
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array | null;
}

export interface CoinbaseExchange {
  readonly serve: (request: CoinbaseExchangeRequest) => CoinbaseExchangeReply;
  readonly close: () => Effect.Effect<void>;
}

const brokeragePath = '/api/v3/brokerage';
const historicalPath = `${brokeragePath}/orders/historical/`;
const productPath = `${brokeragePath}/products/`;
const tickerPath = /^\/market-data\/products\/([A-Z0-9]{1,16}-[A-Z0-9]{1,16})\/ticker$/;
const pathParameter = /^[A-Za-z0-9-]{1,128}$/;

interface Route {
  readonly endpoint: CoinbaseFixtureEndpoint;
  readonly parameter: string | null;
}

const fixedRoutes: Readonly<Record<string, CoinbaseFixtureEndpoint>> = {
  [`GET ${brokeragePath}/key_permissions`]: 'key_permissions',
  [`GET ${brokeragePath}/accounts`]: 'accounts',
  [`POST ${brokeragePath}/orders/preview`]: 'preview_order',
  [`POST ${brokeragePath}/orders`]: 'create_order',
  [`GET ${brokeragePath}/orders/historical/batch`]: 'search_orders',
  [`GET ${brokeragePath}/orders/historical/fills`]: 'list_fills',
  [`POST ${brokeragePath}/orders/batch_cancel`]: 'cancel_orders',
  [`GET ${brokeragePath}/transaction_summary`]: 'transaction_summary',
};

const parameterRoute = (
  endpoint: CoinbaseFixtureEndpoint,
  parameter: string | undefined,
): Route | null =>
  parameter !== undefined && pathParameter.test(parameter) ? { endpoint, parameter } : null;

const routeFor = (request: Pick<CoinbaseExchangeRequest, 'method' | 'path'>): Route | null => {
  const fixed = fixedRoutes[`${request.method} ${request.path}`];
  if (fixed !== undefined) return { endpoint: fixed, parameter: null };
  if (request.method !== 'GET') return null;
  if (request.path.startsWith(historicalPath)) {
    return parameterRoute('historical_order', request.path.slice(historicalPath.length));
  }
  if (request.path.startsWith(productPath)) {
    return parameterRoute('product', request.path.slice(productPath.length));
  }
  return parameterRoute('ticker', tickerPath.exec(request.path)?.[1]);
};

const jsonResponse = (status: number, body: unknown): ProviderHttpResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const firstCursor = 789_100;
const cursorDigits = /^\d{1,15}$/;
const accountCreatedAt = '2026-01-05T10:00:00Z';
const accountUpdatedAt = '2026-10-01T09:30:00Z';
const fiatCurrencies: ReadonlySet<string> = new Set(['USD', 'EUR', 'GBP', 'CAD']);

const errorBodies = {
  400: { error: 'invalid_request', message: 'Invalid request' },
  401: { error: 'authentication_error', message: "Couldn't authenticate your request" },
  404: { error: 'not_found', message: 'Not Found' },
  500: { error: 'internal_server_error', message: 'Something went wrong' },
} as const;

const errorResponse = (status: keyof typeof errorBodies): ProviderHttpResponse =>
  jsonResponse(status, { ...errorBodies[status], code: status, details: [] });

const authorizationHeader = (headers: Readonly<Record<string, string>>): string | undefined =>
  Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization')?.[1];

const accountUuid = (portfolioUuid: string, currency: string): string =>
  derivedUuid(`${portfolioUuid}:${currency}`);

const pageForCursor = (cursor: string): number | null => {
  if (!cursorDigits.test(cursor)) return null;
  const page = Number(cursor) - firstCursor + 2;
  return page >= 2 ? page : null;
};

const accountsPageBody = ({
  configuration,
  snapshotIndex,
  page,
}: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly snapshotIndex: number;
  readonly page: number;
}) => {
  const snapshot = configuration.balances[snapshotIndex] ?? [];
  const pageCount = Math.max(1, Math.ceil(snapshot.length / configuration.pageSize));
  if (page > pageCount) return null;
  const start = (page - 1) * configuration.pageSize;
  const accounts = snapshot
    .slice(start, start + configuration.pageSize)
    .map(({ currency, available, hold }, offset) => ({
      uuid: accountUuid(configuration.portfolio.uuid, currency),
      name: `${currency} Wallet`,
      currency,
      available_balance: { value: available, currency },
      default: start + offset === 0,
      active: true,
      created_at: accountCreatedAt,
      updated_at: accountUpdatedAt,
      type: fiatCurrencies.has(currency) ? 'ACCOUNT_TYPE_FIAT' : 'ACCOUNT_TYPE_CRYPTO',
      ready: true,
      hold: { value: hold, currency },
      retail_portfolio_id: configuration.portfolio.uuid,
      platform: 'ACCOUNT_PLATFORM_CONSUMER',
    }));
  const hasNext = page < pageCount;
  return {
    accounts,
    has_next: hasNext,
    cursor: hasNext ? String(firstCursor + page - 1) : '',
    size: accounts.length,
  };
};

export type CoinbaseExchangeReply =
  | {
      readonly kind: 'respond';
      readonly response: ProviderHttpResponse;
      readonly fault: CoinbaseFixtureLoggedFaultKind | null;
    }
  | { readonly kind: 'hold'; readonly fault: 'hold' }
  | {
      readonly kind: 'reset';
      readonly fault: 'reset_after_write' | 'drop_response' | 'drop_request';
    };

const respond = (
  response: ProviderHttpResponse,
  fault: CoinbaseFixtureLoggedFaultKind | null = null,
): CoinbaseExchangeReply => ({ kind: 'respond', response, fault });

const faultReply = (fault: CoinbaseFixtureResponseFaultKind): CoinbaseExchangeReply => {
  switch (fault) {
    case 'hold':
      return { kind: 'hold', fault };
    case 'reset_after_write':
      return { kind: 'reset', fault };
    case 'status_401':
      return respond(errorResponse(401), fault);
    case 'status_500':
      return respond(errorResponse(500), fault);
    default: {
      const unexpected: never = fault;
      return unexpected;
    }
  }
};

const keyPermissionsReply = ({
  configuration,
  occurrence,
}: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly occurrence: number;
}): CoinbaseExchangeReply => {
  const fault = responseFaultFor({
    configuration,
    endpoint: 'key_permissions',
    occurrence,
    page: null,
  });
  if (fault !== null) return faultReply(fault);
  const { portfolio, permissions } = configuration;
  const changedPortfolioUuid = changedPortfolioUuidAt({ configuration, occurrence });
  return respond(
    jsonResponse(200, {
      can_view: permissions.canView,
      can_trade: permissions.canTrade,
      can_transfer: permissions.canTransfer,
      portfolio_uuid: changedPortfolioUuid ?? portfolio.uuid,
      portfolio_type: portfolio.type,
    }),
    changedPortfolioUuid === null ? null : 'portfolio_change',
  );
};

const accountsReply = ({
  configuration,
  transaction,
  request,
  occurrence,
}: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly transaction: CoinbaseFixtureTransaction;
  readonly request: CoinbaseExchangeRequest;
  readonly occurrence: number;
}): CoinbaseExchangeReply => {
  const cursor = request.query.find(([name]) => name === 'cursor')?.[1];
  const started = transaction.snapshotsStarted();
  const lastIndex = configuration.balances.length - 1;
  const page = cursor === undefined ? 1 : pageForCursor(cursor);
  if (page === null || (page > 1 && started === 0)) return respond(errorResponse(404));
  const body = accountsPageBody({
    configuration,
    snapshotIndex: Math.min(page === 1 ? started : started - 1, lastIndex),
    page,
  });
  if (body === null) return respond(errorResponse(404));
  const fault = responseFaultFor({ configuration, endpoint: 'accounts', occurrence, page });
  if (fault !== null) return faultReply(fault);
  if (page === 1) transaction.startSnapshot();
  return respond(jsonResponse(200, body));
};

interface RouteContext {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly transaction: CoinbaseFixtureTransaction;
  readonly request: CoinbaseExchangeRequest;
  readonly occurrence: number;
  readonly now: Date;
}

const queryValues = (request: CoinbaseExchangeRequest, name: string): readonly string[] =>
  request.query.filter(([key]) => key === name).map(([, value]) => value);

const fillsOf = (transaction: CoinbaseFixtureTransaction, orderId: string) =>
  transaction.fills().filter((fill) => fill.orderId === orderId);

const createdReply = (
  order: CoinbaseFixtureOrderRow,
  fault: 'drop_response' | 'hold' | null,
): CoinbaseExchangeReply => {
  switch (fault) {
    case 'drop_response':
      return { kind: 'reset', fault };
    case 'hold':
      return { kind: 'hold', fault };
    case null:
      return respond(jsonResponse(200, createSuccessBody(order)));
    default: {
      const unexpected: never = fault;
      return unexpected;
    }
  }
};

const createOrder = ({
  configuration,
  transaction,
  request,
  occurrence,
  now,
}: RouteContext): CoinbaseExchangeReply => {
  const parsed = CreateOrderRequestSchema.safeParse(request.body ?? '');
  if (!parsed.success) return respond(errorResponse(400));
  const body = parsed.data;
  const fault = createFaultFor({ configuration, occurrence });
  if (fault === 'drop_request') return { kind: 'reset', fault };
  if (fault === 'reject') return respond(jsonResponse(200, createRejectedBody(body)), fault);
  const existing = transaction.orderByClientOrderId(body.client_order_id);
  if (existing !== null) return createdReply(existing, fault);
  const outcome = configuration.orders[transaction.orderCount()];
  const createdAt = now.toISOString();
  const order: CoinbaseFixtureOrderRow = {
    orderId: randomUUID(),
    clientOrderId: body.client_order_id,
    productId: body.product_id,
    side: body.side,
    orderType: body.order_configuration.orderType,
    baseSize: body.order_configuration.baseSize,
    limitPrice: body.order_configuration.limitPrice,
    status: outcome?.finalStatus ?? 'OPEN',
    pendingCancel: false,
    cancelState: 'none',
    lateFill: outcome?.lateFillAfterCancel ?? null,
    lateFillState: 'none',
    searchHidesRemaining: searchHidesFor({ configuration, createOccurrence: occurrence }),
    createdAt,
  };
  transaction.insertOrder(order);
  for (const fill of outcome?.fills ?? []) {
    transaction.insertFill({
      entryId: randomUUID(),
      tradeId: randomUUID(),
      orderId: order.orderId,
      ...fill,
      tradeTime: createdAt,
    });
  }
  return createdReply(order, fault);
};

const confirmedCancellation = (order: CoinbaseFixtureOrderRow): CoinbaseFixtureOrderRow => ({
  ...order,
  status: 'CANCELLED',
  pendingCancel: false,
  cancelState: 'none',
  lateFillState: order.lateFill === null ? 'none' : 'armed',
});

const observedOrder = (order: CoinbaseFixtureOrderRow): CoinbaseFixtureOrderRow => {
  switch (order.cancelState) {
    case 'none':
      return order;
    case 'held':
      return { ...order, cancelState: 'held_observed' };
    case 'held_observed':
      return confirmedCancellation(order);
    default: {
      const unexpected: never = order.cancelState;
      return unexpected;
    }
  }
};

const historicalOrder = (
  { configuration, transaction }: RouteContext,
  orderId: string,
): CoinbaseExchangeReply => {
  const stored = transaction.order(orderId);
  if (stored === null) return respond(errorResponse(404));
  const order = observedOrder(stored);
  if (order !== stored) transaction.updateOrder(order);
  return respond(
    jsonResponse(200, {
      order: orderBody({
        order,
        fills: fillsOf(transaction, orderId),
        portfolioUuid: configuration.portfolio.uuid,
      }),
    }),
  );
};

const postLateFills = ({
  transaction,
  orderIds,
  now,
}: {
  readonly transaction: CoinbaseFixtureTransaction;
  readonly orderIds: readonly string[];
  readonly now: Date;
}): void => {
  for (const order of transaction.orders()) {
    if (order.lateFillState !== 'armed' || order.lateFill === null) continue;
    if (orderIds.length > 0 && !orderIds.includes(order.orderId)) continue;
    transaction.insertFill({
      entryId: randomUUID(),
      tradeId: randomUUID(),
      orderId: order.orderId,
      ...order.lateFill,
      tradeTime: now.toISOString(),
    });
    transaction.updateOrder({ ...order, lateFillState: 'posted' });
  }
};

const listFills = ({
  configuration,
  transaction,
  request,
  now,
}: RouteContext): CoinbaseExchangeReply => {
  const orderIds = queryValues(request, 'order_ids');
  const limit = pageLimit(
    request,
    Math.min(defaultFillsLimit, configuration.pageSize),
    configuration,
  );
  const offset = pageOffset(request);
  if (limit === null || offset === null) return respond(errorResponse(400));
  postLateFills({ transaction, orderIds, now });
  const orders = new Map(transaction.orders().map((order) => [order.orderId, order]));
  const fills = transaction.fills().flatMap((fill) => {
    const order = orders.get(fill.orderId);
    return order === undefined || (orderIds.length > 0 && !orderIds.includes(fill.orderId))
      ? []
      : [fillBody({ order, fill, portfolioUuid: configuration.portfolio.uuid })];
  });
  const hasNext = offset + limit < fills.length;
  return respond(
    jsonResponse(200, {
      fills: fills.slice(offset, offset + limit),
      cursor: hasNext ? String(offset + limit) : '',
    }),
  );
};

const previewOrder = ({ configuration, request }: RouteContext): CoinbaseExchangeReply => {
  const parsed = PreviewOrderRequestSchema.safeParse(request.body ?? '');
  if (!parsed.success) return respond(errorResponse(400));
  const ticker = configuration.tickers[parsed.data.product_id];
  if (ticker === undefined || configuration.feeRates === undefined) {
    return respond(errorResponse(404));
  }
  return respond(
    jsonResponse(
      200,
      previewBody({
        request: parsed.data,
        ticker,
        feeRates: configuration.feeRates,
        previewId: randomUUID(),
      }),
    ),
  );
};

const transactionSummary = ({ configuration }: RouteContext): CoinbaseExchangeReply =>
  configuration.feeRates === undefined
    ? respond(errorResponse(404))
    : respond(jsonResponse(200, transactionSummaryBody(configuration.feeRates)));

const product = ({ configuration }: RouteContext, productId: string): CoinbaseExchangeReply => {
  const configured = configuration.products.find((entry) => entry.productId === productId);
  return configured === undefined
    ? respond(errorResponse(404))
    : respond(jsonResponse(200, productBody(configured)));
};

const ticker = ({ configuration, now }: RouteContext, productId: string): CoinbaseExchangeReply => {
  const configured = configuration.tickers[productId];
  return configured === undefined
    ? respond(errorResponse(404))
    : respond(jsonResponse(200, tickerBody({ ticker: configured, time: now.toISOString() })));
};

const cancelResult = ({
  configuration,
  transaction,
  orderId,
}: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly transaction: CoinbaseFixtureTransaction;
  readonly orderId: string;
}) => {
  const order = transaction.order(orderId);
  const failure = (failureReason: string) => ({
    success: false,
    failure_reason: failureReason,
    order_id: orderId,
  });
  if (order === null) return failure('UNKNOWN_CANCEL_ORDER');
  if (order.status !== 'OPEN') return failure('ORDER_IS_FULLY_FILLED');
  switch (configuration.cancellation) {
    case 'confirm':
      transaction.updateOrder(confirmedCancellation(order));
      break;
    case 'hold':
      transaction.updateOrder({
        ...order,
        pendingCancel: true,
        cancelState: order.cancelState === 'none' ? 'held' : order.cancelState,
      });
      break;
    case 'already_done':
      return failure('ORDER_IS_FULLY_FILLED');
    case 'reject':
      return failure('COMMANDER_REJECTED_CANCEL_ORDER');
    default: {
      const unexpected: never = configuration.cancellation;
      return unexpected;
    }
  }
  return { success: true, failure_reason: 'UNKNOWN_CANCEL_FAILURE_REASON', order_id: orderId };
};

const cancelOrders = ({
  configuration,
  transaction,
  request,
}: RouteContext): CoinbaseExchangeReply => {
  const parsed = CancelOrdersRequestSchema.safeParse(request.body ?? '');
  if (!parsed.success) return respond(errorResponse(400));
  return respond(
    jsonResponse(200, {
      results: parsed.data.order_ids.map((orderId) =>
        cancelResult({ configuration, transaction, orderId }),
      ),
    }),
  );
};

const timeBound = (request: CoinbaseExchangeRequest, name: string): number | null | undefined => {
  const [value] = queryValues(request, name);
  if (value === undefined) return null;
  const milliseconds = Date.parse(value);
  return Number.isNaN(milliseconds) ? undefined : milliseconds;
};

const defaultFillsLimit = 100;

const pageLimit = (
  request: CoinbaseExchangeRequest,
  defaultLimit: number,
  configuration: CoinbaseFixtureConfiguration,
): number | null => {
  const [value] = queryValues(request, 'limit');
  if (value === undefined) return defaultLimit;
  if (!cursorDigits.test(value) || Number(value) < 1) return null;
  return Math.min(Number(value), configuration.pageSize);
};

const pageOffset = (request: CoinbaseExchangeRequest): number | null => {
  const [value] = queryValues(request, 'cursor');
  if (value === undefined || value === '') return 0;
  return cursorDigits.test(value) ? Number(value) : null;
};

const searchOrders = ({
  configuration,
  transaction,
  request,
}: RouteContext): CoinbaseExchangeReply => {
  const productIds = queryValues(request, 'product_ids');
  const start = timeBound(request, 'start_date');
  const end = timeBound(request, 'end_date');
  const limit = pageLimit(request, configuration.pageSize, configuration);
  const offset = pageOffset(request);
  if (start === undefined || end === undefined || limit === null || offset === null) {
    return respond(errorResponse(400));
  }
  let hid = false;
  const matches = transaction.orders().filter((order) => {
    const created = Date.parse(order.createdAt);
    const matched =
      (productIds.length === 0 || productIds.includes(order.productId)) &&
      (start === null || created >= start) &&
      (end === null || created < end);
    if (!matched || order.searchHidesRemaining === 0) return matched;
    transaction.updateOrder({ ...order, searchHidesRemaining: order.searchHidesRemaining - 1 });
    hid = true;
    return false;
  });
  const page = matches.slice(offset, offset + limit);
  const hasNext = offset + limit < matches.length;
  return respond(
    jsonResponse(200, {
      orders: page.map((order) =>
        orderBody({
          order,
          fills: fillsOf(transaction, order.orderId),
          portfolioUuid: configuration.portfolio.uuid,
        }),
      ),
      has_next: hasNext,
      cursor: hasNext ? String(offset + limit) : '',
    }),
    hid ? 'hide_from_search' : null,
  );
};

const routeReply = ({
  route,
  context,
}: {
  readonly route: Route;
  readonly context: RouteContext;
}): CoinbaseExchangeReply => {
  switch (route.endpoint) {
    case 'key_permissions':
      return keyPermissionsReply(context);
    case 'accounts':
      return accountsReply(context);
    case 'create_order':
      return createOrder(context);
    case 'historical_order':
      return historicalOrder(context, route.parameter ?? '');
    case 'list_fills':
      return listFills(context);
    case 'search_orders':
      return searchOrders(context);
    case 'cancel_orders':
      return cancelOrders(context);
    case 'preview_order':
      return previewOrder(context);
    case 'transaction_summary':
      return transactionSummary(context);
    case 'product':
      return product(context, route.parameter ?? '');
    case 'ticker':
      return ticker(context, route.parameter ?? '');
    default: {
      const unexpected: never = route.endpoint;
      return unexpected;
    }
  }
};

const handleRequest = ({
  store,
  configuration,
  keys,
  clock,
  request,
}: {
  readonly store: CoinbaseFixtureStore;
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly keys: ReadonlyMap<string, KeyObject>;
  readonly clock: () => Date;
  readonly request: CoinbaseExchangeRequest;
}): CoinbaseExchangeReply => {
  const now = clock();
  const receivedAt = now.toISOString();
  const verification = verifyCoinbaseJwt({
    authorization: authorizationHeader(request.headers),
    keys,
    uri: `${request.method} ${request.host}${request.path}`,
    nowMilliseconds: now.getTime(),
  });
  const route = routeFor(request);
  return store.transaction((transaction) => {
    const occurrence = route === null ? null : transaction.nextOccurrence(route.endpoint);
    const reply =
      route === null || occurrence === null
        ? verification.verified
          ? respond(errorResponse(404))
          : respond(errorResponse(401))
        : !verification.verified && route.endpoint !== 'ticker'
          ? respond(errorResponse(401))
          : routeReply({
              route,
              context: { configuration, transaction, request, occurrence, now },
            });
    transaction.logRequest({
      endpoint: route?.endpoint ?? null,
      method: request.method,
      path: request.path,
      query: request.query,
      kid: verification.kid,
      jwtVerified: verification.verified,
      status: reply.kind === 'respond' ? reply.response.status : null,
      fault: reply.fault,
      receivedAt,
    });
    return reply;
  });
};

const replyEffect = (
  reply: CoinbaseExchangeReply,
  host: string,
): Effect.Effect<ProviderHttpResponse, ProviderTransportUncertain> => {
  switch (reply.kind) {
    case 'respond':
      return Effect.succeed(reply.response);
    case 'hold':
      return Effect.never;
    case 'reset':
      return Effect.fail(new ProviderTransportUncertain({ reason: 'reset', host }));
    default: {
      const unexpected: never = reply;
      return unexpected;
    }
  }
};

export const openCoinbaseExchange = ({
  stateDirectory,
  configuration,
  clock,
}: {
  readonly stateDirectory: string;
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly clock: () => Date;
}): Effect.Effect<CoinbaseExchange, CoinbaseFixtureUnavailable> =>
  Effect.map(openCoinbaseFixtureStore(stateDirectory), (store) => {
    const keys = new Map(
      configuration.keys.map(({ keyName, publicKeyPem }) => [
        keyName,
        createPublicKey(publicKeyPem),
      ]),
    );
    return {
      serve: (request) => handleRequest({ store, configuration, keys, clock, request }),
      close: () => Effect.sync(() => store.close()),
    };
  });

export const openCoinbaseFixture = (input: {
  readonly stateDirectory: string;
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly clock: () => Date;
}): Effect.Effect<CoinbaseFixture, CoinbaseFixtureUnavailable> =>
  Effect.map(openCoinbaseExchange(input), (exchange) => ({
    transport: {
      send: (request) => {
        const host = providerRequestHost(request.destination);
        if (
          request.destination.kind !== 'connector_rail' ||
          request.destination.rail !== 'verification_fixture'
        ) {
          return Effect.fail(new ProviderTransportNotSent({ reason: 'rail_not_allowed', host }));
        }
        if (host !== COINBASE_FIXTURE_HOST) {
          return Effect.fail(new ProviderTransportNotSent({ reason: 'host_not_allowed', host }));
        }
        return Effect.flatMap(
          Effect.sync(() =>
            exchange.serve({
              host,
              method: request.method,
              path: request.path,
              query: request.query,
              headers: request.headers,
              body: request.body,
            }),
          ),
          (reply) => replyEffect(reply, host),
        );
      },
    },
    close: exchange.close,
  }));
