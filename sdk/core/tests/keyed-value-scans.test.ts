import { describe, expect, it } from 'vitest';

import { compoundKeyCandidates } from '../src/compound-key-candidates.js';
import { keyedValueProbes } from '../src/keyed-value-probes.js';
import { keyedValueScans } from '../src/keyed-value-scans.js';

describe('keyed value scans', () => {
  it('keeps the preferred numbered word and the unnumbered fallback', () => {
    const examples = [
      [' 𝟙. 𐐀rea}', '𐐀rea'],
      [' , 2) east]', 'east'],
      [' 2. & later', '2.'],
      [' , café;', 'café'],
      [' next🚪', undefined],
    ] as const;
    for (const [text, expected] of examples) {
      const word = keyedValueScans(text, keyedValueProbes(text), () => -1).followingWordAt(0);
      expect(word === undefined ? undefined : text.slice(word.start, word.end)).toBe(expected);
    }
  });
  it('keeps the boundaries for a nested key, a following token and a trailing key', () => {
    const text =
      'map(token: north) map[token: north]; Bearer\tSampleLabel; "name label next => " west';
    const probes = keyedValueProbes(text);
    const candidates = compoundKeyCandidates(text, probes);
    const scans = keyedValueScans(
      text,
      probes,
      (start) => candidates.nestedAssignmentAt(start)?.valueStart ?? -1,
    );
    expect(scans.unquotedBoundsAt(0)).toEqual({ end: 'map(token:'.length, innerKeyStart: 4 });
    const bracketed = text.indexOf('map[');
    expect(scans.unquotedBoundsAt(bracketed)).toEqual({
      end: bracketed + 'map'.length,
      innerKeyStart: -1,
    });
    const labelStart = text.indexOf('SampleLabel');
    expect(scans.followingTokenAt(labelStart - 1)).toEqual({
      start: labelStart,
      end: labelStart + 'SampleLabel'.length,
    });
    const opening = text.indexOf('"');
    const end = text.lastIndexOf('"') + 1;
    expect(scans.trailingKeyStart(opening, { opening: '"', closing: '"', end })).toBe(
      text.indexOf('next'),
    );
  });

  it('classifies an ordinary nested opener once across multiple value lookups', () => {
    const text = 'guide-path.to-library-entrance(token: sample)';
    const probes = keyedValueProbes(text);
    const candidates = compoundKeyCandidates(text, probes);
    const calls: number[] = [];
    const scans = keyedValueScans(text, probes, (start) => {
      calls.push(start);
      return candidates.nestedAssignmentAt(start)?.valueStart ?? -1;
    });
    const starts = [0, 6, 12, 15, 3];
    const innerKeyStart = text.indexOf('token');
    const end = text.indexOf(':') + 1;
    expect(starts.map(scans.unquotedBoundsAt)).toEqual(starts.map(() => ({ end, innerKeyStart })));
    expect(calls).toEqual([innerKeyStart]);
  });
});
