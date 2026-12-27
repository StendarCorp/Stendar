import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { decimalToScaled, scaledToDecimal, type Decimal } from '../../contracts/index.js';
import {
  canonicalDecimalCheck,
  generatedIdCheck,
  nullableDecimalCheck,
  sqlList,
} from '../../contracts/persistence-checks.js';
import {
  attemptRead,
  damaged,
  readableAmong,
  transactionMemory,
  type LogSubject,
  type StoredRow,
  type StoredRows,
  type TransactionContext,
} from '../../resources/index.js';
import type { StandingAuthorizationId } from '../standing-authorizations/index.js';
import {
  ActualUsageSchema,
  CAPABILITY_CONTROL_CAPACITY_LIMITS,
  CAPACITY_KINDS,
  CapacitySchema,
  NotionalLimitSchema,
  RESERVATION_STATUSES,
  ReservationActionIdSchema,
  ReservationInputError,
  ReservationRequestSchema,
  ReservationSchema,
  ReservationStoredFactError,
  USAGE_SOURCES,
  UncertaintyAllowanceSchema,
  UsageSchema,
  capacityKey,
  reservationId,
  type ActualUsage,
  type Capacity,
  type CapacityRoom,
  type CapacityTotals,
  type ClosedLimits,
  type CountLimit,
  type NotionalLimit,
  type Reservation,
  type ReservationInputField,
  type ReservationRequest,
  type ReservationResult,
  type UncertaintyAllowance,
  type UncertaintyAllowanceResult,
  type UnreadableAmount,
  type Usage,
  type UsageSource,
} from './index.js';

export const RESERVATION_FACT_IDS = {
  reservations: 'authority.reservations',
  usage: 'authority.usage',
} as const;

type ReservationFactId = (typeof RESERVATION_FACT_IDS)[keyof typeof RESERVATION_FACT_IDS];

export interface ReservationPersistenceDefinition {
  readonly factId: ReservationFactId;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface ReservationPersistenceAccess {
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

const reservationsTable = 'stendar_authority_reservations';
const usageTable = 'stendar_authority_usage';

const positiveIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;

const nonnegativeIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} >= 0)`;

const nullable = (column: string, check: string): string => `(${column} IS NULL OR ${check})`;

const flagCheck = (column: string): string => `(${column} IN (0, 1))`;

const timestampCheck = (column: string): string => `(length(${column}) > 0)`;

const namedCapacity = `((capacity_kind = 'standing_authorization' AND ${generatedIdCheck('capacity_ref', 'sta')}) OR (capacity_kind = 'policy_rule' AND length(capacity_ref) BETWEEN 1 AND 64 AND capacity_ref GLOB '[a-z]*' AND capacity_ref NOT GLOB '*[^a-z0-9_-]*') OR (capacity_kind = 'capability_control' AND instr(capacity_ref, ':') = 37 AND ${generatedIdCheck('substr(capacity_ref, 1, 36)', 'con')} AND substr(capacity_ref, 38) IN (${sqlList(CAPABILITY_CONTROL_CAPACITY_LIMITS)})))`;

const capacityColumns = [
  `capacity_kind TEXT NOT NULL CHECK (capacity_kind IN (${sqlList(CAPACITY_KINDS)}))`,
  `capacity_ref TEXT NOT NULL CHECK ${namedCapacity}`,
];

const limitColumns = (input: {
  readonly limitColumn: string;
  readonly limitType: 'TEXT' | 'INTEGER';
  readonly limitCheck: string;
  readonly windowColumn: string;
}): string[] => [
  `${input.limitColumn} ${input.limitType} CHECK ${input.limitCheck}`,
  `${input.windowColumn} INTEGER CHECK (${nullable(input.windowColumn, positiveIntegerCheck(input.windowColumn))} AND (${input.limitColumn} IS NOT NULL OR ${input.windowColumn} IS NULL))`,
];

const createTable = (tableName: string, columns: readonly string[]): string =>
  `CREATE TABLE IF NOT EXISTS ${tableName} (${columns.join(', ')})`;

export const RESERVATION_PERSISTENCE_DEFINITIONS: readonly ReservationPersistenceDefinition[] = [
  {
    factId: RESERVATION_FACT_IDS.reservations,
    tableName: reservationsTable,
    createStatement: createTable(reservationsTable, [
      `id TEXT PRIMARY KEY CHECK ${generatedIdCheck('id', 'rsv')}`,
      `action_id TEXT NOT NULL CHECK ${generatedIdCheck('action_id', 'act')}`,
      ...capacityColumns,
      `notional TEXT NOT NULL CHECK ${canonicalDecimalCheck('notional')}`,
      `count INTEGER NOT NULL CHECK ${nonnegativeIntegerCheck('count')}`,
      ...limitColumns({
        limitColumn: 'limit_notional',
        limitType: 'TEXT',
        limitCheck: nullableDecimalCheck('limit_notional'),
        windowColumn: 'notional_window_milliseconds',
      }),
      ...limitColumns({
        limitColumn: 'limit_count',
        limitType: 'INTEGER',
        limitCheck: nullable('limit_count', nonnegativeIntegerCheck('limit_count')),
        windowColumn: 'count_window_milliseconds',
      }),
      `status TEXT NOT NULL CHECK (status IN (${sqlList(RESERVATION_STATUSES)}))`,
      `allowance_applied INTEGER NOT NULL DEFAULT 0 CHECK ${flagCheck('allowance_applied')}`,
      `created_at TEXT NOT NULL CHECK ${timestampCheck('created_at')}`,
      `resolved_at TEXT CHECK ${nullable('resolved_at', timestampCheck('resolved_at'))}`,
      "CHECK ((status = 'active' AND resolved_at IS NULL) OR (status <> 'active' AND resolved_at IS NOT NULL))",
    ]),
  },
  {
    factId: RESERVATION_FACT_IDS.reservations,
    tableName: 'stendar_authority_reservations_active',
    createStatement: `CREATE UNIQUE INDEX IF NOT EXISTS stendar_authority_reservations_active ON ${reservationsTable} (action_id, capacity_kind, capacity_ref) WHERE status = 'active'`,
  },
  {
    factId: RESERVATION_FACT_IDS.usage,
    tableName: usageTable,
    createStatement: createTable(usageTable, [
      `action_id TEXT NOT NULL CHECK ${generatedIdCheck('action_id', 'act')}`,
      ...capacityColumns,
      `sequence INTEGER NOT NULL CHECK ${positiveIntegerCheck('sequence')}`,
      `notional TEXT NOT NULL CHECK ${canonicalDecimalCheck('notional')}`,
      `count INTEGER NOT NULL CHECK ${nonnegativeIntegerCheck('count')}`,
      `above_limit INTEGER NOT NULL CHECK ${flagCheck('above_limit')}`,
      `source TEXT NOT NULL CHECK (source IN (${sqlList(USAGE_SOURCES)}))`,
      `recorded_at TEXT NOT NULL CHECK ${timestampCheck('recorded_at')}`,
      'PRIMARY KEY (action_id, capacity_kind, capacity_ref, sequence)',
    ]),
  },
];

const reservationColumns =
  'id, action_id, capacity_kind, capacity_ref, notional, count, limit_notional, notional_window_milliseconds, limit_count, count_window_milliseconds, status, allowance_applied, created_at, resolved_at';

const usageColumns =
  'action_id, capacity_kind, capacity_ref, sequence, notional, count, above_limit, source, recorded_at';

const timestampSchema = UsageSchema.shape.recordedAt;
const windowSchema = NotionalLimitSchema.shape.windowMilliseconds;
const instantSchema = z.number().int().nonnegative();

const parseInput = <S extends z.ZodType>(
  schema: S,
  value: unknown,
  field: ReservationInputField,
): z.output<S> => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ReservationInputError({ field });
  return parsed.data;
};

const flag = (value: unknown): unknown => (value === 0 ? false : value === 1 ? true : value);

const limitFromRow = (limit: unknown, windowMilliseconds: unknown): unknown =>
  limit === null && windowMilliseconds === null ? null : { limit, windowMilliseconds };

const storedFactErrorOf = (
  fact: ReservationStoredFactError['fact'],
  id: unknown,
): ReservationStoredFactError =>
  new ReservationStoredFactError({ fact, id: typeof id === 'string' ? id : '' });

const reservationFromRow = (row: StoredRow) =>
  row.decode('reservation', (row): Reservation => {
    const parsed = ReservationSchema.safeParse({
      id: row.id,
      actionId: row.action_id,
      capacity: { kind: row.capacity_kind, ref: row.capacity_ref },
      notional: row.notional,
      count: row.count,
      notionalLimit: limitFromRow(row.limit_notional, row.notional_window_milliseconds),
      countLimit: limitFromRow(row.limit_count, row.count_window_milliseconds),
      status: row.status,
      allowanceApplied: flag(row.allowance_applied),
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
    });
    if (!parsed.success) {
      throw storedFactErrorOf('reservation', row.id);
    }
    return parsed.data;
  });

const usageFromRow = (row: StoredRow) =>
  row.decode('reservation', (row): Usage => {
    const parsed = UsageSchema.safeParse({
      actionId: row.action_id,
      capacity: { kind: row.capacity_kind, ref: row.capacity_ref },
      sequence: row.sequence,
      notional: row.notional,
      count: row.count,
      aboveLimit: flag(row.above_limit),
      source: row.source,
      recordedAt: row.recorded_at,
    });
    if (!parsed.success) {
      throw storedFactErrorOf('usage', row.action_id);
    }
    return parsed.data;
  });

const storedTotal = (
  context: TransactionContext,
  scaled: bigint,
  subject: LogSubject = {},
): Decimal => {
  try {
    return scaledToDecimal(scaled);
  } catch (cause) {
    throw cause instanceof Error ? damaged(context, 'reservation', cause, subject) : cause;
  }
};

const notEnded = `(status IS NULL OR status NOT IN (${sqlList(
  RESERVATION_STATUSES.filter((status) => status !== 'active'),
)}))`;

const limitNameFromRow = (row: StoredRow) =>
  row.decode('reservation', (row): Capacity => {
    const parsed = CapacitySchema.safeParse({ kind: row.capacity_kind, ref: row.capacity_ref });
    if (!parsed.success) throw storedFactErrorOf('usage', row.action_id);
    return parsed.data;
  });

const placeOfRow = (row: StoredRow) =>
  row.decode('reservation', (row) => {
    const actionId = ReservationActionIdSchema.safeParse(row.action_id);
    const place = { row: Number(row.place) };
    return actionId.success ? { ...place, actionId: actionId.data } : place;
  });

interface OpenLedger {
  readonly kind: 'open';
  readonly held: readonly Reservation[];
  readonly used: readonly Usage[];
}

const ledgers = transactionMemory<OpenLedger | ClosedLimits>();

const readLedger = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
): OpenLedger | ClosedLimits => {
  const unreadable: UnreadableAmount[] = [];
  const readWhole = <Fact>(
    table: UnreadableAmount['table'],
    columns: string,
    decode: (row: StoredRow) => Fact,
  ): readonly Fact[] =>
    readableAmong(
      access
        .queryRows(context, `SELECT rowid AS place, ${columns} FROM ${table} NOT INDEXED`)
        .map((row) => {
          const read = attemptRead(() => decode(row));
          if (read.kind === 'unreadable') unreadable.push({ table, ...placeOfRow(row) });
          return read;
        }),
    );
  const held = readWhole(reservationsTable, reservationColumns, reservationFromRow);
  const used = readWhole(usageTable, usageColumns, usageFromRow);
  const [first, ...rest] = unreadable;
  return first === undefined
    ? { kind: 'open', held, used }
    : { kind: 'limits_closed', unreadable: [first, ...rest] };
};

const ledgerOf = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
): OpenLedger | ClosedLimits =>
  ledgers.recall(context) ?? ledgers.keep(context, readLedger(context, access));

const write = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  sql: string,
  parameters: readonly unknown[],
): void => {
  if (ledgers.recall(context)?.kind === 'open') ledgers.forget(context);
  access.execute(context, sql, parameters);
};

const isStillUnreadable = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  { table, row }: UnreadableAmount,
): boolean => {
  const [columns, decode] =
    table === reservationsTable
      ? [reservationColumns, reservationFromRow]
      : [usageColumns, usageFromRow];
  return access
    .queryRows(context, `SELECT ${columns} FROM ${table} WHERE rowid = ?`, [row])
    .map((stored) => attemptRead(() => decode(stored)).kind === 'unreadable')
    .includes(true);
};

export const readClosedLimits = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly lastSeen?: UnreadableAmount;
  },
): ClosedLimits | null => {
  const { access, lastSeen } = input;
  if (
    ledgers.recall(context) === undefined &&
    lastSeen !== undefined &&
    isStillUnreadable(context, access, lastSeen)
  ) {
    ledgers.keep(context, { kind: 'limits_closed', unreadable: [lastSeen] });
  }
  const ledger = ledgerOf(context, access);
  return ledger.kind === 'open' ? null : ledger;
};

const isActiveFor =
  (actionId: string) =>
  (reservation: Reservation): boolean =>
    reservation.status === 'active' && reservation.actionId === actionId;

const isUnder =
  ({ kind, ref }: Capacity) =>
  ({ capacity }: { readonly capacity: Capacity }): boolean =>
    capacity.kind === kind && capacity.ref === ref;

const limitsMatch = (
  stored: NotionalLimit | CountLimit | null,
  requested: NotionalLimit | CountLimit | undefined,
): boolean =>
  stored === null
    ? requested === undefined
    : requested !== undefined &&
      stored.limit === requested.limit &&
      stored.windowMilliseconds === requested.windowMilliseconds;

const heldRequestMatches = (held: Reservation, request: ReservationRequest): boolean =>
  held.notional === request.notional &&
  held.count === request.count &&
  limitsMatch(held.notionalLimit, request.notionalLimit) &&
  limitsMatch(held.countLimit, request.countLimit);

interface ScaledTotals {
  readonly notional: bigint;
  readonly count: number;
}

const windowTotals = (
  ledger: OpenLedger,
  input: {
    readonly capacity: Capacity;
    readonly windowMilliseconds: number | null;
    readonly now: number;
    readonly excludeActionId: string | null;
  },
): ScaledTotals => {
  const { windowMilliseconds } = input;
  let notional = 0n;
  let count = 0;
  for (const used of ledger.used.filter(isUnder(input.capacity))) {
    if (
      windowMilliseconds !== null &&
      input.now - Date.parse(used.recordedAt) >= windowMilliseconds
    ) {
      continue;
    }
    notional += decimalToScaled(used.notional);
    count += used.count;
  }
  for (const held of ledger.held.filter(isUnder(input.capacity))) {
    if (held.status !== 'active' || held.actionId === input.excludeActionId) continue;
    if (!held.allowanceApplied) notional += decimalToScaled(held.notional);
    count += held.count;
  }
  return { notional, count };
};

const fitsLimits = (
  ledger: OpenLedger,
  input: {
    readonly capacity: Capacity;
    readonly notional: Decimal;
    readonly count: number;
    readonly notionalLimit: NotionalLimit | null;
    readonly countLimit: CountLimit | null;
    readonly now: number;
    readonly excludeActionId: string | null;
  },
): boolean => {
  const totalsOver = (windowMilliseconds: number | null): ScaledTotals =>
    windowTotals(ledger, {
      capacity: input.capacity,
      windowMilliseconds,
      now: input.now,
      excludeActionId: input.excludeActionId,
    });
  const { notionalLimit, countLimit } = input;
  const notionalFits =
    notionalLimit === null ||
    totalsOver(notionalLimit.windowMilliseconds).notional + decimalToScaled(input.notional) <=
      decimalToScaled(notionalLimit.limit);
  const countFits =
    countLimit === null ||
    totalsOver(countLimit.windowMilliseconds).count + input.count <= countLimit.limit;
  return notionalFits && countFits;
};

const countIn = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  sql: string,
  parameters: readonly unknown[] = [],
): number =>
  access
    .queryRows(context, sql, parameters)
    .only.column('count', 'count', z.number().int().nonnegative());

const freeSequence = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  key: readonly [actionId: string, kind: Capacity['kind'], ref: string],
): number => {
  const ofKey = `FROM ${usageTable} WHERE action_id = ? AND capacity_kind = ? AND capacity_ref = ?`;
  let sequence = countIn(context, access, `SELECT count(*) AS count ${ofKey}`, key) + 1;
  while (
    countIn(context, access, `SELECT count(*) AS count ${ofKey} AND sequence = ?`, [
      ...key,
      sequence,
    ]) > 0
  ) {
    sequence += 1;
  }
  return sequence;
};

interface UsageCharge extends ActualUsage {
  readonly capacity: Capacity;
  readonly notionalLimit: NotionalLimit | null;
  readonly countLimit: CountLimit | null;
}

const appendUsages = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  input: {
    readonly actionId: string;
    readonly charges: readonly UsageCharge[];
    readonly source: UsageSource;
    readonly countsOwnHolds: boolean;
    readonly recordedAt: string;
  },
): readonly Usage[] => {
  const { actionId, source, recordedAt } = input;
  if (input.charges.length === 0) return [];
  const ledger = ledgerOf(context, access);
  const usages = input.charges.map((charge): Usage => {
    const { capacity, notional, count } = charge;
    return {
      actionId,
      capacity,
      sequence: freeSequence(context, access, [actionId, capacity.kind, capacity.ref]),
      notional,
      count,
      aboveLimit:
        ledger.kind === 'limits_closed' ||
        !fitsLimits(ledger, {
          ...charge,
          now: Date.parse(recordedAt),
          excludeActionId: input.countsOwnHolds ? null : actionId,
        }),
      source,
      recordedAt,
    };
  });
  for (const usage of usages) {
    write(
      context,
      access,
      `INSERT INTO ${usageTable} (${usageColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        usage.actionId,
        usage.capacity.kind,
        usage.capacity.ref,
        usage.sequence,
        usage.notional,
        usage.count,
        usage.aboveLimit ? 1 : 0,
        usage.source,
        usage.recordedAt,
      ],
    );
  }
  return usages;
};

interface OwnRows {
  readonly areWhole: boolean;
  readonly held: readonly Reservation[];
  readonly used: readonly Usage[];
  readonly named: readonly Capacity[];
}

const ownRows = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  actionId: string,
): OwnRows => {
  const named = new Map<string, Capacity>();
  let areWhole = true;
  const readOwn = <Fact>(table: string, columns: string, decode: (row: StoredRow) => Fact) =>
    readableAmong(
      access
        .queryRows(context, `SELECT ${columns} FROM ${table} WHERE action_id = ? ORDER BY rowid`, [
          actionId,
        ])
        .map((row) => {
          const name = attemptRead(() => limitNameFromRow(row));
          if (name.kind === 'read') named.set(capacityKey(name.fact), name.fact);
          const read = attemptRead(() => decode(row));
          if (read.kind === 'unreadable') areWhole = false;
          return read;
        }),
    );
  const held = readOwn(reservationsTable, reservationColumns, reservationFromRow);
  const used = readOwn(usageTable, usageColumns, usageFromRow);
  return { areWhole, held, used, named: [...named.values()] };
};

const historyUnder = (own: OwnRows, capacity: Capacity): ScaledTotals => {
  const used = own.used.filter(isUnder(capacity));
  return {
    notional: used.reduce((total, usage) => total + decimalToScaled(usage.notional), 0n),
    count: used.reduce((total, usage) => total + usage.count, 0),
  };
};

export type SpentAmount =
  | ({ readonly kind: 'total' } & ActualUsage)
  | { readonly kind: 'added'; readonly notional: Decimal };

const SpentAmountSchema = z.discriminatedUnion('kind', [
  ActualUsageSchema.extend({ kind: z.literal('total') }),
  z.object({ kind: z.literal('added'), notional: ActualUsageSchema.shape.notional }).strict(),
]);

const stillUncharged = (
  context: TransactionContext,
  spent: SpentAmount,
  history: ScaledTotals,
): ActualUsage => {
  if (spent.kind === 'added') {
    return { notional: spent.notional, count: history.count === 0 ? 1 : 0 };
  }
  const notional = decimalToScaled(spent.notional) - history.notional;
  return {
    notional: storedTotal(context, notional > 0n ? notional : 0n),
    count: Math.max(spent.count - history.count, 0),
  };
};

const chargesByName = (
  context: TransactionContext,
  own: OwnRows,
  spent: SpentAmount,
): readonly UsageCharge[] =>
  own.named
    .map((capacity) => ({
      capacity,
      notionalLimit: null,
      countLimit: null,
      ...stillUncharged(context, spent, historyUnder(own, capacity)),
    }))
    .filter(({ notional, count }) => decimalToScaled(notional) > 0n || count > 0);

export const capacityTotals = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly capacity: Capacity;
    readonly windowMilliseconds: number | null;
    readonly now: number;
    readonly excludeActionId?: string;
  },
): CapacityTotals | ClosedLimits => {
  const query = {
    capacity: parseInput(CapacitySchema, input.capacity, 'capacity'),
    windowMilliseconds: parseInput(windowSchema, input.windowMilliseconds, 'windowMilliseconds'),
    now: parseInput(instantSchema, input.now, 'now'),
    excludeActionId:
      input.excludeActionId === undefined
        ? null
        : parseInput(ReservationActionIdSchema, input.excludeActionId, 'excludeActionId'),
  };
  const ledger = ledgerOf(context, input.access);
  if (ledger.kind === 'limits_closed') return ledger;
  const totals = windowTotals(ledger, query);
  return { notional: storedTotal(context, totals.notional), count: totals.count };
};

export const roomFor = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly request: ReservationRequest;
    readonly now: number;
  },
): CapacityRoom | ClosedLimits => {
  const { capacity, notional, count, notionalLimit, countLimit } = parseInput(
    ReservationRequestSchema,
    input.request,
    'requests',
  );
  const ledger = ledgerOf(context, input.access);
  if (ledger.kind === 'limits_closed') return ledger;
  return fitsLimits(ledger, {
    capacity,
    notional,
    count,
    notionalLimit: notionalLimit ?? null,
    countLimit: countLimit ?? null,
    now: parseInput(instantSchema, input.now, 'now'),
    excludeActionId: parseInput(ReservationActionIdSchema, input.actionId, 'actionId'),
  })
    ? { kind: 'fits' }
    : { kind: 'insufficient', capacity };
};

export const reserveCapacity = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly requests: readonly ReservationRequest[];
    readonly now: number;
    readonly recordedAt: string;
  },
): ReservationResult => {
  const { access } = input;
  const actionId = parseInput(ReservationActionIdSchema, input.actionId, 'actionId');
  const requests = parseInput(z.array(ReservationRequestSchema), input.requests, 'requests');
  const now = parseInput(instantSchema, input.now, 'now');
  const recordedAt = parseInput(timestampSchema, input.recordedAt, 'recordedAt');
  const keys = requests.map((request) => capacityKey(request.capacity));
  if (new Set(keys).size !== keys.length) throw new ReservationInputError({ field: 'requests' });
  if (requests.length === 0) return { kind: 'reserved', reservations: [] };
  const ledger = ledgerOf(context, access);
  if (ledger.kind === 'limits_closed') return ledger;
  const own = ledger.held.filter(isActiveFor(actionId));
  const planned: { readonly reservation: Reservation; readonly held: boolean }[] = [];
  for (const request of requests) {
    const held = own.find(isUnder(request.capacity));
    if (held !== undefined) {
      if (!heldRequestMatches(held, request)) {
        return { kind: 'insufficient', capacity: request.capacity };
      }
      planned.push({ reservation: held, held: true });
      continue;
    }
    const notionalLimit = request.notionalLimit ?? null;
    const countLimit = request.countLimit ?? null;
    if (
      !fitsLimits(ledger, {
        capacity: request.capacity,
        notional: request.notional,
        count: request.count,
        notionalLimit,
        countLimit,
        now,
        excludeActionId: null,
      })
    ) {
      return { kind: 'insufficient', capacity: request.capacity };
    }
    planned.push({
      reservation: {
        id: reservationId(`rsv_${randomBytes(16).toString('hex')}`),
        actionId,
        capacity: request.capacity,
        notional: request.notional,
        count: request.count,
        notionalLimit,
        countLimit,
        status: 'active',
        allowanceApplied: false,
        createdAt: recordedAt,
        resolvedAt: null,
      },
      held: false,
    });
  }
  for (const { reservation, held } of planned) {
    if (held) continue;
    write(
      context,
      access,
      `INSERT INTO ${reservationsTable} (${reservationColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        reservation.id,
        reservation.actionId,
        reservation.capacity.kind,
        reservation.capacity.ref,
        reservation.notional,
        reservation.count,
        reservation.notionalLimit?.limit ?? null,
        reservation.notionalLimit?.windowMilliseconds ?? null,
        reservation.countLimit?.limit ?? null,
        reservation.countLimit?.windowMilliseconds ?? null,
        reservation.status,
        0,
        reservation.createdAt,
        null,
      ],
    );
  }
  return { kind: 'reserved', reservations: planned.map(({ reservation }) => reservation) };
};

export const commitActualUsage = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly actual: ActualUsage;
    readonly recordedAt: string;
  },
): readonly Usage[] => {
  const { access } = input;
  const actionId = parseInput(ReservationActionIdSchema, input.actionId, 'actionId');
  const actual = parseInput(ActualUsageSchema, input.actual, 'actual');
  const recordedAt = parseInput(timestampSchema, input.recordedAt, 'recordedAt');
  const own = ownRows(context, access, actionId);
  const active = own.held.filter(isActiveFor(actionId));
  const usages = appendUsages(context, access, {
    actionId,
    charges: own.areWhole
      ? active.map(({ capacity, notionalLimit, countLimit }) => ({
          capacity,
          notionalLimit,
          countLimit,
          ...actual,
        }))
      : chargesByName(context, own, { kind: 'total', ...actual }),
    source: 'outcome',
    countsOwnHolds: false,
    recordedAt,
  });
  for (const reservation of active) {
    write(
      context,
      access,
      `UPDATE ${reservationsTable} SET status = 'consumed', resolved_at = ? WHERE id = ? AND status = 'active'`,
      [recordedAt, reservation.id],
    );
  }
  return usages;
};

export const chargeOpenUsage = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly spent: Decimal;
    readonly recordedAt: string;
  },
): readonly Usage[] => {
  const { access } = input;
  const actionId = parseInput(ReservationActionIdSchema, input.actionId, 'actionId');
  const spent = parseInput(ActualUsageSchema.shape.notional, input.spent, 'notional');
  const own = ownRows(context, access, actionId);
  const charges = own.areWhole
    ? own.held.filter(isActiveFor(actionId)).flatMap((reservation): readonly UsageCharge[] => {
        const covered =
          decimalToScaled(reservation.notional) + historyUnder(own, reservation.capacity).notional;
        const above = decimalToScaled(spent) - covered;
        return above > 0n
          ? [{ ...reservation, notional: storedTotal(context, above), count: 0 }]
          : [];
      })
    : chargesByName(context, own, { kind: 'total', notional: spent, count: 0 });
  return appendUsages(context, access, {
    actionId,
    charges,
    source: 'contradiction',
    countsOwnHolds: true,
    recordedAt: parseInput(timestampSchema, input.recordedAt, 'recordedAt'),
  });
};

export const chargeLateUsage = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly spent: SpentAmount;
    readonly recordedAt: string;
  },
): readonly Usage[] => {
  const { access } = input;
  const actionId = parseInput(ReservationActionIdSchema, input.actionId, 'actionId');
  const spent = parseInput(SpentAmountSchema, input.spent, 'actual');
  const own = ownRows(context, access, actionId);
  const latest = [
    ...new Map(own.held.map((held) => [capacityKey(held.capacity), held])).values(),
  ].map((reservation) => ({ reservation, history: historyUnder(own, reservation.capacity) }));
  const isCharged = ({ history }: { readonly history: ScaledTotals }): boolean =>
    history.notional > 0n || history.count > 0;
  const charges = own.areWhole
    ? (latest.some(isCharged) ? latest.filter(isCharged) : latest)
        .map(({ reservation, history }) => ({
          ...reservation,
          ...stillUncharged(context, spent, history),
        }))
        .filter(({ notional }) => decimalToScaled(notional) > 0n)
    : chargesByName(context, own, spent);
  return appendUsages(context, access, {
    actionId,
    charges,
    source: 'contradiction',
    countsOwnHolds: true,
    recordedAt: parseInput(timestampSchema, input.recordedAt, 'recordedAt'),
  });
};

export const releaseReservations = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly recordedAt: string;
  },
): number => {
  const { access } = input;
  const actionId = parseInput(ReservationActionIdSchema, input.actionId, 'actionId');
  const recordedAt = parseInput(timestampSchema, input.recordedAt, 'recordedAt');
  write(
    context,
    access,
    `UPDATE ${reservationsTable} SET status = 'released', resolved_at = ? WHERE action_id = ? AND ${notEnded}`,
    [recordedAt, actionId],
  );
  return countIn(context, access, 'SELECT changes() AS count');
};

const notApplied: UncertaintyAllowanceResult = { applied: false };

export const applyUncertaintyAllowance = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly grantId: StandingAuthorizationId;
    readonly uncertainty: UncertaintyAllowance;
    readonly uncertainSince: number;
    readonly now: number;
  },
): UncertaintyAllowanceResult => {
  const { access } = input;
  const actionId = parseInput(ReservationActionIdSchema, input.actionId, 'actionId');
  const capacity = parseInput(
    CapacitySchema,
    { kind: 'standing_authorization', ref: input.grantId },
    'grantId',
  );
  const uncertainty = parseInput(UncertaintyAllowanceSchema, input.uncertainty, 'uncertainty');
  const uncertainSince = parseInput(instantSchema, input.uncertainSince, 'uncertainSince');
  const now = parseInput(instantSchema, input.now, 'now');
  let graceMilliseconds: number;
  let bound: bigint | null;
  switch (uncertainty.kind) {
    case 'none':
      return notApplied;
    case 'bounded':
      graceMilliseconds = uncertainty.graceMilliseconds;
      bound = decimalToScaled(uncertainty.notional);
      break;
    case 'unbounded':
      graceMilliseconds = 0;
      bound = null;
      break;
    default: {
      const unexpected: never = uncertainty;
      throw new TypeError(`unsupported uncertainty allowance ${String(unexpected)}`);
    }
  }
  if (now < uncertainSince + graceMilliseconds) return notApplied;
  const ledger = ledgerOf(context, access);
  if (ledger.kind === 'limits_closed') return notApplied;
  const active = ledger.held.filter(isUnder(capacity)).filter(({ status }) => status === 'active');
  const reservation = active.find(isActiveFor(actionId));
  if (reservation === undefined || reservation.allowanceApplied) return notApplied;
  if (bound !== null) {
    const allowanceTotal = active
      .filter((candidate) => candidate.allowanceApplied)
      .reduce((total, candidate) => total + decimalToScaled(candidate.notional), 0n);
    if (allowanceTotal + decimalToScaled(reservation.notional) > bound) return notApplied;
  }
  write(
    context,
    access,
    `UPDATE ${reservationsTable} SET allowance_applied = 1 WHERE id = ? AND status = 'active' AND allowance_applied = 0`,
    [reservation.id],
  );
  return { applied: true, notional: reservation.notional };
};

const activeWhere = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  isWanted: (reservation: Reservation) => boolean,
): readonly Reservation[] | ClosedLimits => {
  const ledger = ledgerOf(context, access);
  return ledger.kind === 'limits_closed'
    ? ledger
    : ledger.held.filter((held) => held.status === 'active' && isWanted(held));
};

export const listActiveReservations = (
  context: TransactionContext,
  input: { readonly access: ReservationPersistenceAccess; readonly actionId: string },
): readonly Reservation[] | ClosedLimits =>
  activeWhere(
    context,
    input.access,
    isActiveFor(parseInput(ReservationActionIdSchema, input.actionId, 'actionId')),
  );

export const listActiveReservationsForCapacity = (
  context: TransactionContext,
  input: { readonly access: ReservationPersistenceAccess; readonly capacity: Capacity },
): readonly Reservation[] | ClosedLimits =>
  activeWhere(
    context,
    input.access,
    isUnder(parseInput(CapacitySchema, input.capacity, 'capacity')),
  );
