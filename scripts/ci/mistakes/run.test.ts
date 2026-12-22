import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { processRunning, stopChild } from '../../../control/src/resources/process-signal.ts';
import {
  repository,
  workspacePackageManager,
  workspaceRoot,
} from '../../security/verify-change-fixture.ts';
import { matching } from '../../../tests/matchers.js';
import type { MistakeCase } from './cases.ts';
import { planMistakes } from './plan.ts';
import { concludeMistakes } from './report.ts';
import { runMistakes } from './run.ts';

const registry = 'scripts/ci/mistakes/cases.json';
const state = 'src/state.ts';
const stateTests = 'tests/integration/state.test.ts';

const stateSource = [
  'export const states = (): string[] => ["open", "closed"];',
  'export const first = (): string => states()[0] ?? "none";',
  'export const size = (): number => 2;',
  '',
].join('\n');

const testFile = (...tests: string[]): string =>
  [
    'import { expect, it } from "vitest";',
    'import { first, size, states } from "../../src/state.ts";',
    ...tests,
    '',
  ].join('\n');

const mistakeCase = (fields: Partial<MistakeCase> & Pick<MistakeCase, 'id'>): MistakeCase => ({
  implementation: state,
  edit: { find: '["open", "closed"]', replace: '["closed", "open"]' },
  assertion: { file: stateTests, test: 'lists the states in order' },
  difference: {
    expected: '"open",\n  "closed",',
    actual: '"closed",\n  "open",',
  },
  unaffected: [],
  secondsPerRun: 60,
  ...fields,
});

function fixture(cases: readonly MistakeCase[], files: Readonly<Record<string, string>> = {}) {
  const repo = repository();
  repo.write('.gitignore', 'node_modules\ndist\n');
  repo.write(
    'package.json',
    `${JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      packageManager: workspacePackageManager,
      scripts: { 'test:integration': 'vitest run --root .' },
    })}\n`,
  );
  repo.write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
  repo.write('packages/other/package.json', '{"name":"other","private":true}\n');
  repo.write('packages/other/index.ts', 'export const other = 1;\n');
  repo.write(state, stateSource);
  repo.write(
    stateTests,
    testFile(
      'it("lists the states in order", () => { expect(states()).toEqual(["open", "closed"]); });',
    ),
  );
  for (const [path, text] of Object.entries(files)) repo.write(path, text);
  const base = repo.commit();
  repo.write(registry, `${JSON.stringify({ cases })}\n`);
  return { ...repo, base, head: repo.commit() };
}

const linkModules = ({ tree }: { readonly tree: string }) => {
  symlinkSync(join(workspaceRoot, 'node_modules'), join(tree, 'node_modules'));
  return { status: 0 };
};

async function run(
  repo: ReturnType<typeof repository> & { readonly base: string; readonly head: string },
  steps: Pick<Parameters<typeof runMistakes>[0], 'install' | 'build' | 'stopped' | 'stop'> = {},
) {
  const directory = join(repo.evidenceParent, 'change-1', 'mistake-cases');
  mkdirSync(directory, { recursive: true });
  const comparison = { base: repo.base, head: repo.head, merged: repo.head };
  const where = { cwd: repo.cwd, directory, base: repo.base, merged: repo.head };
  const planned = planMistakes(where);
  const problem = await runMistakes({
    ...where,
    install: linkModules,
    build: () => ({ status: 0 }),
    ...steps,
  }).then(() => null, String);
  const report = concludeMistakes({
    ...comparison,
    planned,
    directory,
    problem,
    milliseconds: 1,
  });
  return {
    report,
    directory,
    judged: report.cases.map(({ id, outcome, detail }) => [id, outcome, detail]),
  };
}

const pid = 'process.env.STENDAR_MISTAKE_REPORT + ".pid"';
const startedBy = (directory: string, run: string): number =>
  Number(readFileSync(join(directory, `${run}.tests.json.pid`), 'utf8'));
const endlessSource = `import { writeFileSync } from "node:fs";\nvoid writeFileSync;\n${stateSource}`;
const endless = (secondsPerRun: number): MistakeCase =>
  mistakeCase({
    id: 'endless',
    edit: {
      find: '(): string[] => ["open", "closed"]',
      replace: `(): string[] => { writeFileSync(${pid}, String(process.pid)); for (;;); }`,
    },
    secondsPerRun,
  });

const leavingTest = 'tests/integration/leaving.test.ts';
const leaving = mistakeCase({
  id: 'leaving',
  assertion: { file: leavingTest, test: 'lists the states in order' },
});
const leavingFiles = {
  [leavingTest]: [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    testFile(
      'it("lists the states in order", () => {',
      '  const child = spawn("sleep", ["300"], { stdio: "ignore" });',
      '  child.unref();',
      `  writeFileSync(${pid}, String(child.pid));`,
      '  expect(states()).toEqual(["open", "closed"]);',
      '});',
    ),
  ].join('\n'),
};

describe(
  'a registered mistake is caught only by its named assertion between clean runs',
  { timeout: 240_000 },
  () => {
    it('tells a caught mistake from a survivor when the assertion is weakened to a count', async () => {
      const counted = 'tests/integration/counted.test.ts';
      const noisy = 'tests/integration/noisy.test.ts';
      const repo = fixture(
        [
          mistakeCase({ id: 'asserted' }),
          mistakeCase({ id: 'counted', assertion: { file: counted, test: 'lists the states' } }),
          mistakeCase({
            id: 'focused',
            assertion: {
              file: noisy,
              test: 'the states (["open"] > first) > are $listed in order',
            },
            unaffected: ['the states (["open"] > first) > number two'],
          }),
        ],
        {
          [counted]: testFile(
            'it("lists the states", () => { expect(states()).toHaveLength(2); });',
          ),
          [noisy]: testFile(
            'import { describe } from "vitest";',
            'describe(\'the states (["open"] > first)\', () => {',
            '  it("are $listed in order", () => { expect(states()).toEqual(["open", "closed"]); });',
            '  it("number two", () => { expect(size()).toBe(2); });',
            '  it("number two, beside a test outside the case", () => { expect(size()).toBe(3); });',
            '});',
          ),
        },
      );

      const { report } = await run(repo);

      expect(report).toMatchObject({ base: repo.base, head: repo.head, merged: repo.head });
      const [asserted, survivor, focused] = report.cases;
      const blob = repo.git('rev-parse', `${repo.head}:${state}`);
      expect(asserted).toMatchObject({
        selectedBy: ['case'],
        command:
          "corepack pnpm run test:integration tests/integration/state.test.ts -t '^(?:lists the states in order)$'",
        outcome: 'caught',
        runs: {
          clean: { exitCode: 0, commit: repo.head, implementation: blob },
          edited: {
            exitCode: 1,
            report: {
              tests: [
                {
                  state: 'failed',
                  failures: [
                    {
                      name: 'AssertionError',
                      expected: '[\n  "open",\n  "closed",\n]',
                      actual: '[\n  "closed",\n  "open",\n]',
                    },
                  ],
                },
              ],
            },
          },
          restored: { exitCode: 0, commit: repo.head, implementation: blob },
        },
      });
      expect(survivor).toMatchObject({ outcome: 'survived', runs: { edited: { exitCode: 0 } } });
      expect(focused).toMatchObject({ outcome: 'caught' });
      expect(repo.git('status', '--porcelain')).toBe('');
      expect(repo.git('worktree', 'list', '--porcelain').match(/^worktree /gmu)).toHaveLength(1);
    });

    it('claims nothing for a run that proves nothing', async () => {
      const broken = 'tests/integration/broken.test.ts';
      const paired = 'tests/integration/paired.test.ts';
      const skipped = 'tests/integration/skipped.test.ts';
      const order =
        'it("lists the states in order", () => { expect(states()).toEqual(["open", "closed"]); });';
      const repo = fixture(
        [
          mistakeCase({
            id: 'another-assertion',
            edit: { find: '["open", "closed"]', replace: '["open"]' },
          }),
          mistakeCase({
            id: 'thrown-error',
            edit: { find: '["open", "closed"]', replace: 'JSON.parse("")' },
          }),
          mistakeCase({ id: 'cannot-load', edit: { find: 'string[]', replace: 'string[' } }),
          mistakeCase({
            id: 'unrelated-failure',
            assertion: { file: broken, test: 'lists the states in order' },
            unaffected: ['is unrelated'],
          }),
          mistakeCase({
            id: 'breaks-two',
            assertion: { file: paired, test: 'lists the states in order' },
            unaffected: ['starts open'],
          }),
          mistakeCase({
            id: 'skipped-test',
            assertion: { file: skipped, test: 'lists the states in order' },
          }),
          mistakeCase({ id: 'renamed-test', assertion: { file: stateTests, test: 'gone' } }),
          mistakeCase({ id: 'ambiguous-edit', edit: { find: 'export', replace: '' } }),
          mistakeCase({ id: 'absent-edit', edit: { find: 'missing', replace: '' } }),
          mistakeCase({ id: 'removed-file', implementation: 'src/gone.ts' }),
        ],
        {
          [broken]: testFile(order, 'it("is unrelated", () => { expect(size()).toBe(3); });'),
          [paired]: testFile(order, 'it("starts open", () => { expect(first()).toBe("open"); });'),
          [skipped]: testFile(order.replace('it(', 'it.skip('), 'it("is there", () => {});'),
        },
      );

      const { judged } = await run(repo);

      const elsewhere = `the edit does not apply exactly once to ${state}`;
      expect(judged).toEqual([
        [
          'another-assertion',
          'inconclusive',
          'lists the states in order fails on a different assertion than the registered one',
        ],
        ['thrown-error', 'inconclusive', 'lists the states in order is error in the edited run'],
        [
          'cannot-load',
          'inconclusive',
          matching.stringMatching(/^the edited run failed outside a test: /u),
        ],
        ['unrelated-failure', 'inconclusive', 'is unrelated is assertion-failed in the clean run'],
        ['breaks-two', 'inconclusive', 'starts open is assertion-failed in the edited run'],
        ['skipped-test', 'inconclusive', 'lists the states in order is skipped in the clean run'],
        ['renamed-test', 'inconclusive', 'gone is not-run in the clean run'],
        ['ambiguous-edit', 'inconclusive', elsewhere],
        ['absent-edit', 'inconclusive', elsewhere],
        [
          'removed-file',
          'inconclusive',
          'src/gone.ts is not a regular file in the commit under test',
        ],
      ]);
    });

    it('claims nothing when a test outside the mistake runs beside it', async () => {
      const repo = fixture([mistakeCase({ id: 'crowded' })], {
        [`copy/${stateTests}`]: [
          'import { expect, it } from "vitest";',
          'it("lists the states in order", () => { expect("elsewhere").toBe("broken"); });',
          '',
        ].join('\n'),
      });

      const { judged } = await run(repo);

      expect(judged).toEqual([
        [
          'crowded',
          'inconclusive',
          `copy/${stateTests} > lists the states in order also ran in the clean run`,
        ],
      ]);
    });

    it('builds each commit it tests, for a test that loads the built copy', async () => {
      const built = 'tests/integration/built.test.ts';
      const repo = fixture(
        [
          mistakeCase({
            id: 'built',
            implementation: 'packages/other/index.ts',
            edit: { find: '1', replace: '2' },
            assertion: { file: built, test: 'reads the built copy' },
            difference: { expected: '1', actual: '2' },
          }),
        ],
        {
          [built]: [
            'import { expect, it } from "vitest";',
            'import { other } from "../../packages/other/dist/index.ts";',
            'it("reads the built copy", () => { expect(other).toBe(1); });',
            '',
          ].join('\n'),
        },
      );

      const { judged } = await run(repo, {
        build: ({ tree }) => {
          const other = join(tree, 'packages/other');
          mkdirSync(join(other, 'dist'), { recursive: true });
          copyFileSync(join(other, 'index.ts'), join(other, 'dist/index.ts'));
          return { status: 0 };
        },
      });

      expect(judged).toEqual([
        ['built', 'caught', 'the named test fails with exactly the registered difference'],
      ]);
    });

    it('stops a mistake that never ends, with every process it started', async () => {
      const repo = fixture([endless(15), mistakeCase({ id: 'after' })], { [state]: endlessSource });

      const { judged, directory } = await run(repo);

      expect(judged).toEqual([
        ['endless', 'inconclusive', 'the edited run passed its 15 second budget'],
        ['after', 'caught', 'the named test fails with exactly the registered difference'],
      ]);
      expect(processRunning(startedBy(directory, 'endless-edited'))).toBe(false);
    });

    it('stops claiming results once a run leaves the checkout changed', async () => {
      const littering = 'tests/integration/littering.test.ts';
      const repo = fixture(
        [
          mistakeCase({
            id: 'littering',
            assertion: { file: littering, test: 'lists the states in order' },
          }),
          mistakeCase({ id: 'after' }),
        ],
        {
          [littering]: `import { writeFileSync } from "node:fs";\n${testFile(
            'it("lists the states in order", () => { writeFileSync("left.txt", ""); expect(states()).toEqual(["open", "closed"]); });',
          )}`,
        },
      );

      repo.git('config', 'status.showUntrackedFiles', 'no');

      const { judged } = await run(repo);

      const dirty = 'the isolated checkout is not clean: ?? left.txt';
      expect(judged).toEqual([
        ['littering', 'inconclusive', dirty],
        ['after', 'inconclusive', dirty],
      ]);
    });

    it('never edits through a link or outside the commit under test', async () => {
      const text = 'export const outside = "original";\n';
      const outside = { edit: { find: 'original', replace: 'mistaken' } };
      const repo = fixture([
        mistakeCase({ id: 'linked-file', implementation: 'src/linked.ts', ...outside }),
        mistakeCase({ id: 'linked-folder', implementation: 'src/away/outside.ts', ...outside }),
        mistakeCase({ id: 'folder', implementation: 'src', ...outside }),
        mistakeCase({ id: 'parent', implementation: '../away/outside.ts', ...outside }),
      ]);
      const away = join(repo.cwd, '../away');
      mkdirSync(away);
      writeFileSync(join(away, 'outside.ts'), text);
      symlinkSync(join(away, 'outside.ts'), join(repo.cwd, 'src/linked.ts'));
      symlinkSync(away, join(repo.cwd, 'src/away'));

      const { judged } = await run({ ...repo, head: repo.commit() });

      expect(judged).toEqual(
        [
          ['linked-file', 'src/linked.ts'],
          ['linked-folder', 'src/away/outside.ts'],
          ['folder', 'src'],
          ['parent', '../away/outside.ts'],
        ].map(([id, path]) => [
          id,
          'inconclusive',
          matching.stringContaining(id === 'parent' ? 'ls-tree' : `${path} is not a regular file`),
        ]),
      );
      expect(readFileSync(join(away, 'outside.ts'), 'utf8')).toBe(text);
    });

    it('claims nothing when only the last clean run leaves the checkout changed', async () => {
      const late = 'tests/integration/late.test.ts';
      const repo = fixture(
        [mistakeCase({ id: 'late', assertion: { file: late, test: 'lists the states in order' } })],
        {
          [late]: `import { appendFileSync } from "node:fs";\n${testFile(
            'it("lists the states in order", () => {',
            '  if (process.env.STENDAR_MISTAKE_REPORT?.includes("restored")) appendFileSync("src/state.ts", "//");',
            '  expect(states()).toEqual(["open", "closed"]);',
            '});',
          )}`,
        },
      );

      const { judged } = await run(repo);

      expect(judged).toEqual([
        ['late', 'inconclusive', `the isolated checkout is not clean:  M ${state}`],
      ]);
    });

    it('claims nothing when the failing run does not exit as a failed run', async () => {
      const repo = fixture([mistakeCase({ id: 'unfinished' })], {
        'package.json': `${JSON.stringify({
          name: 'fixture',
          private: true,
          type: 'module',
          packageManager: workspacePackageManager,
          scripts: { 'test:integration': `sh -c 'vitest run --root . "$@"; exit 0' tests` },
        })}\n`,
      });

      const { judged } = await run(repo);

      expect(judged).toEqual([
        [
          'unfinished',
          'inconclusive',
          'the edited run did not finish: Vitest reported failed and exited 0',
        ],
      ]);
    });

    it('hides the variables of the process that checks from the tests it runs', async () => {
      vi.stubEnv('STENDAR_MISTAKE_SENTINEL', 'inert');
      const sealed = 'tests/integration/sealed.test.ts';
      const repo = fixture(
        [
          mistakeCase({
            id: 'sealed',
            assertion: { file: sealed, test: 'lists the states in order' },
            unaffected: ['sees no sentinel'],
          }),
        ],
        {
          [sealed]: testFile(
            'it("lists the states in order", () => { expect(states()).toEqual(["open", "closed"]); });',
            'it("sees no sentinel", () => { expect(Object.keys(process.env)).not.toContain("STENDAR_MISTAKE_SENTINEL"); });',
          ),
        },
      );

      const { judged } = await run(repo);

      expect(judged).toEqual([
        ['sealed', 'caught', 'the named test fails with exactly the registered difference'],
      ]);
    });

    it('claims nothing for a required test that passes only on a retry', async () => {
      const retried = 'tests/integration/retried.test.ts';
      const beside = 'tests/integration/beside.test.ts';
      const flaky = (name: string, body: string) =>
        `let ${name.replaceAll(' ', '_')} = 0; it("${name}", { retry: 1 }, () => { expect(${name.replaceAll(' ', '_')}++).toBe(1); ${body} });`;
      const order = 'expect(states()).toEqual(["open", "closed"]);';
      const repo = fixture(
        [
          mistakeCase({
            id: 'retried',
            assertion: { file: retried, test: 'lists the states in order' },
          }),
          mistakeCase({
            id: 'beside',
            assertion: { file: beside, test: 'lists the states in order' },
            unaffected: ['counts two'],
          }),
        ],
        {
          [retried]: testFile(flaky('lists the states in order', order)),
          [beside]: testFile(
            `it("lists the states in order", () => { ${order} });`,
            flaky('counts two', 'expect(size()).toBe(2);'),
          ),
        },
      );

      const { judged } = await run(repo);

      expect(judged).toEqual([
        [
          'retried',
          'inconclusive',
          'lists the states in order is passed-after-failing in the clean run',
        ],
        ['beside', 'inconclusive', 'counts two is passed-after-failing in the clean run'],
      ]);
    });

    it('runs each test once when the configuration asks for retries', async () => {
      const repo = fixture([mistakeCase({ id: 'configured' })], {
        'vitest.config.ts': 'export default { test: { retry: 1 } };\n',
      });

      const { judged } = await run(repo);

      expect(judged).toEqual([
        ['configured', 'caught', 'the named test fails with exactly the registered difference'],
      ]);
    });

    it('ends whatever a finished test left running', async () => {
      const repo = fixture([leaving], leavingFiles);

      const { judged, directory } = await run(repo);

      expect(judged).toEqual([
        ['leaving', 'caught', 'the named test fails with exactly the registered difference'],
      ]);
      for (const phase of ['clean', 'edited', 'restored'])
        expect(processRunning(startedBy(directory, `leaving-${phase}`))).toBe(false);
    });

    it('claims nothing at all when what a test left running cannot be stopped', async () => {
      const repo = fixture([mistakeCase({ id: 'before' }), leaving], leavingFiles);
      let stops = 0;

      const { judged, directory } = await run(repo, {
        stop: async (child, options) => {
          const exit = await stopChild(child, options);
          if (++stops > 3) throw new Error('still runs after SIGKILL');
          return exit;
        },
      });

      const detail = 'Error: a test left processes that could not be stopped';
      expect(judged).toEqual([
        ['before', 'inconclusive', detail],
        ['leaving', 'inconclusive', detail],
      ]);
      expect(existsSync(join(directory, 'before-restored.json'))).toBe(true);
      expect(existsSync(join(directory, 'checkout'))).toBe(false);
    });

    it('ends the test and removes the checkout when it is told to stop', async () => {
      const repo = fixture([endless(600)], { [state]: endlessSource });
      const stop = new AbortController();
      const started = join(
        repo.evidenceParent,
        'change-1/mistake-cases/endless-edited.tests.json.pid',
      );

      const running = run(repo, { stopped: stop.signal });
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), 60_000);
      stop.abort();
      const { judged, directory } = await running;

      expect(judged).toEqual([['endless', 'inconclusive', matching.stringContaining('abort')]]);
      expect(processRunning(startedBy(directory, 'endless-edited'))).toBe(false);
      expect(existsSync(join(directory, 'checkout'))).toBe(false);
    });

    it.each([
      [
        'set up',
        { install: () => ({ status: 1 }) },
        'Error: pnpm install --frozen-lockfile failed in the isolated checkout',
      ],
      [
        'removed',
        {
          install: ({ tree }: { readonly tree: string }) => {
            execFileSync('git', ['worktree', 'lock', tree], { cwd: tree });
            return linkModules({ tree });
          },
        },
        matching.stringContaining('worktree remove'),
      ],
    ])(
      'reports every selected mistake as inconclusive when the checkout cannot be %s',
      async (_step, steps, detail) => {
        const repo = fixture([
          mistakeCase({ id: 'first' }),
          mistakeCase({ id: 'second', unaffected: ['is absent'] }),
        ]);

        const { judged } = await run(repo, steps);

        expect(judged).toEqual([
          ['first', 'inconclusive', detail],
          ['second', 'inconclusive', detail],
        ]);
      },
    );
  },
);

describe('a change selects the mistakes it could hide', { timeout: 60_000 }, () => {
  const runner = 'scripts/ci/mistakes/run.ts';
  const helper = 'scripts/ci/mistakes/helper.ts';
  const elsewhere = mistakeCase({
    id: 'elsewhere',
    implementation: 'src/elsewhere.ts',
    assertion: { file: 'tests/integration/elsewhere.test.ts', test: 'is elsewhere' },
  });
  const known = [mistakeCase({ id: 'known' }), elsewhere];
  const withCases = (cases: readonly MistakeCase[]) => `${JSON.stringify({ cases })}\n`;

  it('selects every mistake when the base registered them in another shape', async () => {
    const repo = fixture(known, { [registry]: '{"cases":[{"id":"known"},{"id":"elsewhere"}]}' });

    const { report } = await run(repo, { install: () => ({ status: 1 }) });

    expect(report.cases.map(({ id, selectedBy }) => [id, selectedBy])).toEqual([
      ['known', ['case']],
      ['elsewhere', ['case']],
    ]);
  });

  it.each([
    ['a changed implementation', { [state]: `${stateSource}\n` }, [['known', ['implementation']]]],
    ['a changed test', { [stateTests]: testFile() }, [['known', ['test']]]],
    [
      'a changed case',
      { [registry]: withCases([mistakeCase({ id: 'known', secondsPerRun: 61 }), elsewhere]) },
      [['known', ['case']]],
    ],
    [
      'a new registration',
      { [registry]: withCases([...known, mistakeCase({ id: 'added' })]) },
      [['added', ['case']]],
    ],
    [
      'a changed file the runner loads',
      { [helper]: 'export const helper = 2;\n' },
      [
        ['known', ['runner']],
        ['elsewhere', ['runner']],
      ],
    ],
    ['a change nothing is registered for', { 'src/unregistered.ts': 'export {};\n' }, []],
  ])('selects the registered mistakes for %s', async (_change, files, selection) => {
    const repo = fixture(known, {
      [runner]: "import { helper } from './helper.ts';\nvoid helper;\n",
      [helper]: 'export const helper = 1;\n',
    });
    for (const [path, text] of Object.entries(files)) repo.write(path, text);
    const head = repo.commit();

    const { report } = await run(
      { ...repo, base: repo.head, head },
      { install: () => ({ status: 1 }) },
    );

    expect(report.cases.map(({ id, selectedBy }) => [id, selectedBy])).toEqual(selection);
  });
});
