import { describe, expect, it } from 'vitest';

import { lineEndLookup } from '../src/line-end.js';

describe('line-end lookup', () => {
  it('returns the first CR or LF at or after the query, or the end of text', () => {
    const text = 'North\r\nSouth\nEast\rWest';
    const endAt = lineEndLookup(text);
    expect([0, 5, 6, 2, 7, 13, 17, text.length].map(endAt)).toEqual([
      5,
      5,
      6,
      5,
      12,
      17,
      17,
      text.length,
    ]);
  });

  it('bounds text reads for multiple unordered queries on one source', () => {
    const paragraph = [
      'The trail starts beside a pond and follows a short boardwalk.',
      'After the footbridge, the path bends toward a grove of alder trees.',
      'Walk past the map board to reach the shelter at the eastern entrance.',
      'The return path goes by the meadow before reaching the visitor center.',
    ].join(' ');
    const text = `${paragraph}\r\nMap reference`;
    let reads = 0;
    const endAt = lineEndLookup({
      length: text.length,
      charAt: (index) => {
        reads += 1;
        return text.charAt(index);
      },
    });
    const queries = [24, 2, 30, 4, 81, 60, 7, 32];

    expect(queries.map(endAt)).toEqual(queries.map(() => paragraph.length));
    expect(reads).toBeLessThanOrEqual(text.length + 64 * queries.length);
  });
});
