import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'decision-challenge-policy(settle-before-refusing)';

function lintDecidePath(body: readonly string[]) {
  return lintWorkspaceFixture({
    parent: 'control/src/coordination',
    files: {
      'module.ts': [
        'interface Spend {',
        "  readonly kind: 'spent' | 'rejected';",
        '}',
        'interface Sessions {',
        '  readonly spendDecisionChallenge: (challengeId: string) => Spend;',
        '}',
        'declare const stale: (challengeId: string) => boolean;',
        'export const decide = (sessions: Sessions, challengeId: string): string => {',
        ...body.map((line) => `  ${line}`),
        '};',
        '',
      ].join('\n'),
    },
  });
}

describe('integration: a decide path settles its decision challenge before it refuses', () => {
  it('rejects a refusal returned before the challenge is settled and names settling first', () => {
    const result = lintDecidePath([
      'if (stale(challengeId)) return "action_stale";',
      'const settled = sessions.spendDecisionChallenge(challengeId);',
      'return settled.kind === "spent" ? "decided" : "challenge_expired";',
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('Settle the challenge before the first exit');
  });

  it('rejects a raised refusal thrown before the challenge is settled', () => {
    const result = lintDecidePath([
      'if (stale(challengeId)) throw new TypeError("action_stale");',
      'const settled = sessions.spendDecisionChallenge(challengeId);',
      'return settled.kind === "spent" ? "decided" : "challenge_expired";',
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('accepts a decide path that settles the challenge before its first refusal', () => {
    const result = lintDecidePath([
      'const settled = sessions.spendDecisionChallenge(challengeId);',
      'if (stale(challengeId)) return "action_stale";',
      'return settled.kind === "spent" ? "decided" : "challenge_expired";',
    ]);

    expect(result.status, result.output).toBe(0);
  });

  it('accepts a refusal returned from a nested reader that settles no challenge', () => {
    const result = lintDecidePath([
      'const read = (): string | undefined => {',
      '  if (stale(challengeId)) return "action_stale";',
      '  return undefined;',
      '};',
      'const settled = sessions.spendDecisionChallenge(challengeId);',
      'return read() ?? (settled.kind === "spent" ? "decided" : "challenge_expired");',
    ]);

    expect(result.status, result.output).toBe(0);
  });
});
