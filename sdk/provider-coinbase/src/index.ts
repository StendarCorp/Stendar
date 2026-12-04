import {
  ConnectorDefinitionSchema,
  connectorRailFor,
  type ConnectorDefinition,
} from '@stendar/control/connectors';
import type { ObservationBatch } from '@stendar/control/books';
import {
  DecimalSchema,
  addDecimal,
  type Decimal,
  type ExecutionPosture,
} from '@stendar/control/contracts';
import { z } from 'zod';
import { isListedByReadClient } from './listing-origin.js';

export const COINBASE_CONNECTOR_ID = 'coinbase-advanced-trade';
export const COINBASE_CONNECTOR_REVISION = 1;
export const COINBASE_FIXTURE_HOST = 'coinbase.verification.invalid';
export const COINBASE_JWT_LIFETIME_MILLISECONDS = 120_000;
export const COINBASE_ORDER_SEARCH_MARGIN_MILLISECONDS = 300_000;
export const COINBASE_RECONCILIATION_MINIMUM_INTERVAL_MILLISECONDS = 30_000;

export interface CoinbasePagerBound {
  readonly pageSize: number;
  readonly maximumRecords: number;
  readonly maximumPages: number;
}

const pagerBound = (input: {
  readonly pageSize: number;
  readonly maximumRecords: number;
}): CoinbasePagerBound => ({
  pageSize: input.pageSize,
  maximumRecords: input.maximumRecords,
  maximumPages: Math.ceil((input.maximumRecords + 1) / input.pageSize) + 1,
});

export const COINBASE_PAGERS = {
  accounts: pagerBound({ pageSize: 250, maximumRecords: 1_000 }),
  orderSearch: pagerBound({ pageSize: 100, maximumRecords: 1_000 }),
  fills: pagerBound({ pageSize: 100, maximumRecords: 1_000 }),
} as const;

export type CoinbasePagerName = keyof typeof COINBASE_PAGERS;

export const COINBASE_MAXIMUM_FILLS_PER_ORDER = COINBASE_PAGERS.fills.maximumRecords;

export const COINBASE_CONNECTOR_DEFINITION: ConnectorDefinition = ConnectorDefinitionSchema.parse({
  connectorId: COINBASE_CONNECTOR_ID,
  revision: COINBASE_CONNECTOR_REVISION,
  displayName: 'Coinbase Advanced Trade',
  setupGuideUrl: 'https://docs.stendar.com/guides/coinbase/',
  rails: [
    {
      rail: 'live_rail',
      hosts: [
        {
          host: 'api.coinbase.com',
          pathPrefix: '/api/v3/brokerage',
          role: 'brokerage',
          credentials: 'allowed',
        },
        {
          host: 'api.exchange.coinbase.com',
          pathPrefix: '',
          role: 'public_market_data',
          credentials: 'forbidden',
        },
      ],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
    {
      rail: 'verification_fixture',
      hosts: [
        {
          host: COINBASE_FIXTURE_HOST,
          pathPrefix: '',
          role: 'verification_fixture',
          credentials: 'allowed',
        },
      ],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
  ],
  enrollmentVerification: { procedureId: 'coinbase_key_permissions_and_accounts' },
  observationCapabilities: ['balance_snapshot'],
  liveCapabilityEvidence: [
    { capability: 'balance_snapshot', status: 'not_validated' },
    { capability: 'spot_market_ioc_order', status: 'not_validated' },
    { capability: 'spot_limit_gtc_order', status: 'not_validated' },
  ],
});

export type CoinbaseHostRole = 'brokerage' | 'public_market_data';

export interface CoinbaseHost {
  readonly host: string;
  readonly pathPrefix: string;
}

export type CoinbaseRail = Extract<ExecutionPosture, 'live_rail' | 'verification_fixture'>;

const liveHostFor = (role: CoinbaseHostRole): CoinbaseHost => {
  const entry = connectorRailFor(COINBASE_CONNECTOR_DEFINITION, 'live_rail')?.hosts.find(
    (host) => host.role === role,
  );
  if (entry === undefined) {
    throw new Error(`the Coinbase connector definition declares no live ${role} host`);
  }
  return { host: entry.host, pathPrefix: entry.pathPrefix };
};

const COINBASE_RAILS: Readonly<
  Record<
    CoinbaseRail,
    {
      readonly booksAccountSegment: string;
      readonly hosts: Readonly<Record<CoinbaseHostRole, CoinbaseHost>>;
    }
  >
> = {
  live_rail: {
    booksAccountSegment: 'live',
    hosts: {
      brokerage: liveHostFor('brokerage'),
      public_market_data: liveHostFor('public_market_data'),
    },
  },
  verification_fixture: {
    booksAccountSegment: 'fixture',
    hosts: {
      brokerage: { host: COINBASE_FIXTURE_HOST, pathPrefix: '/api/v3/brokerage' },
      public_market_data: { host: COINBASE_FIXTURE_HOST, pathPrefix: '/market-data' },
    },
  },
};

const isCoinbaseRail = (rail: ExecutionPosture): rail is CoinbaseRail =>
  rail === 'live_rail' || rail === 'verification_fixture';

export function coinbaseHostFor(rail: CoinbaseRail, role: CoinbaseHostRole): CoinbaseHost;
export function coinbaseHostFor(
  rail: ExecutionPosture,
  role: CoinbaseHostRole,
): CoinbaseHost | null;
export function coinbaseHostFor(
  rail: ExecutionPosture,
  role: CoinbaseHostRole,
): CoinbaseHost | null {
  return isCoinbaseRail(rail) ? COINBASE_RAILS[rail].hosts[role] : null;
}

const LOWERCASE_CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const UPPERCASE_CANONICAL_UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u;

export const isCanonicalUuid = (value: string): boolean =>
  LOWERCASE_CANONICAL_UUID.test(value) || UPPERCASE_CANONICAL_UUID.test(value);

export const coinbaseBooksAccountId = (rail: CoinbaseRail, portfolioUuid: string): string => {
  if (!isCanonicalUuid(portfolioUuid)) {
    throw new TypeError('a Coinbase portfolio UUID must be a canonical UUID');
  }
  return `coinbase:${COINBASE_RAILS[rail].booksAccountSegment}:${portfolioUuid.toLowerCase()}`;
};

export interface CoinbaseJwtHeader {
  readonly alg: 'ES256';
  readonly typ: 'JWT';
  readonly kid: string;
  readonly nonce: string;
}

export interface CoinbaseJwtClaims {
  readonly iss: 'cdp';
  readonly sub: string;
  readonly nbf: number;
  readonly exp: number;
  readonly uri: string;
}

const LOWERCASE_HEX_NONCE = /^[0-9a-f]{32}$/u;

export const coinbaseJwtHeader = (input: {
  readonly keyName: string;
  readonly nonce: string;
}): CoinbaseJwtHeader => {
  if (!LOWERCASE_HEX_NONCE.test(input.nonce)) {
    throw new TypeError('a Coinbase JWT nonce must be 32 lowercase hex characters');
  }
  return { alg: 'ES256', typ: 'JWT', kid: input.keyName, nonce: input.nonce };
};

export const coinbaseJwtClaims = (input: {
  readonly keyName: string;
  readonly method: 'GET' | 'POST';
  readonly host: string;
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly nowMilliseconds: number;
}): CoinbaseJwtClaims => {
  const nbf = Math.floor(input.nowMilliseconds / 1000);
  return {
    iss: 'cdp',
    sub: input.keyName,
    nbf,
    exp: nbf + COINBASE_JWT_LIFETIME_MILLISECONDS / 1000,
    uri: `${input.method} ${input.host}${input.path}`,
  };
};

const base64UrlJson = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

export const coinbaseJwtSigningInput = (
  header: CoinbaseJwtHeader,
  claims: CoinbaseJwtClaims,
): Uint8Array => {
  const headerInFieldOrder: CoinbaseJwtHeader = {
    alg: header.alg,
    typ: header.typ,
    kid: header.kid,
    nonce: header.nonce,
  };
  const claimsInFieldOrder: CoinbaseJwtClaims = {
    iss: claims.iss,
    sub: claims.sub,
    nbf: claims.nbf,
    exp: claims.exp,
    uri: claims.uri,
  };
  return new TextEncoder().encode(
    `${base64UrlJson(headerInFieldOrder)}.${base64UrlJson(claimsInFieldOrder)}`,
  );
};

const P256_IEEE_P1363_SIGNATURE_BYTES = 64;

export const coinbaseJwt = (signingInput: Uint8Array, signature: Uint8Array): string => {
  if (signature.length !== P256_IEEE_P1363_SIGNATURE_BYTES) {
    throw new TypeError(
      'a Coinbase JWT signature must be the 64-byte IEEE P1363 form of a P-256 signature',
    );
  }
  return `${new TextDecoder().decode(signingInput)}.${Buffer.from(signature).toString('base64url')}`;
};

export interface CoinbaseKeyPermissions {
  readonly canView: boolean;
  readonly canTrade: boolean;
  readonly canTransfer: boolean | null;
  readonly portfolioUuid: string;
  readonly portfolioType: string;
}

const CoinbaseUuidSchema = z.string().refine(isCanonicalUuid);

export const CoinbaseKeyPermissionsSchema: z.ZodType<CoinbaseKeyPermissions> = z
  .object({
    can_view: z.boolean(),
    can_trade: z.boolean(),
    can_transfer: z.boolean().nullable().default(null),
    portfolio_uuid: CoinbaseUuidSchema,
    portfolio_type: z.string().default('UNDEFINED'),
  })
  .transform((wire) => ({
    canView: wire.can_view,
    canTrade: wire.can_trade,
    canTransfer: wire.can_transfer,
    portfolioUuid: wire.portfolio_uuid,
    portfolioType: wire.portfolio_type,
  }));

export interface CoinbaseAccount {
  readonly accountUuid: string;
  readonly currency: string;
  readonly available: Decimal;
  readonly hold: Decimal;
  readonly portfolioUuid: string;
}

export interface CoinbaseAccountsPage {
  readonly accounts: ReadonlyArray<CoinbaseAccount>;
  readonly hasNext: boolean;
  readonly cursor: string | null;
}

declare class CoinbaseAccountListingBrand {
  private readonly coinbaseAccountListing: true;
}

export interface CoinbaseAccountListing extends CoinbaseAccountListingBrand {
  readonly rail: CoinbaseRail;
  readonly portfolioUuid: string;
  readonly accounts: ReadonlyArray<CoinbaseAccount>;
}

const COINBASE_DECIMAL_WIRE = /^[0-9]+(?:\.[0-9]*)?$/u;

const CoinbaseCurrencySchema = z.string().regex(/^[A-Z0-9]{1,16}$/u);

const CoinbaseDecimalSchema = z
  .string()
  .regex(COINBASE_DECIMAL_WIRE)
  .transform((value) =>
    value.includes('.') ? value.replace(/0+$/u, '').replace(/\.$/u, '') : value,
  )
  .pipe(DecimalSchema);

const CoinbaseBalanceSchema = z.object({
  value: CoinbaseDecimalSchema,
  currency: z.string(),
});

const CoinbaseAccountSchema = z
  .object({
    uuid: CoinbaseUuidSchema,
    currency: CoinbaseCurrencySchema,
    available_balance: CoinbaseBalanceSchema,
    hold: CoinbaseBalanceSchema,
    retail_portfolio_id: CoinbaseUuidSchema,
  })
  .refine(
    (wire) =>
      wire.available_balance.currency === wire.currency && wire.hold.currency === wire.currency,
  )
  .transform(
    (wire): CoinbaseAccount => ({
      accountUuid: wire.uuid,
      currency: wire.currency,
      available: wire.available_balance.value,
      hold: wire.hold.value,
      portfolioUuid: wire.retail_portfolio_id,
    }),
  );

export const CoinbaseAccountsPageSchema: z.ZodType<CoinbaseAccountsPage> = z
  .object({
    accounts: z.array(CoinbaseAccountSchema),
    has_next: z.boolean(),
    cursor: z.string().optional(),
  })
  .refine(
    (page) =>
      !page.has_next ||
      (page.accounts.length > 0 && page.cursor !== undefined && page.cursor !== ''),
  )
  .transform((page) => ({
    accounts: page.accounts,
    hasNext: page.has_next,
    cursor: page.cursor === undefined || page.cursor === '' ? null : page.cursor,
  }));

export const inferCoinbaseSettlementAsset = (
  accounts: ReadonlyArray<CoinbaseAccount>,
): 'USD' | 'USDC' | null => {
  if (accounts.some((account) => account.currency === 'USD')) return 'USD';
  if (accounts.some((account) => account.currency === 'USDC')) return 'USDC';
  return null;
};

const OffsetTimestampSchema = z.iso.datetime({ offset: true });

export const coinbaseBalanceSnapshotBatch = (input: {
  readonly bindingId: string;
  readonly listing: CoinbaseAccountListing;
  readonly observedAt: string;
}): ObservationBatch => {
  const { bindingId, listing, observedAt } = input;
  if (!OffsetTimestampSchema.safeParse(observedAt).success) {
    throw new TypeError('a Coinbase balance snapshot observedAt must be an offset ISO timestamp');
  }
  if (!isListedByReadClient(listing)) {
    throw new TypeError('a Coinbase balance snapshot listing must come from listAccounts');
  }
  const { rail } = listing;
  const accountId = coinbaseBooksAccountId(rail, listing.portfolioUuid);
  const totals = new Map<string, { readonly available: Decimal; readonly held: Decimal }>();
  for (const account of listing.accounts) {
    const total = totals.get(account.currency);
    totals.set(
      account.currency,
      total === undefined
        ? { available: account.available, held: account.hold }
        : {
            available: addDecimal(total.available, account.available),
            held: addDecimal(total.held, account.hold),
          },
    );
  }
  const provenance = {
    bindingId,
    sourceSequence: null,
    observedAt,
  };
  return {
    accounts: [],
    instruments: [],
    cash: [],
    holdings: [],
    balances: [...totals]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([asset, total]) => ({
        accountId,
        asset,
        available: total.available,
        held: total.held,
        executionPosture: rail,
        provenance,
      })),
    completeBalanceSnapshots: [{ accountId, executionPosture: rail, provenance }],
  };
};

export type CoinbaseFailureReason =
  | 'credential_rejected'
  | 'rate_limited'
  | 'provider_error'
  | 'response_invalid'
  | 'not_sent'
  | 'uncertain';

export const interpretCoinbaseStatus = (status: number): 'ok' | CoinbaseFailureReason => {
  if (status >= 200 && status <= 299) return 'ok';
  if (status === 401 || status === 403) return 'credential_rejected';
  if (status === 429) return 'rate_limited';
  if (status >= 500 && status <= 599) return 'provider_error';
  return 'response_invalid';
};

export type CoinbaseOrderConfiguration =
  | { readonly sor_limit_ioc: { readonly base_size: Decimal; readonly limit_price: Decimal } }
  | {
      readonly limit_limit_gtc: {
        readonly base_size: Decimal;
        readonly limit_price: Decimal;
        readonly post_only: false;
      };
    };

const isPositiveDecimal = (value: Decimal): boolean =>
  DecimalSchema.safeParse(value).success && value !== '0';

export const coinbaseOrderConfiguration = (
  input:
    | { readonly orderType: 'market'; readonly baseSize: Decimal; readonly worstPrice: Decimal }
    | { readonly orderType: 'limit'; readonly baseSize: Decimal; readonly limitPrice: Decimal },
): CoinbaseOrderConfiguration => {
  if (!isPositiveDecimal(input.baseSize)) {
    throw new TypeError('a Coinbase order base size must be greater than zero');
  }
  switch (input.orderType) {
    case 'market':
      if (!isPositiveDecimal(input.worstPrice)) {
        throw new TypeError('a Coinbase worst price must be greater than zero');
      }
      return { sor_limit_ioc: { base_size: input.baseSize, limit_price: input.worstPrice } };
    case 'limit':
      if (!isPositiveDecimal(input.limitPrice)) {
        throw new TypeError('a Coinbase limit price must be greater than zero');
      }
      return {
        limit_limit_gtc: {
          base_size: input.baseSize,
          limit_price: input.limitPrice,
          post_only: false,
        },
      };
  }
};

export interface CoinbasePreviewOrderBody {
  readonly product_id: string;
  readonly side: 'BUY' | 'SELL';
  readonly order_configuration: CoinbaseOrderConfiguration;
  readonly retail_portfolio_id: string;
}

export interface CoinbaseCreateOrderBody extends CoinbasePreviewOrderBody {
  readonly client_order_id: string;
}

interface CoinbaseOrderBodyInput {
  readonly productId: string;
  readonly side: 'buy' | 'sell';
  readonly configuration: CoinbaseOrderConfiguration;
  readonly portfolioUuid: string;
}

const COINBASE_ORDER_SIDES = { buy: 'BUY', sell: 'SELL' } as const;

const COINBASE_PRODUCT_ID = /^[A-Z0-9]{1,16}-[A-Z0-9]{1,16}$/u;
const CORRELATION_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;

export const isCoinbaseProductId = (value: string): boolean => COINBASE_PRODUCT_ID.test(value);

export const coinbasePreviewOrderBody = (
  input: CoinbaseOrderBodyInput,
): CoinbasePreviewOrderBody => {
  if (!isCoinbaseProductId(input.productId)) {
    throw new TypeError('a Coinbase product ID must be two uppercase symbols joined by a hyphen');
  }
  if (!isCanonicalUuid(input.portfolioUuid)) {
    throw new TypeError('a Coinbase portfolio UUID must be a canonical UUID');
  }
  return {
    product_id: input.productId,
    side: COINBASE_ORDER_SIDES[input.side],
    order_configuration: input.configuration,
    retail_portfolio_id: input.portfolioUuid,
  };
};

export const coinbaseCreateOrderBody = (
  input: CoinbaseOrderBodyInput & { readonly clientOrderId: string },
): CoinbaseCreateOrderBody => {
  if (!CORRELATION_TOKEN.test(input.clientOrderId)) {
    throw new TypeError('a Coinbase client order ID must be an action correlation token');
  }
  return { client_order_id: input.clientOrderId, ...coinbasePreviewOrderBody(input) };
};

export type CoinbaseCreateOrderResponse =
  | { readonly kind: 'success'; readonly orderId: string; readonly clientOrderId: string | null }
  | { readonly kind: 'failure'; readonly failureReason: string };

const CoinbaseCreateOrderSuccessSchema = z
  .object({
    success: z.literal(true),
    success_response: z.object({
      order_id: z.string().min(1),
      client_order_id: z.string().optional(),
    }),
  })
  .transform(
    (wire): CoinbaseCreateOrderResponse => ({
      kind: 'success',
      orderId: wire.success_response.order_id,
      clientOrderId: wire.success_response.client_order_id ?? null,
    }),
  );

const CoinbaseCreateOrderFailureSchema = z
  .object({
    success: z.literal(false),
    error_response: z.object({ new_order_failure_reason: z.string().min(1) }),
  })
  .transform(
    (wire): CoinbaseCreateOrderResponse => ({
      kind: 'failure',
      failureReason: wire.error_response.new_order_failure_reason,
    }),
  );

export const CoinbaseCreateOrderResponseSchema: z.ZodType<CoinbaseCreateOrderResponse> = z.union([
  CoinbaseCreateOrderSuccessSchema,
  CoinbaseCreateOrderFailureSchema,
]);

export interface CoinbasePreviewOrderResponse {
  readonly estimatedAveragePrice: Decimal | null;
  readonly estimatedFee: Decimal;
  readonly errors: ReadonlyArray<string>;
}

export const CoinbasePreviewOrderResponseSchema: z.ZodType<CoinbasePreviewOrderResponse> = z
  .object({
    est_average_filled_price: CoinbaseDecimalSchema.optional(),
    commission_total: CoinbaseDecimalSchema,
    errs: z.array(z.string()),
  })
  .transform((wire) => ({
    estimatedAveragePrice: wire.est_average_filled_price ?? null,
    estimatedFee: wire.commission_total,
    errors: wire.errs,
  }));

export interface CoinbaseTransactionSummary {
  readonly makerFeeRate: Decimal;
  readonly takerFeeRate: Decimal;
}

export const CoinbaseTransactionSummarySchema: z.ZodType<CoinbaseTransactionSummary> = z
  .object({
    fee_tier: z.object({
      maker_fee_rate: CoinbaseDecimalSchema,
      taker_fee_rate: CoinbaseDecimalSchema,
    }),
  })
  .transform((wire) => ({
    makerFeeRate: wire.fee_tier.maker_fee_rate,
    takerFeeRate: wire.fee_tier.taker_fee_rate,
  }));

export interface CoinbaseProduct {
  readonly baseIncrement: Decimal;
  readonly baseMinSize: Decimal;
  readonly quoteIncrement: Decimal;
  readonly status: string;
}

const CoinbaseIncrementSchema = CoinbaseDecimalSchema.refine((value) => value !== '0');

export const CoinbaseProductSchema: z.ZodType<CoinbaseProduct> = z
  .object({
    base_increment: CoinbaseIncrementSchema,
    base_min_size: CoinbaseDecimalSchema,
    quote_increment: CoinbaseIncrementSchema,
    status: z.string(),
  })
  .transform((wire) => ({
    baseIncrement: wire.base_increment,
    baseMinSize: wire.base_min_size,
    quoteIncrement: wire.quote_increment,
    status: wire.status,
  }));

export interface CoinbaseTicker {
  readonly bid: Decimal;
  readonly ask: Decimal;
  readonly time: string;
  readonly tradeId: number;
}

export const CoinbaseTickerSchema: z.ZodType<CoinbaseTicker> = z
  .object({
    bid: CoinbaseDecimalSchema,
    ask: CoinbaseDecimalSchema,
    time: z.iso.datetime({ offset: true }),
    trade_id: z.number().int(),
  })
  .transform((wire) => ({
    bid: wire.bid,
    ask: wire.ask,
    time: wire.time,
    tradeId: wire.trade_id,
  }));

export type CoinbaseOrderStatus =
  | 'PENDING'
  | 'OPEN'
  | 'FILLED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'FAILED'
  | 'UNKNOWN_ORDER_STATUS'
  | 'QUEUED'
  | 'CANCEL_QUEUED'
  | 'EDIT_QUEUED';

export interface CoinbaseHistoricalOrder {
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly productId: string;
  readonly side: 'buy' | 'sell';
  readonly status: CoinbaseOrderStatus;
  readonly filledSize: Decimal | null;
  readonly averageFilledPrice: Decimal;
  readonly totalFees: Decimal;
  readonly baseSize: Decimal;
}

export interface CoinbaseOrderSearchInput {
  readonly productId: string;
  readonly startMilliseconds: number;
  readonly endMilliseconds: number;
  readonly clientOrderId: string;
}

export type CoinbaseOrderSearchResult =
  | { readonly kind: 'found'; readonly order: CoinbaseHistoricalOrder }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'incomplete' };

const COINBASE_ADJUSTED_FILL_TRADE_TYPES = ['REVERSAL', 'CORRECTION', 'SYNTHETIC'] as const;

export type CoinbaseAdjustedFillTradeType = (typeof COINBASE_ADJUSTED_FILL_TRADE_TYPES)[number];

export type CoinbaseFillTradeType = 'FILL' | CoinbaseAdjustedFillTradeType;

interface CoinbaseFillIdentity {
  readonly entryId: string;
  readonly tradeId: string;
  readonly orderId: string;
}

export interface CoinbaseRegularFill extends CoinbaseFillIdentity {
  readonly tradeType: 'FILL';
  readonly size: Decimal;
  readonly price: Decimal;
  readonly commission: Decimal;
}

export interface CoinbaseAdjustedFill extends CoinbaseFillIdentity {
  readonly tradeType: CoinbaseAdjustedFillTradeType;
}

export type CoinbaseFill = CoinbaseRegularFill | CoinbaseAdjustedFill;

export type CoinbaseCancelResult =
  | { readonly kind: 'success'; readonly orderId: string }
  | { readonly kind: 'failure'; readonly orderId: string; readonly failureReason: string };

export interface CoinbaseBatchCancelResponse {
  readonly results: ReadonlyArray<CoinbaseCancelResult>;
}

const COINBASE_ORDER_ID = /^[A-Za-z0-9-]{1,128}$/u;

const requireCoinbaseOrderId = (orderId: string): void => {
  if (!COINBASE_ORDER_ID.test(orderId)) {
    throw new TypeError('a Coinbase order ID must be letters, digits, and hyphens');
  }
};

export interface CoinbaseBrokerageGetRequest {
  readonly path: string;
  readonly pathTemplate: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
}

export const coinbaseHistoricalOrderRequest = (orderId: string): CoinbaseBrokerageGetRequest => {
  requireCoinbaseOrderId(orderId);
  return {
    path: `/orders/historical/${orderId}`,
    pathTemplate: '/orders/historical/{order_id}',
    query: [],
  };
};

const CoinbaseOrderStatusSchema = z.enum([
  'PENDING',
  'OPEN',
  'FILLED',
  'CANCELLED',
  'EXPIRED',
  'FAILED',
  'UNKNOWN_ORDER_STATUS',
  'QUEUED',
  'CANCEL_QUEUED',
  'EDIT_QUEUED',
]) satisfies z.ZodType<CoinbaseOrderStatus>;

const CoinbaseOrderSideSchema = z
  .enum(['BUY', 'SELL'])
  .transform((side) => (side === 'BUY' ? 'buy' : 'sell'));

const CoinbaseOrderConfigurationBaseSizeSchema = z.union([
  z
    .object({ sor_limit_ioc: z.object({ base_size: CoinbaseDecimalSchema }) })
    .transform((configuration) => configuration.sor_limit_ioc.base_size),
  z
    .object({ market_market_ioc: z.object({ base_size: CoinbaseDecimalSchema }) })
    .transform((configuration) => configuration.market_market_ioc.base_size),
  z
    .object({ limit_limit_gtc: z.object({ base_size: CoinbaseDecimalSchema }) })
    .transform((configuration) => configuration.limit_limit_gtc.base_size),
]);

const CoinbaseHistoricalOrderWireSchema = z
  .object({
    order_id: z.string().min(1),
    client_order_id: z.string(),
    product_id: z.string(),
    side: CoinbaseOrderSideSchema,
    status: CoinbaseOrderStatusSchema,
    filled_size: CoinbaseDecimalSchema.optional(),
    average_filled_price: CoinbaseDecimalSchema,
    total_fees: CoinbaseDecimalSchema,
    order_configuration: CoinbaseOrderConfigurationBaseSizeSchema,
  })
  .transform(
    (wire): CoinbaseHistoricalOrder => ({
      orderId: wire.order_id,
      clientOrderId: wire.client_order_id,
      productId: wire.product_id,
      side: wire.side,
      status: wire.status,
      filledSize: wire.filled_size ?? null,
      averageFilledPrice: wire.average_filled_price,
      totalFees: wire.total_fees,
      baseSize: wire.order_configuration,
    }),
  );

export const CoinbaseHistoricalOrderSchema: z.ZodType<CoinbaseHistoricalOrder> = z
  .object({ order: CoinbaseHistoricalOrderWireSchema })
  .transform((wire) => wire.order);

export const isCoinbaseClientOrderId = (value: string): boolean => CORRELATION_TOKEN.test(value);

const RFC_3339_MAXIMUM_MILLISECONDS = 253_402_300_799_999;

const isRfc3339Milliseconds = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value <= RFC_3339_MAXIMUM_MILLISECONDS;

const rfc3339 = (milliseconds: number): string =>
  new Date(milliseconds).toISOString().replace(/\.000Z$/u, 'Z');

export const coinbaseOrderSearchRequest = (input: {
  readonly productId: string;
  readonly startMilliseconds: number;
  readonly endMilliseconds: number;
  readonly cursor: string | null;
}): CoinbaseBrokerageGetRequest => {
  if (!isCoinbaseProductId(input.productId)) {
    throw new TypeError('a Coinbase product ID must be two uppercase symbols joined by a hyphen');
  }
  if (
    !isRfc3339Milliseconds(input.startMilliseconds) ||
    !isRfc3339Milliseconds(input.endMilliseconds) ||
    input.startMilliseconds >= input.endMilliseconds
  ) {
    throw new TypeError(
      'a Coinbase order search window must be whole milliseconds with start before end',
    );
  }
  return {
    path: '/orders/historical/batch',
    pathTemplate: '/orders/historical/batch',
    query: [
      ['product_ids', input.productId],
      ['start_date', rfc3339(input.startMilliseconds)],
      ['end_date', rfc3339(input.endMilliseconds)],
      ['limit', String(COINBASE_PAGERS.orderSearch.pageSize)],
      ...(input.cursor === null ? [] : [['cursor', input.cursor] as const]),
    ],
  };
};

export type CoinbaseSearchedOrder =
  | { readonly kind: 'readable'; readonly order: CoinbaseHistoricalOrder }
  | { readonly kind: 'unreadable'; readonly clientOrderId: string };

export interface CoinbaseOrderSearchPage {
  readonly orders: ReadonlyArray<CoinbaseSearchedOrder>;
  readonly hasNext: boolean;
  readonly cursor: string | null;
}

const CoinbaseSearchedOrderSchema = z.union([
  CoinbaseHistoricalOrderWireSchema.transform(
    (order): CoinbaseSearchedOrder => ({ kind: 'readable', order }),
  ),
  z.object({ client_order_id: z.string() }).transform(
    (wire): CoinbaseSearchedOrder => ({
      kind: 'unreadable',
      clientOrderId: wire.client_order_id,
    }),
  ),
]);

export const CoinbaseOrderSearchPageSchema: z.ZodType<CoinbaseOrderSearchPage> = z
  .object({
    orders: z.array(CoinbaseSearchedOrderSchema),
    has_next: z.boolean(),
    cursor: z.string().optional(),
  })
  .refine((page) => !page.has_next || (page.cursor !== undefined && page.cursor !== ''))
  .transform((page) => ({
    orders: page.orders,
    hasNext: page.has_next,
    cursor: page.cursor === undefined || page.cursor === '' ? null : page.cursor,
  }));

export const coinbaseFillsRequest = (input: {
  readonly orderId: string;
  readonly cursor: string | null;
}): CoinbaseBrokerageGetRequest => {
  requireCoinbaseOrderId(input.orderId);
  return {
    path: '/orders/historical/fills',
    pathTemplate: '/orders/historical/fills',
    query: [
      ['order_ids', input.orderId],
      ['limit', String(COINBASE_PAGERS.fills.pageSize)],
      ...(input.cursor === null ? [] : [['cursor', input.cursor] as const]),
    ],
  };
};

export const coinbaseAccountsRequest = (input: {
  readonly portfolioUuid: string;
  readonly cursor: string | null;
}): CoinbaseBrokerageGetRequest => {
  if (!isCanonicalUuid(input.portfolioUuid)) {
    throw new TypeError('a Coinbase portfolio UUID must be a canonical UUID');
  }
  return {
    path: '/accounts',
    pathTemplate: '/accounts',
    query: [
      ['limit', String(COINBASE_PAGERS.accounts.pageSize)],
      ['retail_portfolio_id', input.portfolioUuid],
      ...(input.cursor === null ? [] : [['cursor', input.cursor] as const]),
    ],
  };
};

export interface CoinbaseFillsPage {
  readonly fills: ReadonlyArray<CoinbaseFill>;
  readonly cursor: string | null;
}

const CoinbaseFillIdentityWireSchema = z.object({
  entry_id: z.string().min(1),
  trade_id: z.string().min(1),
  order_id: z.string().min(1),
});

const CoinbaseFillSchema = z
  .discriminatedUnion('trade_type', [
    CoinbaseFillIdentityWireSchema.extend({
      trade_type: z.literal('FILL'),
      size: CoinbaseDecimalSchema,
      price: CoinbaseDecimalSchema,
      commission: CoinbaseDecimalSchema,
    }),
    CoinbaseFillIdentityWireSchema.extend({
      trade_type: z.enum(COINBASE_ADJUSTED_FILL_TRADE_TYPES),
    }),
  ])
  .transform((wire): CoinbaseFill => {
    const identity: CoinbaseFillIdentity = {
      entryId: wire.entry_id,
      tradeId: wire.trade_id,
      orderId: wire.order_id,
    };
    return wire.trade_type === 'FILL'
      ? {
          ...identity,
          tradeType: wire.trade_type,
          size: wire.size,
          price: wire.price,
          commission: wire.commission,
        }
      : { ...identity, tradeType: wire.trade_type };
  });

export const CoinbaseFillsPageSchema: z.ZodType<CoinbaseFillsPage> = z
  .object({
    fills: z.array(CoinbaseFillSchema),
    cursor: z.string().optional(),
  })
  .transform((page) => ({
    fills: page.fills,
    cursor: page.cursor === undefined || page.cursor === '' ? null : page.cursor,
  }))
  .refine((page) => page.cursor === null || page.fills.length > 0);

export interface CoinbaseBatchCancelBody {
  readonly order_ids: readonly [string, ...string[]];
}

export const coinbaseBatchCancelRequest = (
  orderIds: readonly [string, ...string[]],
): { readonly path: string; readonly body: CoinbaseBatchCancelBody } => {
  if (orderIds.length === 0 || new Set(orderIds).size !== orderIds.length) {
    throw new TypeError('a Coinbase batch cancel needs one or more distinct order IDs');
  }
  for (const orderId of orderIds) {
    requireCoinbaseOrderId(orderId);
  }
  return { path: '/orders/batch_cancel', body: { order_ids: orderIds } };
};

const CoinbaseCancelResultSchema = z.union([
  z
    .object({ success: z.literal(true), order_id: z.string().min(1) })
    .transform((wire): CoinbaseCancelResult => ({ kind: 'success', orderId: wire.order_id })),
  z
    .object({
      success: z.literal(false),
      failure_reason: z.string().min(1),
      order_id: z.string().min(1),
    })
    .transform(
      (wire): CoinbaseCancelResult => ({
        kind: 'failure',
        orderId: wire.order_id,
        failureReason: wire.failure_reason,
      }),
    ),
]);

export const CoinbaseBatchCancelResponseSchema: z.ZodType<CoinbaseBatchCancelResponse> = z.object({
  results: z.array(CoinbaseCancelResultSchema),
});
