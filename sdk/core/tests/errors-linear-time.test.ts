import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MEASURES, METER_KINDS, type MeterKind } from './support/work-measures.ts';
import { openSanitizerWorkMeter, type WorkMeter } from './support/work-meter.ts';

const scanCharacters = [
  'a',
  'Z',
  '1',
  '$',
  '_',
  '.',
  '-',
  '\\',
  '"',
  "'",
  '`',
  ' ',
  '\t',
  '\u00a0',
  ':',
  '=',
  '>',
  ';',
  ',',
  '[',
  ']',
  '{',
  '}',
  '(',
  ')',
  '<',
  '/',
  '+',
  '&',
  '\r',
  '\n',
  '\u00e9',
  '\u200b',
] as const;
const characterUnits = [
  ...scanCharacters,
  ...scanCharacters.flatMap((first) => scanCharacters.map((second) => `${first}${second}`)),
  'a1-',
  'a1.',
  '$_$-$.$0',
].flatMap((unit) => [
  { unit, tail: '' },
  { unit, tail: 'a' },
]);
const keyShapes = [
  (key: string) => `${key}=a `,
  (key: string) => `${key}: a', `,
  (key: string) => `'${key}': a', `,
  (key: string) => `'${key}: a', `,
  (key: string) => `"${key}":"a",`,
  (key: string) => `"${key}": a", `,
  (key: string) => `--${key} a `,
  (key: string) => `'--${key}', '`,
  (key: string) => `'${key}', '`,
  (key: string) => `${key}:[`,
  (key: string) => `\`${key}=a `,
  (key: string) => `x '${key}: a=b'; s=S `,
  (key: string) => `<${key} a="`,
  (key: string) => `<${key} a=`,
  (key: string) => `<${key} a='b' `,
  (key: string) => `<a key="${key}" v=`,
  (key: string) => `${key} :a => `,
  (key: string) => `${key} :a `,
  (key: string) => `${key} "a", `,
  (key: string) => `${key}(:a, `,
  (key: string) => `${key} {:a, `,
  (key: string) => `${key} @a.b::C, `,
  (key: string) => `<a key="${key} x" `,
  (key: string) => `<a key=${key}>`,
] as const;
const keyedUnits = [
  ...['token', 'Cookie'].flatMap((key) =>
    keyShapes.map((shape) => ({ unit: shape(key), tail: 'a' })),
  ),
  { key: '<a', unit: ' key="token" v=1', tail: '>' },
  { key: 'token ', unit: ':a, ', tail: '=> a' },
  { unit: 'mnemonic: a ', tail: '' },
  { unit: 'seed=a, ', tail: '' },
  { unit: 'token: a: ', tail: '' },
  { unit: 'a: token=', tail: '' },
  { head: ' ', key: 'token: ', unit: 'a: ', tail: '' },
  { head: ' ', key: '--token ', unit: 'a: ', tail: '' },
  { head: ' ', key: 'token: ', unit: 'token: ', tail: '' },
  { unit: 'password: "token: ', tail: '' },
  { unit: '--token --token ', tail: 'a' },
  { unit: 'password:', tail: 'a' },
  { unit: 'password: `token=`', tail: '' },
  { unit: 'password: "token: " + ', tail: '' },
  { unit: 'token := ', tail: 'a' },
  { unit: '(secret=', tail: '' },
  { head: ' ', key: 'password=', unit: 'x(token=', tail: '' },
  { unit: 'token:x(token:', tail: '' },
  { unit: 'secret=Bearer {', tail: '' },
  { unit: 'secret=Bearer [', tail: '' },
  { unit: 'secret=Bearer (', tail: '' },
  { unit: '--token x(--password ', tail: '' },
  { unit: 'token=a{apiKey=a, ', tail: '' },
  { unit: 'seed=a[-secret a ', tail: '' },
  { unit: '-cookie +', tail: '=' },
  { unit: '--cookie x ', tail: '=' },
  { unit: '-password {a ', tail: '=' },
  { unit: '--token [a ', tail: ':' },
  { unit: '{kty:a,d:', tail: '' },
  { unit: 'a=b {', tail: '' },
  { unit: 'eyJ_', tail: '' },
  { unit: 'eyj', tail: '.aaaaaaaaaaa.aaaaaaaaaaa' },
  { unit: 'Cookie: token=a; ', tail: '' },
  { key: 'Cookie: ', unit: 'token=a; ', tail: '' },
  { unit: '-u a:b ', tail: '' },
  { unit: "-u 'a:", tail: '' },
  { unit: '--user=a', tail: ':' },
  { unit: '-p a ', tail: '' },
  { unit: '-p 1', tail: '' },
  { unit: 'docker run -p 1', tail: '' },
  { unit: 'docker run -u 1:1 ', tail: '' },
  { unit: "{name: 'token', ", tail: '' },
  { unit: "name: 'token', ", tail: '' },
  { unit: "'name: 'token'{", tail: '' },
  { key: "name: '", unit: 'token', tail: '' },
  { unit: '{"name":"token","value":', tail: '' },
  { unit: '{"value":"a","name":"token"},', tail: '' },
  { unit: '{"value":', tail: '"name":"token"' },
  { unit: '\\"value\\":\\"a\\",\\"name\\":\\"token\\",', tail: '' },
  { unit: '"Private-Token",{', tail: '' },
  { unit: 'Cookie=token=', tail: '' },
  { head: '[', key: '1', unit: ',"token=a"', tail: ']' },
  { head: '[', key: '"-p"', unit: ',"-p"', tail: ']' },
  { unit: 'https://a/', tail: '' },
  { unit: 'https://a@', tail: '' },
  { key: 'https://a/', unit: 'a1', tail: '' },
  { key: 'https://a/', unit: 'aB-', tail: '.' },
  { key: 'https://a/', unit: 'a1b2c3d4-e5f6-', tail: '' },
  { unit: `${'a'.repeat(87)}eyJ`, tail: '.aaaaaaaaaaa.aaaaaaaaaaa' },
];
const nestedOpeners = (key: string, inner: string): GrowingText => ({
  name: JSON.stringify(`${key}...\\"${inner}...`),
  text: (size) => {
    const fewest = Math.ceil(Math.sqrt((2 * size) / 3));
    return `${key}${Array.from({ length: fewest + 1 }, (_, index) => `${'\\'.repeat(fewest + index)}"${inner}`).join('')}`;
  },
});
const nestedOpenerTexts = [
  nestedOpeners('password: ', 'token: '),
  nestedOpeners('--password ', '--token '),
  nestedOpeners('password: ', '--token '),
  nestedOpeners('{"password":', 'token:'),
  nestedOpeners('-u ', 'a: -u '),
  nestedOpeners('<a k=', ' <a k='),
  nestedOpeners('<entry key="token" v=', ' <entry key="token" v='),
];

interface RepeatedUnit {
  readonly unit: string;
  readonly tail: string;
  readonly head?: string;
  readonly key?: string;
}

interface GrowingText {
  readonly name: string;
  readonly text: (size: number) => string;
}

const repeatedTexts = (units: readonly RepeatedUnit[]): readonly GrowingText[] =>
  units.map(({ unit, tail, head = '', key = '' }) => ({
    name: JSON.stringify(`${head}...${key}${unit}...${tail}`),
    text: (size) =>
      `${head.repeat(head === '' ? 0 : Math.ceil(size / 2 / head.length))}${key}${unit.repeat(Math.ceil(size / unit.length))}${tail}`,
  }));

const EXTRA_WORK_LIMIT_PER_DOUBLING = 0.03;
const EXTRA_WORK_GROWTH_LIMIT = 0.005;

const growsNoFasterThanText = (extraPerDoubling: readonly number[]): boolean => {
  const first = extraPerDoubling[0];
  if (first === undefined) return false;
  const ceiling = Math.min(
    EXTRA_WORK_LIMIT_PER_DOUBLING,
    Math.max(first, 0) + EXTRA_WORK_GROWTH_LIMIT,
  );
  return extraPerDoubling.every((extra) => extra <= ceiling);
};

interface LengthAllowance {
  readonly scale: number;
  readonly slack: number;
}

const rungsMeasured = (
  sizes: readonly number[],
  lengths: readonly number[],
  { scale, slack }: LengthAllowance,
): readonly (number | string)[] =>
  lengths.map(
    (length) =>
      sizes.find((size) => size <= length && length <= scale * size + slack) ??
      `${length} characters, outside every rung`,
  );

interface SizeLadder {
  readonly length: number;
  readonly doublings: number;
}

interface HostileFamilies {
  readonly title: string;
  readonly texts: readonly GrowingText[];
  readonly ladders: Readonly<Record<MeterKind, SizeLadder>>;
  readonly coveredSizes: Readonly<Record<MeterKind, readonly number[]>>;
  readonly textLength: LengthAllowance;
}

const hostileFamilies: readonly HostileFamilies[] = [
  {
    title: 'a repeated one- or two-character unit',
    texts: repeatedTexts(characterUnits),
    ladders: { source: { length: 1024, doublings: 4 }, matcher: { length: 256, doublings: 3 } },
    coveredSizes: {
      source: [1024, 2048, 4096, 8192, 16_384],
      matcher: [256, 512, 1024, 2048],
    },
    textLength: { scale: 1, slack: 16 },
  },
  {
    title: 'a repeated key, header or token start',
    texts: repeatedTexts(keyedUnits),
    ladders: { source: { length: 1024, doublings: 4 }, matcher: { length: 1024, doublings: 4 } },
    coveredSizes: {
      source: [1024, 2048, 4096, 8192, 16_384],
      matcher: [1024, 2048, 4096, 8192, 16_384],
    },
    textLength: { scale: 1.5, slack: 128 },
  },
  {
    title: 'quotes that each open with one more backslash',
    texts: nestedOpenerTexts,
    ladders: {
      source: { length: 128 * 1024, doublings: 4 },
      matcher: { length: 8 * 1024, doublings: 4 },
    },
    coveredSizes: {
      source: [131_072, 262_144, 524_288, 1_048_576, 2_097_152],
      matcher: [8192, 16_384, 32_768, 65_536, 131_072],
    },
    textLength: { scale: 1.25, slack: 256 },
  },
];

const meters = new Map<MeterKind, WorkMeter>();

const percent = (fraction: number): string =>
  Number.isFinite(fraction) ? `${(fraction * 100).toFixed(2)}%` : 'over its budget';

interface LadderResult {
  readonly sizes: readonly number[];
  readonly lengths: readonly number[];
  readonly failures: Readonly<Record<string, string>>;
}

const superlinearWork = async (
  kind: MeterKind,
  text: GrowingText['text'],
  { length, doublings }: SizeLadder,
): Promise<LadderResult> => {
  const meter = meters.get(kind);
  if (meter === undefined) throw new Error(`the ${kind} work meter is not open`);
  const sizes = Array.from({ length: doublings + 1 }, (_, index) => length * 2 ** index);
  const texts = sizes.map((size) => text(size));
  const works = [await meter.measure(texts[0] ?? '')];
  for (const [index, current] of texts.entries()) {
    const previous = works[index - 1];
    if (previous === undefined) continue;
    const growth =
      (1 + EXTRA_WORK_LIMIT_PER_DOUBLING) * (current.length / (texts[index - 1] ?? '').length);
    const budget = Object.fromEntries(
      MEASURES[kind].map((measure) => [measure, growth * previous[measure]]),
    );
    const work = await meter.measure(current, budget);
    works.push(work);
    if (MEASURES[kind].some((measure) => work[measure] === Number.POSITIVE_INFINITY)) break;
  }
  const failures: Record<string, string> = {};
  for (const measure of MEASURES[kind]) {
    const extra = works.slice(1).map((work, index) => {
      const shorter = works[index]?.[measure] ?? Number.NaN;
      const ratio = (texts[index + 1] ?? '').length / (texts[index] ?? '').length;
      return work[measure] / (ratio * shorter) - 1;
    });
    if (!growsNoFasterThanText(extra))
      failures[
        `${kind} ${measure}, extra work per character on each doubling from ${length} characters`
      ] = extra.map(percent).join(', ');
  }
  return {
    sizes: sizes.slice(0, works.length),
    lengths: texts.slice(0, works.length).map(({ length }) => length),
    failures,
  };
};

describe('the growth rule for sanitizer work', () => {
  it.for([
    { name: 'flat linear work', extra: [0, 0, 0, 0], grows: true },
    { name: 'steady extra work at the per-doubling limit', extra: [0.03, 0.03, 0.03], grows: true },
    { name: 'a slow log factor', extra: [0.0095, 0.0098, 0.01, 0.0102], grows: true },
    { name: 'falling extra work', extra: [0.02, 0.01, -0.01], grows: true },
    {
      name: 'a negative first step then a rise to the growth limit',
      extra: [-0.02, 0, 0.005],
      grows: true,
    },
    { name: 'a rise just past the growth limit', extra: [0, 0.002, 0.0051], grows: false },
    { name: 'a rise in the middle that falls back', extra: [0, 0.02, 0], grows: false },
    {
      name: 'a negative first step then a rise past the growth limit',
      extra: [-0.02, 0.006, 0],
      grows: false,
    },
    { name: 'a first step past the per-doubling limit', extra: [0.031, 0.031], grows: false },
    { name: 'a measure over its budget', extra: [0, Number.POSITIVE_INFINITY], grows: false },
    { name: 'a measure that could not be compared', extra: [0, Number.NaN], grows: false },
    { name: 'no doubling', extra: [], grows: false },
  ])('judges $name', ({ extra, grows }) => {
    expect(growsNoFasterThanText(extra)).toBe(grows);
  });
});

describe('the sizes a ladder measured', () => {
  const sizes = [1024, 2048, 4096];
  const allowance = { scale: 1.5, slack: 128 };
  it.for([
    { name: 'a full ladder at its sizes', lengths: [1024, 2048, 4096], rungs: [1024, 2048, 4096] },
    {
      name: 'a full ladder with room for formatting',
      lengths: [1664, 3200, 6272],
      rungs: [1024, 2048, 4096],
    },
    {
      name: 'a ladder whose texts stopped growing',
      lengths: [1030, 1030, 1030],
      rungs: [1024, 1024, 1024],
    },
    {
      name: 'a ladder that repeats a rung',
      lengths: [1030, 2100, 2100],
      rungs: [1024, 2048, 2048],
    },
    {
      name: 'a text shorter than its rung',
      lengths: [1023, 2048, 4096],
      rungs: ['1023 characters, outside every rung', 2048, 4096],
    },
    {
      name: 'a text past the formatting allowance',
      lengths: [1024, 3201, 4096],
      rungs: [1024, '3201 characters, outside every rung', 4096],
    },
    { name: 'a ladder cut short', lengths: [1024, 2048], rungs: [1024, 2048] },
  ])('reads $name', ({ lengths, rungs }) => {
    expect(rungsMeasured(sizes, lengths, allowance)).toEqual(rungs);
  });

  it.for(hostileFamilies)('keeps the rungs of $title apart', ({ coveredSizes, textLength }) => {
    for (const kind of METER_KINDS) {
      const sizes = coveredSizes[kind];
      const largest = sizes.map((size) => textLength.scale * size + textLength.slack);
      expect(largest.slice(0, -1).every((length, index) => length < (sizes[index + 1] ?? 0))).toBe(
        true,
      );
    }
  });
});

describe('sanitizeErrorText work on large hostile text', () => {
  beforeAll(async () => {
    for (const kind of METER_KINDS) meters.set(kind, openSanitizerWorkMeter(kind));
    await Promise.all([...meters.values()].map(async (meter) => meter.ready));
  });

  afterAll(async () => {
    await Promise.all([...meters.values()].map(async (meter) => meter.close()));
    meters.clear();
  });

  describe.each(hostileFamilies)('on $title', ({ texts, ladders, coveredSizes, textLength }) => {
    it.for(texts)('grows its work no faster than the text on $name', async ({ text }) => {
      const [source, matcher] = await Promise.all([
        superlinearWork('source', text, ladders.source),
        superlinearWork('matcher', text, ladders.matcher),
      ]);
      expect({
        failures: { ...source.failures, ...matcher.failures },
        sizes: { source: source.sizes, matcher: matcher.sizes },
        rungs: {
          source: rungsMeasured(coveredSizes.source, source.lengths, textLength),
          matcher: rungsMeasured(coveredSizes.matcher, matcher.lengths, textLength),
        },
      }).toEqual({ failures: {}, sizes: coveredSizes, rungs: coveredSizes });
    });
  });
});
