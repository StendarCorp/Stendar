import { describe, expect, it } from 'vitest';

import { keyedValueProbes } from '../src/keyed-value-probes.js';
import { quotedValueEndLookups } from '../src/quoted-value-end.js';
import { quotedValueRecovery } from '../src/quoted-value-recovery.js';
import { structuralBoundaries } from '../src/structural-boundaries.js';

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
      quotedValueEndLookups(text.length, structuralBoundaries(text)).withOpening,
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
    const endAt = quotedValueEndLookups(text.length, structuralBoundaries(text)).withOpening;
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
});
