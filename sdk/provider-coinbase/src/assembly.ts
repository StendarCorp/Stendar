import { randomBytes } from 'node:crypto';
import {
  PROVIDER_REQUEST_TIMEOUT_DEFAULT_MILLISECONDS,
  type ProtectedSecretMissing,
  type ProviderHttpMethod,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
  type ProviderTransportNotSent,
  type ProviderTransportUncertain,
  type ResourceUnavailable,
} from '@stendar/control/resources';
import { Data, Effect } from 'effect';
import type { z } from 'zod';
import {
  COINBASE_ACCOUNTS_PAGE_SIZE,
  COINBASE_ACCOUNTS_MAXIMUM_PAGES,
  COINBASE_SNAPSHOT_MAXIMUM_ACCOUNTS,
  CoinbaseAccountsPageSchema,
  CoinbaseBatchCancelResponseSchema,
  CoinbaseCreateOrderResponseSchema,
  CoinbaseFillsPageSchema,
  CoinbaseHistoricalOrderSchema,
  COINBASE_FILLS_MAXIMUM_PAGES,
  COINBASE_MAXIMUM_FILLS_PER_ORDER,
  CoinbaseOrderSearchPageSchema,
  COINBASE_ORDER_SEARCH_MAXIMUM_PAGES,
  coinbaseBatchCancelRequest,
  coinbaseFillsRequest,
  coinbaseHistoricalOrderRequest,
  coinbaseOrderSearchRequest,
  isCoinbaseClientOrderId,
  CoinbasePreviewOrderResponseSchema,
  CoinbaseProductSchema,
  CoinbaseTickerSchema,
  CoinbaseTransactionSummarySchema,
  CoinbaseKeyPermissionsSchema,
  coinbaseHostFor,
  coinbaseJwt,
  coinbaseJwtClaims,
  coinbaseJwtHeader,
  coinbaseJwtSigningInput,
  inferCoinbaseSettlementAsset,
  interpretCoinbaseStatus,
  isCanonicalUuid,
  isCoinbaseProductId,
  type CoinbaseAccount,
  type CoinbaseBatchCancelBody,
  type CoinbaseBatchCancelResponse,
  type CoinbaseCreateOrderBody,
  type CoinbaseFill,
  type CoinbaseFillsPage,
  type CoinbaseHistoricalOrder,
  type CoinbaseOrderSearchInput,
  type CoinbaseOrderSearchPage,
  type CoinbaseOrderSearchResult,
  type CoinbaseSearchedOrder,
  type CoinbaseCreateOrderResponse,
  type CoinbasePreviewOrderBody,
  type CoinbasePreviewOrderResponse,
  type CoinbaseProduct,
  type CoinbaseTicker,
  type CoinbaseTransactionSummary,
  type CoinbaseAccountListing,
  type CoinbaseAccountsPage,
  type CoinbaseFailureReason,
  type CoinbaseKeyPermissions,
  type CoinbaseRail,
} from './index.js';
import { recordReadClientListing } from './listing-origin.js';

type CoinbaseSignerFailure = ProtectedSecretMissing | ResourceUnavailable;

export type CoinbaseSigner = (
  payload: Uint8Array,
) => Effect.Effect<Uint8Array, CoinbaseSignerFailure>;

const randomNonce = (): string => randomBytes(16).toString('hex');

export const makeCoinbaseAuthorization =
  (input: {
    readonly keyName: string;
    readonly signer: CoinbaseSigner;
    readonly nowMilliseconds: () => Effect.Effect<number>;
    readonly nonce?: () => string;
  }) =>
  (
    request: Omit<Parameters<typeof coinbaseJwtClaims>[0], 'keyName' | 'nowMilliseconds'>,
  ): Effect.Effect<string, CoinbaseSignerFailure> =>
    Effect.gen(function* () {
      const nowMilliseconds = yield* input.nowMilliseconds();
      const signingInput = coinbaseJwtSigningInput(
        coinbaseJwtHeader({ keyName: input.keyName, nonce: (input.nonce ?? randomNonce)() }),
        coinbaseJwtClaims({ keyName: input.keyName, ...request, nowMilliseconds }),
      );
      const signature = yield* input.signer(signingInput);
      return `Bearer ${coinbaseJwt(signingInput, signature)}`;
    });

export class CoinbaseRequestFailed extends Data.TaggedError('CoinbaseRequestFailed')<{
  readonly reason: CoinbaseFailureReason;
  readonly status: number | null;
}> {}

export class CoinbaseSnapshotTooLarge extends Data.TaggedError('CoinbaseSnapshotTooLarge')<{
  readonly accountCount: number;
}> {}

export type CoinbaseClientError =
  | CoinbaseRequestFailed
  | ProtectedSecretMissing
  | ResourceUnavailable;

type CoinbaseReadFailure = CoinbaseClientError;

export interface CoinbaseReadClient {
  readonly keyPermissions: () => Effect.Effect<CoinbaseKeyPermissions, CoinbaseReadFailure>;
  readonly listAccounts: (input: {
    readonly portfolioUuid: string;
  }) => Effect.Effect<CoinbaseAccountListing, CoinbaseReadFailure | CoinbaseSnapshotTooLarge>;
  readonly firstAccountsPage: (input: {
    readonly portfolioUuid: string;
  }) => Effect.Effect<CoinbaseAccountsPage, CoinbaseReadFailure>;
}

const transportFailureReason = (
  failure: ProviderTransportNotSent | ProviderTransportUncertain,
): CoinbaseFailureReason => {
  switch (failure._tag) {
    case 'ProviderTransportNotSent':
      return 'not_sent';
    case 'ProviderTransportUncertain':
      return 'uncertain';
  }
};

const listedAccountUuid = (account: CoinbaseAccount): string => account.accountUuid.toLowerCase();

const requireCanonicalPortfolioUuid = (portfolioUuid: string): Effect.Effect<void> =>
  isCanonicalUuid(portfolioUuid)
    ? Effect.void
    : Effect.die(new TypeError('a Coinbase portfolio UUID must be a canonical UUID'));

const sendCoinbaseRequest = <A>(
  transport: ProviderHttpTransport,
  request: ProviderHttpRequest,
  schema: z.ZodType<A>,
): Effect.Effect<A, CoinbaseRequestFailed> =>
  Effect.gen(function* () {
    const response: ProviderHttpResponse = yield* transport
      .send(request)
      .pipe(
        Effect.mapError(
          (failure) =>
            new CoinbaseRequestFailed({ reason: transportFailureReason(failure), status: null }),
        ),
      );
    const meaning = interpretCoinbaseStatus(response.status);
    if (meaning !== 'ok') {
      return yield* Effect.fail(
        new CoinbaseRequestFailed({ reason: meaning, status: response.status }),
      );
    }
    const invalid = new CoinbaseRequestFailed({
      reason: 'response_invalid',
      status: response.status,
    });
    const parsed = schema.safeParse(
      yield* Effect.try({
        try: () => JSON.parse(response.body) as unknown,
        catch: () => invalid,
      }),
    );
    return parsed.success ? parsed.data : yield* Effect.fail(invalid);
  });

const makeBrokerageRequest = (input: {
  readonly rail: CoinbaseRail;
  readonly transport: ProviderHttpTransport;
  readonly authorization: ReturnType<typeof makeCoinbaseAuthorization>;
  readonly timeoutMilliseconds?: number;
}) => {
  const { rail, transport, authorization: authorize } = input;
  const timeoutMilliseconds =
    input.timeoutMilliseconds ?? PROVIDER_REQUEST_TIMEOUT_DEFAULT_MILLISECONDS;
  const brokerage = coinbaseHostFor(rail, 'brokerage');
  return <A>(request: {
    readonly method: ProviderHttpMethod;
    readonly path: string;
    readonly pathTemplate: string;
    readonly query: ReadonlyArray<readonly [string, string]>;
    readonly body:
      | CoinbasePreviewOrderBody
      | CoinbaseCreateOrderBody
      | CoinbaseBatchCancelBody
      | null;
    readonly schema: z.ZodType<A>;
  }): Effect.Effect<A, CoinbaseClientError> =>
    Effect.gen(function* () {
      const path = `${brokerage.pathPrefix}${request.path}`;
      const authorization = yield* authorize({
        method: request.method,
        host: brokerage.host,
        path,
        query: request.query,
      });
      return yield* sendCoinbaseRequest(
        transport,
        {
          destination: { kind: 'connector_rail', rail, host: brokerage.host },
          method: request.method,
          path,
          pathTemplate: `${brokerage.pathPrefix}${request.pathTemplate}`,
          query: request.query,
          headers: { authorization, 'content-type': 'application/json' },
          body: request.body === null ? null : JSON.stringify(request.body),
          timeoutMilliseconds,
          credential: { kind: 'caller_signed' },
        },
        request.schema,
      );
    });
};

const KEY_PERMISSIONS_PATH = '/key_permissions';
const ACCOUNTS_PATH = '/accounts';

export const makeCoinbaseReadClient = (input: {
  readonly rail: CoinbaseRail;
  readonly transport: ProviderHttpTransport;
  readonly authorization: ReturnType<typeof makeCoinbaseAuthorization>;
  readonly timeoutMilliseconds?: number;
}): CoinbaseReadClient => {
  const { rail } = input;
  const brokerage = makeBrokerageRequest(input);
  const get = <A>(request: {
    readonly path: string;
    readonly query: ReadonlyArray<readonly [string, string]>;
    readonly schema: z.ZodType<A>;
  }): Effect.Effect<A, CoinbaseReadFailure> =>
    brokerage({ method: 'GET', pathTemplate: request.path, body: null, ...request });

  const accountsPage = (
    portfolioUuid: string,
    cursor: string | null,
    listedAccountUuids: ReadonlySet<string>,
  ) =>
    get({
      path: ACCOUNTS_PATH,
      query: [
        ['limit', String(COINBASE_ACCOUNTS_PAGE_SIZE)],
        ['retail_portfolio_id', portfolioUuid],
        ...(cursor === null ? [] : [['cursor', cursor] as const]),
      ],
      schema: CoinbaseAccountsPageSchema.refine((page) =>
        page.accounts.every(
          (account) => account.portfolioUuid.toLowerCase() === portfolioUuid.toLowerCase(),
        ),
      ).refine((page) => {
        const pageAccountUuids = page.accounts.map(listedAccountUuid);
        return (
          new Set(pageAccountUuids).size === pageAccountUuids.length &&
          pageAccountUuids.every((accountUuid) => !listedAccountUuids.has(accountUuid))
        );
      }),
    });

  return {
    keyPermissions: () =>
      get({ path: KEY_PERMISSIONS_PATH, query: [], schema: CoinbaseKeyPermissionsSchema }),
    listAccounts: ({ portfolioUuid }) =>
      Effect.gen(function* () {
        yield* requireCanonicalPortfolioUuid(portfolioUuid);
        const accounts: CoinbaseAccount[] = [];
        const listedAccountUuids = new Set<string>();
        let cursor: string | null = null;
        for (let pageCount = 0; pageCount < COINBASE_ACCOUNTS_MAXIMUM_PAGES; pageCount += 1) {
          const page: CoinbaseAccountsPage = yield* accountsPage(
            portfolioUuid,
            cursor,
            listedAccountUuids,
          );
          accounts.push(...page.accounts);
          for (const account of page.accounts) {
            listedAccountUuids.add(listedAccountUuid(account));
          }
          if (accounts.length > COINBASE_SNAPSHOT_MAXIMUM_ACCOUNTS) {
            return yield* Effect.fail(
              new CoinbaseSnapshotTooLarge({ accountCount: accounts.length }),
            );
          }
          cursor = page.hasNext ? page.cursor : null;
          if (cursor === null) return recordReadClientListing({ rail, portfolioUuid, accounts });
        }
        return yield* Effect.fail(new CoinbaseSnapshotTooLarge({ accountCount: accounts.length }));
      }),
    firstAccountsPage: ({ portfolioUuid }) =>
      requireCanonicalPortfolioUuid(portfolioUuid).pipe(
        Effect.andThen(accountsPage(portfolioUuid, null, new Set())),
      ),
  };
};

export interface CoinbaseEnrollmentVerified {
  readonly kind: 'verified';
  readonly portfolioUuid: string;
  readonly portfolioType: string;
  readonly settlementAsset: 'USD' | 'USDC';
  readonly permissions: {
    readonly canView: boolean;
    readonly canTrade: boolean;
    readonly canTransfer: boolean | null;
  };
}

export interface CoinbaseEnrollmentFailed {
  readonly kind: 'failed';
  readonly reason:
    | 'credential_rejected'
    | 'credential_cannot_view'
    | 'provider_unreachable'
    | 'settlement_asset_unknown';
}

const enrollmentFailed = (
  reason: CoinbaseEnrollmentFailed['reason'],
): CoinbaseEnrollmentFailed => ({ kind: 'failed', reason });

const enrollmentRequestFailureReason = (
  reason: CoinbaseFailureReason,
): Extract<CoinbaseEnrollmentFailed['reason'], 'credential_rejected' | 'provider_unreachable'> => {
  switch (reason) {
    case 'credential_rejected':
      return 'credential_rejected';
    case 'rate_limited':
    case 'provider_error':
    case 'response_invalid':
    case 'not_sent':
    case 'uncertain':
      return 'provider_unreachable';
  }
};

export const verifyCoinbaseEnrollment = (
  client: CoinbaseReadClient,
  input: { readonly confirmedSettlementAsset: 'USD' | 'USDC' | null },
): Effect.Effect<
  CoinbaseEnrollmentVerified | CoinbaseEnrollmentFailed,
  ProtectedSecretMissing | ResourceUnavailable
> =>
  Effect.gen(function* () {
    const permissions = yield* client.keyPermissions();
    if (!permissions.canView) return enrollmentFailed('credential_cannot_view');
    const page = yield* client.firstAccountsPage({ portfolioUuid: permissions.portfolioUuid });
    const settlementAsset =
      input.confirmedSettlementAsset ?? inferCoinbaseSettlementAsset(page.accounts);
    if (settlementAsset === null) return enrollmentFailed('settlement_asset_unknown');
    const verified: CoinbaseEnrollmentVerified = {
      kind: 'verified',
      portfolioUuid: permissions.portfolioUuid,
      portfolioType: permissions.portfolioType,
      settlementAsset,
      permissions: {
        canView: permissions.canView,
        canTrade: permissions.canTrade,
        canTransfer: permissions.canTransfer,
      },
    };
    return verified;
  }).pipe(
    Effect.catchTag('CoinbaseRequestFailed', (failure) =>
      Effect.succeed(enrollmentFailed(enrollmentRequestFailureReason(failure.reason))),
    ),
  );

export interface CoinbaseTradeClient {
  readonly previewOrder: (
    body: CoinbasePreviewOrderBody,
  ) => Effect.Effect<CoinbasePreviewOrderResponse, CoinbaseClientError>;
  readonly createOrder: (
    body: CoinbaseCreateOrderBody,
  ) => Effect.Effect<CoinbaseCreateOrderResponse, CoinbaseClientError>;
  readonly transactionSummary: () => Effect.Effect<CoinbaseTransactionSummary, CoinbaseClientError>;
  readonly product: (productId: string) => Effect.Effect<CoinbaseProduct, CoinbaseClientError>;
  readonly ticker: (productId: string) => Effect.Effect<CoinbaseTicker, CoinbaseRequestFailed>;
  readonly historicalOrder: (
    orderId: string,
  ) => Effect.Effect<CoinbaseHistoricalOrder, CoinbaseClientError>;
  readonly searchOrders: (
    input: CoinbaseOrderSearchInput,
  ) => Effect.Effect<CoinbaseOrderSearchResult, CoinbaseClientError>;
  readonly listFills: (
    orderId: string,
  ) => Effect.Effect<ReadonlyArray<CoinbaseFill>, CoinbaseClientError | CoinbaseFillsLimitExceeded>;
  readonly batchCancel: (
    orderIds: readonly [string, ...string[]],
  ) => Effect.Effect<CoinbaseBatchCancelResponse, CoinbaseClientError>;
}

export class CoinbaseFillsLimitExceeded extends Data.TaggedError('CoinbaseFillsLimitExceeded')<{
  readonly fillCount: number;
}> {}

const ORDERS_PATH = '/orders';
const PREVIEW_ORDER_PATH = '/orders/preview';
const TRANSACTION_SUMMARY_PATH = '/transaction_summary';
const PRODUCT_PATH_TEMPLATE = '/products/{product_id}';
const TICKER_PATH_TEMPLATE = '/products/{product_id}/ticker';

const searchedOrderClientOrderId = (searched: CoinbaseSearchedOrder): string => {
  switch (searched.kind) {
    case 'readable':
      return searched.order.clientOrderId;
    case 'unreadable':
      return searched.clientOrderId;
  }
};

const requireCoinbaseProductId = (productId: string): Effect.Effect<void> =>
  isCoinbaseProductId(productId)
    ? Effect.void
    : Effect.die(
        new TypeError('a Coinbase product ID must be two uppercase symbols joined by a hyphen'),
      );

export const makeCoinbaseTradeClient = (input: {
  readonly rail: CoinbaseRail;
  readonly transport: ProviderHttpTransport;
  readonly authorization: ReturnType<typeof makeCoinbaseAuthorization>;
  readonly timeoutMilliseconds?: number;
}): CoinbaseTradeClient => {
  const brokerage = makeBrokerageRequest(input);
  const { rail, transport } = input;
  const timeoutMilliseconds =
    input.timeoutMilliseconds ?? PROVIDER_REQUEST_TIMEOUT_DEFAULT_MILLISECONDS;
  const marketData = coinbaseHostFor(rail, 'public_market_data');
  return {
    previewOrder: (body) =>
      brokerage({
        method: 'POST',
        path: PREVIEW_ORDER_PATH,
        pathTemplate: PREVIEW_ORDER_PATH,
        query: [],
        body,
        schema: CoinbasePreviewOrderResponseSchema,
      }),
    createOrder: (body) =>
      brokerage({
        method: 'POST',
        path: ORDERS_PATH,
        pathTemplate: ORDERS_PATH,
        query: [],
        body,
        schema: CoinbaseCreateOrderResponseSchema,
      }),
    transactionSummary: () =>
      brokerage({
        method: 'GET',
        path: TRANSACTION_SUMMARY_PATH,
        pathTemplate: TRANSACTION_SUMMARY_PATH,
        query: [],
        body: null,
        schema: CoinbaseTransactionSummarySchema,
      }),
    product: (productId) =>
      requireCoinbaseProductId(productId).pipe(
        Effect.andThen(
          brokerage({
            method: 'GET',
            path: `/products/${productId}`,
            pathTemplate: PRODUCT_PATH_TEMPLATE,
            query: [],
            body: null,
            schema: CoinbaseProductSchema,
          }),
        ),
      ),
    ticker: (productId) =>
      requireCoinbaseProductId(productId).pipe(
        Effect.andThen(
          sendCoinbaseRequest(
            transport,
            {
              destination: { kind: 'connector_rail', rail, host: marketData.host },
              method: 'GET',
              path: `${marketData.pathPrefix}/products/${productId}/ticker`,
              pathTemplate: `${marketData.pathPrefix}${TICKER_PATH_TEMPLATE}`,
              query: [],
              headers: {},
              body: null,
              timeoutMilliseconds,
              credential: { kind: 'none' },
            },
            CoinbaseTickerSchema,
          ),
        ),
      ),
    historicalOrder: (orderId) =>
      Effect.sync(() => coinbaseHistoricalOrderRequest(orderId)).pipe(
        Effect.flatMap((request) =>
          brokerage({
            method: 'GET',
            body: null,
            ...request,
            schema: CoinbaseHistoricalOrderSchema.refine((order) => order.orderId === orderId),
          }),
        ),
      ),
    searchOrders: (input) =>
      Effect.gen(function* () {
        if (!isCoinbaseClientOrderId(input.clientOrderId)) {
          return yield* Effect.die(
            new TypeError('a Coinbase client order ID must be an action correlation token'),
          );
        }
        const isActionOrder = (searched: CoinbaseSearchedOrder) =>
          searchedOrderClientOrderId(searched) === input.clientOrderId;
        let cursor: string | null = null;
        for (let pageCount = 0; pageCount < COINBASE_ORDER_SEARCH_MAXIMUM_PAGES; pageCount += 1) {
          const pageCursor = cursor;
          const request = yield* Effect.sync(() =>
            coinbaseOrderSearchRequest({ ...input, cursor: pageCursor }),
          );
          const page: CoinbaseOrderSearchPage = yield* brokerage({
            method: 'GET',
            body: null,
            ...request,
            schema: CoinbaseOrderSearchPageSchema.refine((searchPage) =>
              searchPage.orders.every(
                (searched) => searched.kind === 'readable' || !isActionOrder(searched),
              ),
            ),
          });
          const match = page.orders.find(isActionOrder);
          if (match?.kind === 'readable') {
            const found: CoinbaseOrderSearchResult = { kind: 'found', order: match.order };
            return found;
          }
          if (!page.hasNext) {
            const notFound: CoinbaseOrderSearchResult = { kind: 'not_found' };
            return notFound;
          }
          cursor = page.cursor;
        }
        const incomplete: CoinbaseOrderSearchResult = { kind: 'incomplete' };
        return incomplete;
      }),
    listFills: (orderId) =>
      Effect.gen(function* () {
        const fills: CoinbaseFill[] = [];
        const listedEntryIds = new Set<string>();
        let cursor: string | null = null;
        for (let pageCount = 0; pageCount < COINBASE_FILLS_MAXIMUM_PAGES; pageCount += 1) {
          const pageCursor = cursor;
          const request = yield* Effect.sync(() =>
            coinbaseFillsRequest({ orderId, cursor: pageCursor }),
          );
          const page: CoinbaseFillsPage = yield* brokerage({
            method: 'GET',
            body: null,
            ...request,
            schema: CoinbaseFillsPageSchema.refine((fillsPage) => {
              const pageEntryIds = fillsPage.fills.map((pageFill) => pageFill.entryId);
              return (
                fillsPage.fills.every((pageFill) => pageFill.orderId === orderId) &&
                new Set(pageEntryIds).size === pageEntryIds.length &&
                pageEntryIds.every((entryId) => !listedEntryIds.has(entryId))
              );
            }),
          });
          fills.push(...page.fills);
          for (const pageFill of page.fills) {
            listedEntryIds.add(pageFill.entryId);
          }
          if (fills.length > COINBASE_MAXIMUM_FILLS_PER_ORDER) {
            return yield* Effect.fail(new CoinbaseFillsLimitExceeded({ fillCount: fills.length }));
          }
          cursor = page.cursor;
          if (cursor === null) {
            const listed: ReadonlyArray<CoinbaseFill> = fills;
            return listed;
          }
        }
        return yield* Effect.fail(new CoinbaseFillsLimitExceeded({ fillCount: fills.length }));
      }),
    batchCancel: (orderIds) =>
      Effect.sync(() => coinbaseBatchCancelRequest(orderIds)).pipe(
        Effect.flatMap((request) =>
          brokerage({
            method: 'POST',
            pathTemplate: request.path,
            query: [],
            ...request,
            schema: CoinbaseBatchCancelResponseSchema.refine((response) => {
              const resultOrderIds = response.results.map((result) => result.orderId);
              return (
                resultOrderIds.length === orderIds.length &&
                new Set(resultOrderIds).size === resultOrderIds.length &&
                orderIds.every((orderId) => resultOrderIds.includes(orderId))
              );
            }),
          }),
        ),
      ),
  };
};
