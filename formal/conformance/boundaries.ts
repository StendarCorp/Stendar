export type Facts = Readonly<Record<string, string>>;

export interface Case {
  readonly given: Facts;
  readonly expect: Facts;
}

const ABSENT = '-';

const sorted = (facts: Facts) =>
  Object.entries(facts).toSorted(([left], [right]) => (left < right ? -1 : 1));

export const textOf = (facts: Facts): string => JSON.stringify(sorted(facts));

const answerOf = ({ expect }: Case): string =>
  sorted(expect)
    .map(([name, value]) => `${name}=${value}`)
    .join(' and ');

interface Row extends Case {
  readonly answer: string;
}

const factsThatApply = ({ given }: Case, facts: readonly string[]) =>
  facts.filter((fact) => given[fact] !== ABSENT);

function byShape(rows: readonly Row[], facts: readonly string[]) {
  const shapes = new Map<string, { readonly applies: ReadonlySet<string>; readonly rows: Row[] }>();
  for (const row of rows) {
    const applies = factsThatApply(row, facts);
    const name = applies.join('|');
    const shape = shapes.get(name) ?? { applies: new Set(applies), rows: [] };
    shape.rows.push(row);
    shapes.set(name, shape);
  }
  return [...shapes.values()];
}

function decidingRows(rows: readonly Row[], facts: readonly string[], fact: string) {
  const deciding = new Set<Row>();
  const shapes = byShape(rows, facts).filter(({ applies }) => applies.has(fact));
  for (const mine of shapes) {
    for (const other of shapes) {
      const shared = facts.filter(
        (name) => name !== fact && mine.applies.has(name) && other.applies.has(name),
      );
      const place = ({ given }: Case) => JSON.stringify(shared.map((name) => given[name]));
      const neighbours = new Map<string, Map<string, Row>>();
      for (const row of other.rows) {
        const there = neighbours.get(place(row)) ?? new Map<string, Row>();
        there.set(JSON.stringify([row.given[fact], row.answer]), row);
        neighbours.set(place(row), there);
      }
      for (const row of mine.rows) {
        if (deciding.has(row)) continue;
        for (const neighbour of neighbours.get(place(row))?.values() ?? []) {
          if (neighbour.given[fact] === row.given[fact] || neighbour.answer === row.answer)
            continue;
          deciding.add(row);
          break;
        }
      }
    }
  }
  return deciding;
}

function pairsOf(facts: readonly string[]): readonly (readonly string[])[] {
  if (facts.length < 2) return [facts];
  return facts.flatMap((left, index) => facts.slice(index + 1).map((right) => [left, right]));
}

export interface Duties {
  readonly undecided: readonly string[];
  readonly names: readonly string[];
  readonly met: ReadonlyMap<string, readonly number[]>;
}

export function dutiesOf(table: readonly Case[]): Duties {
  const rows = table.map((row) => ({ ...row, answer: answerOf(row) }));
  const facts = Object.keys(table[0]?.given ?? {}).toSorted();
  const numbers = new Map<string, number>();
  const met = new Map(rows.map((row) => [row, [] as number[]]));
  const owe = (row: Row, name: string) => {
    const number = numbers.get(name) ?? numbers.size;
    numbers.set(name, number);
    met.get(row)?.push(number);
  };
  const shown = ({ given }: Case, names: readonly string[]) =>
    names.map((name) => `${name}=${String(given[name])}`).join(' and ');
  for (const row of rows)
    for (const pair of pairsOf(facts)) owe(row, `${row.answer} with ${shown(row, pair)}`);
  const undecided: string[] = [];
  for (const fact of facts) {
    const deciding = decidingRows(rows, facts, fact);
    if (deciding.size === 0) undecided.push(fact);
    const beside = pairsOf(facts.filter((name) => name !== fact));
    for (const row of deciding)
      for (const pair of beside)
        owe(row, `${shown(row, [fact])} deciding ${row.answer} beside ${shown(row, pair)}`);
  }
  return {
    undecided,
    names: [...numbers.keys()],
    met: new Map(rows.map((row) => [textOf(row.given), met.get(row) ?? []])),
  };
}

export function unmetDuties({ names, met }: Duties, kept: readonly Case[]): readonly string[] {
  const covered = new Set(kept.flatMap(({ given }) => met.get(textOf(given)) ?? []));
  return names.filter((_, number) => !covered.has(number));
}

export function chooseCases(
  { names, met }: Duties,
  table: readonly Case[],
  start: readonly Case[],
): readonly Case[] {
  const covered = new Set<number>();
  const chosen = new Map<string, Case>();
  const gain = (row: Case) =>
    (met.get(textOf(row.given)) ?? []).filter((duty) => !covered.has(duty));
  const keep = (row: Case) => {
    for (const duty of gain(row)) covered.add(duty);
    chosen.set(textOf(row.given), row);
  };
  for (const row of start) keep(row);
  const waiting: Case[][] = [];
  const queue = (row: Case, duties: number) => {
    waiting[duties] ??= [];
    waiting[duties].push(row);
  };
  for (const row of table) queue(row, gain(row).length);
  for (let duties = waiting.length - 1; duties > 0 && covered.size < names.length; duties -= 1) {
    for (let row = waiting[duties]?.pop(); row !== undefined; row = waiting[duties]?.pop()) {
      const left = gain(row).length;
      if (left === duties) keep(row);
      else queue(row, left);
    }
  }
  return [...chosen.values()];
}
