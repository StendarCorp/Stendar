import { describe, expect, it } from 'vitest';
import {
  assessDecision,
  describeRound,
  simulateEmergency,
  parseDecision,
  type ReviewDecision,
} from './review-decision.ts';

const primary: ReviewDecision = {
  pullRequest: 17,
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  prRun: 12345678901,
  round: 1,
  verdict: 'primary-ready',
};

const now = Date.parse('2026-02-28T12:00:00Z');

describe('review coverage', () => {
  it('accepts a primary verdict for one slot', () => {
    expect(assessDecision(parseDecision(primary), 1, undefined, now)).toMatch(/primary/i);
  });

  it('requires both slots when the protected plan calls for two reviewers', () => {
    expect(() => assessDecision(parseDecision(primary), 2, undefined, now)).toThrow(/second/i);
  });

  it.each([1, 2] as const)('accepts both slots for a plan with %i required', (count) => {
    const both = parseDecision({ ...primary, round: 3, verdict: 'both-ready' });
    expect(assessDecision(both, count, undefined, now)).toMatch(/both/i);
  });

  it('keeps a hold in force', () => {
    const hold = parseDecision({ ...primary, verdict: 'hold' });
    expect(() => assessDecision(hold, 1, undefined, now)).toThrow(/hold/i);
  });
});

describe('public decision fields', () => {
  it('retains the original CI run when a pass carries forward', () => {
    expect(parseDecision({ ...primary, reviewedRun: 42 })).toMatchObject({
      prRun: primary.prRun,
      reviewedRun: 42,
    });
  });

  it.each([
    null,
    [],
    {},
    { ...primary, privateReport: 'private' },
    { ...primary, pullRequest: 0 },
    { ...primary, pullRequest: '17' },
    { ...primary, prRun: -1 },
    { ...primary, prRun: Number.MAX_SAFE_INTEGER + 1 },
    { ...primary, reviewedRun: 0 },
    { ...primary, reviewedRun: '42' },
    { ...primary, reviewedRun: 42, verdict: 'emergency' },
    { ...primary, reviewedRun: 42, verdict: 'hold' },
    { ...primary, base: 'a'.repeat(39) },
    { ...primary, head: primary.head.toUpperCase() },
    { ...primary, head: [primary.head] },
    { ...primary, round: 0 },
    { ...primary, round: 1.5 },
    { ...primary, round: 4, verdict: 'emergency' },
    { ...primary, verdict: 'private' },
    { ...primary, refreshOf: 'c'.repeat(39) },
    { ...primary, refreshOf: primary.head },
    { ...primary, refreshOf: 'c'.repeat(40), reviewedRun: 42 },
    { ...primary, refreshOf: 'c'.repeat(40), verdict: 'hold' },
    { ...primary, refreshOf: 'c'.repeat(40), verdict: 'emergency' },
    { ...primary, groupTree: 'main' },
    { ...primary, groupTree: 'd'.repeat(40), verdict: 'hold' },
    { ...primary, groupTree: 'd'.repeat(40), verdict: 'emergency' },
  ])('rejects malformed decision %# without repeating the input', (input) => {
    expect(() => parseDecision(input)).toThrow(/^Invalid review decision$/);
  });
});

describe('decision origins', () => {
  const earlier = 'c'.repeat(40);
  const fields = { pullRequest: 17, base: primary.base, head: primary.head, prRun: 12, round: 1 };
  const accepted = <const Shape>(shape: [Shape] extends [ReviewDecision] ? Shape : never) => shape;
  const refused = <const Shape>(shape: [Shape] extends [ReviewDecision] ? never : Shape): unknown =>
    shape;

  it('keeps a carried review and a refresh-only review as separate ready origins', () => {
    for (const decision of [
      accepted({ ...fields, verdict: 'primary-ready', reviewedRun: 42 }),
      accepted({ ...fields, verdict: 'both-ready', refreshOf: earlier }),
    ])
      expect(parseDecision(decision)).toEqual(decision);
  });

  it.each([
    ['a hold that carries a review', refused({ ...fields, verdict: 'hold', reviewedRun: 42 })],
    ['a hold that refreshes a review', refused({ ...fields, verdict: 'hold', refreshOf: earlier })],
    [
      'an emergency that carries a review',
      refused({ ...fields, verdict: 'emergency', reviewedRun: 42 }),
    ],
    [
      'an emergency that refreshes a review',
      refused({ ...fields, verdict: 'emergency', refreshOf: earlier }),
    ],
    [
      'a ready result that is both carried and refresh-only',
      refused({ ...fields, verdict: 'primary-ready', reviewedRun: 42, refreshOf: earlier }),
    ],
  ])('refuses %s in the compiler and at the parser', (_case, input) => {
    expect(() => parseDecision(input)).toThrow(/^Invalid review decision$/);
  });
});

describe('extra review rounds', () => {
  const goAhead = 'A maintainer gave the go-ahead for this extra round';

  it.each([4, 7])('rejects round %i without a go-ahead note', (round) => {
    expect(() => parseDecision({ ...primary, round })).toThrow(/^Invalid review decision$/);
  });

  it.each([4, 7])('records round %i with its go-ahead note as the true round', (round) => {
    expect(parseDecision({ ...primary, round, goAhead })).toEqual({ ...primary, round, goAhead });
  });

  it.each([
    { round: 1 },
    { round: 3, verdict: 'both-ready' },
    { round: 0, verdict: 'emergency' },
    { round: 4, verdict: 'emergency' },
  ])('refuses a go-ahead note on a round inside the normal limit %#', (change) => {
    expect(() => parseDecision({ ...primary, ...change, goAhead })).toThrow(
      /^Invalid review decision$/,
    );
  });

  it.each([
    '',
    ' ',
    'ok',
    17,
    ['A maintainer approved this round'],
    'A maintainer approved this round ',
    'A maintainer  approved this round',
    'A maintainer approved this round\nagain',
    'Approved on ABC-9876',
    'Approved on abc9876',
    'Approved in #review',
    'Approved at https://example.com/team',
    'Approved in example.com',
    'Approved by @maintainer',
    'Approved: yes',
    'A'.repeat(161),
  ])('refuses a go-ahead note that is not short plain public text %#', (note) => {
    expect(() => parseDecision({ ...primary, round: 4, goAhead: note })).toThrow(
      /^Invalid review decision$/,
    );
  });
});

describe('emergency review', () => {
  const emergency = parseDecision({ ...primary, verdict: 'emergency', round: 0 });
  const exception = {
    pullRequest: 17,
    base: primary.base,
    head: primary.head,
    issuedAt: '2026-02-28T12:00:00Z',
    expiresAt: '2026-02-28T13:00:00.000Z',
    reason: 'incident',
  };

  it.each(['incident', 'availability', 'funds-at-risk'])(
    'reports %s and calls for retrospective review',
    (reason) => {
      const setting = JSON.stringify({ ...exception, reason });
      expect(() => assessDecision(emergency, 2, setting, now)).toThrow(
        /human authorization unverified/i,
      );
      const result = simulateEmergency(emergency, setting, now);
      expect(result).toContain(reason);
      expect(result).toMatch(/simulation only/i);
      expect(result).toMatch(/retrospective review required/i);
      expect(result).not.toContain(primary.head);
    },
  );

  it.each([
    undefined,
    'private',
    'null',
    JSON.stringify({ ...exception, privateReport: 'private' }),
    JSON.stringify({ ...exception, reason: 'private' }),
    JSON.stringify({ ...exception, reason: ['incident'] }),
  ])('refuses missing or malformed setting %# without publishing its contents', (setting) => {
    expect(() => assessDecision(emergency, 1, setting, now)).toThrow(
      /^Invalid emergency review setting$/,
    );
  });

  it.each([{ pullRequest: 18 }, { base: primary.head }, { head: primary.base }])(
    'refuses an exception for a different comparison %#',
    (change) => {
      const setting = JSON.stringify({ ...exception, ...change });
      expect(() => assessDecision(emergency, 1, setting, now)).toThrow(/does not match/);
    },
  );

  it.each([
    { issuedAt: '2026-02-28T12:00:00.001Z' },
    { expiresAt: '2026-02-28T12:00:00Z' },
    { expiresAt: '2026-02-28T13:00:00.001Z' },
    { issuedAt: '2026-02-28T12:00:00' },
    { issuedAt: '2026-02-28T12:00:00+00:00' },
    { expiresAt: 'private' },
    { expiresAt: [exception.expiresAt] },
  ])('refuses inactive, overlong or malformed windows %#', (change) => {
    const setting = JSON.stringify({ ...exception, ...change });
    expect(() => assessDecision(emergency, 2, setting, now)).toThrow(/time window/i);
  });

  it('does not roll invalid dates forward into a current window', () => {
    const setting = JSON.stringify({
      ...exception,
      issuedAt: '2026-02-29T12:00:00Z',
      expiresAt: '2026-02-29T12:30:00Z',
    });
    const march = Date.parse('2026-03-01T12:15:00Z');
    expect(() => assessDecision(emergency, 2, setting, march)).toThrow(/time window/i);
  });
});

describe('refresh-only rounds', () => {
  const refreshOf = 'c'.repeat(40);

  it('keeps the round of the last reviewed head and needs no go-ahead note', () => {
    const decision = parseDecision({ ...primary, round: 3, refreshOf });
    expect(decision).toEqual({ ...primary, round: 3, refreshOf });
    expect(describeRound(decision)).toBe(
      `round 3 (refresh-only review of ${refreshOf} merged with main, not counted)`,
    );
  });

  it('names an approved extra round and its note alongside the refresh', () => {
    const goAhead = 'A maintainer gave the go-ahead for this extra round';
    expect(describeRound(parseDecision({ ...primary, round: 4, goAhead, refreshOf }))).toBe(
      `round 4 (${goAhead}; refresh-only review of ${refreshOf} merged with main, not counted)`,
    );
  });
});

it('names the group tree a pull request was also reviewed on top of', () => {
  const groupTree = 'd'.repeat(40);
  const decision = parseDecision({ ...primary, reviewedRun: 42, groupTree });
  expect(decision).toEqual({ ...primary, reviewedRun: 42, groupTree });
  expect(describeRound(decision)).toBe(`round 1 (also reviewed on top of group tree ${groupTree})`);
});
