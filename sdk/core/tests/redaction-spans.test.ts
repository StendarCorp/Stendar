import { describe, expect, it } from 'vitest';

import { mergeSpans, projectSpans } from '../src/redaction-spans.js';

const offsets = Array.from({ length: 64 }, (_, index) => (37 * index) % 64);

describe('redaction span aggregation', () => {
  it('unites touching and overlapping ranges across the safe integer offset range', () => {
    const far = Number.MAX_SAFE_INTEGER - 10;

    expect(
      mergeSpans([
        { start: far + 2, end: far + 4 },
        { start: 6, end: 6 },
        { start: far, end: far + 2 },
        { start: 1, end: 3 },
        { start: far, end: far + 1 },
        { start: 4, end: 3 },
        { start: 2, end: 5 },
      ]),
    ).toEqual([
      { start: 1, end: 5 },
      { start: far, end: far + 4 },
    ]);
  });

  it('reads single-byte starts in a bounded number of passes while combining unordered spans', () => {
    let reads = 0;
    const spans = offsets.map((offset) => ({
      get start() {
        reads += 1;
        return offset * 2;
      },
      end: offset * 2 + 1,
    }));

    const coverage = mergeSpans(spans);
    expect(reads).toBeLessThanOrEqual(offsets.length * 5);
    expect(coverage).toEqual(offsets.map((_, index) => ({ start: index * 2, end: index * 2 + 1 })));
  });
});

describe('redaction span projection', () => {
  it('maps half-open endpoints independently across markers and piece boundaries', () => {
    const pieces = [
      { at: 0, raw: { start: 0, end: 4 }, redacted: true },
      { at: 3, raw: { start: 4, end: 6 }, redacted: false },
      { at: 5, raw: { start: 6, end: 7 }, redacted: true },
    ];

    expect(
      projectSpans(
        [
          { start: 3, end: 3 },
          { start: 0, end: 0 },
          { start: 5, end: 5 },
          { start: 4, end: 6 },
          { start: 8, end: 8 },
          { start: 2, end: 3 },
          { start: 5, end: 3 },
        ],
        pieces,
      ),
    ).toEqual([
      { start: 4, end: 4 },
      { start: 0, end: 4 },
      { start: 6, end: 6 },
      { start: 5, end: 7 },
      { start: 6, end: 7 },
      { start: 0, end: 4 },
      { start: 6, end: 4 },
    ]);
  });

  it('bounds piece reads across unordered starts and ends and preserves input order', () => {
    let reads = 0;
    const pieces = offsets.map((_, index) => {
      const redacted = index % 2 === 0;
      const start = index * 2 + Math.ceil(index / 2);
      const end = start + (redacted ? 3 : 2);
      return {
        get at() {
          reads += 1;
          return index * 2;
        },
        raw: { start, end },
        redacted,
      };
    });
    const spans = offsets.map((offset) => ({ start: offset * 2, end: offset * 2 + 1 }));

    expect(projectSpans(spans, pieces)).toEqual(
      offsets.map((offset) => {
        const start = offset * 2 + Math.ceil(offset / 2);
        return { start, end: start + (offset % 2 === 0 ? 3 : 1) };
      }),
    );
    expect(reads).toBeLessThanOrEqual(2 * pieces.length + 4 * spans.length);
  });
});
