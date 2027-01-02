import { describe, expect, it } from 'vitest';

import { baselineAssignments } from '../src/baseline-assignments.js';
import {
  compoundKeyCandidates,
  nextKeyCandidate,
  quotedKeyStarts,
} from '../src/compound-key-candidates.js';
import { sanitizeErrorText } from '../src/errors.js';
import { keyedValueProbes } from '../src/keyed-value-probes.js';
import { collectKeyedSpans } from '../src/keyed-value-scans.js';
import { structuralBoundaries } from '../src/structural-boundaries.js';

describe('compound key candidates', () => {
  it('skips prose before and between quoted candidates without discarding a rejected opening', () => {
    const text =
      'Find the visitor desk by the sign marked "Map". Then read "X-Library-Floor", "Second".';
    const candidate = compoundKeyCandidates(text, keyedValueProbes(text)).headerAt;
    const attempted: number[] = [];
    const found = nextKeyCandidate(
      text.length,
      0,
      (start) => {
        attempted.push(start);
        return candidate(start);
      },
      quotedKeyStarts(text.length, structuralBoundaries(text)),
    );
    expect(found?.key).toBe('X-Library-Floor');
    expect(attempted).toEqual([
      text.indexOf('"Map"'),
      text.indexOf('". Then'),
      text.indexOf('"X-Library-Floor"'),
    ]);
  });

  it('keeps the baseline and nested restrictions on assignment operators', () => {
    const operators = [
      [':', 1, true, true],
      ['=', 1, true, true],
      ['=>', 2, false, true],
      [':>', 1, false, true],
      ['：', 1, false, true],
      ['+=', 2, false, false],
      ['||=', 3, false, false],
      ['??=', 3, false, false],
    ] as const;
    const key = 'token';
    for (const [operator, width, baseline, nested] of operators) {
      const text = `${key}${operator} west`;
      const candidates = compoundKeyCandidates(text, keyedValueProbes(text));
      expect(
        [...baselineAssignments(text)].map(({ key, start, end }) => [key, text.slice(start, end)]),
      ).toEqual(baseline ? [[key, 'west']] : []);
      expect(candidates.assignmentAt(0)?.resumeAt).toBe(key.length + width);
      expect(candidates.nestedAssignmentAt(0)?.valueStart).toBe(
        nested ? key.length + width : undefined,
      );
    }
  });

  it('uses the same leading key characters for a capture and word-list recovery', () => {
    const text = 'seed: maple 2d = north; room: west';
    const probes = keyedValueProbes(text);
    const capture = nextKeyCandidate(
      text.length,
      text.indexOf('2d'),
      compoundKeyCandidates(text, probes).assignmentAt,
    );
    expect(capture?.key).toBe('d');
    expect(sanitizeErrorText(text)).toBe('seed: [REDACTED] 2d = north; room: west');
  });

  it('keeps ordinary capture and resume boundaries before any key filter', () => {
    const entries = [
      ['assignmentAt', ' _12path+= west', 'path', '+=', false],
      ['assignmentAt', ' "label" ] ： east', 'label', '：', true],
      ['spacedAssignmentAt', " 'room label' ??= west", 'room label', '??=', true],
      ['headerAt', ' "X-Route-Name",\n "east"', 'X-Route-Name', '', true],
      ['headerAt', ' "CooKie", "east"', 'CooKie', '', true],
      ['callAt', ` _3setRoute(:area.name, 'front gate', 15 => west`, 'setRoute', '', false],
      ['flagAt', ' _3--route-name=west', 'route-name', '', false],
      ['flagAt', ` --route-name',\r\n west`, 'route-name', '', false],
      ['nestedAssignmentAt', ' "room":west', 'room', ':', true],
    ] as const;

    for (const [family, text, key, separator, quotedKey] of entries) {
      const at = compoundKeyCandidates(text, keyedValueProbes(text))[family];
      const valueStart = text.lastIndexOf(text.endsWith('west') ? 'west' : 'east');
      const resumeAt = separator ? text.indexOf(separator) + separator.length : valueStart;
      expect(nextKeyCandidate(text.length, 0, at)).toEqual({
        key,
        keyStart: 1,
        valueStart: family === 'headerAt' ? valueStart - 1 : valueStart,
        resumeAt:
          family === 'callAt' ? 1 + key.length : family === 'headerAt' ? valueStart - 1 : resumeAt,
        quotedKey,
        holderClosed: family === 'headerAt' || family === 'callAt' || text.includes("name'"),
      });
    }
  });

  it('uses bounded shared probes for the ordinary candidate grammars on one source', () => {
    const lines = [
      'room=west, floor=8, door: north',
      '"room title" = "reading room"',
      '"X-Library-Floor", "Second"',
      'setRoute(area.branch, place.north, 8 => desk',
      'read-map --floor 8 --route west',
    ];
    const fixture = lines.join('\n');
    let reads = 0;
    let capturedUnits = 0;
    const source = {
      length: fixture.length,
      charAt: (index: number) => {
        reads += 1;
        return fixture.charAt(index);
      },
      slice: (start: number, end: number) => {
        capturedUnits += end - start;
        return fixture.slice(start, end);
      },
      startsWith: fixture.startsWith.bind(fixture),
    };
    const candidates = compoundKeyCandidates(source, keyedValueProbes(source));
    for (const at of Object.values(candidates)) {
      let from = 0;
      for (
        let found = nextKeyCandidate(source.length, from, at);
        found !== null;
        found = nextKeyCandidate(source.length, from, at)
      ) {
        expect(found.keyStart).toBeGreaterThanOrEqual(from);
        expect(found.resumeAt).toBeGreaterThan(found.keyStart);
        from = found.resumeAt;
      }
    }
    expect(reads + capturedUnits).toBeLessThanOrEqual(45 * fixture.length);
  });

  it('resumes at accepted recovery boundaries and copies only the visited key captures', () => {
    const fixture = 'room=west, password="visitor note floor=8", route=east';
    let capturedUnits = 0;
    const text = {
      length: fixture.length,
      charAt: fixture.charAt.bind(fixture),
      startsWith: fixture.startsWith.bind(fixture),
      slice: (start: number, end: number) => {
        capturedUnits += end - start;
        return fixture.slice(start, end);
      },
    };
    const candidates = compoundKeyCandidates(text, keyedValueProbes(text));
    const visited: [string, number][] = [];
    const end = fixture.lastIndexOf('"');
    const span = { start: fixture.indexOf('visitor'), end };
    const spans = collectKeyedSpans(text.length, candidates.assignmentAt, (found, redactedUpTo) => {
      visited.push([found.key, redactedUpTo]);
      return found.key === 'password' ? { span, resumeAt: end + 1 } : null;
    });
    expect(spans).toEqual([span]);
    expect(visited).toEqual([
      ['room', 0],
      ['password', 0],
      ['route', end],
    ]);
    expect(capturedUnits).toBe('roompasswordroute'.length);
    expect(sanitizeErrorText(fixture)).toBe('room=west, password="[REDACTED]", route=east');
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
