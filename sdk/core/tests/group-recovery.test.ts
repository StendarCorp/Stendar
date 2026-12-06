import { describe, expect, it } from 'vitest';

import { groupRecovery } from '../src/group-recovery.js';
import { keyedValueProbes } from '../src/keyed-value-probes.js';
import { structuralBoundaries } from '../src/structural-boundaries.js';

describe('grouped value recovery', () => {
  it('keeps group boundaries for mixed delimiters, quotes, angle groups and end of input', () => {
    const fragments = [
      String.raw`{name: "a \"quoted\" } label", room: [west}}`,
      "[note: `a ] label`, path: 'west']",
      '<map title="a > label">',
      '[pending',
    ] as const;
    const text = fragments.join(' / ');
    const { endAt } = groupRecovery(
      text.length,
      keyedValueProbes(text).followingGroupAt,
      structuralBoundaries(text),
    );
    const first = fragments[0].length;
    const second = first + 3;
    const third = second + fragments[1].length + 3;
    const fourth = third + fragments[2].length + 3;
    expect([fourth, 0, third, second, text.indexOf('[west')].map(endAt)).toEqual([
      text.length,
      first,
      text.indexOf('>', third) + 1,
      third - 3,
      first - 1,
    ]);

    const label = '{name: "meet at [north] today"}';
    const labelGroups = groupRecovery(
      label.length,
      keyedValueProbes(label).followingGroupAt,
      structuralBoundaries(label),
    );
    expect(labelGroups.endAt(0)).toBe(label.length);
    expect(labelGroups.endAt(label.indexOf('['))).toBe(label.indexOf(']') + 1);
  });

  it('bounds escape lookbehind and reuses the results for following groups', () => {
    const groups = ['[north]', '{room: "Library"}', '<map>', '[REDACTED]', '[south]'];
    const text = `route ${groups.join(' ')}`;
    const probes = keyedValueProbes(text);
    let escapeReads = 0;
    let probeCalls = 0;
    const recovery = groupRecovery(
      text.length,
      (index) => {
        probeCalls += 1;
        return probes.followingGroupAt(index);
      },
      structuralBoundaries({
        text,
        charAt: (index) => {
          escapeReads += 1;
          return text.charAt(index);
        },
      }),
    );
    const angle = text.indexOf('<map>');
    const firstEnd = text.indexOf(' [REDACTED]');
    const starts = [5, text.indexOf(' {'), angle - 1, 5, text.indexOf(' [south]'), 5];
    expect(escapeReads).toBe(0);
    expect(starts.map(recovery.afterFollowing)).toEqual([
      firstEnd,
      firstEnd,
      firstEnd,
      firstEnd,
      text.length,
      firstEnd,
    ]);
    expect(recovery.endAt(angle)).toBe(firstEnd);
    expect(escapeReads).toBeLessThanOrEqual(text.length);
    expect(probeCalls).toBe(starts.length + 4);
  });
});
