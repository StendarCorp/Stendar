import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const settling = 'decision-challenge-policy(settle-before-refusing)';
const defaulting = 'parse-policy(failure-not-default)';
const commands = 'shell-command-policy(no-command-concatenation)';
const promises = 'effect-promise-policy(no-effect-promise)';

const module = `import { Effect } from 'effect';
interface Row {
  readonly decode: <A>(record: string, read: (columns: { readonly id: string }) => A) => A;
}
interface Rows {
  readonly only: Row;
  readonly first: Row | undefined;
  readonly map: <A>(read: (row: Row) => A) => readonly A[];
  readonly filter: (holds: (row: Row) => boolean) => Rows;
  readonly some: (holds: (row: Row) => boolean) => boolean;
}
export interface Spend {
  readonly kind: 'spent' | 'rejected';
}
export interface Sessions {
  readonly spendDecisionChallenge: (challengeId: string) => Spend;
}
export interface Resource {
  readonly write: <A>(operation: (context: string, refuse: (value: A) => never) => A) => A;
}
export declare const rows: Rows;
export declare const stale: (id: string) => boolean;
export class Rejected extends Error {}
export const work = Effect.succeed(1);
`;

const lintModule = (rule: string, source: string) => {
  const result = lintWorkspaceFixture({
    parent: 'control/src/coordination',
    files: { 'module.ts': `${module}${source}\n` },
  });
  return { ...result, hits: result.output.split(rule).length - 1 };
};

const refusing = `{
  if (id.length === 0) throw new Rejected();
  return id;
}`;
const parseRow = `export const parseRow = (row: Row) => row.decode('record', ({ id }) => ${refusing});`;
const check = `export const check = ({ id }: { readonly id: string }) => ${refusing};`;

const settlingWrite = (above: string, below: string) => `
export const decide = (sessions: Sessions, resource: Resource, challengeId: string): string =>
  resource.write((context: string, refuse: (value: string) => never): string => {
    ${above}
    const settled = sessions.spendDecisionChallenge(challengeId);
    if (settled.kind !== 'spent') return refuse('challenge_expired');
    ${below}
    return context;
  });`;

const decidePath = (body: string) => `
export const decide = (sessions: Sessions, challengeId: string): string => {
  ${body}
  return settled.kind === 'spent' ? 'decided' : 'challenge_expired';
};`;

const swallowed = (read: string) => `
export const load = () => {
  try {
    return ${read};
  } catch {
    return null;
  }
};`;

describe('integration: a reader of a stored row hides no refusal from the settle rule', () => {
  it.each([
    ['called', parseRow, 'parseRow(rows.only);'],
    ['called for every row', parseRow, 'rows.map((row) => parseRow(row));'],
    ['handed over by name', parseRow, 'rows.map(parseRow);'],
    ['called to leave out rows', parseRow, 'rows.filter((row) => parseRow(row).length > 0);'],
    ['called to find a row', parseRow, 'rows.some((row) => parseRow(row).length > 0);'],
    [
      'called by another function',
      `${parseRow}\nexport const readOne = () => parseRow(rows.only);`,
      'readOne();',
    ],
    [
      'called for every row by another function',
      `${parseRow}\nexport const readAll = () => rows.map((row) => parseRow(row));`,
      'readAll();',
    ],
    [
      'built around a check',
      `${check}\nexport const readRow = (row: Row) => row.decode('record', (columns) => check(columns));`,
      'readRow(rows.only);',
    ],
    [
      'built around the name of a check',
      `${check}\nexport const readRow = (row: Row) => row.decode('record', check);`,
      'readRow(rows.only);',
    ],
    [
      'called with an argument of its own',
      `export const readRow = (row: Row, expected: string) => row.decode('record', ({ id }) => {
  if (id !== expected) throw new Rejected();
  return id;
});`,
      'readRow(rows.only, challengeId);',
    ],
  ])('rejects a refusal after the settle by a reader that is %s', (_name, readers, below) => {
    const result = lintModule(settling, `${readers}${settlingWrite('', below)}`);

    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('which throws a refusal');
  });

  it('rejects a refusal after the settle by a reader written above it', () => {
    const local = parseRow.replace('export ', '');
    const result = lintModule(settling, settlingWrite(local, 'parseRow(rows.only);'));

    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('which throws a refusal');
  });

  it.each([
    [
      'a reader that settles and has not run yet',
      `const spend = (row: Row) => row.decode('spend', ({ id }) => sessions.spendDecisionChallenge(id));
  if (stale(challengeId)) return 'action_stale';
  const settled = spend(rows.only);`,
    ],
    [
      'the settle by the reader of one row',
      `rows.only.decode('record', ({ id }) => ${refusing});
  const settled = sessions.spendDecisionChallenge(challengeId);`,
    ],
    [
      'the settle by the reader of every row',
      `rows.map((row) => row.decode('record', ({ id }) => ${refusing}));
  const settled = sessions.spendDecisionChallenge(challengeId);`,
    ],
  ])('rejects a refusal before %s', (_name, body) => {
    const result = lintModule(settling, decidePath(body));

    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('Settle the challenge before the first exit');
  });

  it('rejects a refusal by a helper that never returns inside a reader before the settle', () => {
    const result = lintModule(
      settling,
      `const fail = (): never => { throw new Rejected(); };${decidePath(`rows.only.decode('record', ({ id }) => {
    if (id.length === 0) fail();
    return id;
  });
  const settled = sessions.spendDecisionChallenge(challengeId);`)}`,
    );

    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('a helper that never returns');
  });

  it.each([
    [
      'a refusal before the settle inside a callback',
      `export const decide = (sessions: Sessions, resource: Resource, ids: readonly string[]) => {
  resource.write(() => 1);
  resource.write(() => 2);
  return ids.map((id) => {
    if (id === '') throw new Rejected();
    return sessions.spendDecisionChallenge(id);
  });
};`,
      'Settle the challenge before the first exit',
    ],
    [
      'a path that only hands over the name of the settle',
      `export const spend = (id: string) => sessions.spendDecisionChallenge(id);
declare const sessions: Sessions;
interface Input {
  readonly ids: readonly string[];
  readonly challengeId: string;
  readonly signature: string;
}
export const decide = (context: string, input: Input) => {
  const settled = input.ids.map(spend);
  if (stale(input.challengeId + input.signature)) return context;
  return settled.length;
};`,
      'never settles the challenge',
    ],
    [
      'a refusal before the settle after the name of the settle was handed over',
      `export const spend = (sessions: Sessions, id: string) => sessions.spendDecisionChallenge(id);
declare const labels: { readonly decode: (first: unknown) => void };
export const decide = (sessions: Sessions, challengeId: string): string => {
  labels.decode(spend);
  if (stale(challengeId)) return 'action_stale';
  return spend(sessions, challengeId).kind;
};`,
      'Settle the challenge before the first exit',
    ],
    [
      'a throw after the settle whose catch only hands over the refusal',
      `export const decide = (sessions: Sessions, challengeId: string, refuse: (value: string) => void) => {
  sessions.spendDecisionChallenge(challengeId);
  try {
    if (stale(challengeId)) throw new Rejected();
  } catch {
    [challengeId].forEach(refuse);
  }
  return 'decided';
};`,
      'comes after the decision challenge is settled',
    ],
  ])('still rejects %s', (_name, source, message) => {
    const result = lintModule(settling, source);

    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain(message);
  });

  it.each([
    [
      'an asynchronous callback',
      'rows.map(async (row) => {\n    await Promise.resolve(row);\n    throw new Rejected();\n  })',
    ],
    [
      'a step of an effect',
      'work.pipe(Effect.map((count) => {\n    if (count > 1) throw new Rejected();\n    return count;\n  }))',
    ],
  ])('accepts a throw before the settle in %s, which fails later', (_name, started) => {
    const result = lintModule(
      settling,
      decidePath(`void ${started};
  const settled = sessions.spendDecisionChallenge(challengeId);`),
    );

    expect(result.hits, result.output).toBe(0);
    expect(result.status, result.output).toBe(0);
  });

  const neverReturning = `export const fail = (): never => {
  throw new Rejected();
};`;
  const failingStep = (started: string, above = '') =>
    decidePath(`${above}void ${started}((count) => (count === undefined ? fail() : count));
  const settled = sessions.spendDecisionChallenge(challengeId);`);

  it.each([
    ['imported by its own name', '', 'Effect.map'],
    ['imported under another name', "import { Effect as Run } from 'effect';", 'Run.map'],
    ['kept under another name', 'const Run = Effect;', 'Run.map'],
    ['of the module itself', "import * as Run from 'effect/Effect';", 'Run.map'],
    ['of the whole package', "import * as Library from 'effect';", 'Library.Effect.map'],
    ['whose step is imported directly', "import { map } from 'effect/Effect';", 'map'],
    ['handed on by another module', "import { Run } from './effects.js';", 'Run.map'],
    ['of a stream', "import { Stream } from 'effect';", 'Stream.map'],
  ])(
    'accepts a helper that never returns before the settle in a step of an effect %s',
    (_name, imported, step) => {
      const result = lintModule(settling, `${imported}${neverReturning}${failingStep(step)}`);

      expect(result.hits, result.output).toBe(0);
      expect(result.status, result.output).toBe(0);
    },
  );

  it.each([
    [
      'the rows',
      "import { Effect as Run } from 'effect';\nexport const other = Run.succeed(1);",
      'rows.map',
      '',
    ],
    ['rows under the name of an effect', '', 'Effect.map', 'const Effect = rows;\n  '],
  ])(
    'rejects a helper that never returns before the settle in a callback that runs at once on %s',
    (_name, imported, step, above) => {
      const result = lintModule(
        settling,
        `${imported}${neverReturning}${failingStep(step, above)}`,
      );

      expect(result.hits, result.output).toBe(1);
      expect(result.output).toContain('a helper that never returns');
    },
  );

  it('rejects a helper that never returns before the settle in the reader of an imported row', () => {
    const result = lintModule(
      settling,
      `import { stored } from './stored.js';${neverReturning}${decidePath(`stored.decode('record', ({ id }: { readonly id: string }) => (id === '' ? fail() : id));
  const settled = sessions.spendDecisionChallenge(challengeId);`)}`,
    );

    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('a helper that never returns');
  });

  it('accepts a refusal by a reader before a path that settles nothing', () => {
    const result = lintModule(
      settling,
      `${parseRow}\nexport const read = () => parseRow(rows.only);`,
    );

    expect(result.hits, result.output).toBe(0);
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: a reader of a stored row hides nothing from the rules that follow a name', () => {
  it.each([
    ['of one row', parseRow, 'parseRow(rows.only)'],
    ['of every row', parseRow, 'rows.map((row) => parseRow(row))'],
    ['written where it runs', '', "rows.only.decode('record', ({ id }) => id.trim())"],
    [
      'whose name says nothing of parsing',
      parseRow.replace('parseRow', 'recordOfRow'),
      'recordOfRow(rows.only)',
    ],
    [
      'written as a function declaration',
      `export function recordOfRow(row: Row) {
  return row.decode('record', ({ id }) => id.trim());
}`,
      'recordOfRow(rows.only)',
    ],
  ])('rejects a default in place of the failure of a reader %s', (_name, readers, read) => {
    const result = lintModule(defaulting, `${readers}${swallowed(read)}`);

    expect(result.hits, result.output).toBe(1);
  });

  it.each([
    ['at once', '`stendar actions show ${id}`'],
    ['from a block', '{\n  return `stendar actions show ${id}`;\n}'],
  ])('rejects a command put together by a reader that returns it %s', (_name, body) => {
    const result = lintModule(
      commands,
      `export const showCommand = (row: Row) => row.decode('action', ({ id }) => ${body});`,
    );

    expect(result.hits, result.output).toBe(1);
  });

  it.each([
    [
      'written in place',
      `export const later = (row: Row) =>
  row.decode('action', ({ id }) => Effect.tryPromise(() => Promise.resolve(id)));`,
    ],
    [
      'handed over by name',
      `export const workOf = ({ id }: { readonly id: string }) =>
  Effect.tryPromise(() => Promise.resolve(id));
export const later = (row: Row) => row.decode('action', workOf);`,
    ],
  ])(
    'rejects a rejection turned into a crash after a reader %s returned its work',
    (_name, readers) => {
      const result = lintModule(
        promises,
        `${readers}\nexport const run = () => Effect.orDie(later(rows.only));`,
      );

      expect(result.hits, result.output).toBe(1);
    },
  );
});
