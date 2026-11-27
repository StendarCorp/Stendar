import { z } from 'zod';

const SCALE = 1_000_000_000_000_000_000n;
const MAX_SCALED = 999_999_999_999_999_999_999_999_999_999_999_999n;
const canonicalDecimalPattern = /^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{0,17}[1-9])?$/u;

type DecimalErrorCode =
  | 'DIVISION_BY_ZERO'
  | 'INVALID_ROUNDING'
  | 'NEGATIVE_RESULT'
  | 'NEGATIVE_SCALED_VALUE'
  | 'OUT_OF_RANGE';

class DecimalContractError extends Error {
  readonly code: DecimalErrorCode;

  constructor(code: DecimalErrorCode) {
    const messages: Record<DecimalErrorCode, string> = {
      DIVISION_BY_ZERO: 'decimal division requires a nonzero denominator',
      INVALID_ROUNDING: 'decimal rounding must be ceiling or floor',
      NEGATIVE_RESULT: 'decimal subtraction cannot produce a negative result',
      NEGATIVE_SCALED_VALUE: 'scaled decimal value cannot be negative',
      OUT_OF_RANGE: 'decimal result exceeds the canonical range',
    };
    super(messages[code]);
    this.name = 'DecimalContractError';
    this.code = code;
  }
}

export const DecimalSchema = z.string().regex(canonicalDecimalPattern).brand<'Decimal'>();

export type Decimal = z.infer<typeof DecimalSchema>;

export const parseDecimal = (value: unknown): Decimal => DecimalSchema.parse(value);

export const decimalToScaled = (value: Decimal): bigint => {
  const pointIndex = value.indexOf('.');
  const integerPart = pointIndex === -1 ? value : value.slice(0, pointIndex);
  const fractionalPart = pointIndex === -1 ? '' : value.slice(pointIndex + 1);
  return BigInt(integerPart) * SCALE + BigInt(fractionalPart.padEnd(18, '0') || '0');
};

export const scaledToDecimal = (value: bigint): Decimal => {
  if (value < 0n) {
    throw new DecimalContractError('NEGATIVE_SCALED_VALUE');
  }
  if (value > MAX_SCALED) {
    throw new DecimalContractError('OUT_OF_RANGE');
  }

  const integerPart = value / SCALE;
  const fractionalPart = value % SCALE;
  if (fractionalPart === 0n) {
    return parseDecimal(integerPart.toString());
  }

  const canonicalFraction = fractionalPart.toString().padStart(18, '0').replace(/0+$/u, '');
  return parseDecimal(`${integerPart.toString()}.${canonicalFraction}`);
};

const roundScaledQuotient = (
  quotient: bigint,
  remainder: bigint,
  rounding: 'ceiling' | 'floor',
): bigint => {
  if (rounding !== 'ceiling' && rounding !== 'floor') {
    throw new DecimalContractError('INVALID_ROUNDING');
  }
  return rounding === 'ceiling' && remainder > 0n ? quotient + 1n : quotient;
};

export const addDecimal = (left: Decimal, right: Decimal): Decimal =>
  scaledToDecimal(decimalToScaled(left) + decimalToScaled(right));

export const subtractDecimal = (left: Decimal, right: Decimal): Decimal => {
  const result = decimalToScaled(left) - decimalToScaled(right);
  if (result < 0n) {
    throw new DecimalContractError('NEGATIVE_RESULT');
  }
  return scaledToDecimal(result);
};

export const multiplyDecimal = (
  left: Decimal,
  right: Decimal,
  rounding: 'ceiling' | 'floor',
): Decimal => {
  const product = decimalToScaled(left) * decimalToScaled(right);
  return scaledToDecimal(roundScaledQuotient(product / SCALE, product % SCALE, rounding));
};

export const divideDecimal = (
  numerator: Decimal,
  denominator: Decimal,
  rounding: 'ceiling' | 'floor',
): Decimal => {
  const scaledDenominator = decimalToScaled(denominator);
  if (scaledDenominator === 0n) {
    throw new DecimalContractError('DIVISION_BY_ZERO');
  }
  const dividend = decimalToScaled(numerator) * SCALE;
  return scaledToDecimal(
    roundScaledQuotient(dividend / scaledDenominator, dividend % scaledDenominator, rounding),
  );
};

export const compareDecimal = (left: Decimal, right: Decimal): -1 | 0 | 1 => {
  const scaledLeft = decimalToScaled(left);
  const scaledRight = decimalToScaled(right);
  return scaledLeft < scaledRight ? -1 : scaledLeft > scaledRight ? 1 : 0;
};

export const maxDecimal = (left: Decimal, right: Decimal): Decimal =>
  compareDecimal(left, right) >= 0 ? left : right;
