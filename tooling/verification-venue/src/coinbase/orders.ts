import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CoinbaseFixtureFillRow, CoinbaseFixtureOrderRow } from './store.js';

interface ExactDecimal {
  readonly units: bigint;
  readonly scale: number;
}

const amountText = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const averagePriceExtraScale = 12;

const exact = (text: string): ExactDecimal => {
  const [whole = '0', fraction = ''] = text.split('.');
  return { units: BigInt(`${whole}${fraction}`), scale: fraction.length };
};

const rescale = (value: ExactDecimal, scale: number): bigint =>
  value.units * 10n ** BigInt(scale - value.scale);

const add = (left: ExactDecimal, right: ExactDecimal): ExactDecimal => {
  const scale = Math.max(left.scale, right.scale);
  return { units: rescale(left, scale) + rescale(right, scale), scale };
};

const subtract = (left: ExactDecimal, right: ExactDecimal): ExactDecimal =>
  add(left, { units: -right.units, scale: right.scale });

const multiply = (left: ExactDecimal, right: ExactDecimal): ExactDecimal => ({
  units: left.units * right.units,
  scale: left.scale + right.scale,
});

const divide = (left: ExactDecimal, right: ExactDecimal, scale: number): ExactDecimal => {
  const shift = scale + right.scale - left.scale;
  const numerator = shift >= 0 ? left.units * 10n ** BigInt(shift) : left.units;
  const denominator = shift >= 0 ? right.units : right.units * 10n ** BigInt(-shift);
  return { units: numerator / denominator, scale };
};

const zero: ExactDecimal = { units: 0n, scale: 0 };

const format = (value: ExactDecimal, minimumScale: number): string => {
  let { units, scale } = value;
  while (scale > minimumScale && units % 10n === 0n) {
    units /= 10n;
    scale -= 1;
  }
  while (scale < minimumScale) {
    units *= 10n;
    scale += 1;
  }
  const sign = units < 0n ? '-' : '';
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0');
  return scale === 0
    ? `${sign}${digits}`
    : `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
};

const maximumScale = (texts: readonly string[]): number =>
  texts.reduce((scale, text) => Math.max(scale, exact(text).scale), 0);

const sum = (texts: readonly string[]): ExactDecimal =>
  texts.reduce((total, text) => add(total, exact(text)), zero);

export const derivedUuid = (seed: string): string => {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x40, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const positiveAmount = z
  .string()
  .regex(amountText)
  .refine((text) => exact(text).units > 0n);

const orderConfiguration = z.union([
  z
    .object({ market_market_ioc: z.object({ base_size: positiveAmount }).strict() })
    .strict()
    .transform((wire) => ({
      orderType: 'MARKET' as const,
      baseSize: wire.market_market_ioc.base_size,
      limitPrice: null,
    })),
  z
    .object({
      sor_limit_ioc: z.object({ base_size: positiveAmount, limit_price: positiveAmount }).strict(),
    })
    .strict()
    .transform((wire) => ({
      orderType: 'SOR_LIMIT_IOC' as const,
      baseSize: wire.sor_limit_ioc.base_size,
      limitPrice: wire.sor_limit_ioc.limit_price,
    })),
  z
    .object({
      limit_limit_gtc: z
        .object({ base_size: positiveAmount, limit_price: positiveAmount, post_only: z.boolean() })
        .strict(),
    })
    .strict()
    .transform((wire) => ({
      orderType: 'LIMIT' as const,
      baseSize: wire.limit_limit_gtc.base_size,
      limitPrice: wire.limit_limit_gtc.limit_price,
    })),
]);

const orderFields = {
  product_id: z.string().regex(/^[A-Z0-9]{1,16}-[A-Z0-9]{1,16}$/),
  side: z.enum(['BUY', 'SELL']),
  order_configuration: orderConfiguration,
  retail_portfolio_id: z.string().optional(),
};

const jsonBody = z.string().transform((text, context): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    context.addIssue({ code: 'custom', message: 'body must be JSON' });
    return z.NEVER;
  }
});

export const CreateOrderRequestSchema = jsonBody.pipe(
  z
    .object({
      client_order_id: z.string().min(1).max(128),
      ...orderFields,
      preview_id: z.string().optional(),
    })
    .strict(),
);

export const PreviewOrderRequestSchema = jsonBody.pipe(z.object(orderFields).strict());

export const CancelOrdersRequestSchema = jsonBody.pipe(
  z.object({ order_ids: z.array(z.string()).min(1) }).strict(),
);

export type CreateOrderRequest = z.output<typeof CreateOrderRequestSchema>;
export type PreviewOrderRequest = z.output<typeof PreviewOrderRequestSchema>;

const wireOrderConfiguration = (
  order: Pick<CoinbaseFixtureOrderRow, 'orderType' | 'baseSize' | 'limitPrice'>,
) => {
  if (order.orderType === 'MARKET' || order.limitPrice === null) {
    return { market_market_ioc: { base_size: order.baseSize } };
  }
  if (order.orderType === 'SOR_LIMIT_IOC') {
    return { sor_limit_ioc: { base_size: order.baseSize, limit_price: order.limitPrice } };
  }
  return {
    limit_limit_gtc: {
      base_size: order.baseSize,
      limit_price: order.limitPrice,
      post_only: false,
    },
  };
};

export const createSuccessBody = (order: CoinbaseFixtureOrderRow) => ({
  success: true,
  success_response: {
    order_id: order.orderId,
    product_id: order.productId,
    side: order.side,
    client_order_id: order.clientOrderId,
  },
  order_configuration: wireOrderConfiguration(order),
});

export const createRejectedBody = (request: CreateOrderRequest) => ({
  success: false,
  error_response: {
    message: 'Insufficient balance in source account',
    error_details: 'Insufficient balance in source account',
    new_order_failure_reason: 'INSUFFICIENT_FUND',
  },
  order_configuration: wireOrderConfiguration(request.order_configuration),
});

const liquidityIndicator = (order: CoinbaseFixtureOrderRow): 'MAKER' | 'TAKER' =>
  order.orderType === 'LIMIT' ? 'MAKER' : 'TAKER';

export const fillBody = ({
  order,
  fill,
  portfolioUuid,
}: {
  readonly order: CoinbaseFixtureOrderRow;
  readonly fill: CoinbaseFixtureFillRow;
  readonly portfolioUuid: string;
}) => ({
  entry_id: fill.entryId,
  trade_id: fill.tradeId,
  order_id: order.orderId,
  trade_time: fill.tradeTime,
  trade_type: fill.tradeType,
  price: fill.price,
  size: fill.size,
  commission: fill.commission,
  product_id: order.productId,
  sequence_timestamp: fill.tradeTime,
  liquidity_indicator: liquidityIndicator(order),
  size_in_quote: false,
  side: order.side,
  retail_portfolio_id: portfolioUuid,
});

const fillTotals = (fills: ReadonlyArray<CoinbaseFixtureFillRow>) => {
  const sizes = fills.map((fill) => fill.size);
  const prices = fills.map((fill) => fill.price);
  const commissions = fills.map((fill) => fill.commission);
  const priceScale = maximumScale(prices);
  const feeScale = maximumScale(commissions);
  const filledSize = sum(sizes);
  const filledValue = fills.reduce(
    (total, fill) => add(total, multiply(exact(fill.size), exact(fill.price))),
    zero,
  );
  const totalFees = sum(commissions);
  const averagePrice =
    filledSize.units === 0n
      ? zero
      : divide(filledValue, filledSize, priceScale + averagePriceExtraScale);
  return { filledSize, filledValue, totalFees, averagePrice, priceScale, feeScale };
};

export const orderBody = ({
  order,
  fills,
  portfolioUuid,
}: {
  readonly order: CoinbaseFixtureOrderRow;
  readonly fills: ReadonlyArray<CoinbaseFixtureFillRow>;
  readonly portfolioUuid: string;
}) => {
  const totals = fillTotals(fills);
  const afterFees =
    order.side === 'BUY'
      ? add(totals.filledValue, totals.totalFees)
      : subtract(totals.filledValue, totals.totalFees);
  const completion = divide(
    multiply(totals.filledSize, { units: 100n, scale: 0 }),
    exact(order.baseSize),
    0,
  );
  const lastFillTime = fills.reduce<string | null>(
    (latest, fill) => (latest === null || fill.tradeTime > latest ? fill.tradeTime : latest),
    null,
  );
  return {
    order_id: order.orderId,
    product_id: order.productId,
    user_id: derivedUuid(`${portfolioUuid}:user`),
    order_configuration: wireOrderConfiguration(order),
    side: order.side,
    client_order_id: order.clientOrderId,
    status: order.status,
    time_in_force: order.orderType === 'LIMIT' ? 'GOOD_UNTIL_CANCELLED' : 'IMMEDIATE_OR_CANCEL',
    created_time: order.createdAt,
    completion_percentage: format(completion, 0),
    filled_size: format(totals.filledSize, maximumScale(fills.map((fill) => fill.size))),
    average_filled_price: format(totals.averagePrice, totals.priceScale),
    number_of_fills: String(fills.length),
    filled_value: format(totals.filledValue, totals.priceScale),
    pending_cancel: order.pendingCancel,
    size_in_quote: false,
    total_fees: format(totals.totalFees, totals.feeScale),
    size_inclusive_of_fees: false,
    total_value_after_fees: format(afterFees, Math.max(totals.priceScale, totals.feeScale)),
    order_type: order.orderType === 'MARKET' ? 'MARKET' : 'LIMIT',
    settled: order.status === 'FILLED',
    ...(lastFillTime === null ? {} : { last_fill_time: lastFillTime }),
    retail_portfolio_id: portfolioUuid,
  };
};

export const previewBody = ({
  request,
  ticker,
  feeRates,
  previewId,
}: {
  readonly request: PreviewOrderRequest;
  readonly ticker: { readonly bid: string; readonly ask: string };
  readonly feeRates: { readonly maker: string; readonly taker: string };
  readonly previewId: string;
}) => {
  const { orderType, baseSize, limitPrice } = request.order_configuration;
  const priceText =
    orderType === 'LIMIT' && limitPrice !== null
      ? limitPrice
      : request.side === 'BUY'
        ? ticker.ask
        : ticker.bid;
  const priceScale = exact(priceText).scale;
  const quote = multiply(exact(baseSize), exact(priceText));
  const commission = multiply(
    quote,
    exact(orderType === 'LIMIT' ? feeRates.maker : feeRates.taker),
  );
  const total = request.side === 'BUY' ? add(quote, commission) : subtract(quote, commission);
  const commissionText = format(commission, priceScale);
  return {
    order_total: format(total, priceScale),
    commission_total: commissionText,
    errs: [],
    warning: [],
    quote_size: format(quote, priceScale),
    base_size: baseSize,
    best_bid: ticker.bid,
    best_ask: ticker.ask,
    is_max: false,
    preview_id: previewId,
    slippage: '0',
    est_average_filled_price: priceText,
    commission_detail_total: { total_commission: commissionText },
  };
};

const productBaseMaximumSize = '1000000';
const productQuoteMaximumSize = '1000000000';

export const productBody = (product: {
  readonly productId: string;
  readonly baseIncrement: string;
  readonly baseMinimumSize: string;
  readonly quoteIncrement: string;
  readonly priceIncrement: string;
}) => {
  const [baseCurrency = '', quoteCurrency = ''] = product.productId.split('-');
  return {
    product_id: product.productId,
    base_increment: product.baseIncrement,
    base_min_size: product.baseMinimumSize,
    base_max_size: productBaseMaximumSize,
    quote_increment: product.quoteIncrement,
    quote_min_size: product.quoteIncrement,
    quote_max_size: productQuoteMaximumSize,
    price_increment: product.priceIncrement,
    status: 'online',
    trading_disabled: false,
    is_disabled: false,
    cancel_only: false,
    limit_only: false,
    post_only: false,
    base_currency_id: baseCurrency,
    quote_currency_id: quoteCurrency,
    product_type: 'SPOT',
    alias: '',
    alias_to: [],
  };
};

export const transactionSummaryBody = (feeRates: {
  readonly maker: string;
  readonly taker: string;
}) => {
  const feeTier = {
    pricing_tier: 'Verification fixture',
    taker_fee_rate: feeRates.taker,
    maker_fee_rate: feeRates.maker,
    aop_from: '0',
    aop_to: '',
  };
  return {
    total_fees: 0,
    fee_tier: feeTier,
    fee_tier_without_promotion: feeTier,
    has_cost_plus_commission: false,
  };
};

export const tickerBody = ({
  ticker,
  time,
}: {
  readonly ticker: { readonly bid: string; readonly ask: string };
  readonly time: string;
}) => ({
  ask: ticker.ask,
  bid: ticker.bid,
  volume: '0',
  trade_id: 1,
  price: ticker.ask,
  size: '0',
  time,
});
