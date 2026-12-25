import { describe, expect, it } from 'vitest';
import {
  chooseCases,
  dutiesOf,
  unmetDuties,
  type Case,
  type Facts,
} from '../../formal/conformance/boundaries.ts';

type Domains = Readonly<Record<string, readonly string[]>>;

function tableOf(domains: Domains, answer: (given: Facts) => string | null): readonly Case[] {
  let givens: Facts[] = [{}];
  for (const [fact, values] of Object.entries(domains))
    givens = givens.flatMap((given) => values.map((value) => ({ ...given, [fact]: value })));
  return givens.flatMap((given) => {
    const says = answer(given);
    return says === null ? [] : [{ given, expect: { says } }];
  });
}

const crossing = tableOf(
  {
    barrier: ['up', 'down'],
    light: ['red', 'green'],
    train: ['none', 'near', 'here'],
    guard: ['-', 'waves', 'waits'],
    colour: ['blue', 'white'],
  },
  ({ barrier, light, train, guard }) => {
    if ((train === 'here') !== (guard !== '-')) return null;
    if (train === 'here') return guard === 'waves' && barrier === 'up' ? 'go slowly' : 'stop';
    if (train === 'near') return light === 'green' && barrier === 'up' ? 'go' : 'stop';
    return barrier === 'up' ? 'go' : 'stop';
  },
);

const movingTogether = tableOf(
  {
    hour: ['before', 'at', 'after'],
    shop: ['open', 'closing', 'closed'],
    till: ['-', 'counted', 'short'],
    key: ['mine', 'theirs', 'lost'],
  },
  ({ hour, shop, till, key }) => {
    if (hour === 'before' && shop !== 'open') return null;
    if (hour === 'after' && shop !== 'closed') return null;
    if ((shop === 'open') !== (till === '-')) return null;
    if (shop === 'open') return 'serve';
    if (key === 'lost') return 'call';
    return till === 'short' ? 'count again' : 'lock';
  },
);

function scattered(seed: number) {
  let state = seed;
  const next = (limit: number) => {
    state = (state * 48271) % 2147483647;
    return state % limit;
  };
  const answers = new Map<string, string>();
  const facts = {
    one: ['-', 'a', 'b', 'c'],
    two: ['-', 'a', 'b'],
    three: ['a', 'b', 'c'],
    four: ['a', 'b'],
    five: ['a', 'b', 'c'],
  };
  return tableOf(facts, ({ one, two, three }) => {
    const place = [one, two, three].join();
    const answer = answers.get(place) ?? ['yes', 'no', 'maybe', ''][next(4)] ?? '';
    answers.set(place, answer);
    return answer === '' ? null : answer;
  });
}

const oneFact = tableOf({ light: ['red', 'amber', 'green'] }, ({ light }) =>
  light === 'green' ? 'go' : 'stop',
);
const twoFacts = tableOf({ light: ['red', 'green'], train: ['-', 'near'] }, ({ light, train }) =>
  light === 'green' || train === '-' ? 'go' : 'stop',
);

const tables: readonly (readonly [string, readonly Case[]])[] = [
  ['a level crossing', crossing],
  ['one fact', oneFact],
  ['two facts', twoFacts],
  ['facts that only move together', movingTogether],
  ...[7, 11, 13, 17].map((seed) => [`answers scattered from ${seed}`, scattered(seed)] as const),
];

const factsOf = ({ given }: Case) => Object.keys(given);
const applies = ({ given }: Case, fact: string) => given[fact] !== '-';
const says = ({ expect: { says: answer } }: Case) => String(answer);

function decides(table: readonly Case[], row: Case, fact: string) {
  return table.some((other) => {
    const differing = factsOf(row).filter(
      (name) => applies(row, name) && applies(other, name) && row.given[name] !== other.given[name],
    );
    return differing.length === 1 && differing[0] === fact && says(row) !== says(other);
  });
}

function shownBy(table: readonly Case[], kept: readonly Case[]): ReadonlySet<string> {
  const shown = new Set<string>();
  for (const row of kept) {
    const deciding = factsOf(row).filter((fact) => decides(table, row, fact));
    for (const left of factsOf(row)) {
      const value = `${left} is ${String(row.given[left])}`;
      shown.add(`${says(row)}: ${value}`);
      if (deciding.includes(left)) shown.add(`${says(row)} because ${value}`);
      for (const right of factsOf(row)) {
        if (left === right) continue;
        const pair = `${left} ${String(row.given[left])}, ${right} ${String(row.given[right])}`;
        shown.add(`${says(row)}: ${pair}`);
        for (const fact of deciding)
          if (fact !== left && fact !== right)
            shown.add(`${says(row)} because ${fact} is ${String(row.given[fact])}: ${pair}`);
      }
      for (const fact of deciding)
        if (fact !== left)
          shown.add(`${says(row)} because ${fact} is ${String(row.given[fact])}: ${value}`);
    }
  }
  return shown;
}

describe.each(tables)('the cases kept for %s', (_name, table) => {
  const duties = dutiesOf(table);
  const chosen = chooseCases(duties, table, []);

  it('show every answer with every pair of values, and where each value decides it', () => {
    expect(shownBy(table, chosen)).toEqual(shownBy(table, table));
    expect(chosen.filter((row) => !table.includes(row))).toEqual([]);
  });

  it('are called complete exactly when they show all of it', () => {
    const complete = shownBy(table, table).size;
    const verdicts = [chosen, ...chosen.map((gone) => chosen.filter((row) => row !== gone))].map(
      (kept) => [unmetDuties(duties, kept).length === 0, shownBy(table, kept).size === complete],
    );
    expect(verdicts[0]).toEqual([true, true]);
    expect(verdicts.filter(([called, shown]) => called !== shown)).toEqual([]);
    expect(verdicts.some(([called]) => !called)).toBe(true);
  });

  it('stay the same when they are chosen again from themselves in any order', () => {
    for (const start of [chosen, chosen.toReversed(), table.filter((row) => chosen.includes(row))])
      expect(new Set(chooseCases(duties, table, start))).toEqual(new Set(chosen));
  });

  it('name exactly the facts that never decide an answer', () => {
    const silent = Object.keys(table[0]?.given ?? {}).filter(
      (fact) => !table.some((row) => decides(table, row, fact)),
    );
    expect(duties.undecided).toEqual(silent.toSorted());
  });
});

it.each(tables.filter(([, table]) => table.length > 24))(
  'keeps fewer cases than the whole table for %s',
  (_name, table) => {
    expect(chooseCases(dutiesOf(table), table, []).length).toBeLessThan(table.length);
  },
);

it('keeps every old case when one answer of the rule changes', () => {
  const before = chooseCases(dutiesOf(crossing), crossing, []);
  const after = crossing.map((row) =>
    row.given.train === 'here' && row.given.guard === 'waves' && row.given.light === 'red'
      ? { ...row, expect: { says: 'stop' } }
      : row,
  );
  const answers = new Map(after.map((row) => [row.given, row]));
  const start = before.flatMap(({ given }) => answers.get(given) ?? []);
  const duties = dutiesOf(after);
  const updated = chooseCases(duties, after, start);
  expect(shownBy(after, updated)).toEqual(shownBy(after, after));
  const inputs = updated.map(({ given }) => given);
  expect(before.filter(({ given }) => !inputs.includes(given))).toEqual([]);
  expect(updated.length).toBeLessThan(after.length);
});
