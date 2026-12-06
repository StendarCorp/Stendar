import { describe, expect, it } from 'vitest';

import {
  elementAttributeValueLookup,
  unclosedElementEndLookup,
} from '../src/element-attributes.js';
import { keyedValueProbes } from '../src/keyed-value-probes.js';
import { quotedValueEndLookups } from '../src/quoted-value-end.js';
import { structuralBoundaries } from '../src/structural-boundaries.js';

describe('element value bounds', () => {
  it('keeps quoted, escaped and incomplete attribute boundaries', () => {
    const values = [
      ['"North hall"', 1, 1, true],
      [String.raw`\"North hall\"`, 2, 2, true],
      ['`North hall`', 1, 1, true],
      ['"North hall\n', 1, 1, false],
      ['north-hall ', 0, 1, true],
    ] as const;
    for (const [text, opening, trailing, closed] of values) {
      const quoteEnds = quotedValueEndLookups(text.length, structuralBoundaries(text));
      const at = elementAttributeValueLookup(
        text,
        keyedValueProbes(text).quoteEndAt,
        quoteEnds.atWidth,
      );
      expect(at(0)).toEqual({
        value: { start: opening, end: text.length - trailing },
        end: closed && opening > 0 ? text.length : text.length - trailing,
        closed,
      });
    }
  });

  it('reuses quote lookups across ordinary attributes without materializing their delimiters', () => {
    const labels = ['"North hall"', String.raw`\"Library\"`, "'Quiet room'", '`Garden`'];
    const text = labels.join(' ');
    const queries = [2, 1, 0, 3, 1, 0].map((index) => text.indexOf(labels[index] ?? ''));
    let reads = 0;
    let slices = 0;
    const counted = {
      text,
      length: text.length,
      charAt: (index: number) => {
        reads += 1;
        return text.charAt(index);
      },
      codePointAt: text.codePointAt.bind(text),
      startsWith: text.startsWith.bind(text),
      slice: (start: number, end?: number) => {
        slices += 1;
        return text.slice(start, end);
      },
    };
    const at = elementAttributeValueLookup(
      counted,
      keyedValueProbes(counted).quoteEndAt,
      quotedValueEndLookups(text.length, structuralBoundaries(counted)).atWidth,
    );
    expect(queries.map((start) => at(start).closed)).toEqual(queries.map(() => true));
    expect(slices).toBe(0);
    expect(reads).toBeLessThanOrEqual(text.length + 8 * queries.length);
  });

  it('shares unclosed text runs while preserving initial characters and line boundaries', () => {
    const note =
      'For visitors following the library corridor, continue past the quiet room and return by the garden gate.\rNorth hall';
    const text = `${note}\nSouth landing <room>`;
    let reads = 0;
    const at = unclosedElementEndLookup({
      length: text.length,
      charAt: (index) => {
        reads += 1;
        return text.charAt(index);
      },
    });
    const positions = [0, 4, 13, 23, 27, 36, 47, 56];
    expect(positions.map(at)).toEqual(positions.map(() => note.length));
    expect(at(3)).toBe(3);
    expect(at(note.length + 1)).toBe(text.indexOf('<'));
    const uncachedSuffixReads = positions.reduce((total, start) => total + note.length - start, 0);
    expect(reads).toBeLessThan(uncachedSuffixReads);
  });
});
