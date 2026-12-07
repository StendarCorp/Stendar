import { ExecutionUncertain, type ProviderEvidence } from '@stendar/control/actions';
import { parseDecimal, subtractDecimal } from '@stendar/control/contracts';
import {
  COINBASE_CONNECTOR_ID,
  COINBASE_MAXIMUM_FILLS_PER_ORDER,
  COINBASE_ORDER_SEARCH_MARGIN_MILLISECONDS,
  COINBASE_RECONCILIATION_MINIMUM_INTERVAL_MILLISECONDS,
  coinbaseBalanceSnapshotBatch,
  coinbaseBooksAccountId,
  coinbaseCreateOrderBody,
  coinbaseOrderConfiguration,
  coinbasePreviewOrderBody,
  type CoinbaseAccountListing,
  type CoinbaseBatchCancelResponse,
  type CoinbaseCreateOrderBody,
  type CoinbaseCreateOrderResponse,
  type CoinbaseFill,
  type CoinbaseHistoricalOrder,
  type CoinbaseKeyPermissions,
  type CoinbaseOrderStatus,
  type CoinbaseOrderSearchInput,
  type CoinbaseOrderSearchResult,
  type CoinbasePreviewOrderBody,
  type CoinbasePreviewOrderResponse,
  type CoinbaseProduct,
  type CoinbaseRegularFill,
  type CoinbaseTicker,
  type CoinbaseTransactionSummary,
} from '@stendar/provider-coinbase';
import { Effect, Result } from 'effect';
import {
  ExchangeCapabilityFactsSchema,
  ExchangeQuoteSchema,
  exchangeCapabilityDigest,
  exchangeEvidence,
  exchangeFeeAssetFor,
  exchangeOrderShapeSupported,
  type ExchangeCapabilityFacts,
  type ExchangeExecutionBinding,
  type ExchangeLookupResultV2,
  type ExchangeOrderRequest,
  type ExchangePlanningContext,
  type ExchangeProviderPreview,
  type ExchangeQuoteRead,
} from '../../binding.js';

export type CoinbaseBindingClientError = { readonly _tag: string; readonly reason?: string };

export interface CoinbaseBindingClient {
  readonly keyPermissions: () => Effect.Effect<CoinbaseKeyPermissions, CoinbaseBindingClientError>;
  readonly listAccounts: (input: {
    readonly portfolioUuid: string;
  }) => Effect.Effect<CoinbaseAccountListing, CoinbaseBindingClientError>;
  readonly previewOrder: (
    body: CoinbasePreviewOrderBody,
  ) => Effect.Effect<CoinbasePreviewOrderResponse, CoinbaseBindingClientError>;
  readonly createOrder: (
    body: CoinbaseCreateOrderBody,
  ) => Effect.Effect<CoinbaseCreateOrderResponse, CoinbaseBindingClientError>;
  readonly transactionSummary: () => Effect.Effect<
    CoinbaseTransactionSummary,
    CoinbaseBindingClientError
  >;
  readonly product: (
    productId: string,
  ) => Effect.Effect<CoinbaseProduct, CoinbaseBindingClientError>;
  readonly ticker: (productId: string) => Effect.Effect<CoinbaseTicker, CoinbaseBindingClientError>;
  readonly historicalOrder: (
    orderId: string,
  ) => Effect.Effect<CoinbaseHistoricalOrder, CoinbaseBindingClientError>;
  readonly searchOrders: (
    input: CoinbaseOrderSearchInput,
  ) => Effect.Effect<CoinbaseOrderSearchResult, CoinbaseBindingClientError>;
  readonly listFills: (
    orderId: string,
  ) => Effect.Effect<ReadonlyArray<CoinbaseFill>, CoinbaseBindingClientError>;
  readonly batchCancel: (
    orderIds: readonly [string, ...string[]],
  ) => Effect.Effect<CoinbaseBatchCancelResponse, CoinbaseBindingClientError>;
}

export const COINBASE_CAPABILITY_FACTS: ExchangeCapabilityFacts =
  ExchangeCapabilityFactsSchema.parse({
    idempotency: { kind: 'none' },
    lookup: 'none',
    ordering: 'provider_timestamp',
    recoveryStrength: 'none',
    orderTypes: ['limit', 'market'],
    sides: ['buy', 'sell'],
    timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
    orderShapes: [
      { orderType: 'limit', timeInForce: 'good_til_cancelled' },
      { orderType: 'market', timeInForce: 'immediate_or_cancel' },
    ],
    feeSchedule: { kind: 'rate_of_notional', feeAssetRule: 'settlement_asset' },
    maximumFillsPerOrder: COINBASE_MAXIMUM_FILLS_PER_ORDER,
  });

const COINBASE_CAPABILITY_DIGEST = exchangeCapabilityDigest(COINBASE_CAPABILITY_FACTS);

const REASON_CODE_MAXIMUM_LENGTH = 64;
const ALREADY_DONE_CANCEL_FAILURE = 'ORDER_IS_FULLY_FILLED';
const DUPLICATE_CLIENT_ORDER_ID_FAILURE = 'DUPLICATE_CLIENT_ORDER_ID';
const NOT_SENT_REASON = 'not_sent';
const FILLS_LIMIT_EXCEEDED = 'CoinbaseFillsLimitExceeded';

const ZERO = parseDecimal('0');

const LOOKUP_UNAVAILABLE = { kind: 'unavailable' } as const satisfies ExchangeLookupResultV2;

const ORDER_STATUS_EVIDENCE = {
  PENDING: 'working',
  OPEN: 'working',
  QUEUED: 'working',
  CANCEL_QUEUED: 'working',
  EDIT_QUEUED: 'working',
  FILLED: 'filled',
  CANCELLED: 'cancelled',
  EXPIRED: 'cancelled',
  FAILED: 'cancelled',
  UNKNOWN_ORDER_STATUS: null,
} as const satisfies Record<CoinbaseOrderStatus, 'working' | 'filled' | 'cancelled' | null>;

const orderSearchWindow = (attemptRecordedAt: string, now: number) => {
  const startMilliseconds =
    Date.parse(attemptRecordedAt) - COINBASE_ORDER_SEARCH_MARGIN_MILLISECONDS;
  return { startMilliseconds, endMilliseconds: Math.max(now, startMilliseconds + 1) };
};
const ACCOUNT_MISMATCH_REASON = 'account_mismatch';

const reasonCode = (reason: string): string => {
  const replaced = reason.toLowerCase().replace(/[^a-z0-9_]/gu, '_');
  const prefixed = /^[a-z]/u.test(replaced) ? replaced : `r_${replaced}`;
  return prefixed.slice(0, REASON_CODE_MAXIMUM_LENGTH);
};

const failureReasonCode = (failure: CoinbaseBindingClientError): string =>
  reasonCode(failure.reason ?? failure._tag);

const uncertain = (reason: string) => new ExecutionUncertain({ reason });

export const makeCoinbaseExchangeBinding = (input: {
  readonly connection: {
    readonly connectionId: string;
    readonly connectorRevision: number;
    readonly rail: 'live_rail' | 'verification_fixture';
    readonly portfolioUuid: string;
    readonly settlementAsset: 'USD' | 'USDC';
    readonly canTrade: boolean;
  };
  readonly client: CoinbaseBindingClient;
  readonly nowMilliseconds: () => Effect.Effect<number>;
}): ExchangeExecutionBinding => {
  const { connection, client, nowMilliseconds } = input;
  const bindingId = connection.connectionId;
  const executionPosture = connection.rail;
  const accountId = coinbaseBooksAccountId(connection.rail, connection.portfolioUuid);
  const accountMatches = (order: ExchangeOrderRequest): boolean => order.accountId === accountId;

  const requireBinding = (access: { readonly bindingId: string }): void => {
    if (access.bindingId !== bindingId) {
      throw new TypeError(
        `Coinbase access for binding ${access.bindingId} cannot reach ${bindingId}`,
      );
    }
  };

  const nowIso = Effect.map(nowMilliseconds(), (now) => new Date(now).toISOString());

  const evidenceAt =
    <Kind extends ProviderEvidence['kind']>(
      kind: Kind,
      payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
    ) =>
    (observedAt: string): readonly ProviderEvidence[] => [
      exchangeEvidence({ kind, payload, sourceSequence: null, observedAt, executionPosture }),
    ];

  const recordNow = <Kind extends ProviderEvidence['kind']>(
    kind: Kind,
    payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
  ): Effect.Effect<readonly ProviderEvidence[]> => Effect.map(nowIso, evidenceAt(kind, payload));

  const orderBody = (order: ExchangeOrderRequest) => ({
    productId: order.instrumentId,
    side: order.side,
    configuration:
      order.orderType === 'limit'
        ? coinbaseOrderConfiguration({
            orderType: 'limit',
            baseSize: order.quantity,
            limitPrice: order.limitPrice,
          })
        : coinbaseOrderConfiguration({
            orderType: 'market',
            baseSize: order.quantity,
            worstPrice: order.worstPrice,
          }),
    portfolioUuid: connection.portfolioUuid,
  });

  const submissionOutcome = (
    correlationId: string,
    response: CoinbaseCreateOrderResponse,
  ): Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain> => {
    switch (response.kind) {
      case 'success':
        return response.clientOrderId === correlationId
          ? Effect.flatMap(nowIso, (observedAt) =>
              Effect.try({
                try: () =>
                  evidenceAt('submission_accepted', {
                    orderRef: response.orderId,
                    correlationId,
                  })(observedAt),
                catch: () => uncertain('order_reference_invalid'),
              }),
            )
          : Effect.fail(uncertain('client_order_id_not_echoed'));
      case 'failure':
        return response.failureReason === DUPLICATE_CLIENT_ORDER_ID_FAILURE
          ? Effect.fail(uncertain(reasonCode(response.failureReason)))
          : recordNow('submission_rejected', {
              correlationId,
              reason: reasonCode(response.failureReason),
            });
    }
  };

  const cancellationOutcome = (
    orderId: string,
    response: CoinbaseBatchCancelResponse,
  ): Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain> => {
    const result = response.results.find((candidate) => candidate.orderId === orderId);
    if (result === undefined) return Effect.fail(uncertain('cancel_result_missing'));
    if (result.kind === 'success') return recordNow('cancellation_pending', {});
    return result.failureReason === ALREADY_DONE_CANCEL_FAILURE
      ? recordNow('cancellation_irreversible', {})
      : recordNow('cancellation_rejected', { reason: reasonCode(result.failureReason) });
  };

  const cancelOrder = (
    orderId: string,
  ): Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain> =>
    client.batchCancel([orderId]).pipe(
      Effect.mapError((failure) => uncertain(failureReasonCode(failure))),
      Effect.flatMap((response) => cancellationOutcome(orderId, response)),
    );

  const foundOrder = (
    order: CoinbaseHistoricalOrder,
    evidence: readonly ProviderEvidence[],
  ): ExchangeLookupResultV2 => ({
    kind: 'found',
    evidence,
    order: {
      clientOrderId: order.clientOrderId,
      instrumentId: order.productId,
      side: order.side,
      baseSize: order.baseSize,
    },
  });

  const lookedUpOrder = (input: {
    readonly correlationId: string;
    readonly instrumentId: string;
    readonly order: CoinbaseHistoricalOrder;
    readonly fills: readonly CoinbaseFill[];
    readonly observedAt: string;
  }): ExchangeLookupResultV2 => {
    const { correlationId, instrumentId, order, observedAt } = input;
    const fills = input.fills.filter(
      (fill): fill is CoinbaseRegularFill => fill.tradeType === 'FILL',
    );
    if (fills.length !== input.fills.length) {
      return foundOrder(order, evidenceAt('uncertain', { reason: 'adjusted_fill' })(observedAt));
    }
    const status = ORDER_STATUS_EVIDENCE[order.status];
    if (status === null) return LOOKUP_UNAVAILABLE;
    const filledQuantity = order.filledSize ?? ZERO;
    const remainingQuantity = subtractDecimal(order.baseSize, filledQuantity);
    const feeAsset = exchangeFeeAssetFor({
      quoteAsset: instrumentId.slice(instrumentId.indexOf('-') + 1),
      settlementAsset: connection.settlementAsset,
    });
    return foundOrder(order, [
      ...evidenceAt('submission_accepted', { orderRef: order.orderId, correlationId })(observedAt),
      ...fills.flatMap((fill) =>
        evidenceAt('fill', {
          orderRef: order.orderId,
          fillRef: fill.entryId,
          quantity: fill.size,
          price: fill.price,
          fee: fill.commission,
          feeAsset,
        })(observedAt),
      ),
      ...evidenceAt('order_status', {
        orderRef: order.orderId,
        status,
        filledQuantity,
        remainingQuantity,
      })(observedAt),
      ...(order.status === 'CANCELLED'
        ? evidenceAt('cancellation_confirmed', { cancelledQuantity: remainingQuantity })(observedAt)
        : []),
    ]);
  };

  const readOrder = (
    request: { readonly correlationId: string; readonly instrumentId: string },
    order: CoinbaseHistoricalOrder,
  ): Effect.Effect<ExchangeLookupResultV2> =>
    Effect.all([client.listFills(order.orderId).pipe(Effect.result), nowIso]).pipe(
      Effect.flatMap(([listing, observedAt]) =>
        Effect.try((): ExchangeLookupResultV2 => {
          if (Result.isSuccess(listing)) {
            return lookedUpOrder({ ...request, order, fills: listing.success, observedAt });
          }
          return listing.failure._tag === FILLS_LIMIT_EXCEEDED
            ? foundOrder(
                order,
                evidenceAt('uncertain', { reason: 'fills_limit_exceeded' })(observedAt),
              )
            : LOOKUP_UNAVAILABLE;
        }),
      ),
      Effect.catch(() => Effect.succeed(LOOKUP_UNAVAILABLE)),
    );

  const lastSearchAt = new Map<string, number>();

  const searchForOrder = (
    request: {
      readonly correlationId: string;
      readonly instrumentId: string;
      readonly attemptRecordedAt: string;
    },
    now: number,
  ): Effect.Effect<ExchangeLookupResultV2> =>
    client
      .searchOrders({
        productId: request.instrumentId,
        ...orderSearchWindow(request.attemptRecordedAt, now),
        clientOrderId: request.correlationId,
      })
      .pipe(
        Effect.flatMap((search): Effect.Effect<ExchangeLookupResultV2> => {
          switch (search.kind) {
            case 'found':
              return readOrder(request, search.order);
            case 'not_found':
              return Effect.succeed({ kind: 'not_found', acceptanceClosed: false });
            case 'incomplete':
              return Effect.succeed(LOOKUP_UNAVAILABLE);
          }
        }),
        Effect.catch(() => Effect.succeed(LOOKUP_UNAVAILABLE)),
      );

  return {
    bindingId,
    revision: connection.connectorRevision,
    capabilityFacts: COINBASE_CAPABILITY_FACTS,
    capabilityDigest: COINBASE_CAPABILITY_DIGEST,
    executionPosture,
    quote: (access, request) => {
      requireBinding(access);
      return client.ticker(request.instrumentId).pipe(
        Effect.map((ticker): ExchangeQuoteRead => {
          const quote = ExchangeQuoteSchema.safeParse({
            instrumentId: request.instrumentId,
            bid: ticker.bid,
            ask: ticker.ask,
            observedAt: ticker.time,
            sourceSequence: ticker.tradeId,
          });
          return quote.success ? { kind: 'quote', quote: quote.data } : { kind: 'malformed' };
        }),
        Effect.catch(() => Effect.succeed({ kind: 'unavailable' } as const)),
      );
    },
    planningContext: (access, request) => {
      requireBinding(access);
      return Effect.all([client.transactionSummary(), client.product(request.instrumentId)]).pipe(
        Effect.map(
          ([summary, product]): ExchangePlanningContext => ({
            connectorId: COINBASE_CONNECTOR_ID,
            connectorRevision: connection.connectorRevision,
            accountId,
            settlementAsset: connection.settlementAsset,
            canTrade: connection.canTrade,
            feeRate: summary.takerFeeRate,
            baseIncrement: product.baseIncrement,
            baseMinimumSize: product.baseMinSize,
            priceIncrement: product.priceIncrement,
          }),
        ),
        Effect.catch(() => Effect.succeed(null)),
      );
    },
    providerPreview: (access, order) => {
      requireBinding(access);
      if (!accountMatches(order)) return Effect.succeed(null);
      return Effect.sync(() => coinbasePreviewOrderBody(orderBody(order))).pipe(
        Effect.flatMap(client.previewOrder),
        Effect.map(
          (preview): ExchangeProviderPreview => ({
            estimatedAveragePrice: preview.estimatedAveragePrice,
            estimatedFee: preview.estimatedFee,
          }),
        ),
        Effect.catch(() => Effect.succeed(null)),
      );
    },
    observe: (access) => {
      requireBinding(access);
      return client.listAccounts({ portfolioUuid: connection.portfolioUuid }).pipe(
        Effect.flatMap((listing) =>
          listing.rail === executionPosture &&
          listing.portfolioUuid.toLowerCase() === connection.portfolioUuid.toLowerCase()
            ? Effect.map(nowIso, (observedAt) =>
                coinbaseBalanceSnapshotBatch({ bindingId, listing, observedAt }),
              )
            : Effect.die(
                new TypeError(
                  `a Coinbase listing for ${listing.rail} cannot observe binding ${bindingId}`,
                ),
              ),
        ),
        Effect.catch(() => Effect.succeed(null)),
      );
    },
    submit: (access, order) => {
      requireBinding(access);
      const { correlationId } = access;
      if (!accountMatches(order)) {
        return recordNow('submission_rejected', { correlationId, reason: ACCOUNT_MISMATCH_REASON });
      }
      if (
        !exchangeOrderShapeSupported(COINBASE_CAPABILITY_FACTS, order.orderType, order.timeInForce)
      ) {
        return recordNow('submission_rejected', {
          correlationId,
          reason: 'order_shape_unsupported',
        });
      }
      return Effect.sync(() =>
        coinbaseCreateOrderBody({ ...orderBody(order), clientOrderId: correlationId }),
      ).pipe(
        Effect.flatMap((body) =>
          client.createOrder(body).pipe(
            Effect.matchEffect({
              onFailure: (failure) =>
                failure.reason === NOT_SENT_REASON
                  ? recordNow('submission_rejected', { correlationId, reason: NOT_SENT_REASON })
                  : Effect.fail(uncertain(failureReasonCode(failure))),
              onSuccess: (response) => submissionOutcome(correlationId, response),
            }),
          ),
        ),
      );
    },
    lookup: (access) => {
      requireBinding(access);
      return Effect.succeed({ kind: 'unavailable' });
    },
    lookupWithRequest: (access, request) => {
      requireBinding(access);
      if (request.providerOrderRef !== null) {
        return client.historicalOrder(request.providerOrderRef).pipe(
          Effect.flatMap((order) => readOrder(request, order)),
          Effect.catch(() => Effect.succeed(LOOKUP_UNAVAILABLE)),
        );
      }
      return nowMilliseconds().pipe(
        Effect.flatMap((now) => {
          const previous = lastSearchAt.get(request.correlationId);
          if (previous !== undefined && now < previous) {
            lastSearchAt.set(request.correlationId, now);
            return Effect.succeed(LOOKUP_UNAVAILABLE);
          }
          if (
            previous !== undefined &&
            now - previous < COINBASE_RECONCILIATION_MINIMUM_INTERVAL_MILLISECONDS
          ) {
            return Effect.succeed(LOOKUP_UNAVAILABLE);
          }
          lastSearchAt.set(request.correlationId, now);
          return searchForOrder(request, now);
        }),
      );
    },
    cancel: (access) => {
      requireBinding(access);
      return recordNow('cancellation_rejected', { reason: 'order_reference_required' });
    },
    cancelWithRequest: (access, request) => {
      requireBinding(access);
      if (request.providerOrderRef !== null) return cancelOrder(request.providerOrderRef);
      return nowMilliseconds().pipe(
        Effect.flatMap((now) =>
          client.searchOrders({
            productId: request.instrumentId,
            ...orderSearchWindow(request.attemptRecordedAt, now),
            clientOrderId: request.orderCorrelationId,
          }),
        ),
        Effect.mapError((failure) => uncertain(failureReasonCode(failure))),
        Effect.flatMap((search) => {
          switch (search.kind) {
            case 'found':
              return cancelOrder(search.order.orderId);
            case 'not_found':
              return recordNow('cancellation_rejected', { reason: 'order_not_found' });
            case 'incomplete':
              return recordNow('cancellation_rejected', { reason: 'order_search_incomplete' });
          }
        }),
      );
    },
  };
};
