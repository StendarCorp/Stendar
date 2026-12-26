import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RESERVATION_PERSISTENCE_DEFINITIONS,
  applyUncertaintyAllowance,
  capacityTotals,
  commitActualUsage,
  listActiveReservations,
  listActiveReservationsForCapacity,
  releaseReservations,
  reserveCapacity,
  type ReservationPersistenceAccess,
} from '@stendar/control/authority/reservations/assembly';
import type {
  Capacity,
  CountLimit,
  Reservation,
  ReservationRequest,
  UncertaintyAllowance,
} from '@stendar/control/authority/reservations';
import { standingAuthorizationId } from '@stendar/control/authority/standing-authorizations';
import { parseDecimal, type Decimal } from '@stendar/control/contracts';
import { StoredRows, type TransactionContext } from '@stendar/control/resources';
import { assertProperty } from '../../sdk/core/tests/support/property-runs.js';
import { whileOpen } from './support/open-limits.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const START = Date.parse('2026-10-08T12:00:00.000Z');
const ACTIONS = 3;
const FRESH_ACTION = ACTIONS;
const WINDOWS = [HOUR, DAY, null] as const;

const CAPACITY_NAMES = ['grant', 'rule'] as const;
type CapacityName = (typeof CAPACITY_NAMES)[number];

const grantId = standingAuthorizationId(`sta_${'1'.repeat(32)}`);
const capacities: Readonly<Record<CapacityName, Capacity>> = {
  grant: { kind: 'standing_authorization', ref: grantId },
  rule: { kind: 'policy_rule', ref: 'daily_budget' },
};
const nameOf = (capacity: Capacity): CapacityName =>
  capacity.kind === 'standing_authorization' ? 'grant' : 'rule';
const actionId = (action: number): string => `act_${action.toString(16).repeat(32)}`;

const FRACTION_TEXT = new Map([
  [0n, ''],
  [1n, '.25'],
  [2n, '.5'],
  [3n, '.75'],
]);
const FRACTION_QUARTERS = new Map([...FRACTION_TEXT].map(([quarters, text]) => [text, quarters]));

const quarterText = (quarters: bigint): Decimal =>
  parseDecimal(`${quarters / 4n}${FRACTION_TEXT.get(quarters % 4n) ?? ''}`);

const quartersOf = (text: string): bigint => {
  const [whole = '', fraction] = text.split('.');
  const part = FRACTION_QUARTERS.get(fraction === undefined ? '' : `.${fraction}`);
  if (part === undefined) throw new Error(`${text} is not a whole number of quarters`);
  return BigInt(whole) * 4n + part;
};

interface Amount {
  readonly quarters: bigint;
  readonly count: number;
}

const amountOf = (reservation: Reservation): Amount => ({
  quarters: quartersOf(reservation.notional),
  count: reservation.count,
});

interface QuarterLimit {
  readonly quarters: bigint;
  readonly windowMilliseconds: number | null;
}

interface CapacityLimits {
  readonly notional: QuarterLimit | null;
  readonly count: CountLimit | null;
}

interface Settings {
  readonly limits: Readonly<Record<CapacityName, CapacityLimits>>;
  readonly uncertainty: UncertaintyAllowance;
}

interface ReservationShape {
  readonly capacities: readonly CapacityName[];
  readonly amount: Amount;
}

type Step =
  | ({ readonly kind: 'reserve'; readonly action: number } & ReservationShape)
  | { readonly kind: 'commit'; readonly action: number; readonly percent: number }
  | { readonly kind: 'release'; readonly action: number }
  | { readonly kind: 'uncertain'; readonly action: number }
  | { readonly kind: 'advance'; readonly milliseconds: number };

type Move =
  | Extract<Step, { readonly kind: 'reserve' | 'release' | 'advance' }>
  | { readonly kind: 'commit'; readonly action: number; readonly amount: Amount }
  | { readonly kind: 'uncertain'; readonly action: number; readonly since: number };

const requestFor = (settings: Settings, name: CapacityName, amount: Amount): ReservationRequest => {
  const { notional, count: countLimit } = settings.limits[name];
  return {
    capacity: capacities[name],
    notional: quarterText(amount.quarters),
    count: amount.count,
    ...(notional === null
      ? {}
      : {
          notionalLimit: {
            limit: quarterText(notional.quarters),
            windowMilliseconds: notional.windowMilliseconds,
          },
        }),
    ...(countLimit === null ? {} : { countLimit }),
  };
};

interface Ledger {
  readonly context: TransactionContext;
  readonly access: ReservationPersistenceAccess;
  now: number;
}

const sqlValues = (parameters: readonly unknown[]): SQLInputValue[] =>
  parameters.map((value) => {
    if (
      value === null ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      typeof value === 'string'
    ) {
      return value;
    }
    throw new TypeError(`unsupported SQL parameter ${typeof value}`);
  });

const withLedger = <A>(run: (ledger: Ledger) => A): A => {
  const database = new DatabaseSync(':memory:');
  const statements = new Map<string, StatementSync>();
  const statement = (sql: string): StatementSync => {
    const cached = statements.get(sql);
    if (cached !== undefined) return cached;
    const prepared = database.prepare(sql);
    statements.set(sql, prepared);
    return prepared;
  };
  const access: ReservationPersistenceAccess = {
    queryRows: (transaction, sql, parameters = []) =>
      new StoredRows(transaction, statement(sql).all(...sqlValues(parameters))),
    execute: (_context, sql, parameters = []) => {
      statement(sql).run(...sqlValues(parameters));
    },
  };
  try {
    for (const definition of RESERVATION_PERSISTENCE_DEFINITIONS) {
      database.exec(definition.createStatement);
    }
    return run({ context: {} as TransactionContext, access, now: START });
  } finally {
    database.close();
  }
};

const activeReservations = (ledger: Ledger, action: number): readonly Reservation[] =>
  whileOpen(
    listActiveReservations(ledger.context, {
      access: ledger.access,
      actionId: actionId(action),
    }),
  );

const totalsOf = (
  ledger: Ledger,
  name: CapacityName,
  windowMilliseconds: number | null,
  input: { readonly now?: number; readonly excludeAction?: number } = {},
): Amount => {
  const totals = whileOpen(
    capacityTotals(ledger.context, {
      access: ledger.access,
      capacity: capacities[name],
      windowMilliseconds,
      now: input.now ?? ledger.now,
      ...(input.excludeAction === undefined
        ? {}
        : { excludeActionId: actionId(input.excludeAction) }),
    }),
  );
  return { quarters: quartersOf(totals.notional), count: totals.count };
};

const exemptQuarters = (ledger: Ledger): bigint =>
  whileOpen(
    listActiveReservationsForCapacity(ledger.context, {
      access: ledger.access,
      capacity: capacities.grant,
    }),
  )
    .filter((reservation) => reservation.allowanceApplied)
    .reduce((total, reservation) => total + quartersOf(reservation.notional), 0n);

const heldGrantOrders = (ledger: Ledger): number =>
  whileOpen(
    listActiveReservationsForCapacity(ledger.context, {
      access: ledger.access,
      capacity: capacities.grant,
    }),
  ).reduce((total, reservation) => total + reservation.count, 0);

const planMove = (ledger: Ledger, step: Step): Move => {
  switch (step.kind) {
    case 'commit': {
      const amounts = activeReservations(ledger, step.action).map(amountOf);
      if (amounts.length === 0) {
        return { kind: 'commit', action: step.action, amount: { quarters: 0n, count: 0 } };
      }
      const fewestQuarters = amounts
        .map((amount) => amount.quarters)
        .reduce((least, quarters) => (quarters < least ? quarters : least));
      const fewestCount = Math.min(...amounts.map((amount) => amount.count));
      return {
        kind: 'commit',
        action: step.action,
        amount: {
          quarters: (fewestQuarters * BigInt(step.percent)) / 100n,
          count: Math.floor((fewestCount * step.percent) / 100),
        },
      };
    }
    case 'uncertain': {
      const grant = activeReservations(ledger, step.action).find(
        (reservation) => nameOf(reservation.capacity) === 'grant',
      );
      return {
        kind: 'uncertain',
        action: step.action,
        since: grant === undefined ? ledger.now : Date.parse(grant.createdAt),
      };
    }
    case 'reserve':
    case 'release':
    case 'advance':
      return step;
  }
};

const applyToLedger = (ledger: Ledger, settings: Settings, move: Move): unknown => {
  const { access, context } = ledger;
  const recordedAt = new Date(ledger.now).toISOString();
  switch (move.kind) {
    case 'reserve': {
      const result = reserveCapacity(context, {
        access,
        actionId: actionId(move.action),
        requests: move.capacities.map((name) => requestFor(settings, name, move.amount)),
        now: ledger.now,
        recordedAt,
      });
      const outcome = whileOpen(result);
      return outcome.kind === 'reserved' ? 'reserved' : `no room in ${nameOf(outcome.capacity)}`;
    }
    case 'commit':
      return commitActualUsage(context, {
        access,
        actionId: actionId(move.action),
        actual: { notional: quarterText(move.amount.quarters), count: move.amount.count },
        recordedAt,
      }).map((usage) => `${nameOf(usage.capacity)} ${usage.aboveLimit ? 'above' : 'within'} limit`);
    case 'release':
      return releaseReservations(context, {
        access,
        actionId: actionId(move.action),
        recordedAt,
      });
    case 'uncertain':
      return applyUncertaintyAllowance(context, {
        access,
        actionId: actionId(move.action),
        grantId,
        uncertainty: settings.uncertainty,
        uncertainSince: move.since,
        now: ledger.now,
      }).applied;
    case 'advance':
      ledger.now += move.milliseconds;
      return ledger.now;
  }
};

const runSteps = (
  ledger: Ledger,
  settings: Settings,
  steps: readonly Step[],
  check: (move: Move, outcome: unknown) => void = () => undefined,
): void => {
  for (const step of steps) {
    const move = planMove(ledger, step);
    check(move, applyToLedger(ledger, settings, move));
  }
};

interface ModelReservation {
  readonly action: number;
  readonly name: CapacityName;
  readonly amount: Amount;
  readonly since: number;
  readonly exempt: boolean;
}

interface ModelSpend {
  readonly name: CapacityName;
  readonly amount: Amount;
  readonly at: number;
}

interface Model {
  now: number;
  reservations: readonly ModelReservation[];
  spends: readonly ModelSpend[];
}

const modelTotals = (
  model: Model,
  name: CapacityName,
  windowMilliseconds: number | null,
): Amount => {
  const spends = model.spends.filter(
    (spend) =>
      spend.name === name &&
      (windowMilliseconds === null || model.now - spend.at < windowMilliseconds),
  );
  const held = model.reservations.filter((reservation) => reservation.name === name);
  const heldWithoutAllowance = held.filter((reservation) => !reservation.exempt);
  return {
    quarters: [...spends, ...heldWithoutAllowance].reduce(
      (total, entry) => total + entry.amount.quarters,
      0n,
    ),
    count: [...spends, ...held].reduce((total, entry) => total + entry.amount.count, 0),
  };
};

const modelFits = (
  model: Model,
  settings: Settings,
  name: CapacityName,
  amount: Amount,
): boolean => {
  const { notional, count } = settings.limits[name];
  return (
    (notional === null ||
      modelTotals(model, name, notional.windowMilliseconds).quarters + amount.quarters <=
        notional.quarters) &&
    (count === null ||
      modelTotals(model, name, count.windowMilliseconds).count + amount.count <= count.limit)
  );
};

const applyToModel = (model: Model, settings: Settings, move: Move): unknown => {
  const ofAction = (reservation: ModelReservation): boolean =>
    'action' in move && reservation.action === move.action;
  switch (move.kind) {
    case 'reserve': {
      for (const name of move.capacities) {
        const current = model.reservations.find((held) => ofAction(held) && held.name === name);
        const room =
          current === undefined
            ? modelFits(model, settings, name, move.amount)
            : current.amount.quarters === move.amount.quarters &&
              current.amount.count === move.amount.count;
        if (!room) return `no room in ${name}`;
      }
      const added = move.capacities
        .filter((name) => !model.reservations.some((held) => ofAction(held) && held.name === name))
        .map((name) => ({
          action: move.action,
          name,
          amount: move.amount,
          since: model.now,
          exempt: false,
        }));
      model.reservations = [...model.reservations, ...added];
      return 'reserved';
    }
    case 'commit':
      return model.reservations.filter(ofAction).map((consumed) => {
        model.reservations = model.reservations.filter((other) => other !== consumed);
        const within = modelFits(model, settings, consumed.name, move.amount);
        model.spends = [
          ...model.spends,
          { name: consumed.name, amount: move.amount, at: model.now },
        ];
        return `${consumed.name} ${within ? 'within' : 'above'} limit`;
      });
    case 'release': {
      const released = model.reservations.filter(ofAction);
      model.reservations = model.reservations.filter((held) => !ofAction(held));
      return released.length;
    }
    case 'uncertain': {
      const allowance = settings.uncertainty;
      const uncertain = model.reservations.find((held) => ofAction(held) && held.name === 'grant');
      if (uncertain === undefined || uncertain.exempt || allowance.kind === 'none') return false;
      if (allowance.kind === 'bounded') {
        if (model.now < uncertain.since + allowance.graceMilliseconds) return false;
        const exempt = model.reservations
          .filter((held) => held.exempt)
          .reduce((total, held) => total + held.amount.quarters, 0n);
        if (exempt + uncertain.amount.quarters > quartersOf(allowance.notional)) return false;
      }
      model.reservations = model.reservations.map((held) =>
        held === uncertain ? { ...uncertain, exempt: true } : held,
      );
      return true;
    }
    case 'advance':
      model.now += move.milliseconds;
      return model.now;
  }
};

const describeTotals = (
  totalsFor: (name: CapacityName, windowMilliseconds: number | null) => Amount,
): readonly string[] =>
  CAPACITY_NAMES.flatMap((name) =>
    WINDOWS.map((windowMilliseconds) => {
      const span = windowMilliseconds === null ? 'all time' : `${windowMilliseconds} ms`;
      const totals = totalsFor(name, windowMilliseconds);
      return `${name} over ${span}: ${quarterText(totals.quarters)} notional, ${totals.count} orders`;
    }),
  );

const describeReservation = (reservation: {
  readonly action: number;
  readonly name: CapacityName;
  readonly amount: Amount;
  readonly exempt: boolean;
}): string =>
  `action ${reservation.action} reserves ${reservation.name}: ${quarterText(reservation.amount.quarters)} notional, ${reservation.amount.count} orders${reservation.exempt ? ', allowance applied' : ''}`;

const actionNumbers = Array.from({ length: ACTIONS }, (_, action) => action);

const ledgerTotals = (ledger: Ledger): readonly string[] =>
  describeTotals((name, windowMilliseconds) => totalsOf(ledger, name, windowMilliseconds));

const observeLedger = (ledger: Ledger): readonly string[] => [
  ...ledgerTotals(ledger),
  ...actionNumbers.flatMap((action) =>
    activeReservations(ledger, action).map((reservation) =>
      describeReservation({
        action,
        name: nameOf(reservation.capacity),
        amount: amountOf(reservation),
        exempt: reservation.allowanceApplied,
      }),
    ),
  ),
];

const observeModel = (model: Model): readonly string[] => [
  ...describeTotals((name, windowMilliseconds) => modelTotals(model, name, windowMilliseconds)),
  ...actionNumbers.flatMap((action) =>
    model.reservations.filter((held) => held.action === action).map(describeReservation),
  ),
];

const windowLength = fc.constantFrom(...WINDOWS);
const quarterLimit = fc.record({
  quarters: fc.bigInt({ min: 0n, max: 48n }),
  windowMilliseconds: windowLength,
});
const countLimit = fc.record({
  limit: fc.integer({ min: 0, max: 6 }),
  windowMilliseconds: windowLength,
});
const capacityLimits = fc.record({
  notional: fc.option(quarterLimit, { nil: null }),
  count: fc.option(countLimit, { nil: null }),
});
const noAllowance = fc.constant<UncertaintyAllowance>({ kind: 'none' });
const boundedAllowance = fc.record({
  kind: fc.constant('bounded' as const),
  notional: fc.bigInt({ min: 0n, max: 24n }).map(quarterText),
  graceMilliseconds: fc.constantFrom(0, HOUR, DAY),
});
const anyAllowance = fc.oneof(
  noAllowance,
  boundedAllowance,
  fc.constant<UncertaintyAllowance>({ kind: 'unbounded' }),
);

const settingsWith = (
  uncertainty: fc.Arbitrary<UncertaintyAllowance>,
  grantLimits: fc.Arbitrary<CapacityLimits> = capacityLimits,
): fc.Arbitrary<Settings> =>
  fc.record({ limits: fc.record({ grant: grantLimits, rule: capacityLimits }), uncertainty });

const anyAction = fc.integer({ min: 0, max: ACTIONS - 1 });

const reservationShape: fc.Arbitrary<ReservationShape> = fc.record({
  capacities: fc.shuffledSubarray([...CAPACITY_NAMES], { minLength: 1 }),
  amount: fc.record({
    quarters: fc.bigInt({ min: 0n, max: 20n }),
    count: fc.integer({ min: 0, max: 3 }),
  }),
});

const stepsWith = (
  maxPercent: number,
  options: { readonly size?: fc.SizeForArbitrary; readonly extra?: fc.Arbitrary<Step> } = {},
): fc.Arbitrary<Step[]> => {
  const { size = 'small', extra } = options;
  const steps: fc.WeightedArbitrary<Step>[] = [
    {
      weight: 4,
      arbitrary: fc
        .tuple(anyAction, reservationShape)
        .map(([action, shape]) => ({ kind: 'reserve' as const, action, ...shape })),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('commit' as const),
        action: anyAction,
        percent: fc.integer({ min: 0, max: maxPercent }),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant('release' as const), action: anyAction }),
    },
    {
      weight: 2,
      arbitrary: fc.record({ kind: fc.constant('uncertain' as const), action: anyAction }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('advance' as const),
        milliseconds: fc.oneof(
          fc.constantFrom(1, HOUR - 1, HOUR, DAY - 1, DAY),
          fc.integer({ min: 0, max: HOUR }),
          fc.integer({ min: 0, max: DAY }),
        ),
      }),
    },
  ];
  if (extra !== undefined) steps.push({ weight: 2, arbitrary: extra });
  return fc.array(fc.oneof(...steps), { maxLength: 40, size });
};

const grantReservesAndUnknownOutcomes: fc.Arbitrary<Step[]> = fc.array(
  fc.oneof(
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('reserve' as const),
        action: anyAction,
        capacities: fc.constant<CapacityName[]>(['grant']),
        amount: fc.record({
          quarters: fc.bigInt({ min: 0n, max: 20n }),
          count: fc.integer({ min: 1, max: 3 }),
        }),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({ kind: fc.constant('uncertain' as const), action: anyAction }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant('release' as const), action: anyAction }),
    },
  ),
  { maxLength: 24 },
);

const reserveFresh = (ledger: Ledger, settings: Settings, shape: ReservationShape): unknown =>
  applyToLedger(ledger, settings, { kind: 'reserve', action: FRESH_ACTION, ...shape });

const shrinkingTimeout = { timeout: 60_000 };

describe('reservation and limit properties', shrinkingTimeout, () => {
  it('agrees with the reference model after every step', () => {
    assertProperty(
      fc.property(
        settingsWith(anyAllowance),
        stepsWith(150, { size: 'medium' }),
        (settings, steps) => {
          withLedger((ledger) => {
            const model: Model = { now: START, reservations: [], spends: [] };
            runSteps(ledger, settings, steps, (move, outcome) => {
              expect(outcome, fc.stringify(move)).toEqual(applyToModel(model, settings, move));
              expect(observeLedger(ledger), fc.stringify(move)).toEqual(observeModel(model));
            });
          });
        },
      ),
    );
  });

  it('never lets committed plus reserved spend exceed a limit without an uncertainty allowance', () => {
    assertProperty(
      fc.property(settingsWith(noAllowance), stepsWith(100), (settings, steps) => {
        withLedger((ledger) => {
          runSteps(ledger, settings, steps, () => {
            for (const name of CAPACITY_NAMES) {
              const { notional, count } = settings.limits[name];
              if (notional !== null) {
                expect(
                  totalsOf(ledger, name, notional.windowMilliseconds).quarters,
                ).toBeLessThanOrEqual(notional.quarters);
              }
              if (count !== null) {
                expect(totalsOf(ledger, name, count.windowMilliseconds).count).toBeLessThanOrEqual(
                  count.limit,
                );
              }
            }
          });
        });
      }),
    );
  });

  it('never lets a grant spend more than its limit plus its bounded uncertainty allowance', () => {
    assertProperty(
      fc.property(
        quarterLimit,
        fc.option(countLimit, { nil: null }),
        capacityLimits,
        boundedAllowance,
        stepsWith(100),
        (grantNotional, grantCount, rule, uncertainty, steps) => {
          const settings: Settings = {
            limits: { grant: { notional: grantNotional, count: grantCount }, rule },
            uncertainty,
          };
          withLedger((ledger) => {
            runSteps(ledger, settings, steps, () => {
              const exposure =
                totalsOf(ledger, 'grant', grantNotional.windowMilliseconds).quarters +
                exemptQuarters(ledger);
              expect(exposure).toBeLessThanOrEqual(
                grantNotional.quarters + quartersOf(uncertainty.notional),
              );
            });
          });
        },
      ),
    );
  });

  it('never lets a grant hold more orders than its count limit, whatever uncertainty allowance applies', () => {
    assertProperty(
      fc.property(
        countLimit,
        capacityLimits,
        fc.oneof(
          boundedAllowance.map((allowance) => ({ ...allowance, graceMilliseconds: 0 })),
          fc.constant<UncertaintyAllowance>({ kind: 'unbounded' }),
        ),
        grantReservesAndUnknownOutcomes,
        (grantCount, rule, uncertainty, steps) => {
          const settings: Settings = {
            limits: { grant: { notional: null, count: grantCount }, rule },
            uncertainty,
          };
          withLedger((ledger) => {
            runSteps(ledger, settings, steps, () => {
              expect(heldGrantOrders(ledger)).toBeLessThanOrEqual(grantCount.limit);
              expect(
                totalsOf(ledger, 'grant', grantCount.windowMilliseconds).count,
              ).toBeLessThanOrEqual(grantCount.limit);
            });
          });
        },
      ),
    );
  });

  it('returns exactly what a released reservation took', () => {
    assertProperty(
      fc.property(
        settingsWith(anyAllowance),
        stepsWith(150),
        reservationShape,
        (settings, steps, shape) => {
          withLedger((ledger) => {
            runSteps(ledger, settings, steps);
            const before = ledgerTotals(ledger);
            fc.pre(reserveFresh(ledger, settings, shape) === 'reserved');
            applyToLedger(ledger, settings, { kind: 'release', action: FRESH_ACTION });
            expect(ledgerTotals(ledger)).toEqual(before);
          });
        },
      ),
    );
  });

  it('takes nothing for a reservation it refuses', () => {
    assertProperty(
      fc.property(
        settingsWith(anyAllowance),
        stepsWith(150),
        reservationShape,
        (settings, steps, shape) => {
          withLedger((ledger) => {
            runSteps(ledger, settings, steps);
            const before = ledgerTotals(ledger);
            fc.pre(reserveFresh(ledger, settings, shape) !== 'reserved');
            expect(ledgerTotals(ledger)).toEqual(before);
            expect(activeReservations(ledger, FRESH_ACTION)).toEqual([]);
          });
        },
      ),
    );
  });

  it('counts committed spend inside its rolling window and forgets it once the window passes', () => {
    const window = fc.constantFrom(HOUR, DAY);
    const elapsed = (length: number) =>
      fc.oneof(
        fc.constantFrom(0, 1, length - 1, length, length + 1),
        fc.integer({ min: 0, max: 2 * length }),
      );
    assertProperty(
      fc.property(
        settingsWith(anyAllowance),
        stepsWith(150),
        window.chain((length) => fc.tuple(fc.constant(length), elapsed(length))),
        fc.bigInt({ min: 0n, max: 20n }),
        fc.bigInt({ min: 0n, max: 100n }),
        (settings, steps, [length, later], quarters, percent) => {
          withLedger((ledger) => {
            runSteps(ledger, settings, steps);
            const unlimited: Settings = {
              ...settings,
              limits: { ...settings.limits, grant: { notional: null, count: null } },
            };
            reserveFresh(ledger, unlimited, {
              capacities: ['grant'],
              amount: { quarters, count: 1 },
            });
            const queryAt = { now: ledger.now + later };
            const before = totalsOf(ledger, 'grant', length, queryAt);
            const spent = (quarters * percent) / 100n;
            applyToLedger(ledger, unlimited, {
              kind: 'commit',
              action: FRESH_ACTION,
              amount: { quarters: spent, count: 1 },
            });
            const after = totalsOf(ledger, 'grant', length, queryAt);
            const counted = later < length;
            expect(after.quarters - before.quarters).toBe((counted ? spent : 0n) - quarters);
            expect(after.count - before.count).toBe((counted ? 1 : 0) - 1);
          });
        },
      ),
    );
  });

  it('keeps the reservation of an action whose outcome is unknown', () => {
    const uncertainFresh = fc.constant<Step>({ kind: 'uncertain', action: FRESH_ACTION });
    const withoutAllowanceMark = (reservations: readonly Reservation[]) =>
      reservations.map((reservation) => ({ ...reservation, allowanceApplied: false }));
    assertProperty(
      fc.property(
        settingsWith(anyAllowance),
        reservationShape,
        stepsWith(150, { extra: uncertainFresh }),
        (settings, shape, steps) => {
          withLedger((ledger) => {
            fc.pre(reserveFresh(ledger, settings, shape) === 'reserved');
            const kept = activeReservations(ledger, FRESH_ACTION);
            runSteps(ledger, settings, steps);
            const now = activeReservations(ledger, FRESH_ACTION);
            expect(withoutAllowanceMark(now)).toEqual(withoutAllowanceMark(kept));
            for (const reservation of now) {
              const name = nameOf(reservation.capacity);
              const counted = totalsOf(ledger, name, null);
              const without = totalsOf(ledger, name, null, { excludeAction: FRESH_ACTION });
              const expected = reservation.allowanceApplied
                ? { quarters: 0n, count: shape.amount.count }
                : shape.amount;
              expect({
                quarters: counted.quarters - without.quarters,
                count: counted.count - without.count,
              }).toEqual(expected);
            }
          });
        },
      ),
    );
  });
});
