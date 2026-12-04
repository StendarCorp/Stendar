import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DecimalSchema,
  addDecimal,
  compareDecimal,
  decimalToScaled,
  divideDecimal,
  maxDecimal,
  multiplyDecimal,
  parseDecimal,
  scaledToDecimal,
  subtractDecimal,
  type Decimal,
} from '@stendar/control/contracts';
import { assertProperty } from '../../sdk/core/tests/support/property-runs.js';

const UNITS_PER_WHOLE = 10n ** 18n;
const LARGEST_UNITS = 10n ** 36n - 1n;

const digit = fc.constantFrom('0', '1', '2', '3', '4', '5', '6', '7', '8', '9');
const nonzeroDigit = fc.constantFrom('1', '2', '3', '4', '5', '6', '7', '8', '9');

const wholePart = fc.oneof(
  fc.constant('0'),
  fc
    .tuple(nonzeroDigit, fc.array(digit, { maxLength: 17 }))
    .map(([lead, rest]) => `${lead}${rest.join('')}`),
);

const fractionPart = fc.oneof(
  fc.constant(''),
  fc
    .tuple(fc.nat({ max: 17 }), fc.array(digit, { maxLength: 17 }), nonzeroDigit)
    .map(
      ([leadingZeros, body, last]) =>
        `.${`${'0'.repeat(leadingZeros)}${body.join('')}`.slice(0, 17)}${last}`,
    ),
);

const boundaryText = fc.constantFrom(
  '0',
  '0.000000000000000001',
  '0.999999999999999999',
  '1',
  '999999999999999999',
  '999999999999999999.999999999999999999',
);

const canonicalText = fc.oneof(
  {
    arbitrary: fc.tuple(wholePart, fractionPart).map(([whole, fraction]) => whole + fraction),
    weight: 9,
  },
  { arbitrary: boundaryText, weight: 1 },
);

const amount = canonicalText.map((text) => parseDecimal(text));
const nonzeroAmount = amount.filter((value) => value !== '0');
const largeAmount = fc
  .tuple(nonzeroDigit, fc.array(digit, { minLength: 17, maxLength: 17 }), fractionPart)
  .map(([lead, rest, fraction]) => parseDecimal(`${lead}${rest.join('')}${fraction}`));
const tinyAmount = fc
  .tuple(fc.integer({ min: 1, max: 17 }), fc.array(digit, { maxLength: 17 }), nonzeroDigit)
  .map(([leadingZeros, body, last]) =>
    parseDecimal(`0.${`${'0'.repeat(leadingZeros)}${body.join('')}`.slice(0, 17)}${last}`),
  );
const divisor = fc.oneof(
  { arbitrary: amount, weight: 9 },
  { arbitrary: fc.constant(parseDecimal('0')), weight: 1 },
);
const rounding = fc.constantFrom('floor' as const, 'ceiling' as const);
const operandPair = fc.oneof(
  fc.tuple(amount, amount),
  amount.map((same) => [same, same] as const),
);

const exactUnits = (text: string): bigint => {
  const [whole = '', fraction = ''] = text.split('.');
  return BigInt(`${whole}${fraction}`) * 10n ** BigInt(18 - fraction.length);
};

const isDigits = (text: string, maximumLength: number): boolean =>
  text.length >= 1 &&
  text.length <= maximumLength &&
  [...text].every((character) => character >= '0' && character <= '9');

const isCanonicalText = (text: string): boolean => {
  const [whole = '', fraction, ...extra] = text.split('.');
  return (
    extra.length === 0 &&
    isDigits(whole, 18) &&
    (whole === '0' || !whole.startsWith('0')) &&
    (fraction === undefined || (isDigits(fraction, 18) && !fraction.endsWith('0')))
  );
};

const signOf = (value: bigint): -1 | 0 | 1 => (value < 0n ? -1 : value > 0n ? 1 : 0);

type Settlement = { readonly value: Decimal } | { readonly rejected: unknown };
type Outcome = { readonly units: bigint } | { readonly rejected: unknown };

const settle = (operation: () => Decimal): Settlement => {
  try {
    return { value: operation() };
  } catch (error) {
    return { rejected: error instanceof Error && 'code' in error ? error.code : error };
  }
};

const outcomeOf = (operation: () => Decimal): Outcome => {
  const settlement = settle(operation);
  return 'value' in settlement ? { units: decimalToScaled(settlement.value) } : settlement;
};

const roundedQuotient = (
  dividend: bigint,
  divisorUnits: bigint,
  mode: 'floor' | 'ceiling',
): bigint =>
  mode === 'floor' ? dividend / divisorUnits : (dividend + divisorUnits - 1n) / divisorUnits;

const noncanonicalSpellings: ReadonlyArray<
  readonly [string, (whole: string, fraction: string) => string]
> = [
  ['trailing fraction zero', (whole, fraction) => `${whole}${fraction === '' ? '.' : fraction}0`],
  ['leading whole zero', (whole, fraction) => `0${whole}${fraction}`],
  ['minus sign', (whole, fraction) => `-${whole}${fraction}`],
  ['plus sign', (whole, fraction) => `+${whole}${fraction}`],
  ['leading space', (whole, fraction) => ` ${whole}${fraction}`],
  ['trailing newline', (whole, fraction) => `${whole}${fraction}\n`],
  ['exponent', (whole, fraction) => `${whole}${fraction}e0`],
  ['comma separator', (whole, fraction) => `${whole},${fraction.slice(1) || '5'}`],
  ['missing whole part', (_whole, fraction) => (fraction === '' ? '.5' : fraction)],
  ['trailing point', (whole, fraction) => `${whole}${fraction}.`],
  [
    'nineteen whole digits',
    (whole, fraction) => `${'9'.repeat(19 - whole.length)}${whole}${fraction}`,
  ],
  [
    'nineteen fraction places',
    (whole, fraction) => `${whole}.${fraction.slice(1).padEnd(18, '0')}1`,
  ],
];

describe('decimal reading and formatting properties', () => {
  it('reads every canonical amount as its exact count of 18-place units', () => {
    assertProperty(
      fc.property(canonicalText, (text) => {
        expect(decimalToScaled(parseDecimal(text))).toBe(exactUnits(text));
      }),
    );
  });

  it('formats every parsed canonical amount back to the same text', () => {
    assertProperty(
      fc.property(canonicalText, (text) => {
        expect(scaledToDecimal(decimalToScaled(parseDecimal(text)))).toBe(text);
      }),
    );
  });

  it('formats every unit count in range to an amount that reads back as the same count', () => {
    assertProperty(
      fc.property(fc.bigInt({ min: 0n, max: LARGEST_UNITS }), (units) => {
        expect(decimalToScaled(scaledToDecimal(units))).toBe(units);
      }),
    );
  });

  it('rejects every unit count beyond the canonical range', () => {
    const beyondRange = fc.oneof(
      fc.constant(LARGEST_UNITS + 1n),
      fc.bigInt({ min: LARGEST_UNITS + 1n, max: LARGEST_UNITS * LARGEST_UNITS }),
    );
    assertProperty(
      fc.property(beyondRange, (units) => {
        expect(settle(() => scaledToDecimal(units))).toEqual({ rejected: 'OUT_OF_RANGE' });
      }),
    );
  });

  it('rejects every negative unit count', () => {
    const negative = fc.oneof(fc.constant(-1n), fc.bigInt({ min: -LARGEST_UNITS, max: -1n }));
    assertProperty(
      fc.property(negative, (units) => {
        expect(settle(() => scaledToDecimal(units))).toEqual({ rejected: 'NEGATIVE_SCALED_VALUE' });
      }),
    );
  });

  it('accepts a string exactly when it is canonical decimal text', () => {
    const decimalLikeString = fc.oneof(
      canonicalText,
      fc.string({
        unit: fc.constantFrom('0', '1', '5', '9', '.', '-', '+', 'e', ' ', ','),
        maxLength: 40,
      }),
    );
    assertProperty(
      fc.property(decimalLikeString, (text) => {
        expect(DecimalSchema.safeParse(text).success, text).toBe(isCanonicalText(text));
      }),
    );
  });

  it('rejects every noncanonical spelling of an amount instead of normalizing it', () => {
    assertProperty(
      fc.property(
        wholePart,
        fractionPart,
        fc.constantFrom(...noncanonicalSpellings),
        (whole, fraction, [spelling, spell]) => {
          const text = spell(whole, fraction);
          expect(DecimalSchema.safeParse(text).success, `${spelling}: ${text}`).toBe(false);
          expect(() => parseDecimal(text)).toThrow();
        },
      ),
    );
  });

  it('rejects every spelling of negative zero and of zero with extra digits', () => {
    assertProperty(
      fc.property(
        fc.constantFrom('-0', '-0.0', '+0', '0.0', '00', '0.', '.0', '-0.000000000000000001'),
        (text) => {
          expect(DecimalSchema.safeParse(text).success, text).toBe(false);
          expect(() => parseDecimal(text)).toThrow();
        },
      ),
    );
  });

  it('rejects every value that is not a string instead of coercing it', () => {
    const nonString = fc
      .oneof(fc.anything(), fc.double(), fc.integer(), fc.bigInt())
      .filter((value) => typeof value !== 'string');
    assertProperty(
      fc.property(nonString, (value) => {
        expect(DecimalSchema.safeParse(value).success).toBe(false);
        expect(() => parseDecimal(value)).toThrow();
      }),
    );
  });
});

describe('decimal arithmetic properties', () => {
  it('adds two amounts to their exact sum when the sum is in range', () => {
    assertProperty(
      fc.property(amount, amount, (left, right) => {
        const sum = exactUnits(left) + exactUnits(right);
        fc.pre(sum <= LARGEST_UNITS);
        expect(decimalToScaled(addDecimal(left, right))).toBe(sum);
      }),
    );
  });

  it('rejects a sum beyond the canonical range', () => {
    assertProperty(
      fc.property(largeAmount, largeAmount, (left, right) => {
        fc.pre(exactUnits(left) + exactUnits(right) > LARGEST_UNITS);
        expect(settle(() => addDecimal(left, right))).toEqual({ rejected: 'OUT_OF_RANGE' });
      }),
    );
  });

  it('adds two amounts to the same outcome in either order', () => {
    assertProperty(
      fc.property(amount, amount, (left, right) => {
        expect(outcomeOf(() => addDecimal(left, right))).toEqual(
          outcomeOf(() => addDecimal(right, left)),
        );
      }),
    );
  });

  it('adds three amounts to the same outcome however they are grouped', () => {
    assertProperty(
      fc.property(amount, amount, amount, (first, second, third) => {
        expect(outcomeOf(() => addDecimal(addDecimal(first, second), third))).toEqual(
          outcomeOf(() => addDecimal(first, addDecimal(second, third))),
        );
      }),
    );
  });

  it('subtracting an added amount returns the original amount', () => {
    assertProperty(
      fc.property(amount, amount, (original, added) => {
        fc.pre(exactUnits(original) + exactUnits(added) <= LARGEST_UNITS);
        expect(subtractDecimal(addDecimal(original, added), added)).toBe(original);
      }),
    );
  });

  it('subtracts to the exact difference when it is not negative', () => {
    assertProperty(
      fc.property(operandPair, ([left, right]) => {
        const difference = exactUnits(left) - exactUnits(right);
        fc.pre(difference >= 0n);
        expect(decimalToScaled(subtractDecimal(left, right))).toBe(difference);
      }),
    );
  });

  it('rejects a subtraction whose result would be negative', () => {
    assertProperty(
      fc.property(amount, amount, (left, right) => {
        fc.pre(exactUnits(left) < exactUnits(right));
        expect(settle(() => subtractDecimal(left, right))).toEqual({
          rejected: 'NEGATIVE_RESULT',
        });
      }),
    );
  });

  it('multiplies to the exact product rounded down or up to 18 places when it is in range', () => {
    assertProperty(
      fc.property(amount, amount, rounding, (left, right, mode) => {
        const product = roundedQuotient(
          exactUnits(left) * exactUnits(right),
          UNITS_PER_WHOLE,
          mode,
        );
        fc.pre(product <= LARGEST_UNITS);
        expect(decimalToScaled(multiplyDecimal(left, right, mode))).toBe(product);
      }),
    );
  });

  it('rejects a product beyond the canonical range', () => {
    assertProperty(
      fc.property(largeAmount, amount, rounding, (left, right, mode) => {
        fc.pre(
          roundedQuotient(exactUnits(left) * exactUnits(right), UNITS_PER_WHOLE, mode) >
            LARGEST_UNITS,
        );
        expect(settle(() => multiplyDecimal(left, right, mode))).toEqual({
          rejected: 'OUT_OF_RANGE',
        });
      }),
    );
  });

  it('divides to the exact quotient rounded down or up to 18 places when it is in range', () => {
    assertProperty(
      fc.property(amount, nonzeroAmount, rounding, (numerator, denominator, mode) => {
        const quotient = roundedQuotient(
          exactUnits(numerator) * UNITS_PER_WHOLE,
          exactUnits(denominator),
          mode,
        );
        fc.pre(quotient <= LARGEST_UNITS);
        expect(decimalToScaled(divideDecimal(numerator, denominator, mode))).toBe(quotient);
      }),
    );
  });

  it('rejects a quotient beyond the canonical range', () => {
    assertProperty(
      fc.property(largeAmount, tinyAmount, rounding, (numerator, denominator, mode) => {
        fc.pre(
          roundedQuotient(exactUnits(numerator) * UNITS_PER_WHOLE, exactUnits(denominator), mode) >
            LARGEST_UNITS,
        );
        expect(settle(() => divideDecimal(numerator, denominator, mode))).toEqual({
          rejected: 'OUT_OF_RANGE',
        });
      }),
    );
  });

  it('rejects division by zero', () => {
    assertProperty(
      fc.property(amount, rounding, (numerator, mode) => {
        expect(settle(() => divideDecimal(numerator, parseDecimal('0'), mode))).toEqual({
          rejected: 'DIVISION_BY_ZERO',
        });
      }),
    );
  });

  it('returns only canonical amounts from every operation', () => {
    assertProperty(
      fc.property(amount, divisor, rounding, (left, right, mode) => {
        const operations: ReadonlyArray<() => Decimal> = [
          () => addDecimal(left, right),
          () => subtractDecimal(left, right),
          () => multiplyDecimal(left, right, mode),
          () => divideDecimal(left, right, mode),
          () => maxDecimal(left, right),
        ];
        for (const operation of operations) {
          const settlement = settle(operation);
          if ('value' in settlement) {
            expect(isCanonicalText(settlement.value), settlement.value).toBe(true);
          }
        }
      }),
    );
  });
});

describe('decimal comparison properties', () => {
  it('compares two amounts by their exact value', () => {
    assertProperty(
      fc.property(amount, amount, (left, right) => {
        expect(compareDecimal(left, right)).toBe(signOf(exactUnits(left) - exactUnits(right)));
      }),
    );
  });

  it('calls two amounts equal only when they are the same canonical text', () => {
    assertProperty(
      fc.property(operandPair, ([left, right]) => {
        expect(compareDecimal(left, right) === 0).toBe(left === right);
      }),
    );
  });

  it('orders amounts transitively', () => {
    assertProperty(
      fc.property(amount, amount, amount, (first, second, third) => {
        fc.pre(compareDecimal(first, second) <= 0 && compareDecimal(second, third) <= 0);
        expect(compareDecimal(first, third)).toBeLessThanOrEqual(0);
      }),
    );
  });

  it('selects the larger of two amounts', () => {
    assertProperty(
      fc.property(amount, amount, (left, right) => {
        const leftFirst = exactUnits(left) <= exactUnits(right);
        expect(maxDecimal(left, right)).toBe(leftFirst ? right : left);
      }),
    );
  });
});
