import { isDeepStrictEqual } from 'node:util';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  canonicalJsonBytes,
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseCanonicalJson,
} from '@stendar/control/contracts';
import {
  finiteNumber,
  jsonText,
  jsonValue,
  referenceCanonicalJson,
  type Json,
} from './support/json-values.js';
import { assertProperty } from '../../sdk/core/tests/support/property-runs.js';

const shuffleRank = (key: string, seed: number): number => {
  let hash = (2166136261 ^ seed) >>> 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 16777619) >>> 0;
  }
  return hash;
};

const reinsertKeys = (value: Json, seed: number): Json => {
  if (Array.isArray(value)) {
    return value.map((entry: Json) => reinsertKeys(entry, seed));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => shuffleRank(left, seed) - shuffleRank(right, seed))
        .map(([key, entry]) => [key, reinsertKeys(entry, seed)]),
    );
  }
  return value;
};

const escapeNonAscii = (spelling: string): string => {
  let escaped = '';
  for (let index = 0; index < spelling.length; index += 1) {
    const unit = spelling.charCodeAt(index);
    escaped += unit < 0x7f ? spelling.charAt(index) : `\\u${unit.toString(16).padStart(4, '0')}`;
  }
  return escaped;
};

const numberSpelling = /^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?(e[+-][1-9][0-9]*)?$/u;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

describe('canonical JSON encoding properties', () => {
  it('encodes a value to the same bytes whatever order its keys were inserted in', () => {
    assertProperty(
      fc.property(jsonValue, fc.integer(), (value, seed) => {
        expect(canonicalJsonBytes(reinsertKeys(value, seed))).toEqual(canonicalJsonBytes(value));
      }),
    );
  });

  it('encodes a separately built copy of a value to the same bytes and hash', () => {
    assertProperty(
      fc.property(jsonValue, (value) => {
        const copy = JSON.parse(JSON.stringify(value)) as Json;
        expect(canonicalJsonBytes(copy)).toEqual(canonicalJsonBytes(value));
        expect(canonicalJsonSha256(copy)).toBe(canonicalJsonSha256(value));
      }),
    );
  });

  it('matches a reference encoder that writes array-index keys in numeric order, then the other keys by code unit', () => {
    assertProperty(
      fc.property(jsonValue, (value) => {
        expect(canonicalJsonStringify(value)).toBe(referenceCanonicalJson(value));
      }),
    );
  });

  it('encodes every value as well-formed UTF-8, escaping lone surrogates', () => {
    assertProperty(
      fc.property(jsonValue, (value) => {
        expect(canonicalJsonStringify(value).isWellFormed()).toBe(true);
        const bytes = canonicalJsonBytes(value);
        expect(Buffer.from(strictUtf8.decode(bytes), 'utf8')).toEqual(bytes);
      }),
    );
  });

  it('decodes canonical bytes and encodes them again to the same bytes', () => {
    assertProperty(
      fc.property(jsonValue, (value) => {
        const bytes = canonicalJsonBytes(value);
        expect(canonicalJsonBytes(JSON.parse(strictUtf8.decode(bytes)))).toEqual(bytes);
      }),
    );
  });

  it('decodes canonical text back to an equal value, so two different values never share an encoding', () => {
    assertProperty(
      fc.property(jsonValue, (value) => {
        expect(isDeepStrictEqual(JSON.parse(canonicalJsonStringify(value)), value)).toBe(true);
      }),
    );
  });

  it('keeps two Unicode normalization forms of a string apart instead of normalizing them', () => {
    const unnormalized = fc
      .oneof(jsonText, fc.constantFrom('\u00e9', '\u212b', '\u1e9b\u0323', 'caf\u00e9', '\uac00'))
      .filter((candidate) => candidate.normalize('NFC') !== candidate.normalize('NFD'));
    assertProperty(
      fc.property(unnormalized, (candidate) => {
        expect(canonicalJsonStringify({ value: candidate.normalize('NFC') })).not.toBe(
          canonicalJsonStringify({ value: candidate.normalize('NFD') }),
        );
      }),
    );
  });

  it('spells every finite number in one shortest form that reads back as the same number', () => {
    assertProperty(
      fc.property(finiteNumber, (value) => {
        const spelling = canonicalJsonStringify(value);
        expect(spelling).toMatch(numberSpelling);
        expect(Number(spelling)).toBe(value);
        expect(canonicalJsonStringify(Number(spelling))).toBe(spelling);
      }),
    );
  });

  const respellings: ReadonlyArray<readonly [string, (value: Json, seed: number) => string]> = [
    ['insertion key order', (value, seed) => JSON.stringify(reinsertKeys(value, seed))],
    ['indented', (value, seed) => JSON.stringify(reinsertKeys(value, seed), null, 2)],
    ['escaped non-ASCII', (value) => escapeNonAscii(JSON.stringify(value))],
    ['surrounding whitespace', (value) => ` \t${JSON.stringify(value)}\r\n`],
  ];

  it('reads every other spelling of a value back to the one canonical spelling', () => {
    assertProperty(
      fc.property(
        jsonValue,
        fc.integer(),
        fc.constantFrom(...respellings),
        (value, seed, [spelling, spell]) => {
          expect(canonicalJsonStringify(JSON.parse(spell(value, seed))), spelling).toBe(
            canonicalJsonStringify(value),
          );
        },
      ),
    );
  });

  it('parses canonical text back to an equal value and refuses every other spelling of it', () => {
    assertProperty(
      fc.property(
        jsonValue,
        fc.integer(),
        fc.constantFrom(...respellings),
        (value, seed, [spelling, spell]) => {
          const canonical = canonicalJsonStringify(value);
          expect(isDeepStrictEqual(parseCanonicalJson(canonical), value)).toBe(true);
          const respelled = spell(value, seed);
          fc.pre(respelled !== canonical);
          expect(() => parseCanonicalJson(respelled), spelling).toThrow(SyntaxError);
        },
      ),
    );
  });
});
