import { describe, expect, it } from 'vitest';

import { keyedValueProbes } from '../src/keyed-value-probes.js';

describe('keyed value probes', () => {
  it('places a value after its operator or leaves the existing boundary', () => {
    const separated = ':=\t"Title"';
    const adjacent = '=:\\"Title\\"';
    const bare = ':=label';

    expect(keyedValueProbes(separated).operatorTailEnd(1)).toBe(separated.indexOf('"'));
    expect(keyedValueProbes(adjacent).operatorTailEnd(1)).toBe(adjacent.indexOf('\\'));
    expect(keyedValueProbes(bare).operatorTailEnd(1)).toBe(1);
  });

  it('keeps quote and group boundaries for a continued label', () => {
    const head = '"First"';
    const separator = ' +\r\n\t';
    const tail = "'Second'";
    const group = '  [notes]';
    const probes = keyedValueProbes(head + separator + tail + group);
    const nextQuote = head.length + separator.length;
    const endOfQuotes = nextQuote + tail.length;

    expect(probes.continuedQuoteAt(head.length)).toBe(nextQuote);
    expect(probes.openingQuoteAt(nextQuote)).toBe("'");
    expect(probes.followingGroupAt(endOfQuotes)).toBe(endOfQuotes + 2);
    expect(keyedValueProbes('  [REDACTED]').followingGroupAt(0)).toBeUndefined();
  });
});
