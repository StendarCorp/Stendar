import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import {
  EXECUTION_POSTURES,
  canonicalJsonStringify,
  decimalToScaled,
  scaledToDecimal,
  type Decimal,
  type ExecutionPosture,
  compareEvidenceSource,
  compareObservationInstants,
  parseJsonAnySpelling,
} from '../contracts/index.js';
import {
  canonicalDecimalCheck,
  generatedIdCheck,
  nullableDecimalCheck,
  safeTokenCheck,
  sqlList,
} from '../contracts/persistence-checks.js';
import type { VerifiedPrincipalContext } from '../contracts/domain-envelopes.js';
import {
  StorageTransactionError,
  type StoredRow,
  type StoredRows,
  type ProductDatabaseResource,
  type TransactionContext,
} from '../resources/index.js';
import {
  BOOK_CONTRADICTION_SUBJECTS,
  BOOKS_LIST_MAXIMUM_LIMIT,
  BooksAcquisitionSchema,
  BOOK_ORDER_SIDES,
  BOOK_ORDER_STATUSES,
  BOOK_ORDER_TYPES,
  BOOK_PROPOSING_PRINCIPAL_KINDS,
  BOOK_TIME_IN_FORCE,
  BalanceObservationSchema,
  BooksAccountSchema,
  BooksConsequencesInputError,
  BooksFeeSchema,
  BooksFillSchema,
  BooksInstrumentSchema,
  BooksOrderSchema,
  BooksPublicationInputError,
  BooksReadInputError,
  BooksStoredFactError,
  CashObservationSchema,
  ExchangeConsequencesSchema,
  HoldingObservationSchema,
  ObservationBatchSchema,
  ObservationIdentitySchema,
  TERMINAL_BOOK_ORDER_STATUSES,
  acquisitionId,
  contradictionId,
  observationId,
  orderId,
  type AcquisitionId,
  type BalanceObservation,
  type BooksAccount,
  type BooksAcquisitionItem,
  type BooksBalanceItem,
  type BooksFee,
  type BooksFeeItem,
  type BooksFill,
  type BooksFillItem,
  type BooksInstrument,
  type BooksObservationItem,
  type BooksOrder,
  type BooksOrderItem,
  type BooksPage,
  type BooksPagePosition,
  type BooksPageRead,
  type BooksPageRequest,
  type BooksProvenance,
  type BooksReader,
  type CashObservation,
  type ContradictionId,
  type ExchangeConsequences,
  type ExchangeConsequencesApplication,
  type ExchangeFillOutcome,
  type ExchangeOrderOutcome,
  type HoldingObservation,
  type IdentityObservationOutcome,
  type MeasuredObservationOutcome,
  type ObservationBatch,
  type ObservationId,
  type ObservationIdentity,
  type ObservationPublication,
} from './index.js';

export const BOOKS_FACT_IDS = {
  accounts: 'books.accounts',
  instruments: 'books.instruments',
  orders: 'books.orders',
  fills: 'books.fills',
  acquisitions: 'books.acquisitions',
  fees: 'books.fees',
  observations: 'books.observations',
  contradictions: 'books.contradictions',
} as const;

type BooksFactId = (typeof BOOKS_FACT_IDS)[keyof typeof BOOKS_FACT_IDS];

export interface BooksPersistenceDefinition {
  readonly factId: BooksFactId;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface BooksPersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => StoredRows;
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

const accountsTable = 'stendar_books_accounts';
const instrumentsTable = 'stendar_books_instruments';
const ordersTable = 'stendar_books_orders';
const fillsTable = 'stendar_books_fills';
const acquisitionsTable = 'stendar_books_acquisitions';
const feesTable = 'stendar_books_fees';
const cashObservationsTable = 'stendar_books_cash_observations';
const holdingObservationsTable = 'stendar_books_holding_observations';
const contradictionsTable = 'stendar_books_contradictions';
const balanceObservationsTable = 'stendar_books_balance_observations';

const assetCheck = (column: string): string =>
  `(length(${column}) BETWEEN 2 AND 16 AND ${column} GLOB '[A-Z]*' AND ${column} NOT GLOB '*[^A-Z0-9]*')`;

const instrumentIdCheck = (column: string): string => {
  const hyphen = `instr(${column}, '-')`;
  const base = `substr(${column}, 1, ${hyphen} - 1)`;
  const quote = `substr(${column}, ${hyphen} + 1)`;
  return `(${column} NOT GLOB '*[^A-Z0-9-]*' AND length(${column}) - length(replace(${column}, '-', '')) = 1 AND ${assetCheck(base)} AND ${assetCheck(quote)})`;
};

const provenanceColumns = `execution_posture TEXT NOT NULL CHECK (execution_posture IN (${sqlList(EXECUTION_POSTURES)})), provenance_binding_id TEXT NOT NULL CHECK ${safeTokenCheck('provenance_binding_id')}, source_sequence INTEGER CHECK (source_sequence IS NULL OR (typeof(source_sequence) = 'integer' AND source_sequence >= 0)), observed_at TEXT NOT NULL CHECK (length(observed_at) > 0), recorded_at TEXT NOT NULL CHECK (length(recorded_at) > 0)`;

const actionColumns = `action_id TEXT NOT NULL CHECK ${generatedIdCheck('action_id', 'act')}, proposing_principal_kind TEXT NOT NULL CHECK (proposing_principal_kind IN (${sqlList(BOOK_PROPOSING_PRINCIPAL_KINDS)})), proposing_principal_id TEXT NOT NULL CHECK ${safeTokenCheck('proposing_principal_id')}`;

const createTable = (
  tableName: string,
  columns: readonly string[],
  tableConstraints: readonly string[] = [],
): string =>
  `CREATE TABLE IF NOT EXISTS ${tableName} (${[...columns, ...tableConstraints].join(', ')})`;

const definition = (
  factId: BooksFactId,
  tableName: string,
  columns: readonly string[],
  tableConstraints: readonly string[] = [],
): BooksPersistenceDefinition => ({
  factId,
  tableName,
  createStatement: createTable(tableName, columns, tableConstraints),
});

export const BOOKS_PERSISTENCE_DEFINITIONS: readonly BooksPersistenceDefinition[] = [
  definition(BOOKS_FACT_IDS.accounts, accountsTable, [
    `account_id TEXT PRIMARY KEY CHECK ${safeTokenCheck('account_id')}`,
    provenanceColumns,
  ]),
  definition(
    BOOKS_FACT_IDS.instruments,
    instrumentsTable,
    [
      `instrument_id TEXT PRIMARY KEY CHECK ${safeTokenCheck('instrument_id')}`,
      `base_asset TEXT NOT NULL CHECK ${assetCheck('base_asset')}`,
      `quote_asset TEXT NOT NULL CHECK ${assetCheck('quote_asset')}`,
      provenanceColumns,
    ],
    ["CHECK (instrument_id = base_asset || '-' || quote_asset)"],
  ),
  definition(
    BOOKS_FACT_IDS.orders,
    ordersTable,
    [
      `order_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('order_id', 'ord')}`,
      `account_id TEXT NOT NULL CHECK ${safeTokenCheck('account_id')}`,
      `instrument_id TEXT NOT NULL CHECK ${instrumentIdCheck('instrument_id')}`,
      `side TEXT NOT NULL CHECK (side IN (${sqlList(BOOK_ORDER_SIDES)}))`,
      `order_type TEXT NOT NULL CHECK (order_type IN (${sqlList(BOOK_ORDER_TYPES)}))`,
      `quantity TEXT NOT NULL CHECK ${canonicalDecimalCheck('quantity')}`,
      `limit_price TEXT CHECK ${nullableDecimalCheck('limit_price')}`,
      `worst_price TEXT CHECK ${nullableDecimalCheck('worst_price')}`,
      `time_in_force TEXT NOT NULL CHECK (time_in_force IN (${sqlList(BOOK_TIME_IN_FORCE)}))`,
      `status TEXT NOT NULL CHECK (status IN (${sqlList(BOOK_ORDER_STATUSES)}))`,
      'cancellation_pending INTEGER NOT NULL CHECK (cancellation_pending IN (0, 1))',
      `filled_quantity TEXT NOT NULL CHECK ${canonicalDecimalCheck('filled_quantity')}`,
      `remaining_quantity TEXT NOT NULL CHECK ${canonicalDecimalCheck('remaining_quantity')}`,
      `gross_proceeds TEXT CHECK ${nullableDecimalCheck('gross_proceeds')}`,
      actionColumns,
      provenanceColumns,
      "CHECK ((order_type = 'limit' AND limit_price IS NOT NULL AND worst_price IS NULL) OR (order_type = 'market' AND worst_price IS NOT NULL AND limit_price IS NULL))",
      "CHECK ((side = 'buy' AND gross_proceeds IS NULL) OR (side = 'sell' AND status = 'working' AND gross_proceeds IS NULL) OR (side = 'sell' AND status <> 'working' AND gross_proceeds IS NOT NULL))",
    ],
    ['UNIQUE (action_id)'],
  ),
  definition(
    BOOKS_FACT_IDS.fills,
    fillsTable,
    [
      `fill_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('fill_id', 'fil')}`,
      `order_id TEXT NOT NULL REFERENCES ${ordersTable} (order_id)`,
      `provider_fill_ref TEXT NOT NULL CHECK ${safeTokenCheck('provider_fill_ref')}`,
      `quantity TEXT NOT NULL CHECK ${canonicalDecimalCheck('quantity')}`,
      `price TEXT NOT NULL CHECK ${canonicalDecimalCheck('price')}`,
      actionColumns,
      provenanceColumns,
    ],
    ['UNIQUE (provenance_binding_id, provider_fill_ref)'],
  ),
  definition(
    BOOKS_FACT_IDS.acquisitions,
    acquisitionsTable,
    [
      `acquisition_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('acquisition_id', 'acq')}`,
      `order_id TEXT NOT NULL REFERENCES ${ordersTable} (order_id)`,
      `base_asset TEXT NOT NULL CHECK ${assetCheck('base_asset')}`,
      `quantity TEXT NOT NULL CHECK ${canonicalDecimalCheck('quantity')}`,
      `execution_price TEXT NOT NULL CHECK ${canonicalDecimalCheck('execution_price')}`,
      'acquired_at TEXT NOT NULL CHECK (length(acquired_at) > 0)',
      "fill_ids TEXT NOT NULL CHECK (json_valid(fill_ids) AND json_type(fill_ids) = 'array' AND json_array_length(fill_ids) >= 1)",
      "fee_ids TEXT NOT NULL CHECK (json_valid(fee_ids) AND json_type(fee_ids) = 'array' AND json_array_length(fee_ids) >= 1)",
      actionColumns,
      provenanceColumns,
    ],
    ['UNIQUE (order_id)'],
  ),
  definition(BOOKS_FACT_IDS.fees, feesTable, [
    `fee_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('fee_id', 'fee')}`,
    `fill_id TEXT NOT NULL UNIQUE REFERENCES ${fillsTable} (fill_id)`,
    `asset TEXT NOT NULL CHECK ${assetCheck('asset')}`,
    `amount TEXT NOT NULL CHECK ${canonicalDecimalCheck('amount')}`,
    actionColumns,
    provenanceColumns,
  ]),
  definition(BOOKS_FACT_IDS.observations, cashObservationsTable, [
    `observation_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('observation_id', 'obs')}`,
    `account_id TEXT NOT NULL CHECK ${safeTokenCheck('account_id')}`,
    `asset TEXT NOT NULL CHECK ${assetCheck('asset')}`,
    `amount TEXT NOT NULL CHECK ${canonicalDecimalCheck('amount')}`,
    provenanceColumns,
  ]),
  definition(BOOKS_FACT_IDS.observations, holdingObservationsTable, [
    `observation_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('observation_id', 'obs')}`,
    `account_id TEXT NOT NULL CHECK ${safeTokenCheck('account_id')}`,
    `instrument_id TEXT NOT NULL CHECK ${instrumentIdCheck('instrument_id')}`,
    `quantity TEXT NOT NULL CHECK ${canonicalDecimalCheck('quantity')}`,
    provenanceColumns,
  ]),
  definition(BOOKS_FACT_IDS.contradictions, contradictionsTable, [
    `contradiction_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('contradiction_id', 'bcx')}`,
    `subject_kind TEXT NOT NULL CHECK (subject_kind IN (${sqlList(BOOK_CONTRADICTION_SUBJECTS)}))`,
    `subject_id TEXT NOT NULL CHECK ${safeTokenCheck('subject_id')}`,
    "conflicting_evidence TEXT NOT NULL CHECK (json_valid(conflicting_evidence) AND json_type(conflicting_evidence) = 'object')",
    provenanceColumns,
  ]),
];

export const BOOKS_BALANCE_PERSISTENCE_DEFINITIONS: readonly BooksPersistenceDefinition[] = [
  definition(BOOKS_FACT_IDS.observations, balanceObservationsTable, [
    `observation_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('observation_id', 'obs')}`,
    `account_id TEXT NOT NULL CHECK ${safeTokenCheck('account_id')}`,
    "asset TEXT NOT NULL CHECK (length(asset) BETWEEN 1 AND 16 AND asset NOT GLOB '*[^A-Z0-9]*')",
    `available TEXT NOT NULL CHECK ${canonicalDecimalCheck('available')}`,
    `held TEXT NOT NULL CHECK ${canonicalDecimalCheck('held')}`,
    provenanceColumns,
  ]),
];

const orderColumns =
  'order_id, account_id, instrument_id, side, order_type, quantity, limit_price, worst_price, time_in_force, status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds, action_id, proposing_principal_kind, proposing_principal_id, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const fillColumns =
  'fill_id, order_id, provider_fill_ref, quantity, price, action_id, proposing_principal_kind, proposing_principal_id, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const cashColumns =
  'observation_id, account_id, asset, amount, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const holdingColumns =
  'observation_id, account_id, instrument_id, quantity, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const textColumn = (row: Readonly<Record<string, unknown>>, key: string): unknown => row[key];

const provenanceFrom = (row: Readonly<Record<string, unknown>>) => ({
  bindingId: textColumn(row, 'provenance_binding_id'),
  sourceSequence: row.source_sequence === null ? null : row.source_sequence,
  observedAt: textColumn(row, 'observed_at'),
});

const actionFrom = (row: Readonly<Record<string, unknown>>) => ({
  actionId: textColumn(row, 'action_id'),
  proposingPrincipalKind: textColumn(row, 'proposing_principal_kind'),
  proposingPrincipalId: textColumn(row, 'proposing_principal_id'),
});

const factFrom = (row: Readonly<Record<string, unknown>>) => ({
  executionPosture: textColumn(row, 'execution_posture'),
  provenance: provenanceFrom(row),
  recordedAt: textColumn(row, 'recorded_at'),
});

const cancellationPendingFrom = (value: unknown): unknown =>
  value === 0 ? false : value === 1 ? true : value;

const orderFromRow = (row: Readonly<Record<string, unknown>>): unknown => ({
  id: textColumn(row, 'order_id'),
  accountId: textColumn(row, 'account_id'),
  instrumentId: textColumn(row, 'instrument_id'),
  side: textColumn(row, 'side'),
  orderType: textColumn(row, 'order_type'),
  quantity: textColumn(row, 'quantity'),
  limitPrice: row.limit_price === null ? null : row.limit_price,
  worstPrice: row.worst_price === null ? null : row.worst_price,
  timeInForce: textColumn(row, 'time_in_force'),
  status: textColumn(row, 'status'),
  cancellationPending: cancellationPendingFrom(row.cancellation_pending),
  filledQuantity: textColumn(row, 'filled_quantity'),
  remainingQuantity: textColumn(row, 'remaining_quantity'),
  grossProceeds: row.gross_proceeds === null ? null : row.gross_proceeds,
  ...actionFrom(row),
  ...factFrom(row),
});

const fillFromRow = (row: Readonly<Record<string, unknown>>): unknown => ({
  id: textColumn(row, 'fill_id'),
  orderId: textColumn(row, 'order_id'),
  providerFillRef: textColumn(row, 'provider_fill_ref'),
  quantity: textColumn(row, 'quantity'),
  price: textColumn(row, 'price'),
  ...actionFrom(row),
  ...factFrom(row),
});

const cashFromRow = (row: Readonly<Record<string, unknown>>): unknown => ({
  id: textColumn(row, 'observation_id'),
  accountId: textColumn(row, 'account_id'),
  asset: textColumn(row, 'asset'),
  amount: textColumn(row, 'amount'),
  ...factFrom(row),
});

const holdingFromRow = (row: Readonly<Record<string, unknown>>): unknown => ({
  id: textColumn(row, 'observation_id'),
  accountId: textColumn(row, 'account_id'),
  instrumentId: textColumn(row, 'instrument_id'),
  quantity: textColumn(row, 'quantity'),
  ...factFrom(row),
});

const parseStored = <A>(
  fact: BooksStoredFactError['fact'],
  id: string,
  schema: {
    readonly safeParse: (value: unknown) => { success: true; data: A } | { success: false };
  },
  value: unknown,
): A => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BooksStoredFactError({ fact, id });
  return parsed.data;
};

const singleRow = (
  rows: StoredRows,
  fact: BooksStoredFactError['fact'],
  id: string,
): StoredRow | null => {
  const row = rows.first;
  if (row === undefined) return null;
  if (rows.length !== 1) throw new BooksStoredFactError({ fact, id });
  return row;
};

const requireOrderId = (value: unknown): ReturnType<typeof orderId> => {
  if (typeof value !== 'string') throw new BooksReadInputError({ field: 'orderId' });
  try {
    return orderId(value);
  } catch (cause) {
    if (cause instanceof TypeError) throw new BooksReadInputError({ field: 'orderId' });
    throw cause;
  }
};

const orderOfRow = (row: StoredRow, id: string) =>
  row.decode(
    'order',
    (row): BooksOrder => parseStored('order', id, BooksOrderSchema, orderFromRow(row)),
  );

export const readOrder = (
  context: TransactionContext,
  access: BooksPersistenceAccess,
  orderIdValue: unknown,
): BooksOrder | null => {
  const parsedOrderId = requireOrderId(orderIdValue);
  const row = singleRow(
    access.queryRows(context, `SELECT ${orderColumns} FROM ${ordersTable} WHERE order_id = ?`, [
      parsedOrderId,
    ]),
    'order',
    parsedOrderId,
  );
  return row === null ? null : orderOfRow(row, parsedOrderId);
};

export const readFillsForOrder = (
  context: TransactionContext,
  access: BooksPersistenceAccess,
  orderIdValue: unknown,
): readonly BooksFill[] => {
  const parsedOrderId = requireOrderId(orderIdValue);
  return access
    .queryRows(context, `SELECT ${fillColumns} FROM ${fillsTable} WHERE order_id = ?`, [
      parsedOrderId,
    ])
    .map((row) =>
      row.decode('fill', (row) => {
        const id = typeof row.fill_id === 'string' ? row.fill_id : parsedOrderId;
        return parseStored('fill', id, BooksFillSchema, fillFromRow(row));
      }),
    )
    .slice()
    .sort((left, right) => {
      const difference = Date.parse(left.recordedAt) - Date.parse(right.recordedAt);
      if (difference !== 0) return difference;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
};

type OrderingPosition = 'earlier' | 'same' | 'later';

type SourceOrdering = Pick<BooksProvenance, 'sourceSequence' | 'observedAt'>;

const orderingPositions = { [-1]: 'earlier', 0: 'same', 1: 'later' } as const satisfies Record<
  -1 | 0 | 1,
  OrderingPosition
>;

const instantPosition = (candidate: string, accepted: string): OrderingPosition =>
  orderingPositions[compareObservationInstants(candidate, accepted)];

const sourcePosition = (candidate: SourceOrdering, accepted: SourceOrdering): OrderingPosition =>
  orderingPositions[compareEvidenceSource(candidate, accepted)];

const observationIsNewer = (
  candidate: {
    readonly provenance: SourceOrdering;
    readonly recordedAt: string;
    readonly id: string;
  },
  current: {
    readonly provenance: SourceOrdering;
    readonly recordedAt: string;
    readonly id: string;
  },
): boolean => {
  const source = sourcePosition(candidate.provenance, current.provenance);
  if (source !== 'same') return source === 'later';
  const observed = instantPosition(candidate.provenance.observedAt, current.provenance.observedAt);
  if (observed !== 'same') return observed === 'later';
  const recorded = instantPosition(candidate.recordedAt, current.recordedAt);
  if (recorded !== 'same') return recorded === 'later';
  return candidate.id > current.id;
};

const latestOf = <A extends CashObservation | HoldingObservation | BalanceObservation>(
  observations: readonly A[],
): A | null =>
  observations.reduce<A | null>((latest, candidate) => {
    if (latest === null || observationIsNewer(candidate, latest)) return candidate;
    return latest;
  }, null);

const storedObservationId = (row: Readonly<Record<string, unknown>>): string =>
  typeof row.observation_id === 'string' ? row.observation_id : '';

const latestCash = (
  context: TransactionContext,
  access: BooksPersistenceAccess,
  identity: Extract<ObservationIdentity, { readonly kind: 'cash' }>,
): CashObservation | null =>
  latestOf(
    access
      .queryRows(
        context,
        `SELECT ${cashColumns} FROM ${cashObservationsTable} WHERE provenance_binding_id = ? AND account_id = ? AND asset = ?`,
        [identity.bindingId, identity.accountId, identity.asset],
      )
      .map((row) =>
        row.decode('balance', (row) =>
          parseStored(
            'cash_observation',
            storedObservationId(row),
            CashObservationSchema,
            cashFromRow(row),
          ),
        ),
      ),
  );

const latestHolding = (
  context: TransactionContext,
  access: BooksPersistenceAccess,
  identity: Extract<ObservationIdentity, { readonly kind: 'holding' }>,
): HoldingObservation | null =>
  latestOf(
    access
      .queryRows(
        context,
        `SELECT ${holdingColumns} FROM ${holdingObservationsTable} WHERE provenance_binding_id = ? AND account_id = ? AND instrument_id = ?`,
        [identity.bindingId, identity.accountId, identity.instrumentId],
      )
      .map((row) =>
        row.decode('balance', (row) =>
          parseStored(
            'holding_observation',
            storedObservationId(row),
            HoldingObservationSchema,
            holdingFromRow(row),
          ),
        ),
      ),
  );

const balanceColumns =
  'observation_id, account_id, asset, available, held, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const balanceFromRow = (row: Readonly<Record<string, unknown>>): unknown => ({
  id: textColumn(row, 'observation_id'),
  accountId: textColumn(row, 'account_id'),
  asset: textColumn(row, 'asset'),
  available: textColumn(row, 'available'),
  held: textColumn(row, 'held'),
  ...factFrom(row),
});

const storedBalance = (row: StoredRow) =>
  row.decode(
    'balance',
    (row): BalanceObservation =>
      parseStored(
        'balance_observation',
        storedObservationId(row),
        BalanceObservationSchema,
        balanceFromRow(row),
      ),
  );

const latestBalance = (
  context: TransactionContext,
  access: BooksPersistenceAccess,
  identity: Extract<ObservationIdentity, { readonly kind: 'balance' }>,
): BalanceObservation | null =>
  latestOf(
    access
      .queryRows(
        context,
        `SELECT ${balanceColumns} FROM ${balanceObservationsTable} WHERE provenance_binding_id = ? AND account_id = ? AND asset = ?`,
        [identity.bindingId, identity.accountId, identity.asset],
      )
      .map((row) => storedBalance(row)),
  );

export const readLatestObservation = (
  context: TransactionContext,
  access: BooksPersistenceAccess,
  identity: unknown,
): CashObservation | HoldingObservation | BalanceObservation | null => {
  const parsedIdentity = ObservationIdentitySchema.safeParse(identity);
  if (!parsedIdentity.success) throw new BooksReadInputError({ field: 'observationIdentity' });
  const identityValue = parsedIdentity.data;
  switch (identityValue.kind) {
    case 'cash':
      return latestCash(context, access, identityValue);
    case 'holding':
      return latestHolding(context, access, identityValue);
    case 'balance':
      return latestBalance(context, access, identityValue);
    default: {
      const unexpected: never = identityValue;
      return unexpected;
    }
  }
};

const accountColumns =
  'account_id, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const instrumentColumns =
  'instrument_id, base_asset, quote_asset, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const accountFromRow = (row: Readonly<Record<string, unknown>>): unknown => ({
  accountId: textColumn(row, 'account_id'),
  ...factFrom(row),
});

const instrumentFromRow = (row: Readonly<Record<string, unknown>>): unknown => ({
  instrumentId: textColumn(row, 'instrument_id'),
  baseAsset: textColumn(row, 'base_asset'),
  quoteAsset: textColumn(row, 'quote_asset'),
  ...factFrom(row),
});

interface ObservedFact {
  readonly executionPosture: ExecutionPosture;
  readonly provenance: BooksProvenance;
}

interface WriteWork {
  readonly context: TransactionContext;
  readonly access: BooksPersistenceAccess;
  readonly recordedAt: string;
  readonly contradictionIds: ContradictionId[];
}

export interface PublishObservationsInput {
  readonly access: BooksPersistenceAccess;
  readonly batch: unknown;
  readonly recordedAt: string;
}

const provenanceParameters = (fact: ObservedFact, recordedAt: string): readonly unknown[] => [
  fact.executionPosture,
  fact.provenance.bindingId,
  fact.provenance.sourceSequence,
  fact.provenance.observedAt,
  recordedAt,
];

const sameSource = (stored: ObservedFact, observed: ObservedFact): boolean =>
  stored.executionPosture === observed.executionPosture &&
  stored.provenance.bindingId === observed.provenance.bindingId;

const contradictionIdOfRow = (row: StoredRow, subjectId: string) =>
  row.decode('contradiction', ({ contradiction_id: id }): ContradictionId => {
    if (typeof id !== 'string') {
      throw new BooksStoredFactError({ fact: 'contradiction', id: subjectId });
    }
    return contradictionId(id);
  });

const recordContradiction = (
  work: WriteWork,
  subjectKind: (typeof BOOK_CONTRADICTION_SUBJECTS)[number],
  subjectId: string,
  evidence: ObservedFact,
): ContradictionId => {
  const conflictingEvidence = canonicalJsonStringify(evidence);
  const existing = work.access.queryRows(
    work.context,
    `SELECT contradiction_id FROM ${contradictionsTable} WHERE subject_kind = ? AND subject_id = ? AND conflicting_evidence = ? ORDER BY rowid LIMIT 1`,
    [subjectKind, subjectId, conflictingEvidence],
  ).first;
  if (existing !== undefined) return contradictionIdOfRow(existing, subjectId);
  const id = contradictionId(`bcx_${randomBytes(16).toString('hex')}`);
  work.access.execute(
    work.context,
    `INSERT INTO ${contradictionsTable} (contradiction_id, subject_kind, subject_id, conflicting_evidence, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      subjectKind,
      subjectId,
      conflictingEvidence,
      ...provenanceParameters(evidence, work.recordedAt),
    ],
  );
  work.contradictionIds.push(id);
  return id;
};

const publishIdentity = (
  work: WriteWork,
  input: {
    readonly subjectKind: 'account' | 'instrument';
    readonly subjectId: string;
    readonly table: string;
    readonly keyColumn: string;
    readonly observation: ObservedFact;
    readonly stored: { readonly fact: ObservedFact; readonly identical: boolean } | null;
    readonly insert: () => void;
  },
): IdentityObservationOutcome => {
  if (input.stored === null) {
    input.insert();
    return { kind: 'recorded' };
  }
  if (!input.stored.identical) {
    return {
      kind: 'contradiction',
      contradictionId: recordContradiction(
        work,
        input.subjectKind,
        input.subjectId,
        input.observation,
      ),
    };
  }
  const position = sourcePosition(input.observation.provenance, input.stored.fact.provenance);
  switch (position) {
    case 'earlier':
      return { kind: 'stale' };
    case 'same':
      return { kind: 'duplicate' };
    case 'later':
      work.access.execute(
        work.context,
        `UPDATE ${input.table} SET source_sequence = ?, observed_at = ?, recorded_at = ? WHERE ${input.keyColumn} = ?`,
        [
          input.observation.provenance.sourceSequence,
          input.observation.provenance.observedAt,
          work.recordedAt,
          input.subjectId,
        ],
      );
      return { kind: 'recorded' };
    default: {
      const unexpected: never = position;
      return unexpected;
    }
  }
};

const accountOfRow = (row: StoredRow, id: string) =>
  row.decode(
    'account',
    (row): BooksAccount => parseStored('account', id, BooksAccountSchema, accountFromRow(row)),
  );

const publishAccount = (
  work: WriteWork,
  account: ObservationBatch['accounts'][number],
): IdentityObservationOutcome => {
  const row = singleRow(
    work.access.queryRows(
      work.context,
      `SELECT ${accountColumns} FROM ${accountsTable} WHERE account_id = ?`,
      [account.accountId],
    ),
    'account',
    account.accountId,
  );
  const stored = row === null ? null : accountOfRow(row, account.accountId);
  return publishIdentity(work, {
    subjectKind: 'account',
    subjectId: account.accountId,
    table: accountsTable,
    keyColumn: 'account_id',
    observation: account,
    stored: stored === null ? null : { fact: stored, identical: sameSource(stored, account) },
    insert: () => {
      work.access.execute(
        work.context,
        `INSERT INTO ${accountsTable} (${accountColumns}) VALUES (?, ?, ?, ?, ?, ?)`,
        [account.accountId, ...provenanceParameters(account, work.recordedAt)],
      );
    },
  });
};

const instrumentOfRow = (row: StoredRow, id: string) =>
  row.decode(
    'instrument',
    (row): BooksInstrument =>
      parseStored('instrument', id, BooksInstrumentSchema, instrumentFromRow(row)),
  );

const publishInstrument = (
  work: WriteWork,
  instrument: ObservationBatch['instruments'][number],
): IdentityObservationOutcome => {
  const row = singleRow(
    work.access.queryRows(
      work.context,
      `SELECT ${instrumentColumns} FROM ${instrumentsTable} WHERE instrument_id = ?`,
      [instrument.instrumentId],
    ),
    'instrument',
    instrument.instrumentId,
  );
  const stored = row === null ? null : instrumentOfRow(row, instrument.instrumentId);
  return publishIdentity(work, {
    subjectKind: 'instrument',
    subjectId: instrument.instrumentId,
    table: instrumentsTable,
    keyColumn: 'instrument_id',
    observation: instrument,
    stored:
      stored === null
        ? null
        : {
            fact: stored,
            identical:
              sameSource(stored, instrument) &&
              stored.baseAsset === instrument.baseAsset &&
              stored.quoteAsset === instrument.quoteAsset,
          },
    insert: () => {
      work.access.execute(
        work.context,
        `INSERT INTO ${instrumentsTable} (${instrumentColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          instrument.instrumentId,
          instrument.baseAsset,
          instrument.quoteAsset,
          ...provenanceParameters(instrument, work.recordedAt),
        ],
      );
    },
  });
};

const publishMeasured = (
  work: WriteWork,
  input: {
    readonly subjectKind: 'cash_observation' | 'holding_observation' | 'balance_observation';
    readonly observation: ObservedFact;
    readonly value: string;
    readonly accepted: {
      readonly id: ObservationId;
      readonly provenance: BooksProvenance;
      readonly value: string;
    } | null;
    readonly insert: (id: ObservationId) => void;
  },
): MeasuredObservationOutcome => {
  const record = (): MeasuredObservationOutcome => {
    const id = observationId(`obs_${randomBytes(16).toString('hex')}`);
    input.insert(id);
    return { kind: 'recorded', observationId: id };
  };
  const accepted = input.accepted;
  if (accepted === null) return record();
  const position = sourcePosition(input.observation.provenance, accepted.provenance);
  switch (position) {
    case 'later':
      return record();
    case 'earlier':
      return { kind: 'stale', acceptedObservationId: accepted.id };
    case 'same':
      if (input.value === accepted.value) {
        return { kind: 'duplicate', acceptedObservationId: accepted.id };
      }
      return {
        kind: 'contradiction',
        acceptedObservationId: accepted.id,
        contradictionId: recordContradiction(
          work,
          input.subjectKind,
          accepted.id,
          input.observation,
        ),
      };
    default: {
      const unexpected: never = position;
      return unexpected;
    }
  }
};

const publishCash = (
  work: WriteWork,
  cash: ObservationBatch['cash'][number],
): MeasuredObservationOutcome => {
  const accepted = latestCash(work.context, work.access, {
    kind: 'cash',
    bindingId: cash.provenance.bindingId,
    accountId: cash.accountId,
    asset: cash.asset,
  });
  return publishMeasured(work, {
    subjectKind: 'cash_observation',
    observation: cash,
    value: cash.amount,
    accepted:
      accepted === null
        ? null
        : { id: accepted.id, provenance: accepted.provenance, value: accepted.amount },
    insert: (id) => {
      work.access.execute(
        work.context,
        `INSERT INTO ${cashObservationsTable} (${cashColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          cash.accountId,
          cash.asset,
          cash.amount,
          ...provenanceParameters(cash, work.recordedAt),
        ],
      );
    },
  });
};

const publishHolding = (
  work: WriteWork,
  holding: ObservationBatch['holdings'][number],
): MeasuredObservationOutcome => {
  const accepted = latestHolding(work.context, work.access, {
    kind: 'holding',
    bindingId: holding.provenance.bindingId,
    accountId: holding.accountId,
    instrumentId: holding.instrumentId,
  });
  return publishMeasured(work, {
    subjectKind: 'holding_observation',
    observation: holding,
    value: holding.quantity,
    accepted:
      accepted === null
        ? null
        : { id: accepted.id, provenance: accepted.provenance, value: accepted.quantity },
    insert: (id) => {
      work.access.execute(
        work.context,
        `INSERT INTO ${holdingObservationsTable} (${holdingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          holding.accountId,
          holding.instrumentId,
          holding.quantity,
          ...provenanceParameters(holding, work.recordedAt),
        ],
      );
    },
  });
};

type BatchBalance = NonNullable<ObservationBatch['balances']>[number];

const insertBalance = (work: WriteWork, balance: BatchBalance, id: ObservationId): void => {
  work.access.execute(
    work.context,
    `INSERT INTO ${balanceObservationsTable} (${balanceColumns}) VALUES (${placeholders(balanceColumns)})`,
    [
      id,
      balance.accountId,
      balance.asset,
      balance.available,
      balance.held,
      ...provenanceParameters(balance, work.recordedAt),
    ],
  );
};

const balanceValue = (balance: Pick<BalanceObservation, 'available' | 'held'>): string =>
  canonicalJsonStringify({ available: balance.available, held: balance.held });

const publishBalance = (work: WriteWork, balance: BatchBalance): MeasuredObservationOutcome => {
  const accepted = latestBalance(work.context, work.access, {
    kind: 'balance',
    bindingId: balance.provenance.bindingId,
    accountId: balance.accountId,
    asset: balance.asset,
  });
  if (
    accepted !== null &&
    balanceValue(accepted) === balanceValue(balance) &&
    sourcePosition(balance.provenance, accepted.provenance) === 'later'
  ) {
    return { kind: 'duplicate', acceptedObservationId: accepted.id };
  }
  return publishMeasured(work, {
    subjectKind: 'balance_observation',
    observation: balance,
    value: balanceValue(balance),
    accepted:
      accepted === null
        ? null
        : { id: accepted.id, provenance: accepted.provenance, value: balanceValue(accepted) },
    insert: (id) => insertBalance(work, balance, id),
  });
};

const zeroAmount = scaledToDecimal(0n);

type SnapshotMarker = NonNullable<ObservationBatch['completeBalanceSnapshots']>[number];

const acceptedBalancesByAsset = (
  work: WriteWork,
  marker: SnapshotMarker,
): readonly BalanceObservation[] => {
  const byAsset = new Map<string, BalanceObservation[]>();
  for (const row of work.access.queryRows(
    work.context,
    `SELECT ${balanceColumns} FROM ${balanceObservationsTable} WHERE provenance_binding_id = ? AND account_id = ?`,
    [marker.provenance.bindingId, marker.accountId],
  )) {
    const stored = storedBalance(row);
    byAsset.set(stored.asset, [...(byAsset.get(stored.asset) ?? []), stored]);
  }
  return [...byAsset.keys()].sort().flatMap((asset) => {
    const accepted = latestOf(byAsset.get(asset) ?? []);
    return accepted === null ? [] : [accepted];
  });
};

const publishSnapshotZeroes = (
  work: WriteWork,
  marker: SnapshotMarker,
  balances: readonly BatchBalance[],
): readonly MeasuredObservationOutcome[] => {
  const observedAssets = new Set(
    balances
      .filter((observation) => observation.accountId === marker.accountId)
      .map((observation) => observation.asset),
  );
  return acceptedBalancesByAsset(work, marker)
    .filter(
      (accepted) =>
        !observedAssets.has(accepted.asset) &&
        (accepted.available !== zeroAmount || accepted.held !== zeroAmount),
    )
    .map((accepted) =>
      publishBalance(work, {
        accountId: marker.accountId,
        asset: accepted.asset,
        available: zeroAmount,
        held: zeroAmount,
        executionPosture: marker.executionPosture,
        provenance: marker.provenance,
      }),
    );
};

const batchPostures = (batch: ObservationBatch): ReadonlySet<ExecutionPosture> =>
  new Set(
    [
      ...batch.accounts,
      ...batch.instruments,
      ...batch.cash,
      ...batch.holdings,
      ...(batch.balances ?? []),
      ...(batch.completeBalanceSnapshots ?? []),
    ].map((fact) => fact.executionPosture),
  );

const balancesAreUnique = (balances: readonly BatchBalance[]): boolean =>
  new Set(
    balances.map((balance) =>
      canonicalJsonStringify([balance.provenance.bindingId, balance.accountId, balance.asset]),
    ),
  ).size === balances.length;

const snapshotsAreConsistent = (
  markers: readonly SnapshotMarker[],
  balances: readonly BatchBalance[],
): boolean =>
  new Set(markers.map((marker) => marker.accountId)).size === markers.length &&
  markers.every((marker) =>
    balances
      .filter((balance) => balance.accountId === marker.accountId)
      .every(
        (balance) =>
          balance.provenance.bindingId === marker.provenance.bindingId &&
          instantPosition(balance.provenance.observedAt, marker.provenance.observedAt) === 'same',
      ),
  );

export const publishObservations = (
  context: TransactionContext,
  input: PublishObservationsInput,
): ObservationPublication => {
  const batch = ObservationBatchSchema.safeParse(input.batch);
  if (!batch.success) throw new BooksPublicationInputError({ reason: 'invalid_batch' });
  if (!BooksAccountSchema.shape.recordedAt.safeParse(input.recordedAt).success) {
    throw new BooksPublicationInputError({ reason: 'invalid_recorded_at' });
  }
  if (batchPostures(batch.data).size > 1) {
    throw new BooksPublicationInputError({ reason: 'mixed_postures' });
  }
  const batchBalances = batch.data.balances ?? [];
  const markers = batch.data.completeBalanceSnapshots ?? [];
  if (!balancesAreUnique(batchBalances)) {
    throw new BooksPublicationInputError({ reason: 'duplicate_balance' });
  }
  if (!snapshotsAreConsistent(markers, batchBalances)) {
    throw new BooksPublicationInputError({ reason: 'invalid_snapshot' });
  }
  const work: WriteWork = {
    context,
    access: input.access,
    recordedAt: input.recordedAt,
    contradictionIds: [],
  };
  const accounts = batch.data.accounts.map((account) => publishAccount(work, account));
  const instruments = batch.data.instruments.map((instrument) =>
    publishInstrument(work, instrument),
  );
  const cash = batch.data.cash.map((observation) => publishCash(work, observation));
  const holdings = batch.data.holdings.map((observation) => publishHolding(work, observation));
  const balances = batchBalances.map((observation) => publishBalance(work, observation));
  const snapshotZeroBalances = markers.flatMap((marker) =>
    publishSnapshotZeroes(work, marker, batchBalances),
  );
  return {
    accounts,
    instruments,
    cash,
    holdings,
    balances,
    snapshotZeroBalances,
    contradictionIds: work.contradictionIds,
  };
};

const feeColumns =
  'fee_id, fill_id, asset, amount, action_id, proposing_principal_kind, proposing_principal_id, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const acquisitionColumns =
  'acquisition_id, order_id, base_asset, quantity, execution_price, acquired_at, fill_ids, fee_ids, action_id, proposing_principal_kind, proposing_principal_id, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const placeholders = (columns: string): string =>
  columns
    .split(',')
    .map(() => '?')
    .join(', ');

const feeFromRow = (row: Readonly<Record<string, unknown>>): unknown => ({
  id: textColumn(row, 'fee_id'),
  fillId: textColumn(row, 'fill_id'),
  asset: textColumn(row, 'asset'),
  amount: textColumn(row, 'amount'),
  ...actionFrom(row),
  ...factFrom(row),
});

const DECIMAL_SCALE = 1_000_000_000_000_000_000n;

const terminalStatuses: ReadonlySet<BooksOrder['status']> = new Set(TERMINAL_BOOK_ORDER_STATUSES);

type ExchangeFill = ExchangeConsequences['fills'][number];

type FillClassification =
  | { readonly kind: 'new' }
  | { readonly kind: 'duplicate'; readonly fill: BooksFill; readonly fee: BooksFee }
  | { readonly kind: 'conflicting'; readonly fill: BooksFill };

interface ClassifiedFill {
  readonly fill: ExchangeFill;
  readonly classification: FillClassification;
}

interface ConsequenceWork extends WriteWork {
  readonly consequences: ExchangeConsequences;
}

export interface ApplyExchangeConsequencesInput {
  readonly access: BooksPersistenceAccess;
  readonly consequences: unknown;
  readonly recordedAt: string;
}

const linkParameters = (work: ConsequenceWork): readonly unknown[] => [
  work.consequences.actionId,
  work.consequences.proposingPrincipalKind,
  work.consequences.proposingPrincipalId,
  ...provenanceParameters(work.consequences, work.recordedAt),
];

const contradict = (
  work: ConsequenceWork,
  subjectKind: 'order' | 'fill',
  subjectId: string,
  evidence: ObservedFact,
): ContradictionId => {
  const id = recordContradiction(work, subjectKind, subjectId, evidence);
  if (!work.contradictionIds.includes(id)) work.contradictionIds.push(id);
  return id;
};

const fillEvidence = (work: ConsequenceWork, fill: ExchangeFill) => ({
  executionPosture: work.consequences.executionPosture,
  provenance: work.consequences.provenance,
  orderId: work.consequences.order.id,
  fill,
});

const feeOfRow = (row: StoredRow, fillIdValue: string) =>
  row.decode(
    'fee',
    (row): BooksFee => parseStored('fee', fillIdValue, BooksFeeSchema, feeFromRow(row)),
  );

const fillOfRow = (row: StoredRow, providerFillRef: string) =>
  row.decode(
    'fill',
    (row): BooksFill => parseStored('fill', providerFillRef, BooksFillSchema, fillFromRow(row)),
  );

const readFeeForFill = (work: WriteWork, fillIdValue: string): BooksFee => {
  const row = singleRow(
    work.access.queryRows(
      work.context,
      `SELECT ${feeColumns} FROM ${feesTable} WHERE fill_id = ?`,
      [fillIdValue],
    ),
    'fee',
    fillIdValue,
  );
  if (row === null) throw new BooksStoredFactError({ fact: 'fee', id: fillIdValue });
  return feeOfRow(row, fillIdValue);
};

const classifyFill = (work: ConsequenceWork, fill: ExchangeFill): FillClassification => {
  const row = singleRow(
    work.access.queryRows(
      work.context,
      `SELECT ${fillColumns} FROM ${fillsTable} WHERE provenance_binding_id = ? AND provider_fill_ref = ?`,
      [work.consequences.provenance.bindingId, fill.providerFillRef],
    ),
    'fill',
    fill.providerFillRef,
  );
  if (row === null) return { kind: 'new' };
  const stored = fillOfRow(row, fill.providerFillRef);
  const fee = readFeeForFill(work, stored.id);
  const identical =
    stored.orderId === work.consequences.order.id &&
    stored.quantity === fill.quantity &&
    stored.price === fill.price &&
    fee.amount === fill.fee.amount &&
    fee.asset === fill.fee.asset;
  return identical
    ? { kind: 'duplicate', fill: stored, fee }
    : { kind: 'conflicting', fill: stored };
};

const duplicateOutcome = (fill: BooksFill, fee: BooksFee): ExchangeFillOutcome => ({
  kind: 'duplicate',
  providerFillRef: fill.providerFillRef,
  fillId: fill.id,
  feeId: fee.id,
});

const orderIdentityMatches = (stored: BooksOrder, consequences: ExchangeConsequences): boolean => {
  const order = consequences.order;
  return (
    stored.accountId === order.accountId &&
    stored.instrumentId === order.instrumentId &&
    stored.side === order.side &&
    stored.orderType === order.orderType &&
    stored.quantity === order.quantity &&
    stored.limitPrice === order.limitPrice &&
    stored.worstPrice === order.worstPrice &&
    stored.timeInForce === order.timeInForce &&
    stored.actionId === consequences.actionId &&
    stored.proposingPrincipalKind === consequences.proposingPrincipalKind &&
    stored.proposingPrincipalId === consequences.proposingPrincipalId &&
    stored.executionPosture === consequences.executionPosture &&
    stored.provenance.bindingId === consequences.provenance.bindingId
  );
};

const orderContradictionIds = (work: ConsequenceWork, orderIdValue: string): ContradictionId[] => {
  const recorded = work.access
    .queryRows(
      work.context,
      `SELECT contradiction_id FROM ${contradictionsTable} WHERE (subject_kind = 'order' AND subject_id = ?) OR (subject_kind = 'fill' AND subject_id IN (SELECT fill_id FROM ${fillsTable} WHERE order_id = ?)) ORDER BY rowid`,
      [orderIdValue, orderIdValue],
    )
    .map((row) => contradictionIdOfRow(row, orderIdValue));
  return [...recorded, ...work.contradictionIds.filter((id) => !recorded.includes(id))];
};

const insertOrder = (work: ConsequenceWork): BooksOrder => {
  const order = work.consequences.order;
  work.access.execute(
    work.context,
    `INSERT INTO ${ordersTable} (${orderColumns}) VALUES (${placeholders(orderColumns)})`,
    [
      order.id,
      order.accountId,
      order.instrumentId,
      order.side,
      order.orderType,
      order.quantity,
      order.limitPrice,
      order.worstPrice,
      order.timeInForce,
      'working',
      order.cancellationPending ? 1 : 0,
      '0',
      order.quantity,
      null,
      ...linkParameters(work),
    ],
  );
  const stored = readOrder(work.context, work.access, order.id);
  if (stored === null) throw new BooksStoredFactError({ fact: 'order', id: order.id });
  return stored;
};

const insertFill = (work: ConsequenceWork, fill: ExchangeFill): void => {
  work.access.execute(
    work.context,
    `INSERT INTO ${fillsTable} (${fillColumns}) VALUES (${placeholders(fillColumns)})`,
    [
      fill.id,
      work.consequences.order.id,
      fill.providerFillRef,
      fill.quantity,
      fill.price,
      ...linkParameters(work),
    ],
  );
  work.access.execute(
    work.context,
    `INSERT INTO ${feesTable} (${feeColumns}) VALUES (${placeholders(feeColumns)})`,
    [fill.fee.id, fill.id, fill.fee.asset, fill.fee.amount, ...linkParameters(work)],
  );
};

const scaledNotional = (fills: readonly BooksFill[]): bigint =>
  fills.reduce(
    (total, fill) => total + decimalToScaled(fill.quantity) * decimalToScaled(fill.price),
    0n,
  );

const ceilingQuotient = (numerator: bigint, denominator: bigint): bigint =>
  (numerator + denominator - 1n) / denominator;

const insertAcquisition = (
  work: ConsequenceWork,
  order: BooksOrder,
  fills: readonly BooksFill[],
  quantity: bigint,
): AcquisitionId => {
  const [first, ...rest] = fills;
  if (first === undefined) throw new BooksStoredFactError({ fact: 'fill', id: order.id });
  const acquiredAt = rest.reduce(
    (latest, fill) =>
      compareObservationInstants(fill.provenance.observedAt, latest) === 1
        ? fill.provenance.observedAt
        : latest,
    first.provenance.observedAt,
  );
  const id = acquisitionId(`acq_${randomBytes(16).toString('hex')}`);
  const executionPrice = scaledToDecimal(ceilingQuotient(scaledNotional(fills), quantity));
  work.access.execute(
    work.context,
    `INSERT INTO ${acquisitionsTable} (${acquisitionColumns}) VALUES (${placeholders(acquisitionColumns)})`,
    [
      id,
      order.id,
      order.instrumentId.slice(0, order.instrumentId.indexOf('-')),
      scaledToDecimal(quantity),
      executionPrice,
      acquiredAt,
      JSON.stringify(fills.map((fill) => fill.id)),
      JSON.stringify(fills.map((fill) => readFeeForFill(work, fill.id).id)),
      ...linkParameters(work),
    ],
  );
  return id;
};

const contradictOrder = (
  work: ConsequenceWork,
  stored: BooksOrder,
  classified: readonly ClassifiedFill[],
): ExchangeConsequencesApplication => {
  const id = contradict(work, 'order', stored.id, work.consequences);
  return {
    order: { kind: 'contradiction', orderId: stored.id, contradictionId: id },
    fills: classified.map(({ fill, classification }) =>
      classification.kind === 'duplicate'
        ? duplicateOutcome(classification.fill, classification.fee)
        : { kind: 'contradiction', providerFillRef: fill.providerFillRef, contradictionId: id },
    ),
    acquisitionId: null,
    contradictionIds: orderContradictionIds(work, stored.id),
  };
};

const contradictTerminalOrder = (
  work: ConsequenceWork,
  stored: BooksOrder,
  classified: readonly ClassifiedFill[],
): ExchangeConsequencesApplication => {
  const id = contradict(work, 'order', stored.id, work.consequences);
  const limit = decimalToScaled(stored.quantity);
  let filled = readFillsForOrder(work.context, work.access, stored.id).reduce(
    (total, fill) => total + decimalToScaled(fill.quantity),
    0n,
  );
  const fills = classified.map(({ fill, classification }): ExchangeFillOutcome => {
    if (classification.kind === 'duplicate') {
      return duplicateOutcome(classification.fill, classification.fee);
    }
    const next = filled + decimalToScaled(fill.quantity);
    if (classification.kind === 'conflicting' || next > limit) {
      return { kind: 'contradiction', providerFillRef: fill.providerFillRef, contradictionId: id };
    }
    insertFill(work, fill);
    filled = next;
    return {
      kind: 'recorded',
      providerFillRef: fill.providerFillRef,
      fillId: fill.id,
      feeId: fill.fee.id,
    };
  });
  return {
    order: { kind: 'contradiction', orderId: stored.id, contradictionId: id },
    fills,
    acquisitionId: null,
    contradictionIds: orderContradictionIds(work, stored.id),
  };
};

const applyFills = (
  work: ConsequenceWork,
  stored: BooksOrder,
  classified: readonly ClassifiedFill[],
): { readonly outcomes: readonly ExchangeFillOutcome[]; readonly filled: bigint } => {
  const limit = decimalToScaled(stored.quantity);
  let filled = decimalToScaled(stored.filledQuantity);
  const outcomes: ExchangeFillOutcome[] = [];
  for (const { fill, classification } of classified) {
    const providerFillRef = fill.providerFillRef;
    switch (classification.kind) {
      case 'duplicate':
        outcomes.push(duplicateOutcome(classification.fill, classification.fee));
        break;
      case 'conflicting':
        outcomes.push({
          kind: 'contradiction',
          providerFillRef,
          contradictionId: contradict(
            work,
            'fill',
            classification.fill.id,
            fillEvidence(work, fill),
          ),
        });
        break;
      case 'new': {
        const next = filled + decimalToScaled(fill.quantity);
        if (next > limit) {
          outcomes.push({
            kind: 'contradiction',
            providerFillRef,
            contradictionId: contradict(work, 'order', stored.id, fillEvidence(work, fill)),
          });
          break;
        }
        insertFill(work, fill);
        filled = next;
        outcomes.push({ kind: 'recorded', providerFillRef, fillId: fill.id, feeId: fill.fee.id });
        break;
      }
      default: {
        const unexpected: never = classification;
        return unexpected;
      }
    }
  }
  return { outcomes, filled };
};

const withdrawsPendingCancellation = (work: ConsequenceWork, stored: BooksOrder): boolean =>
  !work.consequences.order.cancellationPending &&
  sourcePosition(work.consequences.provenance, stored.provenance) !== 'earlier';

const advanceWorkingOrder = (
  work: ConsequenceWork,
  stored: BooksOrder,
  inserted: boolean,
  classified: readonly ClassifiedFill[],
): ExchangeConsequencesApplication => {
  const order = work.consequences.order;
  const { outcomes: fills, filled } = applyFills(work, stored, classified);
  const contradictionIds = orderContradictionIds(work, stored.id);
  const blocked = contradictionIds.length > 0;
  const position = sourcePosition(work.consequences.provenance, stored.provenance);
  const closes = terminalStatuses.has(order.status);
  const acceptsAdvance = inserted || position === 'later' || (closes && position === 'same');
  const terminal = acceptsAdvance && !blocked && closes;
  const status = terminal ? order.status : stored.status;
  const cancellationPending = blocked
    ? stored.cancellationPending
    : acceptsAdvance
      ? order.cancellationPending
      : stored.cancellationPending && !withdrawsPendingCancellation(work, stored);
  const filledQuantity: Decimal = scaledToDecimal(filled);
  const storedFills = terminal ? readFillsForOrder(work.context, work.access, stored.id) : [];
  const grossProceeds =
    terminal && order.side === 'sell'
      ? scaledToDecimal(ceilingQuotient(scaledNotional(storedFills), DECIMAL_SCALE))
      : null;
  const provenance = acceptsAdvance ? work.consequences.provenance : stored.provenance;
  const recordedAt = acceptsAdvance ? work.recordedAt : stored.recordedAt;
  const provenanceChanged =
    !blocked &&
    (provenance.sourceSequence !== stored.provenance.sourceSequence ||
      provenance.observedAt !== stored.provenance.observedAt ||
      recordedAt !== stored.recordedAt);
  const changed =
    status !== stored.status ||
    cancellationPending !== stored.cancellationPending ||
    filledQuantity !== stored.filledQuantity ||
    provenanceChanged;
  if (changed) {
    work.access.execute(
      work.context,
      `UPDATE ${ordersTable} SET status = ?, cancellation_pending = ?, filled_quantity = ?, remaining_quantity = ?, gross_proceeds = ?, source_sequence = ?, observed_at = ?, recorded_at = ? WHERE order_id = ?`,
      [
        status,
        cancellationPending ? 1 : 0,
        filledQuantity,
        scaledToDecimal(decimalToScaled(stored.quantity) - filled),
        acceptsAdvance ? grossProceeds : stored.grossProceeds,
        provenance.sourceSequence,
        provenance.observedAt,
        recordedAt,
        stored.id,
      ],
    );
  }
  const acquired =
    terminal && order.side === 'buy' && filled > 0n
      ? insertAcquisition(work, stored, storedFills, filled)
      : null;
  const orderOutcome: ExchangeOrderOutcome = {
    kind: inserted ? 'recorded' : changed ? 'updated' : 'unchanged',
    orderId: stored.id,
  };
  return { order: orderOutcome, fills, acquisitionId: acquired, contradictionIds };
};

export const applyExchangeConsequences = (
  context: TransactionContext,
  input: ApplyExchangeConsequencesInput,
): ExchangeConsequencesApplication => {
  const parsed = ExchangeConsequencesSchema.safeParse(input.consequences);
  if (!parsed.success) throw new BooksConsequencesInputError({ reason: 'invalid_consequences' });
  if (!BooksAccountSchema.shape.recordedAt.safeParse(input.recordedAt).success) {
    throw new BooksConsequencesInputError({ reason: 'invalid_recorded_at' });
  }
  const work: ConsequenceWork = {
    context,
    access: input.access,
    recordedAt: input.recordedAt,
    contradictionIds: [],
    consequences: parsed.data,
  };
  const existing = readOrder(context, input.access, parsed.data.order.id);
  const stored = existing ?? insertOrder(work);
  const classified = parsed.data.fills.map((fill) => ({
    fill,
    classification: classifyFill(work, fill),
  }));
  if (!orderIdentityMatches(stored, parsed.data)) return contradictOrder(work, stored, classified);
  if (!terminalStatuses.has(stored.status)) {
    return advanceWorkingOrder(work, stored, existing === null, classified);
  }
  const duplicates = classified.flatMap(({ classification }) =>
    classification.kind === 'duplicate'
      ? [duplicateOutcome(classification.fill, classification.fee)]
      : [],
  );
  if (stored.status !== parsed.data.order.status || duplicates.length !== classified.length) {
    return contradictTerminalOrder(work, stored, classified);
  }
  const withdrawn = stored.cancellationPending && withdrawsPendingCancellation(work, stored);
  if (withdrawn) {
    work.access.execute(
      work.context,
      `UPDATE ${ordersTable} SET cancellation_pending = 0 WHERE order_id = ?`,
      [stored.id],
    );
  }
  return {
    order: { kind: withdrawn ? 'updated' : 'unchanged', orderId: stored.id },
    fills: duplicates,
    acquisitionId: null,
    contradictionIds: orderContradictionIds(work, stored.id),
  };
};

type BooksVisibility =
  | { readonly kind: 'workspace' }
  | {
      readonly kind: 'proposer';
      readonly principalKind: 'agent' | 'automation';
      readonly principalId: string;
    };

const visibilityFor = (principal: VerifiedPrincipalContext): BooksVisibility =>
  principal.kind === 'human-session'
    ? { kind: 'workspace' }
    : {
        kind: 'proposer',
        principalKind: principal.principalKind,
        principalId: principal.principalId,
      };

const requireLimit = (limit: unknown): number => {
  if (
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > BOOKS_LIST_MAXIMUM_LIMIT
  ) {
    throw new BooksReadInputError({ field: 'limit' });
  }
  return limit;
};

const requireCursor = (cursor: unknown): BooksPagePosition | null => {
  if (cursor === null) return null;
  if (
    typeof cursor !== 'object' ||
    !('recordedAt' in cursor) ||
    !('id' in cursor) ||
    typeof cursor.recordedAt !== 'string' ||
    typeof cursor.id !== 'string' ||
    cursor.recordedAt.length === 0 ||
    cursor.id.length === 0
  ) {
    throw new BooksReadInputError({ field: 'cursor' });
  }
  return { recordedAt: cursor.recordedAt, id: cursor.id };
};

const normalizeReadError = (
  cause: unknown,
): BooksReadInputError | BooksStoredFactError | StorageTransactionError => {
  if (
    cause instanceof BooksReadInputError ||
    cause instanceof BooksStoredFactError ||
    cause instanceof StorageTransactionError
  ) {
    return cause;
  }
  return new StorageTransactionError({ kind: 'operation-failed', cause });
};

interface PageSource {
  readonly from: string;
  readonly columns: string;
  readonly idColumn: string;
  readonly actionLinked: boolean;
}

const pageRows = (
  context: TransactionContext,
  access: BooksPersistenceAccess,
  input: {
    readonly source: PageSource;
    readonly visibility: BooksVisibility;
    readonly cursor: BooksPagePosition | null;
    readonly limit: number;
  },
): StoredRows => {
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  if (input.visibility.kind === 'proposer') {
    conditions.push('proposing_principal_kind = ?', 'proposing_principal_id = ?');
    parameters.push(input.visibility.principalKind, input.visibility.principalId);
  }
  if (input.cursor !== null) {
    conditions.push(`(recorded_at > ? OR (recorded_at = ? AND ${input.source.idColumn} > ?))`);
    parameters.push(input.cursor.recordedAt, input.cursor.recordedAt, input.cursor.id);
  }
  const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`;
  return access.queryRows(
    context,
    `SELECT ${input.source.columns} FROM ${input.source.from}${where} ORDER BY recorded_at ASC, ${input.source.idColumn} ASC LIMIT ?`,
    [...parameters, input.limit + 1],
  );
};

const pageRead =
  <Item extends BooksPagePosition>(
    dependencies: {
      readonly resource: ProductDatabaseResource;
      readonly access: BooksPersistenceAccess;
    },
    source: PageSource,
    itemFromRow: (row: StoredRow) => Item,
  ): BooksPageRead<Item> =>
  (request: BooksPageRequest) =>
    dependencies.resource.read((context) =>
      Effect.try({
        try: (): BooksPage<Item> => {
          const limit = requireLimit(request.limit);
          const cursor = requireCursor(request.cursor);
          const visibility = visibilityFor(request.principal);
          if (visibility.kind === 'proposer' && !source.actionLinked) {
            return { items: [], nextCursor: null };
          }
          const rows = pageRows(context, dependencies.access, {
            source,
            visibility,
            cursor,
            limit,
          });
          const items = rows.upTo(limit).map((row) => itemFromRow(row));
          const last = items.at(-1);
          return {
            items,
            nextCursor:
              rows.length > limit && last !== undefined
                ? { recordedAt: last.recordedAt, id: last.id }
                : null,
          };
        },
        catch: normalizeReadError,
      }),
    );

const withoutProposer = <
  A extends {
    readonly proposingPrincipalKind: unknown;
    readonly proposingPrincipalId: unknown;
  },
>(
  fact: A,
): Omit<A, 'proposingPrincipalKind' | 'proposingPrincipalId'> => {
  const { proposingPrincipalKind: _kind, proposingPrincipalId: _id, ...item } = fact;
  return item;
};

const storedId = (row: Readonly<Record<string, unknown>>, column: string): string => {
  const value = row[column];
  return typeof value === 'string' ? value : '';
};

const orderItemFromRow = (row: StoredRow) =>
  row.decode('order', (row): BooksOrderItem => {
    const order = parseStored(
      'order',
      storedId(row, 'order_id'),
      BooksOrderSchema,
      orderFromRow(row),
    );
    return order.orderType === 'limit' ? withoutProposer(order) : withoutProposer(order);
  });

const fillItemFromRow = (row: StoredRow) =>
  row.decode('fill', (row): BooksFillItem => {
    const { providerFillRef: _providerFillRef, ...fill } = withoutProposer(
      parseStored('fill', storedId(row, 'fill_id'), BooksFillSchema, fillFromRow(row)),
    );
    return fill;
  });

const feeItemFromRow = (row: StoredRow) =>
  row.decode(
    'fee',
    (row): BooksFeeItem =>
      withoutProposer(parseStored('fee', storedId(row, 'fee_id'), BooksFeeSchema, feeFromRow(row))),
  );

const storedIdList = (
  row: Readonly<Record<string, unknown>>,
  column: string,
  id: string,
): unknown => {
  const value = row[column];
  if (typeof value !== 'string') throw new BooksStoredFactError({ fact: 'acquisition', id });
  try {
    const parsed: unknown = parseJsonAnySpelling(value);
    return parsed;
  } catch {
    throw new BooksStoredFactError({ fact: 'acquisition', id });
  }
};

const acquisitionItemFromRow = (row: StoredRow) =>
  row.decode('acquisition', (row): BooksAcquisitionItem => {
    const id = storedId(row, 'acquisition_id');
    return withoutProposer(
      parseStored('acquisition', id, BooksAcquisitionSchema, {
        id: textColumn(row, 'acquisition_id'),
        orderId: textColumn(row, 'order_id'),
        baseAsset: textColumn(row, 'base_asset'),
        quantity: textColumn(row, 'quantity'),
        executionPrice: textColumn(row, 'execution_price'),
        acquiredAt: textColumn(row, 'acquired_at'),
        fillIds: storedIdList(row, 'fill_ids', id),
        feeIds: storedIdList(row, 'fee_ids', id),
        ...actionFrom(row),
        ...factFrom(row),
      }),
    );
  });

const observationItemFromRow = (row: StoredRow) =>
  row.decode('balance', (row): BooksObservationItem => {
    const id = storedId(row, 'observation_id');
    switch (row.observation_kind) {
      case 'cash':
        return {
          kind: 'cash',
          ...parseStored('cash_observation', id, CashObservationSchema, cashFromRow(row)),
        };
      case 'holding':
        return {
          kind: 'holding',
          ...parseStored('holding_observation', id, HoldingObservationSchema, holdingFromRow(row)),
        };
      default:
        throw new BooksStoredFactError({ fact: 'cash_observation', id });
    }
  });

const observationColumns =
  'observation_kind, observation_id, account_id, asset, amount, instrument_id, quantity, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at';

const observationSource = `(SELECT 'cash' AS observation_kind, observation_id, account_id, asset, amount, NULL AS instrument_id, NULL AS quantity, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at FROM ${cashObservationsTable} UNION ALL SELECT 'holding' AS observation_kind, observation_id, account_id, NULL AS asset, NULL AS amount, instrument_id, quantity, execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at FROM ${holdingObservationsTable})`;

export const createBooksReader = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: BooksPersistenceAccess;
}): BooksReader => ({
  listOrders: pageRead(
    dependencies,
    { from: ordersTable, columns: orderColumns, idColumn: 'order_id', actionLinked: true },
    orderItemFromRow,
  ),
  listFills: pageRead(
    dependencies,
    { from: fillsTable, columns: fillColumns, idColumn: 'fill_id', actionLinked: true },
    fillItemFromRow,
  ),
  listAcquisitions: pageRead(
    dependencies,
    {
      from: acquisitionsTable,
      columns: acquisitionColumns,
      idColumn: 'acquisition_id',
      actionLinked: true,
    },
    acquisitionItemFromRow,
  ),
  listFees: pageRead(
    dependencies,
    { from: feesTable, columns: feeColumns, idColumn: 'fee_id', actionLinked: true },
    feeItemFromRow,
  ),
  listObservations: pageRead(
    dependencies,
    {
      from: observationSource,
      columns: observationColumns,
      idColumn: 'observation_id',
      actionLinked: false,
    },
    observationItemFromRow,
  ),
});

export interface BooksBalancePagePosition {
  readonly bindingId: string;
  readonly accountId: string;
  readonly asset: string;
}

export interface BooksBalancePageRequest {
  readonly bindingId: string | null;
  readonly cursor: BooksBalancePagePosition | null;
  readonly limit: number;
}

export interface BooksBalancePage {
  readonly items: readonly BooksBalanceItem[];
  readonly nextCursor: BooksBalancePagePosition | null;
}

export interface BooksBalanceReader {
  readonly listBalances: (
    request: BooksBalancePageRequest,
  ) => Effect.Effect<
    BooksBalancePage,
    BooksReadInputError | BooksStoredFactError | StorageTransactionError
  >;
}

const balanceIdentityOfRow = (row: StoredRow) =>
  row.decode('balance', (row): Extract<ObservationIdentity, { readonly kind: 'balance' }> => {
    const identity = ObservationIdentitySchema.safeParse({
      kind: 'balance',
      bindingId: row.provenance_binding_id,
      accountId: row.account_id,
      asset: row.asset,
    });
    if (!identity.success || identity.data.kind !== 'balance') {
      throw new BooksStoredFactError({ fact: 'balance_observation', id: '' });
    }
    return identity.data;
  });

const balanceItem = (
  context: TransactionContext,
  access: BooksPersistenceAccess,
  row: StoredRow,
): BooksBalanceItem => {
  const identity = balanceIdentityOfRow(row);
  const accepted = latestBalance(context, access, identity);
  if (accepted === null) {
    throw new BooksStoredFactError({ fact: 'balance_observation', id: '' });
  }
  const contradictionIds = access
    .queryRows(
      context,
      `SELECT contradiction_id FROM ${contradictionsTable} WHERE subject_kind = 'balance_observation' AND subject_id IN (SELECT observation_id FROM ${balanceObservationsTable} WHERE provenance_binding_id = ? AND account_id = ? AND asset = ?) ORDER BY rowid`,
      [identity.bindingId, identity.accountId, identity.asset],
    )
    .map((row) => contradictionIdOfRow(row, accepted.id));
  return {
    kind: 'balance',
    observationId: accepted.id,
    accountId: accepted.accountId,
    asset: accepted.asset,
    available: accepted.available,
    held: accepted.held,
    executionPosture: accepted.executionPosture,
    provenance: accepted.provenance,
    recordedAt: accepted.recordedAt,
    contradictionIds,
  };
};

const requireBalanceCursor = (cursor: unknown): BooksBalancePagePosition | null => {
  if (cursor === null) return null;
  if (
    typeof cursor !== 'object' ||
    !('bindingId' in cursor) ||
    !('accountId' in cursor) ||
    !('asset' in cursor) ||
    typeof cursor.bindingId !== 'string' ||
    typeof cursor.accountId !== 'string' ||
    typeof cursor.asset !== 'string' ||
    cursor.bindingId.length === 0 ||
    cursor.accountId.length === 0 ||
    cursor.asset.length === 0
  ) {
    throw new BooksReadInputError({ field: 'cursor' });
  }
  return { bindingId: cursor.bindingId, accountId: cursor.accountId, asset: cursor.asset };
};

export const createBooksBalanceReader = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: BooksPersistenceAccess;
}): BooksBalanceReader => ({
  listBalances: (request) =>
    dependencies.resource.read((context) =>
      Effect.try({
        try: (): BooksBalancePage => {
          const limit = requireLimit(request.limit);
          const cursor = requireBalanceCursor(request.cursor);
          const conditions: string[] = [];
          const parameters: unknown[] = [];
          if (request.bindingId !== null) {
            conditions.push('provenance_binding_id = ?');
            parameters.push(request.bindingId);
          }
          if (cursor !== null) {
            conditions.push('(provenance_binding_id, account_id, asset) > (?, ?, ?)');
            parameters.push(cursor.bindingId, cursor.accountId, cursor.asset);
          }
          const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`;
          const identities = dependencies.access.queryRows(
            context,
            `SELECT DISTINCT provenance_binding_id, account_id, asset FROM ${balanceObservationsTable}${where} ORDER BY provenance_binding_id ASC, account_id ASC, asset ASC LIMIT ?`,
            [...parameters, limit + 1],
          );
          const items = identities
            .upTo(limit)
            .map((row) => balanceItem(context, dependencies.access, row));
          const last = items.at(-1);
          return {
            items,
            nextCursor:
              identities.length > limit && last !== undefined
                ? {
                    bindingId: last.provenance.bindingId,
                    accountId: last.accountId,
                    asset: last.asset,
                  }
                : null,
          };
        },
        catch: normalizeReadError,
      }),
    ),
});

export type { ObservationIdentity };
