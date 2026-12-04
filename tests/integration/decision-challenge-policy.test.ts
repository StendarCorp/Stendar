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

  it('rejects a refusal failed as an effect before the challenge is settled', () => {
    const result = lintWorkspaceFixture({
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
          'declare const Effect: { readonly fail: (reason: string) => Spend };',
          'export const decide = function* (sessions: Sessions, challengeId: string) {',
          "  if (stale(challengeId)) yield* Effect.fail('action_stale');",
          '  const settled = sessions.spendDecisionChallenge(challengeId);',
          "  return settled.kind === 'spent' ? 'decided' : 'challenge_expired';",
          '};',
          '',
        ].join('\n'),
      },
    });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('rejects a refusal raised by a helper that never returns before the challenge is settled', () => {
    const result = lintWorkspaceFixture({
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
          'declare const refuse: (reason: string) => never;',
          'export const decide = (sessions: Sessions, challengeId: string): string => {',
          "  if (stale(challengeId)) refuse('action_stale');",
          '  const settled = sessions.spendDecisionChallenge(challengeId);',
          "  return settled.kind === 'spent' ? 'decided' : 'challenge_expired';",
          '};',
          '',
        ].join('\n'),
      },
    });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('rejects a refusal returned before a helper in the same module settles the challenge', () => {
    const result = lintWorkspaceFixture({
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
          'const settleVia = (sessions: Sessions, challengeId: string): Spend =>',
          '  sessions.spendDecisionChallenge(challengeId);',
          'export const decide = (sessions: Sessions, challengeId: string): string => {',
          "  if (stale(challengeId)) return 'action_stale';",
          '  const settled = settleVia(sessions, challengeId);',
          "  return settled.kind === 'spent' ? 'decided' : 'challenge_expired';",
          '};',
          '',
        ].join('\n'),
      },
    });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('rejects a refusal returned before a settle the function reached through a name of its own', () => {
    const result = lintDecidePath([
      'const spend = sessions.spendDecisionChallenge;',
      'if (stale(challengeId)) return "action_stale";',
      'const settled = spend(challengeId);',
      'return settled.kind === "spent" ? "decided" : "challenge_expired";',
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('rejects a decide path in a transaction that refuses and settles no challenge at all', () => {
    const result = lintWorkspaceFixture({
      parent: 'control/src/coordination',
      files: {
        'module.ts': [
          'interface Request {',
          '  readonly challengeId: string;',
          '  readonly signature: Uint8Array;',
          '}',
          'declare const stale: (challengeId: string) => boolean;',
          'export const decideInTransaction = (context: string, request: Request): string => {',
          '  if (stale(request.challengeId)) return "action_stale";',
          '  return context.length > 0 && request.signature.byteLength > 0',
          '    ? "decided"',
          '    : "authentication_required";',
          '};',
          '',
        ].join('\n'),
      },
    });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('never settles the challenge');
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
