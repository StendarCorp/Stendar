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
        'export declare const stale: (challengeId: string) => boolean;',
        'export class ActionStale extends Error {}',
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
      'if (stale(challengeId)) throw new ActionStale();',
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

  it('rejects a refusal after a settle that runs only when a branch is taken', () => {
    const result = lintDecidePath([
      'if (challengeId.startsWith("hch_")) {',
      '  sessions.spendDecisionChallenge(challengeId);',
      '}',
      'if (stale(challengeId)) return "action_stale";',
      'return "decided";',
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('runs on only some paths');
  });

  it('rejects a refusal after a settle inside a callback that runs once per element', () => {
    const result = lintDecidePath([
      '[challengeId].forEach((id) => {',
      '  sessions.spendDecisionChallenge(id);',
      '});',
      'if (stale(challengeId)) return "action_stale";',
      'return "decided";',
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('runs on only some paths');
  });

  it.each(['allOrNone', 'where'])(
    'rejects a refusal after a settle inside a decoder that %s calls once per stored row',
    (method) => {
      const result = lintDecidePath([
        `const rows = { ${method}: (decode: (id: string) => Spend) => [decode(challengeId)] };`,
        `rows.${method}((id) => sessions.spendDecisionChallenge(id));`,
        'if (stale(challengeId)) return "action_stale";',
        'return "decided";',
      ]);

      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain('runs on only some paths');
    },
  );

  it('accepts refusals that each return the settled result of their own branch', () => {
    const result = lintDecidePath([
      'if (stale(challengeId)) {',
      '  return sessions.spendDecisionChallenge(challengeId).kind === "spent" ? "action_stale" : "expired";',
      '}',
      'return "reserved";',
    ]);

    expect(result.status, result.output).toBe(0);
  });

  it('accepts a built-in error thrown before the challenge is settled, because it marks a defect that rolls the write back', () => {
    const result = lintDecidePath([
      'if (challengeId.length === 0) throw new TypeError("challenge id is empty");',
      'const settled = sessions.spendDecisionChallenge(challengeId);',
      'return settled.kind === "spent" ? "decided" : "challenge_expired";',
    ]);

    expect(result.status, result.output).toBe(0);
  });
});

function lintSettlingWrite(body: readonly string[], outer: readonly string[] = []) {
  return lintWorkspaceFixture({
    parent: 'control/src/coordination',
    files: {
      'module.ts': [
        'interface Spend {',
        "  readonly kind: 'spent' | 'rejected';",
        '}',
        'interface Sessions {',
        '  readonly spendDecisionChallenge: (context: string, challengeId: string) => Spend;',
        '}',
        'interface Resource {',
        '  readonly write: <A>(operation: (context: string, refuse: (value: A) => never) => A) => A;',
        '}',
        'export declare const stale: (challengeId: string) => boolean;',
        'export declare const Effect: { readonly fail: (reason: string) => string };',
        'export class WriteRejected extends Error {}',
        'export const writeRow = (context: string): void => {',
        '  if (context.length === 0) throw new WriteRejected();',
        '};',
        'export const decide = function* (',
        '  sessions: Sessions,',
        '  resource: Resource,',
        '  challengeId: string,',
        ') {',
        ...outer.map((line) => `  ${line}`),
        '  return yield* [',
        '    resource.write((context: string, refuse: (value: string) => never): string => {',
        '      const settled = sessions.spendDecisionChallenge(context, challengeId);',
        ...body.map((line) => `      ${line}`),
        "      return settled.kind === 'spent' ? 'decided' : refuse('challenge_expired');",
        '    }),',
        '  ];',
        '};',
        '',
      ].join('\n'),
    },
  });
}

describe('integration: a refusal after the settle goes through the write refuse callback', () => {
  it('rejects a refusal thrown as an error class of the module after the challenge is settled', () => {
    const result = lintSettlingWrite(['if (stale(challengeId)) throw new WriteRejected();']);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('refuse argument');
  });

  it('rejects a call after the settle to a helper of the module that throws a refusal', () => {
    const result = lintSettlingWrite(['writeRow(context);']);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('call to writeRow, which throws a refusal');
  });

  it('rejects a refusal failed as an effect after the challenge is settled', () => {
    const result = lintSettlingWrite([
      "if (stale(challengeId)) return Effect.fail('action_stale');",
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('failed effect');
  });

  it('accepts a thrown refusal that a catch passes to refuse', () => {
    const result = lintSettlingWrite([
      'try {',
      '  writeRow(context);',
      '} catch (error) {',
      "  if (error instanceof WriteRejected) return refuse('action_stale');",
      '  throw error;',
      '}',
    ]);

    expect(result.status, result.output).toBe(0);
  });

  it('accepts a bare rethrow and a built-in error after the challenge is settled', () => {
    const result = lintSettlingWrite([
      'if (context.length === 0) throw new TypeError("transaction context is empty");',
      'try {',
      '  writeRow(context);',
      '} catch (error) {',
      "  if (error instanceof WriteRejected) return refuse('action_stale');",
      '  throw error;',
      '}',
    ]);

    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: refuse runs outside a catch that would swallow it', () => {
  it('rejects a refuse call inside the try of Effect.try', () => {
    const result = lintWorkspaceFixture({
      parent: 'control/src/coordination',
      files: {
        'module.ts': [
          'interface Spend {',
          "  readonly kind: 'spent' | 'rejected';",
          '}',
          'interface Sessions {',
          '  readonly spendDecisionChallenge: (context: string, challengeId: string) => Spend;',
          '}',
          'interface Resource {',
          '  readonly write: <A>(operation: (context: string, refuse: (value: A) => never) => A) => A;',
          '}',
          'export declare const Effect: {',
          '  readonly try: <A>(input: { readonly try: () => A; readonly catch: () => Error }) => A;',
          '};',
          'export const decide = (sessions: Sessions, resource: Resource, challengeId: string) =>',
          '  resource.write((context: string, refuse: (value: string) => never): string => {',
          '    const settled = sessions.spendDecisionChallenge(context, challengeId);',
          '    return Effect.try({',
          "      try: () => (settled.kind === 'spent' ? 'decided' : refuse('challenge_expired')),",
          "      catch: () => new Error('storage failed'),",
          '    });',
          '  });',
          '',
        ].join('\n'),
      },
    });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('inside the try of Effect.try');
  });
});

describe('integration: a refusal outside the write still settles first', () => {
  it('rejects a refusal the outer function returns on state it read before the write that settles', () => {
    const result = lintSettlingWrite(
      [],
      ['const fresh = yield* [stale(challengeId)];', "if (fresh) return 'action_stale';"],
    );

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('Settle the challenge before the first exit');
  });

  it('accepts a refusal of the request shape before the outer function reads any state', () => {
    const result = lintSettlingWrite([], ["if (challengeId.length === 0) return 'malformed';"]);

    expect(result.status, result.output).toBe(0);
  });

  it('accepts refusals between the writes of a function that settles in its last write', () => {
    const result = lintSettlingWrite(
      [],
      [
        'const reserved = yield* [resource.write((context: string) => context.length)];',
        "if (reserved === 0) return 'admission_limited';",
      ],
    );

    expect(result.status, result.output).toBe(0);
  });
});
