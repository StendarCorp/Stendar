import { describe, expect, it } from 'vitest';

import { holderRecovery } from '../src/holder-recovery.js';
import { keyedValueProbes } from '../src/keyed-value-probes.js';
import { lineEndLookup } from '../src/line-end.js';
import { openingQuoteContextLookup } from '../src/quote-context.js';

describe('holder recovery', () => {
  it('keeps holder opening coordinates and distinguishes an escaped quote', () => {
    const plain = 'note ("  --token';
    const escaped = String.raw`note (\"  --token`;
    const locations = [plain, escaped].map((text) => {
      const recovery = holderRecovery(
        text,
        keyedValueProbes(text),
        openingQuoteContextLookup(text),
        lineEndLookup(text),
      );
      const keyStart = text.indexOf('token');
      return [recovery.quoteBefore(keyStart), recovery.openingBefore(keyStart)];
    });
    expect(locations).toEqual([
      ['"', { delimiter: '"', width: 1 }],
      ['', { delimiter: '"', width: 2 }],
    ]);
  });

  it('preserves the original quote, escape, header and cutoff rules', () => {
    const text = String.raw`north \"desk\" marker"; east" , next` + ' \\\r\nsouth';
    const recovery = holderRecovery(
      text,
      keyedValueProbes(text),
      openingQuoteContextLookup(text),
      lineEndLookup(text),
    );
    const firstQuoted = text.indexOf('"');
    const beforeMark = text.indexOf('";');
    const beforeComma = text.indexOf('" ,');
    expect(recovery.insideEndAt(0, text.length, '"')).toBe(beforeMark);
    expect(recovery.insideEndAt(firstQuoted, text.length, '"')).toBe(firstQuoted);
    expect(recovery.insideEndAt(0, beforeMark - 1, '"')).toBe(beforeMark - 1);
    expect(recovery.headerEndAt(0, '"')).toBe(beforeComma);
    expect(recovery.headerEndAt(beforeComma + 1, '"')).toBe(text.indexOf('\r'));
  });

  it('reuses quote positions for unordered queries on ordinary notes', () => {
    const lines = [
      'north hall, beside the reading room, continue toward the exit',
      'stop at the sign marked courtyard and turn right at the next desk',
      'the guide will meet visitors by the library doors to collect maps',
    ];
    const notes = `${lines.join(' ')}" , next stop`;
    let reads = 0;
    const source = {
      length: notes.length,
      charAt: (index: number) => {
        reads += 1;
        return notes.charAt(index);
      },
    };
    const probes = keyedValueProbes(notes);
    const recovery = holderRecovery(
      source,
      probes,
      openingQuoteContextLookup(notes),
      lineEndLookup(notes),
    );
    const queries = [3, 12, 37, 16, 54, 7, 1, 26];
    const expected = queries.map(() => notes.indexOf('"'));
    expect(queries.map((start) => recovery.insideEndAt(start, notes.length, '"'))).toEqual(
      expected,
    );
    expect(queries.map((start) => recovery.headerEndAt(start, '"'))).toEqual(expected);
    expect(reads).toBeLessThanOrEqual(notes.length + 5 * queries.length);
  });
});
