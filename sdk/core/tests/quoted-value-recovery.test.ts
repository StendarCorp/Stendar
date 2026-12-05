import { describe, expect, it } from 'vitest';

import { keyedValueProbes } from '../src/keyed-value-probes.js';
import { quotedValueEndLookups } from '../src/quoted-value-end.js';
import { quotedValueRecovery } from '../src/quoted-value-recovery.js';

describe('quoted value recovery', () => {
  it('keeps closing and joined-key boundaries for ordinary continued values', () => {
    const first = '"North"';
    const middle = "'West'";
    const last = '`Gate`';
    const text = `${first} +\r\n ${middle} + ${last}\u{e0001}\u200d ： entrance`;
    const middleStart = text.indexOf(middle);
    const lastStart = text.indexOf(last);
    const end = lastStart + last.length;
    const valueAt = quotedValueRecovery(
      text,
      keyedValueProbes(text),
      quotedValueEndLookups(text).withOpening,
    );
    expect(valueAt(0, '"')).toEqual({ end, opening: '"', closing: '"', joinedKeyStart: lastStart });
    expect(valueAt(middleStart, "'")).toEqual({
      end,
      opening: "'",
      closing: "'",
      joinedKeyStart: lastStart,
    });
    expect(valueAt(lastStart, '`')).toEqual({
      end,
      opening: '`',
      closing: '`',
      joinedKeyStart: text.length,
    });
  });

  it('resolves each shared continuation once across ordinary value queries', () => {
    const labels = ['"North"', '"Library"', '"Foyer"', '"East"'];
    const text = labels.join(' + ');
    const starts = labels.map((label) => text.indexOf(label));
    const queries = [0, 2, 1, 0, 3, 1].map((index) => starts[index] ?? 0);
    const probes = keyedValueProbes(text);
    const endAt = quotedValueEndLookups(text).withOpening;
    const visits: number[] = [];
    const valueAt = quotedValueRecovery(
      text,
      {
        ...probes,
        openingQuoteAt: (index) => {
          visits.push(index);
          return probes.openingQuoteAt(index);
        },
      },
      endAt,
    );
    expect(queries.map((start) => valueAt(start, '"'))).toEqual(
      queries.map(() => ({
        end: text.length,
        opening: '"',
        closing: '"',
        joinedKeyStart: text.length,
      })),
    );
    expect(visits).toEqual(starts.slice(1));
  });

  it('preserves assignment lookahead from every code-unit boundary in ordinary text', () => {
    const samples = [
      'route\u200d\u{e0001}\u{e007f}\t： east',
      'color\u{1f7e9} = green',
      'area\n => west',
      'entry\u200e notes',
      `${'Library floor plan'.padEnd(63)}\u{e0001}： north`,
    ];
    const originalAhead = /^[\s\p{Cf}]*(?:=>|[:=\uff1a])/u;
    for (const text of samples) {
      const { assignmentAheadAt } = keyedValueProbes(text);
      const positions = Array.from({ length: text.length + 1 }, (_, index) => index);
      expect(positions.map(assignmentAheadAt)).toEqual(
        positions.map((index) => originalAhead.test(text.slice(index))),
      );
    }
  });
});
