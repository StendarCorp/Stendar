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
interface Spend {
  readonly kind: 'spent' | 'rejected';
}
interface Sessions {
  readonly spendDecisionChallenge: (challengeId: string) => Spend;
}
interface Resource {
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

  it('accepts a refusal by a reader before a path that settles nothing', () => {
    const result = lintModule(
      settling,
      `${parseRow}\nexport const read = () => parseRow(rows.only);`,
    );

    expect(result.hits, result.output).toBe(0);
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

  it('rejects a rejection turned into a crash after a reader returned its work', () => {
    const result = lintModule(
      promises,
      `export const later = (row: Row) =>
  row.decode('action', ({ id }) => Effect.tryPromise(() => Promise.resolve(id)));
export const run = () => Effect.orDie(later(rows.only));`,
    );

    expect(result.hits, result.output).toBe(1);
  });
});
