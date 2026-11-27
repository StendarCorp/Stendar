import { createPublicKey } from 'node:crypto';
import { z } from 'zod';

export const COINBASE_FIXTURE_CONFIGURATION_VARIABLE = 'STENDAR_VERIFICATION_COINBASE_CONFIG';
export const COINBASE_FIXTURE_STATE_FILE = 'verification-coinbase.sqlite';
export const COINBASE_FIXTURE_HOST = 'coinbase.verification.invalid';
export const COINBASE_FIXTURE_ACCOUNT_ENDPOINTS = ['key_permissions', 'accounts'] as const;
export const COINBASE_FIXTURE_ORDER_ENDPOINTS = [
  'preview_order',
  'create_order',
  'historical_order',
  'search_orders',
  'list_fills',
  'cancel_orders',
  'transaction_summary',
  'product',
  'ticker',
] as const;
export const COINBASE_FIXTURE_ENDPOINTS = [
  ...COINBASE_FIXTURE_ACCOUNT_ENDPOINTS,
  ...COINBASE_FIXTURE_ORDER_ENDPOINTS,
] as const;
export const COINBASE_FIXTURE_RESPONSE_FAULT_KINDS = [
  'hold',
  'reset_after_write',
  'status_401',
  'status_500',
] as const;
export const COINBASE_FIXTURE_FAULT_KINDS = [
  ...COINBASE_FIXTURE_RESPONSE_FAULT_KINDS,
  'portfolio_change',
] as const;
export const COINBASE_PORTFOLIO_TYPES = ['UNDEFINED', 'DEFAULT', 'CONSUMER', 'INTX'] as const;
export const COINBASE_FIXTURE_CREATE_FAULT_KINDS = [
  'drop_response',
  'drop_request',
  'reject',
  'hold',
] as const;
export const COINBASE_FIXTURE_SEARCH_FAULT_KINDS = ['hide_from_search'] as const;
export const COINBASE_FIXTURE_ORDER_STATUSES = ['FILLED', 'OPEN', 'CANCELLED'] as const;
export const COINBASE_FIXTURE_CANCELLATION_MODES = [
  'confirm',
  'hold',
  'already_done',
  'reject',
] as const;
export const COINBASE_FIXTURE_TRADE_TYPES = [
  'FILL',
  'REVERSAL',
  'CORRECTION',
  'SYNTHETIC',
] as const;

export const COINBASE_FIXTURE_LOGGED_FAULT_KINDS = [
  ...COINBASE_FIXTURE_FAULT_KINDS,
  'drop_response',
  'drop_request',
  'reject',
  'hide_from_search',
] as const;

export type CoinbaseFixtureEndpoint = (typeof COINBASE_FIXTURE_ENDPOINTS)[number];
export type CoinbaseFixtureAccountEndpoint = (typeof COINBASE_FIXTURE_ACCOUNT_ENDPOINTS)[number];
export type CoinbaseFixtureFaultKind = (typeof COINBASE_FIXTURE_FAULT_KINDS)[number];
export type CoinbaseFixtureLoggedFaultKind = (typeof COINBASE_FIXTURE_LOGGED_FAULT_KINDS)[number];
export type CoinbaseFixtureCreateFaultKind = (typeof COINBASE_FIXTURE_CREATE_FAULT_KINDS)[number];
export type CoinbaseFixtureOrderStatus = (typeof COINBASE_FIXTURE_ORDER_STATUSES)[number];
export type CoinbaseFixtureTradeType = (typeof COINBASE_FIXTURE_TRADE_TYPES)[number];
export type CoinbaseFixtureResponseFaultKind =
  (typeof COINBASE_FIXTURE_RESPONSE_FAULT_KINDS)[number];

const maximumKeys = 4;
const maximumPageSize = 250;

const canonicalUuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const amount = z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/);
const currency = z.string().regex(/^[A-Z0-9]{1,16}$/);
const productId = z.string().regex(/^[A-Z0-9]{1,16}-[A-Z0-9]{1,16}$/);

const isP256PublicKey = (pem: string): boolean => {
  try {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
  } catch {
    return false;
  }
};

const hasUniqueValues = (values: readonly string[]): boolean =>
  new Set(values).size === values.length;

const keyEntry = z
  .object({
    keyName: z.string().min(1),
    publicKeyPem: z.string().refine(isP256PublicKey, { message: 'must be a P-256 public key' }),
  })
  .strict();

const accountEntry = z.object({ currency, available: amount, hold: amount }).strict();

const snapshot = z
  .array(accountEntry)
  .refine((accounts) => hasUniqueValues(accounts.map((account) => account.currency)), {
    message: 'currencies must be unique within a snapshot',
  });

const occurrence = z.number().int().positive();

const productEntry = z
  .object({ productId, baseIncrement: amount, baseMinimumSize: amount, quoteIncrement: amount })
  .strict();

const fillEntry = z
  .object({
    size: amount,
    price: amount,
    commission: amount,
    tradeType: z.enum(COINBASE_FIXTURE_TRADE_TYPES).default('FILL'),
  })
  .strict();

const orderOutcome = z
  .object({
    fills: z.array(fillEntry),
    finalStatus: z.enum(COINBASE_FIXTURE_ORDER_STATUSES),
    lateFillAfterCancel: fillEntry.optional(),
  })
  .strict()
  .refine(
    ({ finalStatus, lateFillAfterCancel }) =>
      lateFillAfterCancel === undefined || finalStatus === 'OPEN',
    { message: 'lateFillAfterCancel requires finalStatus OPEN', path: ['lateFillAfterCancel'] },
  );

const faultEntry = z.discriminatedUnion('endpoint', [
  z
    .object({
      endpoint: z.literal('key_permissions'),
      occurrence,
      kind: z.enum(COINBASE_FIXTURE_FAULT_KINDS),
    })
    .strict(),
  z
    .object({
      endpoint: z.literal('accounts'),
      occurrence,
      page: z.number().int().positive().optional(),
      kind: z.enum(COINBASE_FIXTURE_RESPONSE_FAULT_KINDS),
    })
    .strict(),
  z
    .object({
      endpoint: z.literal('create_order'),
      occurrence,
      kind: z.enum(COINBASE_FIXTURE_CREATE_FAULT_KINDS),
    })
    .strict(),
  z
    .object({
      endpoint: z.literal('search_orders'),
      kind: z.enum(COINBASE_FIXTURE_SEARCH_FAULT_KINDS),
      createOccurrence: occurrence,
      searches: occurrence,
    })
    .strict(),
]);

const configurationSchema = z
  .object({
    keys: z
      .array(keyEntry)
      .min(1)
      .max(maximumKeys)
      .refine((keys) => hasUniqueValues(keys.map((key) => key.keyName)), {
        message: 'key names must be unique',
      }),
    portfolio: z
      .object({
        uuid: canonicalUuid,
        type: z.enum(COINBASE_PORTFOLIO_TYPES),
        changedPortfolioUuid: canonicalUuid.optional(),
      })
      .strict(),
    permissions: z
      .object({ canView: z.boolean(), canTrade: z.boolean(), canTransfer: z.boolean() })
      .strict(),
    balances: z.array(snapshot).min(1),
    pageSize: z.number().int().positive().max(maximumPageSize).default(maximumPageSize),
    faults: z.array(faultEntry).default([]),
    products: z
      .array(productEntry)
      .default([])
      .refine((products) => hasUniqueValues(products.map((product) => product.productId)), {
        message: 'product IDs must be unique',
      }),
    feeRates: z.object({ maker: amount, taker: amount }).strict().optional(),
    tickers: z.record(productId, z.object({ bid: amount, ask: amount }).strict()).default({}),
    orders: z.array(orderOutcome).default([]),
    cancellation: z.enum(COINBASE_FIXTURE_CANCELLATION_MODES).default('confirm'),
  })
  .strict()
  .refine(
    ({ portfolio, faults }) =>
      portfolio.changedPortfolioUuid !== undefined ||
      faults.every((fault) => fault.kind !== 'portfolio_change'),
    { message: 'portfolio_change requires portfolio.changedPortfolioUuid', path: ['faults'] },
  );

export type CoinbaseFixtureConfiguration = z.output<typeof configurationSchema>;
export type CoinbaseFixtureConfigurationInput = z.input<typeof configurationSchema>;

export const CoinbaseFixtureConfigurationSchema: z.ZodType<
  CoinbaseFixtureConfiguration,
  CoinbaseFixtureConfigurationInput
> = configurationSchema;
