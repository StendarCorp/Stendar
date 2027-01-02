import { describe, expect, it } from 'vitest';
import { settingsOperations } from '../src/operations/approvals.js';

const credentialId = `ncr_${'a'.repeat(32)}`;
const cap = { kind: 'bounded', amount: '50' };
const end = '2026-12-24T01:00:00.000Z';
const on = (duration: object) => ({ kind: 'on', cap, duration });
const answered = (endsAt: string | null) => ({ kind: 'on', cap, endsAt });

const fits = (approvals: object, recorded: object) =>
  settingsOperations.setAgentCard.acceptInput(
    { credentialId, approvals, expectedVersion: 1 },
    { kind: 'set', credentialId, setting: { approvals: recorded, version: 2 } },
  ).kind;

describe('the card approvals that an agent was given', () => {
  it.each([
    ['until turned off', on({ kind: 'no_end' }), answered(null)],
    ['for a time', on({ kind: 'milliseconds', milliseconds: 60_000 }), answered(end)],
    ['until a moment', on({ kind: 'until', endsAt: end }), answered(end)],
    ['as off', { kind: 'off' }, { kind: 'off' }],
  ])('fit %s', (_asked, approvals, recorded) => {
    expect(fits(approvals, recorded)).toBe('accepted');
  });

  it.each([
    [
      'no end for a limited time',
      on({ kind: 'milliseconds', milliseconds: 60_000 }),
      answered(null),
    ],
    ['an end for an unlimited one', on({ kind: 'no_end' }), answered(end)],
    ['no end for a set moment', on({ kind: 'until', endsAt: end }), answered(null)],
    ['approvals that were to be off', { kind: 'off' }, answered(null)],
    ['no approvals where some were asked for', on({ kind: 'no_end' }), { kind: 'off' }],
  ])('do not fit %s', (_difference, approvals, recorded) => {
    expect(fits(approvals, recorded)).toBe('answers-something-else');
  });
});
