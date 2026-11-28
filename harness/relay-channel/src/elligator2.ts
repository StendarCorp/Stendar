import type { Bytes } from './noise.js';

const FIELD_BYTES = 32;
const FIELD_BITS = 255;
const P = 2n ** 255n - 19n;
const A = 486_662n;
const Z = 2n;

const mod = (value: bigint): bigint => {
  const reduced = value % P;
  return reduced < 0n ? reduced + P : reduced;
};

const power = (base: bigint, exponent: bigint): bigint => {
  let result = 1n;
  let square = mod(base);
  for (let remaining = exponent; remaining > 0n; remaining >>= 1n) {
    if ((remaining & 1n) === 1n) result = mod(result * square);
    square = mod(square * square);
  }
  return result;
};

const inverseOrZero = (value: bigint): bigint => power(value, P - 2n);

const isSquare = (value: bigint): boolean => {
  const legendre = power(value, (P - 1n) / 2n);
  return legendre === 0n || legendre === 1n;
};

export const decodeUCoordinate = (bytes: Uint8Array): bigint => {
  if (bytes.length !== FIELD_BYTES) {
    throw new RangeError(
      `A u-coordinate is ${String(FIELD_BYTES)} bytes, not ${String(bytes.length)}.`,
    );
  }
  let value = 0n;
  for (let index = FIELD_BYTES - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[index] ?? 0);
  }
  return value & ((1n << BigInt(FIELD_BITS)) - 1n);
};

export const encodeUCoordinate = (value: bigint): Bytes => {
  const bytes = new Uint8Array(FIELD_BYTES);
  let remaining = mod(value);
  for (let index = 0; index < FIELD_BYTES; index += 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
};

export const mapToCurve25519 = (fieldElement: bigint): bigint => {
  const u = mod(fieldElement);
  const candidate = mod(-A * inverseOrZero(1n + Z * u * u));
  const x1 = candidate === 0n ? mod(-A) : candidate;
  const gx1 = mod(x1 * x1 * x1 + A * x1 * x1 + x1);
  return isSquare(gx1) ? x1 : mod(-x1 - A);
};
