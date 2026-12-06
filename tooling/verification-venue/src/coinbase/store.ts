import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Data, Effect } from 'effect';
import { z } from 'zod';
import {
  COINBASE_FIXTURE_ENDPOINTS,
  COINBASE_FIXTURE_LOGGED_FAULT_KINDS,
  COINBASE_FIXTURE_ORDER_STATUSES,
  COINBASE_FIXTURE_STATE_FILE,
  COINBASE_FIXTURE_TRADE_TYPES,
  type CoinbaseFixtureEndpoint,
  type CoinbaseFixtureLoggedFaultKind,
} from './configuration.js';

export class CoinbaseFixtureUnavailable extends Data.TaggedError('CoinbaseFixtureUnavailable')<{
  readonly operation: 'open' | 'read';
  readonly databasePath: string;
  readonly cause: unknown;
}> {}

const endpointCounterNames = {
  key_permissions: 'key_permissions',
  accounts: 'accounts',
  preview_order: 'preview_order',
  create_order: 'create_order',
  historical_order: 'historical_order',
  search_orders: 'search_orders',
  list_fills: 'list_fills',
  cancel_orders: 'cancel_orders',
  transaction_summary: 'transaction_summary',
  product: 'product',
  ticker: 'ticker',
} as const satisfies Record<CoinbaseFixtureEndpoint, string>;
const snapshotsStartedCounterName = 'snapshots_started';
const counterNames = [...Object.values(endpointCounterNames), snapshotsStartedCounterName];
const recordCounterNames = [
  endpointCounterNames.key_permissions,
  endpointCounterNames.accounts,
  snapshotsStartedCounterName,
];
const orderSides = ['BUY', 'SELL'] as const;
const orderTypes = ['MARKET', 'LIMIT', 'SOR_LIMIT_IOC'] as const;
const cancelStates = ['none', 'held', 'held_observed'] as const;
const lateFillStates = ['none', 'armed', 'posted'] as const;

const busyTimeoutMilliseconds = 5_000;

const sqlTextList = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

const schemaStatements = [
  `CREATE TABLE IF NOT EXISTS coinbase_requests (
    sequence INTEGER PRIMARY KEY,
    endpoint TEXT CHECK (endpoint IN (${sqlTextList(COINBASE_FIXTURE_ENDPOINTS)})),
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    query_json TEXT NOT NULL,
    kid TEXT,
    jwt_verified INTEGER NOT NULL CHECK (jwt_verified IN (0, 1)),
    status INTEGER,
    fault TEXT CHECK (fault IN (${sqlTextList(COINBASE_FIXTURE_LOGGED_FAULT_KINDS)})),
    received_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS coinbase_counters (
    name TEXT PRIMARY KEY CHECK (name IN (${sqlTextList(counterNames)})),
    value INTEGER NOT NULL CHECK (value >= 0)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS coinbase_orders (
    sequence INTEGER PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE,
    client_order_id TEXT NOT NULL UNIQUE,
    product_id TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN (${sqlTextList(orderSides)})),
    order_type TEXT NOT NULL CHECK (order_type IN (${sqlTextList(orderTypes)})),
    base_size TEXT NOT NULL,
    limit_price TEXT,
    status TEXT NOT NULL CHECK (status IN (${sqlTextList(COINBASE_FIXTURE_ORDER_STATUSES)})),
    pending_cancel INTEGER NOT NULL CHECK (pending_cancel IN (0, 1)),
    cancel_state TEXT NOT NULL CHECK (cancel_state IN (${sqlTextList(cancelStates)})),
    late_fill_json TEXT,
    late_fill_state TEXT NOT NULL CHECK (late_fill_state IN (${sqlTextList(lateFillStates)})),
    search_hides_remaining INTEGER NOT NULL CHECK (search_hides_remaining >= 0),
    created_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS coinbase_fills (
    sequence INTEGER PRIMARY KEY,
    entry_id TEXT NOT NULL UNIQUE,
    trade_id TEXT NOT NULL,
    order_id TEXT NOT NULL REFERENCES coinbase_orders (order_id),
    size TEXT NOT NULL,
    price TEXT NOT NULL,
    commission TEXT NOT NULL,
    trade_type TEXT NOT NULL CHECK (trade_type IN (${sqlTextList(COINBASE_FIXTURE_TRADE_TYPES)})),
    trade_time TEXT NOT NULL
  ) STRICT`,
];

const count = z.number().int().nonnegative();
const queryPairs = z.array(z.tuple([z.string(), z.string()]).readonly()).readonly();

const requestRow = z
  .object({
    sequence: count,
    endpoint: z.enum(COINBASE_FIXTURE_ENDPOINTS).nullable(),
    method: z.string(),
    path: z.string(),
    query: z
      .string()
      .transform((text): unknown => JSON.parse(text))
      .pipe(queryPairs),
    kid: z.string().nullable(),
    jwtVerified: z
      .union([z.literal(0), z.literal(1)])
      .transform((flag) => flag === 1)
      .pipe(z.boolean()),
    status: z.number().int().nullable(),
    fault: z.enum(COINBASE_FIXTURE_LOGGED_FAULT_KINDS).nullable(),
    receivedAt: z.string(),
  })
  .strict();

const flag = z
  .union([z.literal(0), z.literal(1)])
  .transform((value) => value === 1)
  .pipe(z.boolean());

const fillFields = {
  size: z.string(),
  price: z.string(),
  commission: z.string(),
  tradeType: z.enum(COINBASE_FIXTURE_TRADE_TYPES),
};

const lateFill = z
  .string()
  .nullable()
  .transform((text): unknown => (text === null ? null : JSON.parse(text)))
  .pipe(z.object(fillFields).strict().nullable());

const orderRow = z
  .object({
    orderId: z.string(),
    clientOrderId: z.string(),
    productId: z.string(),
    side: z.enum(orderSides),
    orderType: z.enum(orderTypes),
    baseSize: z.string(),
    limitPrice: z.string().nullable(),
    status: z.enum(COINBASE_FIXTURE_ORDER_STATUSES),
    pendingCancel: flag,
    cancelState: z.enum(cancelStates),
    lateFill,
    lateFillState: z.enum(lateFillStates),
    searchHidesRemaining: count,
    createdAt: z.string(),
  })
  .strict();

const fillRow = z
  .object({
    entryId: z.string(),
    tradeId: z.string(),
    orderId: z.string(),
    ...fillFields,
    tradeTime: z.string(),
  })
  .strict();

const ordersRecordSchema = z
  .object({
    orders: z
      .array(
        z
          .object({
            orderId: z.string(),
            clientOrderId: z.string(),
            productId: z.string(),
            side: z.enum(orderSides),
            orderType: z.enum(orderTypes),
            size: z.string(),
            limitPrice: z.string().nullable(),
            createdAt: z.string(),
          })
          .strict(),
      )
      .readonly(),
    createRequests: count,
  })
  .strict();

export type CoinbaseFixtureOrderRow = z.output<typeof orderRow>;
export type CoinbaseFixtureFillRow = z.output<typeof fillRow>;
export type CoinbaseFixtureOrdersRecord = z.output<typeof ordersRecordSchema>;

const counterRows = z
  .array(z.object({ name: z.string(), value: count }).strict())
  .transform((rows) => Object.fromEntries(rows.map(({ name, value }) => [name, value])))
  .pipe(
    z
      .object({ key_permissions: count, accounts: count, snapshots_started: count })
      .strict()
      .transform((counters) => ({
        keyPermissions: counters.key_permissions,
        accounts: counters.accounts,
        snapshotsStarted: counters.snapshots_started,
      })),
  );

const recordSchema = z
  .object({ requests: z.array(requestRow).readonly(), counters: counterRows })
  .strict();

export type CoinbaseFixtureRecord = z.output<typeof recordSchema>;

interface CoinbaseFixtureLogEntry {
  readonly endpoint: CoinbaseFixtureEndpoint | null;
  readonly method: string;
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly kid: string | null;
  readonly jwtVerified: boolean;
  readonly status: number | null;
  readonly fault: CoinbaseFixtureLoggedFaultKind | null;
  readonly receivedAt: string;
}

export interface CoinbaseFixtureTransaction {
  readonly nextOccurrence: (endpoint: CoinbaseFixtureEndpoint) => number;
  readonly snapshotsStarted: () => number;
  readonly startSnapshot: () => void;
  readonly logRequest: (entry: CoinbaseFixtureLogEntry) => void;
  readonly orderCount: () => number;
  readonly orders: () => ReadonlyArray<CoinbaseFixtureOrderRow>;
  readonly order: (orderId: string) => CoinbaseFixtureOrderRow | null;
  readonly orderByClientOrderId: (clientOrderId: string) => CoinbaseFixtureOrderRow | null;
  readonly insertOrder: (order: CoinbaseFixtureOrderRow) => void;
  readonly updateOrder: (order: CoinbaseFixtureOrderRow) => void;
  readonly fills: () => ReadonlyArray<CoinbaseFixtureFillRow>;
  readonly insertFill: (fill: CoinbaseFixtureFillRow) => void;
}

export interface CoinbaseFixtureStore {
  readonly transaction: <A>(write: (transaction: CoinbaseFixtureTransaction) => A) => A;
  readonly close: () => void;
}

const fixtureDatabasePath = (stateDirectory: string): string =>
  path.join(stateDirectory, COINBASE_FIXTURE_STATE_FILE);

const openInitializedDatabase = (databasePath: string): Database.Database => {
  const database = new Database(databasePath);
  let initialized = false;
  try {
    const journalMode: unknown = database.pragma('journal_mode = DELETE', { simple: true });
    if (journalMode !== 'delete') {
      throw new Error(`fixture store requires the rollback journal, found ${String(journalMode)}`);
    }
    database.pragma('synchronous = FULL');
    database.pragma(`busy_timeout = ${busyTimeoutMilliseconds}`);
    database
      .transaction(() => {
        for (const statement of schemaStatements) {
          database.exec(statement);
        }
        const insertCounter = database.prepare(
          'INSERT INTO coinbase_counters (name, value) VALUES (?, 0) ON CONFLICT (name) DO NOTHING',
        );
        for (const name of counterNames) {
          insertCounter.run(name);
        }
      })
      .immediate();
    initialized = true;
    return database;
  } finally {
    if (!initialized) {
      database.close();
    }
  }
};

const makeStore = (database: Database.Database): CoinbaseFixtureStore => {
  const increment = database.prepare(
    'UPDATE coinbase_counters SET value = value + 1 WHERE name = ? RETURNING value',
  );
  const readCounter = database.prepare('SELECT value FROM coinbase_counters WHERE name = ?');
  const insertRequest = database.prepare(
    `INSERT INTO coinbase_requests
      (endpoint, method, path, query_json, kid, jwt_verified, status, fault, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const orderColumns = `order_id AS orderId, client_order_id AS clientOrderId, product_id AS productId,
    side, order_type AS orderType, base_size AS baseSize, limit_price AS limitPrice, status,
    pending_cancel AS pendingCancel, cancel_state AS cancelState, late_fill_json AS lateFill,
    late_fill_state AS lateFillState, search_hides_remaining AS searchHidesRemaining,
    created_at AS createdAt`;
  const selectOrders = database.prepare(
    `SELECT ${orderColumns} FROM coinbase_orders ORDER BY sequence`,
  );
  const selectOrder = database.prepare(
    `SELECT ${orderColumns} FROM coinbase_orders WHERE order_id = ?`,
  );
  const selectOrderByClientOrderId = database.prepare(
    `SELECT ${orderColumns} FROM coinbase_orders WHERE client_order_id = ?`,
  );
  const countOrders = database.prepare('SELECT COUNT(*) FROM coinbase_orders');
  const insertOrder = database.prepare(
    `INSERT INTO coinbase_orders
      (order_id, client_order_id, product_id, side, order_type, base_size, limit_price, status,
        pending_cancel, cancel_state, late_fill_json, late_fill_state, search_hides_remaining,
        created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateOrder = database.prepare(
    `UPDATE coinbase_orders SET status = ?, pending_cancel = ?, cancel_state = ?,
      late_fill_state = ?, search_hides_remaining = ? WHERE order_id = ?`,
  );
  const selectFills = database.prepare(
    `SELECT entry_id AS entryId, trade_id AS tradeId, order_id AS orderId, size, price, commission,
      trade_type AS tradeType, trade_time AS tradeTime FROM coinbase_fills ORDER BY sequence`,
  );
  const insertFill = database.prepare(
    `INSERT INTO coinbase_fills
      (entry_id, trade_id, order_id, size, price, commission, trade_type, trade_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const parseOrder = (row: unknown): CoinbaseFixtureOrderRow | null =>
    row === undefined ? null : orderRow.parse(row);
  const transaction: CoinbaseFixtureTransaction = {
    nextOccurrence: (endpoint) =>
      count.parse(increment.pluck().get(endpointCounterNames[endpoint])),
    snapshotsStarted: () => count.parse(readCounter.pluck().get(snapshotsStartedCounterName)),
    startSnapshot: () => {
      increment.run(snapshotsStartedCounterName);
    },
    logRequest: (entry) => {
      insertRequest.run(
        entry.endpoint,
        entry.method,
        entry.path,
        JSON.stringify(entry.query),
        entry.kid,
        entry.jwtVerified ? 1 : 0,
        entry.status,
        entry.fault,
        entry.receivedAt,
      );
    },
    orderCount: () => count.parse(countOrders.pluck().get()),
    orders: () => z.array(orderRow).parse(selectOrders.all()),
    order: (orderId) => parseOrder(selectOrder.get(orderId)),
    orderByClientOrderId: (clientOrderId) =>
      parseOrder(selectOrderByClientOrderId.get(clientOrderId)),
    insertOrder: (order) => {
      insertOrder.run(
        order.orderId,
        order.clientOrderId,
        order.productId,
        order.side,
        order.orderType,
        order.baseSize,
        order.limitPrice,
        order.status,
        order.pendingCancel ? 1 : 0,
        order.cancelState,
        order.lateFill === null ? null : JSON.stringify(order.lateFill),
        order.lateFillState,
        order.searchHidesRemaining,
        order.createdAt,
      );
    },
    updateOrder: (order) => {
      updateOrder.run(
        order.status,
        order.pendingCancel ? 1 : 0,
        order.cancelState,
        order.lateFillState,
        order.searchHidesRemaining,
        order.orderId,
      );
    },
    fills: () => z.array(fillRow).parse(selectFills.all()),
    insertFill: (fill) => {
      insertFill.run(
        fill.entryId,
        fill.tradeId,
        fill.orderId,
        fill.size,
        fill.price,
        fill.commission,
        fill.tradeType,
        fill.tradeTime,
      );
    },
  };
  return {
    transaction: (write) => database.transaction(() => write(transaction)).immediate(),
    close: () => {
      database.close();
    },
  };
};

export const openCoinbaseFixtureStore = (
  stateDirectory: string,
): Effect.Effect<CoinbaseFixtureStore, CoinbaseFixtureUnavailable> => {
  const databasePath = fixtureDatabasePath(stateDirectory);
  return Effect.try({
    try: () => makeStore(openInitializedDatabase(databasePath)),
    catch: (cause) => new CoinbaseFixtureUnavailable({ operation: 'open', databasePath, cause }),
  });
};

const readRecord = (databasePath: string): CoinbaseFixtureRecord => {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    database.pragma(`busy_timeout = ${busyTimeoutMilliseconds}`);
    return database.transaction(() =>
      recordSchema.parse({
        requests: database
          .prepare(
            `SELECT sequence, endpoint, method, path, query_json AS query, kid,
                jwt_verified AS jwtVerified, status, fault, received_at AS receivedAt
              FROM coinbase_requests ORDER BY sequence`,
          )
          .all(),
        counters: database
          .prepare(
            `SELECT name, value FROM coinbase_counters WHERE name IN (${sqlTextList(recordCounterNames)})`,
          )
          .all(),
      }),
    )();
  } finally {
    database.close();
  }
};

export const readCoinbaseFixtureRecord = (
  stateDirectory: string,
): Effect.Effect<CoinbaseFixtureRecord, CoinbaseFixtureUnavailable> => {
  const databasePath = fixtureDatabasePath(stateDirectory);
  return Effect.try({
    try: () => readRecord(databasePath),
    catch: (cause) => new CoinbaseFixtureUnavailable({ operation: 'read', databasePath, cause }),
  });
};

const readOrdersRecord = (databasePath: string): CoinbaseFixtureOrdersRecord => {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    database.pragma(`busy_timeout = ${busyTimeoutMilliseconds}`);
    return database.transaction(() =>
      ordersRecordSchema.parse({
        orders: database
          .prepare(
            `SELECT order_id AS orderId, client_order_id AS clientOrderId, product_id AS productId,
                side, order_type AS orderType, base_size AS size, limit_price AS limitPrice,
                created_at AS createdAt
              FROM coinbase_orders ORDER BY sequence`,
          )
          .all(),
        createRequests: database
          .prepare('SELECT value FROM coinbase_counters WHERE name = ?')
          .pluck()
          .get(endpointCounterNames.create_order),
      }),
    )();
  } finally {
    database.close();
  }
};

export const readCoinbaseFixtureOrders = (
  stateDirectory: string,
): Effect.Effect<CoinbaseFixtureOrdersRecord, CoinbaseFixtureUnavailable> => {
  const databasePath = fixtureDatabasePath(stateDirectory);
  return Effect.try({
    try: () => readOrdersRecord(databasePath),
    catch: (cause) => new CoinbaseFixtureUnavailable({ operation: 'read', databasePath, cause }),
  });
};
