import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  areClosedLimits,
  type CapacityTotals,
  type ClosedLimits,
} from '@stendar/control/authority/reservations';
import * as assembly from '@stendar/control/authority/reservations/assembly';
import {
  removeFinancialDatabases,
  withFinancialDatabase,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { callSitesIn } from '../../../../control/tests/support/call-sites.js';
import { functionsOf } from '../../../../control/tests/support/recorded-calls.js';
import { repositoryRoot } from './composition-harness.js';
import {
  COMMON_STEPS,
  FILL_STEPS,
  NOT_NOW,
  ORDERS_UNDER_OTHER_LIMITS,
  ORDER_KINDS,
  ORDER_STEPS,
  beginLife,
  countedUnder,
  damageAnAmount,
  damagedCells,
  isToldToWait,
  isUnderALimit,
  limitsOf,
  listGrants,
  prepareAmounts,
  recordedFor,
  settle,
  stateOf,
  usedUnder,
  UNREADABLE,
  type Life,
  type OrderKind,
} from './damaged-amounts-world.js';

const recorder = vi.hoisted(() => {
  const nobodyListens = (_callSite: string) => {};
  return { note: nobodyListens };
});

vi.mock('@stendar/control/authority/reservations/assembly', async (original) => {
  const { recordCalls } = await import('../../../../control/tests/support/recorded-calls.js');
  return recordCalls(await original<object>(), (callSite) => {
    recorder.note(callSite);
  });
});

const keysOf = <Name extends string>(record: Readonly<Record<Name, unknown>>) =>
  Object.keys(record) as Name[];

const seeded = (seed: number) => {
  let state = seed;
  return (count: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % Math.max(count, 1);
  };
};

const ran = new Set<string>();
const ranWhileUnreadable = new Set<string>();

const noteSite = (callSite: string) => {
  ran.add(path.relative(repositoryRoot, callSite));
};

type OrderStep = { readonly name: keyof typeof ORDER_STEPS; readonly order: number };
type Step = OrderStep | { readonly name: keyof typeof COMMON_STEPS };

const isForOneOrder = (step: Step): step is OrderStep => 'order' in step;

interface Script {
  readonly kinds: readonly OrderKind[];
  readonly steps: readonly Step[];
}

const TO_THE_VENUE = ['accept', 'approve', 'start', 'commit'] as const;

const USUAL_WAYS = [
  [...TO_THE_VENUE, 'fillSome', 'finish'],
  [...TO_THE_VENUE, 'fillDear', 'close'],
  [...TO_THE_VENUE, 'close', 'fillLate'],
  [...TO_THE_VENUE, 'loseTheAnswer', 'neverArrive'],
  [...TO_THE_VENUE, 'loseTheAnswer', 'fillSome'],
] as const;

const scriptFrom = (seed: number): Script => {
  const pick = seeded(seed);
  const kinds = keysOf(ORDER_KINDS).toSorted(() => pick(3) - 1);
  const progress = kinds.map(() => 0);
  const ways = kinds.map(() => USUAL_WAYS[pick(USUAL_WAYS.length)] ?? USUAL_WAYS[0]);
  const steps = Array.from({ length: 60 }, (): Step => {
    const order = pick(kinds.length);
    const chance = pick(12);
    if (chance < 2) {
      const names = keysOf(COMMON_STEPS);
      return { name: names[pick(names.length)] ?? 'readEverything' };
    }
    if (chance < 5) {
      const names = keysOf(ORDER_STEPS);
      return { name: names[pick(names.length)] ?? 'cancel', order };
    }
    const done = progress[order] ?? 0;
    progress[order] = done + 1;
    return { name: ways[order]?.[done % 6] ?? 'accept', order };
  });
  return { kinds, steps };
};

const LOSING_ITS_GRANTS: Script = {
  kinds: ['granted', 'granted', 'forgiven', 'live'],
  steps: [
    { name: 'accept', order: 0 },
    { name: 'accept', order: 1 },
    { name: 'accept', order: 3 },
    { name: 'approve', order: 3 },
    { name: 'start', order: 3 },
    { name: 'commit', order: 3 },
    { name: 'start', order: 1 },
    { name: 'revokeTheFirstGrant' },
    { name: 'commit', order: 1 },
    { name: 'start', order: 1 },
    { name: 'fillSome', order: 3 },
    { name: 'giveUp', order: 1 },
    { name: 'revokeEveryGrant' },
    { name: 'start', order: 0 },
    { name: 'start', order: 1 },
  ],
};

const take = async (life: Life, step: Step): Promise<string> => {
  if (!isForOneOrder(step)) {
    await COMMON_STEPS[step.name](life);
    return 'done';
  }
  const order = life.orders[step.order];
  if (order === undefined) throw new Error(`no order ${String(step.order)}`);
  return ORDER_STEPS[step.name](life, order);
};

const statesOf = (life: Life) => Promise.all(life.orders.map((order) => stateOf(life, order)));

interface Moment {
  readonly step: Step;
  readonly answer: string;
  readonly states: Awaited<ReturnType<typeof statesOf>>;
}

let prepared: { readonly snapshot: Buffer; readonly fence: Life['fence'] } | null = null;

const preparedOnce = async () => {
  prepared ??= await withFinancialDatabase(async (db) => {
    const fence = await prepareAmounts(db);
    return { snapshot: db.resource.snapshot(), fence };
  });
  return prepared;
};

const live = async <A>(kinds: readonly OrderKind[], use: (life: Life) => Promise<A>) => {
  const { snapshot, fence } = await preparedOnce();
  return withFinancialDatabase((db) => use(beginLife(db, fence, kinds)), snapshot);
};

const limitsIn = async (life: Life) => {
  const limits = await limitsOf(life.db);
  return keysOf(limits).flatMap((kind) => limits[kind].map((limit) => ({ kind, limit })));
};

const countsOf = async (life: Life, limits: Awaited<ReturnType<typeof limitsIn>>) => {
  const counted = await countedUnder(
    life.db,
    limits.map(({ limit }) => limit),
  );
  return limits.map(({ kind, limit }, index) => ({
    limit: limit.ref,
    used: usedUnder(life.orders, kind, limit),
    counted: counted[index],
  }));
};

const asNumbers = (counted: CapacityTotals | ClosedLimits | undefined) => {
  if (counted === undefined || areClosedLimits(counted)) return null;
  return { notional: Number(counted.notional), count: counted.count };
};

const liveUndamaged = ({ kinds, steps }: Script): Promise<readonly Moment[]> =>
  live(kinds, async (life) => {
    const moments: Moment[] = [];
    const limits = await limitsIn(life);
    for (const step of steps) {
      recorder.note = noteSite;
      const answer = await take(life, step);
      recorder.note = () => {};
      await settle(life);
      moments.push({ step, answer, states: await statesOf(life) });
      for (const { limit, used, counted } of await countsOf(life, limits)) {
        const about = `${limit} after ${JSON.stringify(moments.map((moment) => [moment.step, moment.answer]))}`;
        expect(asNumbers(counted), about).toEqual(used);
      }
    }
    return moments;
  });

const isUnder = (life: Life, index: number): Promise<boolean> => {
  const order = life.orders[index];
  return order === undefined ? Promise.resolve(false) : isUnderALimit(life, order);
};

const WAITS = ['scheduled', 'awaiting_approval'];
const STARTS = ['reserved', 'committed'];
const ANSWER_WHEN_IT_WAITS: Readonly<Partial<Record<Step['name'], string>>> = {
  accept: 'accepted',
  start: 'blocked',
  commit: 'blocked',
};

const liveDamaged = (
  { kinds, steps }: Script,
  undamaged: readonly Moment[],
  {
    pick,
    repairedFrom,
  }: { readonly pick: (count: number) => number; readonly repairedFrom: number },
) =>
  live(kinds, async (life) => {
    const { db } = life;
    const anywhereAt = new Set([pick(steps.length / 2)]);
    const fills = steps.flatMap(({ name }, index) => (FILL_STEPS.includes(name) ? [index] : []));
    const itsOwnAt = fills[pick(fills.length)];
    const damaged: string[] = [];
    const repairs: (() => void)[] = [];
    const limits = await limitsIn(life);
    const waited = new Set<number>();
    let closedMoments = 0;
    for (const [index, { step, answer, states }] of undamaged.entries()) {
      const theirs = isForOneOrder(step) ? (life.orders[step.order]?.actionId ?? null) : null;
      if (anywhereAt.has(index) || index === itsOwnAt) {
        const damage = damageAnAmount(db, pick, index === itsOwnAt ? theirs : null);
        if (damage !== null) {
          damaged.push(damage.cell);
          repairs.unshift(damage.repair);
        } else if (index !== itsOwnAt) anywhereAt.add(index + 1);
      }
      const isClosed = damagedCells(db) > 0;
      if (isClosed) closedMoments += 1;
      recorder.note = (callSite) => {
        noteSite(callSite);
        if (damagedCells(db) > 0) ranWhileUnreadable.add(path.relative(repositoryRoot, callSite));
      };
      const before = await statesOf(life);
      const given = await take(life, step);
      recorder.note = () => {};
      await settle(life);
      const about = JSON.stringify({ damaged, step, index, given, answer, kinds });
      const now = await statesOf(life);
      for (const [order, state] of now.entries()) {
        const proposed = life.orders[order];
        if (
          proposed !== undefined &&
          state.state === 'awaiting_approval' &&
          before[order]?.state !== 'awaiting_approval'
        ) {
          expect({ about, order, isTold: await isToldToWait(life, proposed) }).toEqual({
            about,
            order,
            isTold: isClosed && ORDERS_UNDER_OTHER_LIMITS.includes(proposed.kind),
          });
        }
        const isTheirs = isForOneOrder(step) && step.order === order;
        if (waited.has(order)) {
          expect(state.state, about).not.toBe('denied');
          if (before[order]?.coverage === 'human_approval') {
            expect(state.coverage, about).toBe('human_approval');
          }
          if (isTheirs && isClosed && life.orders[order]?.counts === true) {
            expect(STARTS, about).not.toContain(given);
          }
          continue;
        }
        const same = { ...states[order], blocker: null };
        const isSame =
          JSON.stringify({ ...state, blocker: null }) === JSON.stringify(same) &&
          (!isTheirs || given === answer) &&
          state.blocker === (states[order]?.blocker ?? null);
        if (isSame) continue;
        const seen = { about, isClosed, waits: WAITS.includes(state.state), given };
        expect(seen).toEqual({
          about,
          isClosed: true,
          waits: true,
          given: isTheirs ? ANSWER_WHEN_IT_WAITS[step.name] : given,
        });
        expect({ about, isUnderALimit: await isUnder(life, order) }).toEqual({
          about,
          isUnderALimit: true,
        });
        if (given === 'blocked') expect(state.coverage, about).toBe(before[order]?.coverage);
        waited.add(order);
      }
      const proposed = isForOneOrder(step) ? life.orders[step.order] : undefined;
      if (step.name === 'accept' && given === 'accepted') {
        expect(proposed?.isPlannedToWait, about).toBe(
          isClosed && (await isUnder(life, step.order)),
        );
      }
      if (step.name === 'readEverything') {
        for (const { remaining, reservations } of await listGrants(life)) {
          expect(['kind' in remaining, reservations === null], about).toEqual([isClosed, isClosed]);
        }
      }
      const filled = isForOneOrder(step) ? life.orders[step.order] : undefined;
      if (filled?.counts === true && FILL_STEPS.includes(step.name) && given !== NOT_NOW) {
        for (const [limit, recorded] of await recordedFor(life, filled)) {
          expect(recorded, `${limit} ${about}`).toBeGreaterThanOrEqual(filled.spent);
        }
      }
      const isOpen = damagedCells(db) === 0;
      for (const { used, counted } of await countsOf(life, limits)) {
        const totals = asNumbers(counted);
        expect({ about, isOpen: totals !== null }).toEqual({ about, isOpen });
        if (totals === null) continue;
        expect(totals.notional, about).toBeGreaterThanOrEqual(used.notional);
        expect(totals.count, about).toBeGreaterThanOrEqual(used.count);
      }
      expect(
        await db.query(
          `SELECT r.id FROM stendar_authority_reservations r JOIN stendar_actions_records a ON a.id = r.action_id WHERE r.status = 'active' AND a.state NOT IN ('scheduled', 'awaiting_approval', 'executing', 'reconciliation_required') AND '${UNREADABLE}' NOT IN (r.id, r.capacity_kind, r.capacity_ref, r.notional, r.count, coalesce(r.limit_notional, 0), coalesce(r.notional_window_milliseconds, 0), coalesce(r.limit_count, 0), coalesce(r.count_window_milliseconds, 0), r.allowance_applied, r.created_at, coalesce(r.resolved_at, 0))`,
        ),
        about,
      ).toEqual([]);
      if (index >= repairedFrom && waited.size > 0) break;
    }
    for (const repair of repairs) repair();
    expect(damagedCells(db)).toBe(0);
    let startedAgain = 0;
    for (const order of waited) {
      const waiting = life.orders[order];
      if (waiting === undefined || (await stateOf(life, waiting)).state !== 'scheduled') continue;
      const given = await take(life, { name: 'start', order });
      const { blocker } = await stateOf(life, waiting);
      expect({ order, damaged, given, blocker }).toMatchObject({ blocker: null });
      if (given === 'reserved') startedAgain += 1;
    }
    return { closedMoments, startedAgain, waited: waited.size };
  });

const callSites = callSitesIn(path.join(repositoryRoot, 'control/src'), (specifier) =>
  /(?:^|\/)reservations\/assembly(?:\.js)?$/u.test(specifier),
)
  .filter((callSite) => functionsOf(assembly).some((name) => callSite.endsWith(` ${name}`)))
  .map((callSite) => path.relative(repositoryRoot, callSite));

const ONLY_WITH_OPEN_LIMITS = [
  'control/src/coordination/closed-limits.ts roomFor',
  'control/src/coordination/execution-start.ts releaseReservations',
];

const SEEDS = Array.from({ length: 30 }, (_value, index) => index + 1);

afterAll(removeFinancialDatabases);

describe('orders whose held and used amounts get damaged on the way', () => {
  it('never lets a limit count too little, and changes nothing but that an order waits or asks a person', async () => {
    let closedMoments = 0;
    let waited = 0;
    let startedAgain = 0;
    for (const seed of [0, ...SEEDS]) {
      const script = seed === 0 ? LOSING_ITS_GRANTS : scriptFrom(seed);
      const undamaged = await liveUndamaged(script);
      const pick = seeded(seed + 1_000_000);
      for (const repairedFrom of [script.steps.length, pick(script.steps.length)]) {
        const seen = await liveDamaged(script, undamaged, { pick, repairedFrom });
        closedMoments += seen.closedMoments;
        waited += seen.waited;
        startedAgain += seen.startedAgain;
      }
    }
    expect(closedMoments).toBeGreaterThan(SEEDS.length * 20);
    expect(waited).toBeGreaterThan(SEEDS.length);
    expect(startedAgain).toBeGreaterThan(SEEDS.length / 3);
  }, 240_000);

  it('has reached every place that uses the amounts, and every function of their module', () => {
    expect(callSites.filter((callSite) => !ran.has(callSite))).toEqual([]);
    expect([...ran].filter((callSite) => !callSites.includes(callSite))).toEqual([]);
    expect(
      functionsOf(assembly).filter((name) => ![...ran].some((site) => site.endsWith(` ${name}`))),
    ).toEqual([]);
    const missing = callSites.filter((callSite) => !ranWhileUnreadable.has(callSite));
    expect(
      missing.map((callSite) => callSite.replace(/:\d+ /u, ' ')),
      missing.join('\n'),
    ).toEqual(ONLY_WITH_OPEN_LIMITS);
  });
});
