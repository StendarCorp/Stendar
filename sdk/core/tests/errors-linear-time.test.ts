import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MEASURES, type MeterKind } from './support/work-measures.ts';
import { openSanitizerWorkMeter, type SanitizerWorkMeter } from './support/work-meter.ts';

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

const GROWTH_LIMIT_PER_SIZE_STEP = 1.5;

interface SizeStep {
  readonly length: number;
  readonly step: number;
}

interface HostileFamilies {
  readonly title: string;
  readonly texts: readonly GrowingText[];
  readonly sizes: Readonly<Record<MeterKind, SizeStep>>;
}

const hostileFamilies: readonly HostileFamilies[] = [
  {
    title: 'a repeated one- or two-character unit',
    texts: repeatedTexts(characterUnits),
    sizes: {
      source: { length: 4 * 1024, step: 4 },
      matcher: { length: 256, step: 4 },
    },
  },
  {
    title: 'a repeated key, header or token start',
    texts: repeatedTexts(keyedUnits),
    sizes: {
      source: { length: 4 * 1024, step: 4 },
      matcher: { length: 4 * 1024, step: 4 },
    },
  },
  {
    title: 'quotes that each open with one more backslash',
    texts: nestedOpenerTexts,
    sizes: {
      source: { length: 128 * 1024, step: 16 },
      matcher: { length: 8 * 1024, step: 16 },
    },
  },
];

const meters = new Map<MeterKind, SanitizerWorkMeter>();

const fasterThanText = async (
  kind: MeterKind,
  text: GrowingText['text'],
  { length, step }: SizeStep,
): Promise<Readonly<Record<string, number>>> => {
  const meter = meters.get(kind);
  if (meter === undefined) throw new Error(`the ${kind} work meter is not open`);
  const short = await meter.measure(text(length));
  const budget = Object.fromEntries(
    MEASURES[kind].map((measure) => [measure, GROWTH_LIMIT_PER_SIZE_STEP * step * short[measure]]),
  );
  const long = await meter.measure(text(step * length), budget);
  return Object.fromEntries(
    MEASURES[kind]
      .map(
        (measure) =>
          [
            `${kind} ${measure} growth per ${step}x from ${length} characters`,
            long[measure] / (short[measure] * step),
          ] as const,
      )
      .filter(([, perStep]) => !(perStep <= GROWTH_LIMIT_PER_SIZE_STEP)),
  );
};

describe('sanitizeErrorText work on large hostile text', () => {
  beforeAll(async () => {
    for (const kind of ['source', 'matcher'] as const)
      meters.set(kind, await openSanitizerWorkMeter(kind));
  });

  afterAll(() => {
    for (const meter of meters.values()) meter.close();
    meters.clear();
  });

  describe.each(hostileFamilies)('on $title', ({ texts, sizes }) => {
    it.for(texts)('grows its work no faster than the text on $name', async ({ text }) => {
      const [source, matcher] = await Promise.all([
        fasterThanText('source', text, sizes.source),
        fasterThanText('matcher', text, sizes.matcher),
      ]);
      expect({ ...source, ...matcher }).toEqual({});
    });
  });
});
