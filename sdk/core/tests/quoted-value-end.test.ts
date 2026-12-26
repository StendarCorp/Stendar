import { describe, expect, it } from 'vitest';

import { quotedDelimiterLookup, quotedValueEndLookups } from '../src/quoted-value-end.js';
import { structuralBoundaries } from '../src/structural-boundaries.js';

describe('holder delimiter lookup', () => {
  it('does not walk empty blocks when a note has one closing quote', () => {
    const text = [
      'The west entrance is beside the garden and the visitor desk.',
      'Go to the information board near the stairs, and pick up a map.',
      'Return to the main hall at noon." The reading room is on the left.',
    ].join(' ');
    const closing = text.indexOf('"');
    let indexedReads = 0;
    const positions = new Proxy([closing], {
      get: (values, property) => {
        if (property === '0' || property === '1') indexedReads += 1;
        return Reflect.get(values, property) as unknown;
      },
    });
    const nextAt = quotedDelimiterLookup(positions, text.length);
    expect(indexedReads).toBeLessThanOrEqual(1);
    expect([nextAt(closing + 1), nextAt(0), nextAt(closing), nextAt(text.length)]).toEqual([
      undefined,
      closing,
      closing,
      undefined,
    ]);
  });

  it('finds delimiters in any query order with at most two indexed reads per query on ordinary labels', () => {
    const label = 'Library corridor and information desk"';
    const text = label.repeat(18);
    const positions = [...text.matchAll(/"/gu)].map(({ index }) => index);
    let reads = 0;
    const counted = new Proxy(positions, {
      get: (values, property) => {
        if (typeof property === 'string' && /^[0-9]+$/u.test(property)) reads += 1;
        return Reflect.get(values, property) as unknown;
      },
    });
    const nextAt = quotedDelimiterLookup(counted, text.length);
    const queries = [text.length, 0, 3 * label.length - 1, label.length, 8 * label.length - 2, 1];
    reads = 0;
    expect(queries.map(nextAt)).toEqual(
      queries.map((start) => positions.find((position) => position >= start)),
    );
    expect(reads).toBeLessThanOrEqual(2 * queries.length);
  });
});

describe('quoted value endpoints', () => {
  it('keeps the first matching delimiter for every opening suffix in ordinary quoted labels', () => {
    const labels = [
      '"Map label"',
      String.raw`\"Trail label\"`,
      String.raw`\\"Library label\\"`,
      "'Quiet room'",
      '`Garden`',
      '"title\\\n continues"',
      '"Paragraph\nNext item',
    ];
    const text = labels.join(' ');
    const openings = [...text.matchAll(/\\*["'`]/gu)].flatMap(({ 0: opening, index }) =>
      Array.from({ length: opening.length }, (_, skipped) => ({
        start: index + skipped,
        opening: opening.slice(skipped),
      })),
    );
    const endpoints = quotedValueEndLookups(text.length, structuralBoundaries(text));
    for (const { start, opening } of openings.reverse()) {
      const delimiter = opening.at(-1) ?? '';
      let expected = text.length;
      let escapes = 0;
      for (let index = start + opening.length; index < text.length; index += 1) {
        const character = text.charAt(index);
        if (character === '\\') {
          escapes += 1;
          continue;
        }
        if (character === '\n' && escapes % 2 === 0) {
          expected = index;
          break;
        }
        if (character === delimiter && (escapes + 1) % (2 * opening.length) === opening.length) {
          expected = index + 1;
          break;
        }
        escapes = 0;
      }
      expect(endpoints.atWidth(start, opening.length, delimiter)).toBe(expected);
      expect(endpoints.withOpening(start, opening)).toBe(expected);
    }
  });

  it('preserves the closing quote and line fallback for ordinary and escaped labels', () => {
    const first = '"Map label"';
    const second = String.raw`\"Trail label\"`;
    const continued = '"title\\\n continues"';
    const unfinished = '"Paragraph\nNext item';
    const text = `${first} ${second} ${continued} ${unfinished}`;
    const closeAt = quotedValueEndLookups(text.length, structuralBoundaries(text)).withOpening;
    const secondAt = first.length + 1;
    const continuedAt = secondAt + second.length + 1;
    const unfinishedAt = continuedAt + continued.length + 1;

    expect(closeAt(0, '"')).toBe(first.length);
    expect(closeAt(secondAt, '\\"')).toBe(secondAt + second.length);
    expect(closeAt(continuedAt, '"')).toBe(continuedAt + continued.length);
    expect(closeAt(unfinishedAt, '"')).toBe(unfinishedAt + '"Paragraph'.length);
  });

  it('does not repeat escape lookbehind across endpoint lookups', () => {
    const first = '"The trail starts beside the pond and passes the visitor center."';
    const second = "'Return by the orchard and the picnic shelter.'";
    const text = `${first}\n${second}`;
    let reads = 0;
    const counted = {
      text,
      charAt: (index: number) => {
        reads += 1;
        return text.charAt(index);
      },
    };
    const endAt = quotedValueEndLookups(text.length, structuralBoundaries(counted)).withOpening;
    const firstEnd = endAt(0, '"');
    const initialReads = reads;
    const secondEnd = endAt(first.length + 1, "'");

    expect([firstEnd, secondEnd]).toEqual([first.length, text.length]);
    expect([endAt(first.length + 1, "'"), endAt(0, '"')]).toEqual([secondEnd, firstEnd]);
    expect(reads).toBe(initialReads);
    expect(reads).toBeLessThanOrEqual(text.length);
  });

  it('checks only the escape runs of delimiters in ordinary prose', () => {
    const first = 'The entrance is beside the statue.';
    const second = 'Follow the footpath to the visitor center.';
    const text = `${first} "Botanical garden".\n${second} 'Trail map'`;
    let reads = 0;
    const counted = {
      text,
      charAt: (index: number) => {
        reads += 1;
        return text.charAt(index);
      },
    };
    const closeAt = quotedValueEndLookups(text.length, structuralBoundaries(counted)).withOpening;
    const firstQuote = first.length + 1;
    const secondQuote = text.length - "'Trail map'".length;

    expect([closeAt(firstQuote, '"'), closeAt(secondQuote, "'")]).toEqual([
      firstQuote + '"Botanical garden"'.length,
      text.length,
    ]);
    expect(reads).toBeLessThanOrEqual(5);
  });
});
