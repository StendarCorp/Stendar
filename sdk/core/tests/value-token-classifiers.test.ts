import { describe, expect, it } from 'vitest';

import { codePointRunEndLookup } from '../src/character-run-end.js';
import { valueTokenClassifiers } from '../src/value-token-classifiers.js';

const NUMBER = /^\p{N}$/u;

describe('value token classifiers', () => {
  it('matches the previous token predicates for ordinary text and every clipped range', () => {
    const exact = {
      hasEquals: (token: string) => token.includes('='),
      isAuthorizationScheme: (token: string) =>
        /^(?:basic|bearer|digest|negotiate|token)$/i.test(token),
      isBareNumber: (token: string) => /^\p{N}+$/u.test(token),
      isListMarker: (token: string) => /^(?:\p{N}+[.)]|[\p{Pd}*\u2022\u00b7#]+)$/u.test(token),
      isFirstListedWord: (token: string) =>
        /^(?:\p{N}+[.)])?[\p{L}\p{M}]+(?:-[\p{L}\p{M}]+)*$/u.test(token),
      isStructureCloseOnly: (token: string) => /^[)\]}]+$/u.test(token),
      isUsagePlaceholder: (token: string) => /^<[a-z][a-z-]*>$/u.test(token),
    };
    const samples = [
      'map=west Bearer <room-name>',
      '𝟙.École-du-Lac ٤) 𐐀rea',
      '••· #—\u{10ead} )]}',
      'west--room note\u0301',
      ' basic \n bearerA \n negotiate',
    ];
    for (const text of samples) {
      const actual = valueTokenClassifiers(
        text,
        codePointRunEndLookup(text, (value) => NUMBER.test(value)),
      );
      for (let start = 0; start <= text.length; start += 1) {
        for (let end = start; end <= text.length; end += 1) {
          const token = text.slice(start, end);
          for (const name of Object.keys(exact) as (keyof typeof exact)[]) {
            expect(actual[name](start, end)).toBe(exact[name](token));
          }
        }
      }
    }
  });

  it('reuses range summaries across overlapping ordinary label queries', () => {
    const path = 'north-library-reading-room-main-hall-garden-visitor-center';
    const note = `${path} and quiet visitor seating beside the information desk by the west windows`;
    let reads = 0;
    let longestSlice = 0;
    const text = {
      length: note.length,
      charAt: (index: number) => {
        reads += 1;
        return note.charAt(index);
      },
      slice: (start: number, end: number) => {
        longestSlice = Math.max(longestSlice, end - start);
        return note.slice(start, end);
      },
    };
    const actual = valueTokenClassifiers(
      text,
      codePointRunEndLookup(text, (value) => NUMBER.test(value)),
    );
    const starts = [0, 6, 14, 22, 27, 32, 37, 44, 0, 6, 14, 22];
    expect(starts.map((start) => actual.hasEquals(start, note.length))).toEqual(
      starts.map(() => false),
    );
    expect(starts.map((start) => actual.isFirstListedWord(start, path.length))).toEqual(
      starts.map(() => true),
    );
    expect(longestSlice).toBe(0);
    expect(reads).toBeLessThanOrEqual(6 * note.length + 64 * starts.length);
  });
});
