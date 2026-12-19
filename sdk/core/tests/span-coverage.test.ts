import { describe, expect, it } from 'vitest';

import { sanitizeErrorText } from '../src/errors.js';
import { appendEndOrderedSpan, forwardSpanCoverage, type Span } from '../src/span-coverage.js';

describe('end-ordered span coverage', () => {
  it('unites adjacent ranges, nested ranges and equal ends while keeping gaps', () => {
    const coverage: Span[] = [];
    const spans = [
      { start: 1, end: 3 },
      { start: 5, end: 6 },
      { start: 8, end: 10 },
      { start: 3, end: 10 },
      { start: 12, end: 14 },
    ];

    for (const span of spans) appendEndOrderedSpan(coverage, span);

    expect(coverage).toEqual([
      { start: 1, end: 10 },
      { start: 12, end: 14 },
    ]);
  });

  it('includes the start of each span and excludes its end', () => {
    const covers = forwardSpanCoverage([
      { start: 1, end: 3 },
      { start: 5, end: 8 },
    ]);

    expect(Array.from({ length: 10 }, (_, position) => covers(position))).toEqual([
      false,
      true,
      true,
      false,
      false,
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it('reads at most one span per lookup plus one per forward step', () => {
    const coverage = Array.from({ length: 64 }, (_, index) => ({
      start: index * 2,
      end: index * 2 + 1,
    }));
    let reads = 0;
    const observed = coverage.map((span) => ({
      start: span.start,
      get end() {
        reads += 1;
        return span.end;
      },
    }));

    const covers = forwardSpanCoverage(observed);
    expect(coverage.every(({ start }) => covers(start))).toBe(true);
    expect(reads).toBeLessThanOrEqual(coverage.length * 2 - 1);
  });
});

describe('sanitizeErrorText on separate JSON web key records', () => {
  it('redacts key members and keeps fields with the same name between records', () => {
    const text =
      '{"first":{"kty":"EC","d":"example-one"},"page":{"d":"Tuesday"},"second":{"kty":"EC","d":"example-two"}}';

    expect(sanitizeErrorText(text)).toBe(
      '{"first":{"kty":"EC","d":"[REDACTED]"},"page":{"d":"Tuesday"},"second":{"kty":"EC","d":"[REDACTED]"}}',
    );
  });
});
