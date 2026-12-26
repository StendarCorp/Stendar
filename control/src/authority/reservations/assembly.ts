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
  damaged,
  storedColumn,
  storedRecord,
  type LogSubject,
  type StoredRow,
  type StoredRows,
  type TransactionContext,
  attemptRead,
} from '../../resources/index.js';
import type { StandingAuthorizationId } from '../standing-authorizations/index.js';
import {
  ActualUsageSchema,
  CAPABILITY_CONTROL_CAPACITY_LIMITS,
  CAPACITY_KINDS,
  CapacitySchema,
  CountLimitSchema,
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
  type CapacityTotals,
  type CountLimit,
  type NotionalLimit,
  type Reservation,
  type ReservationInputField,
  type ReservationRequest,
  type ReservationResult,
  type ReservationStatus,
  type UncertaintyAllowance,
  type UncertaintyAllowanceResult,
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

const reservationFromRow = storedRecord('reservation', (row): Reservation => {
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

const usageFromRow = storedRecord('reservation', (row): Usage => {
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

const activeForAction = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  actionId: string,
): readonly Reservation[] =>
  access
    .queryRows(
      context,
      `SELECT ${reservationColumns} FROM ${reservationsTable} WHERE action_id = ? AND ${countsAsActive} ORDER BY rowid`,
      [actionId],
    )
    .allOrNone(reservationFromRow);

const countsAsActive = `(status = 'active' OR status IS NULL OR status NOT IN (${sqlList(RESERVATION_STATUSES)}))`;

const hasNoLimitName = `(typeof(capacity_ref) <> 'text' OR length(CAST(capacity_ref AS BLOB)) <> length(capacity_ref) OR coalesce(${namedCapacity}, 0) = 0)`;

const countsFor = `((capacity_kind = ? AND capacity_ref = ?) OR ${hasNoLimitName})`;

interface CountedAmount {
  readonly actionId: string;
  readonly notional: Decimal;
  readonly count: number;
  readonly allowanceApplied: boolean;
  readonly recordedAt: string | null;
}

const limitNameFromRow = storedRecord('limit name', (row): Capacity => {
  const parsed = CapacitySchema.safeParse({ kind: row.capacity_kind, ref: row.capacity_ref });
  if (!parsed.success) throw storedFactErrorOf('usage', row.action_id);
  return parsed.data;
});

const AmountWithoutLimitNameSchema = ActualUsageSchema.extend({
  actionId: ReservationActionIdSchema,
  allowanceApplied: ReservationSchema.shape.allowanceApplied,
  recordedAt: timestampSchema.nullable(),
});

const amountWithoutLimitName = storedRecord('reservation', (row): CountedAmount => {
  const parsed = AmountWithoutLimitNameSchema.safeParse({
    actionId: row.action_id,
    notional: row.notional,
    count: row.count,
    allowanceApplied: flag(row.allowance_applied ?? 0),
    recordedAt: row.recorded_at ?? null,
  });
  if (!parsed.success) throw storedFactErrorOf('usage', row.action_id);
  return parsed.data;
});

const amountsIn = (
  rows: StoredRows,
  whole: (row: StoredRow) => CountedAmount,
): readonly CountedAmount[] =>
  rows.allOrNone((row) =>
    attemptRead(() => limitNameFromRow(row)).kind === 'read'
      ? whole(row)
      : amountWithoutLimitName(row),
  );

const amountsHeld = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  capacity: Capacity,
): readonly CountedAmount[] =>
  amountsIn(
    access.queryRows(
      context,
      `SELECT ${reservationColumns} FROM ${reservationsTable} WHERE ${countsFor} AND ${countsAsActive} ORDER BY rowid`,
      [capacity.kind, capacity.ref],
    ),
    (row) => ({ ...reservationFromRow(row), recordedAt: null }),
  );

const amountsUsed = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  capacity: Capacity,
): readonly CountedAmount[] =>
  amountsIn(
    access.queryRows(context, `SELECT ${usageColumns} FROM ${usageTable} WHERE ${countsFor}`, [
      capacity.kind,
      capacity.ref,
    ]),
    (row) => ({ ...usageFromRow(row), allowanceApplied: false }),
  );

const heldReservation = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  actionId: string,
  capacity: Capacity,
): Reservation | null =>
  activeForAction(context, access, actionId).find(
    (reservation) => capacityKey(reservation.capacity) === capacityKey(capacity),
  ) ?? null;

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
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  input: {
    readonly capacity: Capacity;
    readonly windowMilliseconds: number | null;
    readonly now: number;
    readonly excludeActionId: string | null;
  },
): ScaledTotals => {
  let notional = 0n;
  let count = 0;
  for (const used of amountsUsed(context, access, input.capacity)) {
    if (
      input.windowMilliseconds !== null &&
      used.recordedAt !== null &&
      input.now - Date.parse(used.recordedAt) >= input.windowMilliseconds
    ) {
      continue;
    }
    notional += decimalToScaled(used.notional);
    count += used.count;
  }
  for (const held of amountsHeld(context, access, input.capacity)) {
    if (held.actionId === input.excludeActionId) continue;
    if (!held.allowanceApplied) notional += decimalToScaled(held.notional);
    count += held.count;
  }
  return { notional, count };
};

const fitsLimits = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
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
    windowTotals(context, access, {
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

const appendUsage = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  input: {
    readonly actionId: string;
    readonly capacity: Capacity;
    readonly notional: Decimal;
    readonly count: number;
    readonly notionalLimit: NotionalLimit | null;
    readonly countLimit: CountLimit | null;
    readonly source: UsageSource;
    readonly recordedAt: string;
  },
): Usage => {
  const fits = attemptRead(() =>
    fitsLimits(context, access, {
      ...input,
      now: Date.parse(input.recordedAt),
      excludeActionId: null,
    }),
  );
  const aboveLimit = fits.kind === 'unreadable' || !fits.fact;
  const next = access
    .queryRows(
      context,
      `SELECT coalesce(max(sequence), 0) + 1 AS next FROM ${usageTable} WHERE action_id = ? AND capacity_kind = ? AND capacity_ref = ?`,
      [input.actionId, input.capacity.kind, input.capacity.ref],
    )
    .only(storedColumn('count', 'next', z.number().int()));
  const usage: Usage = {
    actionId: input.actionId,
    capacity: input.capacity,
    sequence: next,
    notional: input.notional,
    count: input.count,
    aboveLimit,
    source: input.source,
    recordedAt: input.recordedAt,
  };
  access.execute(
    context,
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
  return usage;
};

const resolveActive = (
  context: TransactionContext,
  access: ReservationPersistenceAccess,
  reservation: Reservation,
  status: Exclude<ReservationStatus, 'active'>,
  resolvedAt: string,
): Reservation => {
  access.execute(
    context,
    `UPDATE ${reservationsTable} SET status = ?, resolved_at = ? WHERE id = ? AND status = 'active'`,
    [status, resolvedAt, reservation.id],
  );
  return { ...reservation, status, resolvedAt };
};

export const capacityTotals = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly capacity: Capacity;
    readonly windowMilliseconds: number | null;
    readonly now: number;
    readonly excludeActionId?: string;
  },
): CapacityTotals => {
  const totals = windowTotals(context, input.access, {
    capacity: parseInput(CapacitySchema, input.capacity, 'capacity'),
    windowMilliseconds: parseInput(windowSchema, input.windowMilliseconds, 'windowMilliseconds'),
    now: parseInput(instantSchema, input.now, 'now'),
    excludeActionId:
      input.excludeActionId === undefined
        ? null
        : parseInput(ReservationActionIdSchema, input.excludeActionId, 'excludeActionId'),
  });
  return { notional: storedTotal(context, totals.notional), count: totals.count };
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
  const planned: { readonly reservation: Reservation; readonly held: boolean }[] = [];
  for (const request of requests) {
    const held = heldReservation(context, access, actionId, request.capacity);
    if (held !== null) {
      if (!heldRequestMatches(held, request)) {
        return { kind: 'insufficient', capacity: request.capacity };
      }
      planned.push({ reservation: held, held: true });
      continue;
    }
    const notionalLimit = request.notionalLimit ?? null;
    const countLimit = request.countLimit ?? null;
    if (
      !fitsLimits(context, access, {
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
    access.execute(
      context,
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
  return activeForAction(context, access, actionId).map((reservation) => {
    resolveActive(context, access, reservation, 'consumed', recordedAt);
    return appendUsage(context, access, {
      actionId,
      capacity: reservation.capacity,
      notional: actual.notional,
      count: actual.count,
      notionalLimit: reservation.notionalLimit,
      countLimit: reservation.countLimit,
      source: 'outcome',
      recordedAt,
    });
  });
};

export const releaseReservations = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly recordedAt: string;
  },
): readonly Reservation[] => {
  const { access } = input;
  const actionId = parseInput(ReservationActionIdSchema, input.actionId, 'actionId');
  const recordedAt = parseInput(timestampSchema, input.recordedAt, 'recordedAt');
  access.execute(
    context,
    `UPDATE ${reservationsTable} SET status = 'released', resolved_at = ? WHERE action_id = ? AND ${countsAsActive} AND ${hasNoLimitName}`,
    [recordedAt, actionId],
  );
  return activeForAction(context, access, actionId).map((reservation) =>
    resolveActive(context, access, reservation, 'released', recordedAt),
  );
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
  const reservation = heldReservation(context, access, actionId, capacity);
  if (reservation === null || reservation.allowanceApplied) return notApplied;
  if (now < uncertainSince + graceMilliseconds) return notApplied;
  if (bound !== null) {
    const allowanceTotal = amountsHeld(context, access, capacity)
      .filter((candidate) => candidate.allowanceApplied)
      .reduce((total, candidate) => total + decimalToScaled(candidate.notional), 0n);
    if (allowanceTotal + decimalToScaled(reservation.notional) > bound) return notApplied;
  }
  access.execute(
    context,
    `UPDATE ${reservationsTable} SET allowance_applied = 1 WHERE id = ? AND status = 'active' AND allowance_applied = 0`,
    [reservation.id],
  );
  return { applied: true };
};

export const recordContradictingUsage = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly capacity: Capacity;
    readonly notional: Decimal;
    readonly count: number;
    readonly notionalLimit?: NotionalLimit;
    readonly countLimit?: CountLimit;
    readonly recordedAt: string;
  },
): Usage => {
  return appendUsage(context, input.access, {
    actionId: parseInput(ReservationActionIdSchema, input.actionId, 'actionId'),
    capacity: parseInput(CapacitySchema, input.capacity, 'capacity'),
    notional: parseInput(ActualUsageSchema.shape.notional, input.notional, 'notional'),
    count: parseInput(ActualUsageSchema.shape.count, input.count, 'count'),
    notionalLimit:
      parseInput(NotionalLimitSchema.optional(), input.notionalLimit, 'notionalLimit') ?? null,
    countLimit: parseInput(CountLimitSchema.optional(), input.countLimit, 'countLimit') ?? null,
    source: 'contradiction',
    recordedAt: parseInput(timestampSchema, input.recordedAt, 'recordedAt'),
  });
};

export const listActiveReservations = (
  context: TransactionContext,
  input: { readonly access: ReservationPersistenceAccess; readonly actionId: string },
): readonly Reservation[] =>
  activeForAction(
    context,
    input.access,
    parseInput(ReservationActionIdSchema, input.actionId, 'actionId'),
  );

export const listReservationsForAction = (
  context: TransactionContext,
  input: { readonly access: ReservationPersistenceAccess; readonly actionId: string },
): readonly Reservation[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${reservationColumns} FROM ${reservationsTable} WHERE action_id = ? ORDER BY rowid`,
      [parseInput(ReservationActionIdSchema, input.actionId, 'actionId')],
    )
    .allOrNone(reservationFromRow);

export const sumUsageForAction = (
  context: TransactionContext,
  input: {
    readonly access: ReservationPersistenceAccess;
    readonly actionId: string;
    readonly capacity: Capacity;
  },
): CapacityTotals => {
  const actionId = parseInput(ReservationActionIdSchema, input.actionId, 'actionId');
  const capacity = parseInput(CapacitySchema, input.capacity, 'capacity');
  const usages = input.access
    .queryRows(
      context,
      `SELECT ${usageColumns} FROM ${usageTable} WHERE action_id = ? AND capacity_kind = ? AND capacity_ref = ?`,
      [actionId, capacity.kind, capacity.ref],
    )
    .allOrNone(usageFromRow);
  return {
    notional: storedTotal(
      context,
      usages.reduce((total, usage) => total + decimalToScaled(usage.notional), 0n),
      { actionId },
    ),
    count: usages.reduce((total, usage) => total + usage.count, 0),
  };
};

export const listActiveReservationsForCapacity = (
  context: TransactionContext,
  input: { readonly access: ReservationPersistenceAccess; readonly capacity: Capacity },
): readonly Reservation[] => {
  const capacity = parseInput(CapacitySchema, input.capacity, 'capacity');
  return input.access
    .queryRows(
      context,
      `SELECT ${reservationColumns} FROM ${reservationsTable} WHERE capacity_kind = ? AND capacity_ref = ? AND ${countsAsActive} ORDER BY rowid`,
      [capacity.kind, capacity.ref],
    )
    .allOrNone(reservationFromRow);
};
