import { createHash } from 'node:crypto';

const compareKeyByCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export const canonicalizeForHash = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compareKeyByCodeUnit(left, right))
        .map(([key, entryValue]) => [key, canonicalizeForHash(entryValue)]),
    );
  }
  return value;
};

export const canonicalJsonStringify = (value: unknown): string =>
  JSON.stringify(canonicalizeForHash(value));

export const parseCanonicalJson = (text: string): unknown => {
  const value: unknown = JSON.parse(text);
  if (canonicalJsonStringify(value) !== text) {
    throw new SyntaxError('stored JSON is not in canonical form');
  }
  return value;
};

export const parseJsonAnySpelling = (text: string): unknown => JSON.parse(text);

export const canonicalJsonBytes = (value: unknown): Buffer =>
  Buffer.from(canonicalJsonStringify(value), 'utf8');

export const canonicalJsonSha256 = (value: unknown): string =>
  createHash('sha256').update(canonicalJsonBytes(value)).digest('hex');
