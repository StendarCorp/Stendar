import { describe, expect, it } from 'vitest';

import { jsonWebKeyMemberPositions } from '../src/json-web-key-members.js';
import { keyedValueProbes } from '../src/keyed-value-probes.js';

describe('JSON web key member discovery', () => {
  it('keeps the original member boundary, quoting and separator rules', () => {
    const entries = [
      ['{"kty" : "EC"}', true],
      [String.raw`{\"kty\" = "EC"}`, true],
      ['{ kty\u00a0= EC }', true],
      ['{ north-kty: EC }', false],
      ['{ north_kty: EC }', false],
      ['{ labelkty: EC }', false],
      ['{ KTY: EC }', false],
      ['{ kty appears in a note }', false],
      ['{ région.kty: EC }', true],
    ] as const;
    for (const [text, found] of entries) {
      expect(jsonWebKeyMemberPositions(text, keyedValueProbes(text))).toEqual(
        found ? [text.indexOf('kty')] : [],
      );
    }
  });

  it('advances through ordinary document labels in source order', () => {
    const entries = [
      'Visit the north wing',
      '{"kty" : "EC"}',
      'route = west',
      '{ kty = RSA }',
      'return by noon',
    ];
    const text = entries.join('\n');
    let probes = 0;
    const counted = {
      length: text.length,
      charAt: (index: number) => {
        probes += 1;
        return text.charAt(index);
      },
      startsWith: (match: string, index: number) => {
        probes += 1;
        return text.startsWith(match, index);
      },
      slice: text.slice.bind(text),
    };
    expect(jsonWebKeyMemberPositions(counted, keyedValueProbes(counted))).toEqual([
      text.indexOf('kty'),
      text.lastIndexOf('kty'),
    ]);
    expect(probes).toBeLessThanOrEqual(text.length + 16);
  });
});
