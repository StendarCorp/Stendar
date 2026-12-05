import { describe, expect, it } from 'vitest';

import { quotedValueEndLookups } from '../src/quoted-value-end.js';

describe('quoted value endpoints', () => {
  it('preserves the closing quote and line fallback for ordinary and escaped labels', () => {
    const first = '"Map label"';
    const second = String.raw`\"Trail label\"`;
    const continued = '"title\\\n continues"';
    const unfinished = '"Paragraph\nNext item';
    const text = `${first} ${second} ${continued} ${unfinished}`;
    const closeAt = quotedValueEndLookups(text).withOpening;
    const secondAt = first.length + 1;
    const continuedAt = secondAt + second.length + 1;
    const unfinishedAt = continuedAt + continued.length + 1;

    expect(closeAt(0, '"')).toBe(first.length);
    expect(closeAt(secondAt, '\\"')).toBe(secondAt + second.length);
    expect(closeAt(continuedAt, '"')).toBe(continuedAt + continued.length);
    expect(closeAt(unfinishedAt, '"')).toBe(unfinishedAt + '"Paragraph'.length);
  });

  it('reuses one pass over the source for repeated endpoint lookups', () => {
    const first = '"The trail starts beside the pond and passes the visitor center."';
    const second = "'Return by the orchard and the picnic shelter.'";
    const text = `${first}\n${second}`;
    let reads = 0;
    const endAt = quotedValueEndLookups({
      length: text.length,
      charAt: (index) => {
        reads += 1;
        return text.charAt(index);
      },
    }).withOpening;
    const firstEnd = endAt(0, '"');
    const secondEnd = endAt(first.length + 1, "'");
    const initialReads = reads;

    expect([firstEnd, secondEnd]).toEqual([first.length, text.length]);
    expect([endAt(first.length + 1, "'"), endAt(0, '"')]).toEqual([secondEnd, firstEnd]);
    expect(reads).toBe(initialReads);
    expect(reads).toBeLessThanOrEqual(text.length);
  });
});
