import { describe, expect, it } from 'vitest';

import { forwardPositionLookup } from '../src/element-positions.js';
import { sanitizeErrorText } from '../src/errors.js';

describe('forward element position lookup', () => {
  it('finds the first position at or after each ordered lookup for a name', () => {
    const lookup = forwardPositionLookup(
      new Map([
        ['entry', [2, 6, 12]],
        ['status', [1, 4]],
      ]),
    );

    expect([
      lookup('entry', 0),
      lookup('entry', 2),
      lookup('entry', 3),
      lookup('status', 3),
      lookup('entry', 12),
      lookup('entry', 13),
      lookup('status', 14),
      lookup('missing', 14),
    ]).toEqual([2, 2, 6, 4, 12, undefined, undefined, undefined]);
  });

  it('starts a new traversal at the beginning of the same index', () => {
    const positions = new Map([['entry', [2, 6, 12]]]);
    const first = forwardPositionLookup(positions);
    const second = forwardPositionLookup(positions);

    expect([first('entry', 12), second('entry', 2), first('entry', 13)]).toEqual([
      12,
      2,
      undefined,
    ]);
  });

  it('reads each position once as it advances plus one read per lookup', () => {
    const offsets = Array.from({ length: 64 }, (_, index) => index * 2);
    const positions = [...offsets];
    let reads = 0;
    offsets.forEach((offset, index) => {
      Object.defineProperty(positions, index, {
        get: () => {
          reads += 1;
          return offset;
        },
      });
    });

    const lookup = forwardPositionLookup(new Map([['entry', positions]]));
    expect(offsets.map((offset) => lookup('entry', offset))).toEqual(offsets);
    expect(reads).toBeLessThanOrEqual(positions.length - 1 + offsets.length);
  });
});

describe('sanitizeErrorText on named configuration entries', () => {
  it('keeps each redaction inside its own element across tag traversals', () => {
    const entries =
      '<entry name="password">example-one</entry> <entry name="timeout">30</entry> <entry name="password">example-two</entry>';

    expect(sanitizeErrorText(entries)).toBe(
      '<entry name="password">[REDACTED]</entry> <entry name="timeout">30</entry> <entry name="password">[REDACTED]</entry>',
    );
  });
});
