import { describe, expect, it } from 'vitest';

import { openingQuoteContextLookup } from '../src/quote-context.js';

describe('opening quote context', () => {
  it('finds a boundary before zero or more Unicode format characters', () => {
    const prefixes = [
      { text: '', opens: true },
      { text: 'name=', opens: true },
      { text: 'Label (', opens: true },
      { text: 'Label\t', opens: true },
      { text: 'Label\ufeff', opens: true },
      { text: 'Label', opens: false },
      { text: 'Title.', opens: false },
      { text: 'Guide\u{1f9ed}', opens: false },
    ];
    const formatCharacters = ['', '\u200e', '\u2060', '\u{e0001}'];

    for (const { text, opens } of prefixes) {
      for (const first of formatCharacters) {
        for (const second of formatCharacters) {
          const prefix = `${text}${first}${second}`;
          const opensAt = openingQuoteContextLookup(`${prefix}"Title"`);
          expect(opensAt(prefix.length)).toBe(opens);
        }
      }
    }
  });

  it('reuses positive and negative decisions that read a format run', () => {
    const first = 'Heading (\u200e';
    const second = `${first}"Title") Note.\u2060`;
    const text = `${second}"Summary"`;
    let reads = 0;
    const opensAt = openingQuoteContextLookup({
      charAt: (index) => {
        reads += 1;
        return text.charAt(index);
      },
      charCodeAt: (index) => {
        reads += 1;
        return text.charCodeAt(index);
      },
      slice: (start, end) => {
        reads += 1;
        return text.slice(start, end);
      },
    });

    expect([opensAt(first.length), opensAt(second.length)]).toEqual([true, false]);
    const firstReads = reads;
    expect([opensAt(second.length), opensAt(first.length), opensAt(second.length)]).toEqual([
      false,
      true,
      false,
    ]);
    expect(reads).toBe(firstReads);
  });
});
