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
  readonly said: number;
  readonly words: readonly number[];
}

interface Shape {
  readonly applies: ReadonlySet<number>;
  readonly rows: Row[];
}

function byShape(rows: readonly Row[], facts: readonly string[]): readonly Shape[] {
  const shapes = new Map<string, Shape>();
  for (const row of rows) {
    const applies = facts.flatMap((fact, place) => (row.given[fact] === ABSENT ? [] : [place]));
    const name = applies.join(' ');
    const shape = shapes.get(name) ?? { applies: new Set(applies), rows: [] };
    shape.rows.push(row);
    shapes.set(name, shape);
  }
  return [...shapes.values()];
}

function decidingRows(shapes: readonly Shape[], fact: number) {
  const deciding = new Set<Row>();
  const applying = shapes.filter(({ applies }) => applies.has(fact));
  for (const mine of applying) {
    for (const other of applying) {
      const shared = [...mine.applies].filter(
        (place) => place !== fact && other.applies.has(place),
      );
      const placeOf = ({ words }: Row) => {
        let place = '';
        for (const name of shared) place += String.fromCharCode(words[name] ?? 0);
        return place;
      };
      const neighbours = new Map<string, Row[]>();
      for (const row of other.rows) {
        const place = placeOf(row);
        const there = neighbours.get(place);
        if (there === undefined) neighbours.set(place, [row]);
        else if (there.every((known) => differ(known, row, fact) !== 'same')) there.push(row);
      }
      for (const row of mine.rows)
        if (
          !deciding.has(row) &&
          neighbours.get(placeOf(row))?.some((there) => differ(there, row, fact) === 'both') ===
            true
        )
          deciding.add(row);
    }
  }
  return deciding;
}

function differ(one: Row, other: Row, fact: number): 'same' | 'one' | 'both' {
  const word = one.words[fact] !== other.words[fact];
  const answer = one.said !== other.said;
  if (word && answer) return 'both';
  return word || answer ? 'one' : 'same';
}

function pairsOf(places: readonly number[]): readonly (readonly number[])[] {
  if (places.length < 2) return [places];
  return places.flatMap((left, index) => places.slice(index + 1).map((right) => [left, right]));
}

export interface Duties {
  readonly undecided: readonly string[];
  readonly names: readonly string[];
  readonly met: ReadonlyMap<string, readonly number[]>;
}

export function dutiesOf(table: readonly Case[]): Duties {
  const facts = Object.keys(table[0]?.given ?? {}).toSorted();
  const known = new Map<string, number>();
  const wordOf = (word: string) => {
    const number = known.get(word) ?? known.size;
    known.set(word, number);
    return number;
  };
  const rows = table.map((row): Row => {
    const answer = answerOf(row);
    const words = facts.map((fact) => wordOf(String(row.given[fact])));
    return { ...row, answer, said: wordOf(answer), words };
  });
  const met = new Map(rows.map((row) => [row, [] as number[]]));
  const names: string[] = [];
  const shown = ({ given }: Case, chosen: readonly number[]) =>
    chosen
      .map((fact) => `${String(facts[fact])}=${String(given[facts[fact] ?? ''])}`)
      .join(' and ');
  const owe = (
    owing: Iterable<Row>,
    beside: readonly (readonly number[])[],
    nameOf: (row: Row, pair: readonly number[]) => string,
    fact: readonly number[] = [],
  ) => {
    const numbered = beside.map((pair) => ({
      pair,
      places: [...pair, ...fact],
      numbers: new Map<number, number>(),
    }));
    for (const row of owing)
      for (const { pair, places, numbers } of numbered) {
        const key = places.reduce(
          (sum, place) => sum * known.size + (row.words[place] ?? 0),
          row.said,
        );
        const number = numbers.get(key) ?? names.length;
        met.get(row)?.push(number);
        if (number < names.length) continue;
        numbers.set(key, number);
        names.push(nameOf(row, pair));
      }
  };
  const places = facts.map((_, place) => place);
  owe(rows, pairsOf(places), (row, pair) => `${row.answer} with ${shown(row, pair)}`);
  const undecided: string[] = [];
  const shapes = byShape(rows, facts);
  for (const [place, fact] of facts.entries()) {
    const deciding = decidingRows(shapes, place);
    if (deciding.size === 0) undecided.push(fact);
    owe(
      deciding,
      pairsOf(places.filter((other) => other !== place)),
      (row, pair) => `${shown(row, [place])} deciding ${row.answer} beside ${shown(row, pair)}`,
      [place],
    );
  }
  return {
    undecided,
    names,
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
