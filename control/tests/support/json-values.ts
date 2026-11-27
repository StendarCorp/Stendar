import * as fc from 'fast-check';

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };

const LARGEST_ARRAY_INDEX = 2 ** 32 - 2;

export const isArrayIndex = (key: string): boolean =>
  /^(0|[1-9][0-9]*)$/u.test(key) && Number(key) <= LARGEST_ARRAY_INDEX;

const loneSurrogates = [
  '\ud800',
  '\udbff',
  '\udc00',
  '\udfff',
  'a\ud800b',
  '\udc00\ud800',
] as const;

const boundaryString = fc.constantFrom(
  '',
  ' ',
  '"',
  '\\',
  '/',
  '\u0000',
  '\u001f',
  '\u007f',
  '\u2028',
  '\u2029',
  '\ufeff',
  '\uffff',
  '\u00e9',
  'e\u0301',
  '\ud83d\ude00',
  '__proto__',
  'constructor',
  ...loneSurrogates,
);

export const jsonText = fc.oneof(
  { arbitrary: fc.string({ maxLength: 12 }), weight: 3 },
  { arbitrary: fc.string({ unit: 'binary', maxLength: 12 }), weight: 3 },
  { arbitrary: boundaryString, weight: 2 },
);

const arrayIndexKey = fc.oneof(
  fc.constantFrom('0', '1', '9', '10', '4294967294'),
  fc.nat({ max: LARGEST_ARRAY_INDEX }).map(String),
);

export const nonIndexKey = fc
  .oneof(
    jsonText,
    fc.constantFrom('01', '-1', '1.5', '1e3', '4294967295', '9007199254740993', ' 1', '1 '),
  )
  .filter((key) => !isArrayIndex(key));

export const jsonKey = fc.oneof(
  { arbitrary: nonIndexKey, weight: 3 },
  { arbitrary: arrayIndexKey, weight: 1 },
);

export const finiteNumber = fc
  .oneof(
    fc.integer(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.constantFrom(
      0,
      1,
      -1,
      0.1,
      1e21,
      1e-7,
      123e-20,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
      Number.MAX_VALUE,
      -Number.MAX_VALUE,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 2,
      Number.EPSILON,
    ),
  )
  .filter((value) => !Object.is(value, -0));

export const jsonObjectWith = (
  key: fc.Arbitrary<string>,
  value: fc.Arbitrary<Json>,
  maxLength = 5,
): fc.Arbitrary<{ readonly [key: string]: Json }> =>
  fc
    .uniqueArray(fc.tuple(key, value), {
      maxLength,
      selector: ([entryKey]) => entryKey,
    })
    .map((entries): { readonly [key: string]: Json } => Object.fromEntries(entries));

export const jsonValueWith = (key: fc.Arbitrary<string>): fc.Arbitrary<Json> =>
  fc.letrec<{ value: Json }>((tie) => ({
    value: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      fc.constant(null),
      fc.boolean(),
      finiteNumber,
      jsonText,
      fc.array(tie('value'), { maxLength: 4 }),
      jsonObjectWith(key, tie('value')),
    ),
  })).value;

export const jsonValue = jsonValueWith(jsonKey);

const byCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export const signedArtifactKeyOrder = (keys: readonly string[]): readonly string[] => [
  ...keys.filter(isArrayIndex).sort((left, right) => Number(left) - Number(right)),
  ...keys.filter((key) => !isArrayIndex(key)).sort(byCodeUnit),
];

export const referenceCanonicalJson = (value: Json): string => {
  if (Array.isArray(value)) {
    return `[${value.map((entry: Json) => referenceCanonicalJson(entry)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const object = value as { readonly [key: string]: Json };
    return `{${signedArtifactKeyOrder(Object.keys(object))
      .map((key) => `${JSON.stringify(key)}:${referenceCanonicalJson(object[key] as Json)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
};
