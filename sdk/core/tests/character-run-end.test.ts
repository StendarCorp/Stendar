import { describe, expect, it } from 'vitest';

import { characterRunEndLookup } from '../src/character-run-end.js';

describe('character run endpoints', () => {
  it('reuses a scanned run for interior queries and still finds earlier boundaries', () => {
    const text = 'information desk';
    let reads = 0;
    const endAt = characterRunEndLookup(
      {
        length: text.length,
        charAt: (index) => {
          reads += 1;
          return text.charAt(index);
        },
      },
      (character) => character !== ' ',
    );

    expect([endAt(2), endAt(8), endAt(11)]).toEqual([11, 11, 11]);
    expect(reads).toBeLessThanOrEqual(10);
    expect([endAt(0), endAt(13), endAt(12), endAt(3)]).toEqual([11, 16, 16, 11]);
  });
});
