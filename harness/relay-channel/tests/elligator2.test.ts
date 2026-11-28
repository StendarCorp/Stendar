import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mapToCurve25519 } from '../src/elligator2.js';

const FIELD_PRIME = 2n ** 255n - 19n;
const CURVE_A = 486_662n;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

const field = (record: unknown, name: string): bigint => {
  const value = isRecord(record) ? record[name] : undefined;
  if (typeof value !== 'string') throw new Error(`the vector has no ${name} string`);
  return BigInt(value);
};

const fixture: unknown = JSON.parse(
  readFileSync(new URL('fixtures/rfc9380-curve25519-elligator2.json', import.meta.url), 'utf8'),
);
const entries = isRecord(fixture) && Array.isArray(fixture.vectors) ? fixture.vectors : [];
const vectors = entries.map((entry: unknown) => ({ u: field(entry, 'u'), x: field(entry, 'x') }));

const onCurve = (x: bigint): boolean => {
  const right = (x * x * x + CURVE_A * x * x + x) % FIELD_PRIME;
  let legendre = 1n;
  let base = right;
  for (let exponent = (FIELD_PRIME - 1n) / 2n; exponent > 0n; exponent >>= 1n) {
    if ((exponent & 1n) === 1n) legendre = (legendre * base) % FIELD_PRIME;
    base = (base * base) % FIELD_PRIME;
  }
  return legendre !== FIELD_PRIME - 1n;
};

describe('the Elligator 2 map to Curve25519', () => {
  it('maps every RFC 9380 curve25519 field element to the Montgomery x its vector gives', () => {
    expect(vectors.length).toBeGreaterThan(0);
    expect(vectors.map(({ u }) => mapToCurve25519(u))).toEqual(vectors.map(({ x }) => x));
  });

  it('maps zero to a point on the curve', () => {
    expect(onCurve(mapToCurve25519(0n))).toBe(true);
  });

  it('maps a non-canonical element at or above the field prime as the element it reduces to', () => {
    const [first] = vectors;
    if (first === undefined) throw new Error('the fixture has no vectors');

    expect([mapToCurve25519(FIELD_PRIME), mapToCurve25519(first.u + FIELD_PRIME)]).toEqual([
      mapToCurve25519(0n),
      first.x,
    ]);
  });
});
