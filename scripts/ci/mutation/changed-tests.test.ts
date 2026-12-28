import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { testsAffectedBy } from './changed-tests.ts';

const sources: Readonly<Record<string, string>> = {
  'interfaces/cli/tests/prompt.test.ts':
    "import { matching } from '../../../tests/matchers.js';\nimport { terminal } from './terminal.js';",
  'interfaces/cli/tests/terms.test.ts': "import { matching } from '../../../tests/matchers.js';",
  'interfaces/cli/tests/version.test.ts': "readFileSync('interfaces/cli/package.json');",
  'interfaces/cli/tests/types.test.ts':
    "readdirSync(new URL('./fixtures/types/', import.meta.url));",
  'interfaces/cli/tests/terminal.ts': 'spawn(`./terminal-child.ts`);',
  'interfaces/cli/tests/terminal-child.ts': "import '../../../control/tests/support/clock.js';",
  'interfaces/cli/tests/fixtures/types/copy.ts': '',
  'interfaces/cli/tests/unnamed.json': '{}',
  'interfaces/cli/src/run.ts': '',
  'control/tests/support/clock.ts': '',
  'tests/matchers.ts': '',
  'tests/home.ts': "import './home-paths.js';",
  'tests/home-paths.ts': '',
  'tests/unused-here.ts': '',
  'scripts/ci/mutation/vitest.config.ts':
    "import './slices.ts';\nconst setupFiles = ['scripts/ci/mutation/setup.ts'];",
  'scripts/ci/mutation/setup.ts': "import '../../../tests/home.js';",
  'scripts/ci/mutation/slices.ts': "const excluded = ['interfaces/cli/tests/types.test.ts'];",
  'scripts/ci/mutation/report.ts': "file.includes('tests');",
  'scripts/ci/mutation/setup.test.ts': '',
};

const prompt = 'interfaces/cli/tests/prompt.test.ts';
const terms = 'interfaces/cli/tests/terms.test.ts';
const version = 'interfaces/cli/tests/version.test.ts';

const affectedBy = (...changed: readonly string[]): readonly string[] =>
  testsAffectedBy({
    changed,
    files: Object.keys(sources),
    read: (file) => sources[file] ?? '',
    sliceTests: [version, terms, prompt],
  });

describe('the mutation run tests a change affects', () => {
  it('include a changed test, and no other test', () => {
    expect(affectedBy(version)).toEqual([version]);
  });

  it('include every test that reads a changed helper, through other helpers, child programs and other packages', () => {
    expect(affectedBy('tests/matchers.ts')).toEqual([prompt, terms]);
    expect(affectedBy('interfaces/cli/tests/terminal-child.ts')).toEqual([prompt]);
    expect(affectedBy('control/tests/support/clock.ts')).toEqual([prompt]);
  });

  it('include every test when the mutation setup or a helper it loads changes', () => {
    expect(affectedBy('scripts/ci/mutation/setup.ts')).toEqual([prompt, terms, version]);
    expect(affectedBy('tests/home-paths.ts')).toEqual([prompt, terms, version]);
  });

  it('include a test that still reads a deleted helper', () => {
    expect(
      testsAffectedBy({
        changed: ['tests/matchers.ts'],
        files: [terms, version],
        read: (file) => sources[file] ?? '',
        sliceTests: [version, terms],
      }),
    ).toEqual([terms]);
  });

  it('are none for product code, a test no slice runs, its fixtures, and helpers only other tests read', () => {
    expect(
      affectedBy(
        'interfaces/cli/src/run.ts',
        'interfaces/cli/tests/types.test.ts',
        'interfaces/cli/tests/fixtures/types/copy.ts',
        'tests/unused-here.ts',
        'scripts/ci/mutation/setup.test.ts',
      ),
    ).toEqual([]);
  });

  it('cannot be determined for a changed file beside the tests that no test names', () => {
    expect(() => affectedBy(version, 'interfaces/cli/tests/unnamed.json')).toThrow(
      /Cannot determine .*\ninterfaces\/cli\/tests\/unnamed\.json$/u,
    );
  });
});

describe('the CLI tests a change to this repository affects', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const affected = (changed: readonly string[], sliceTests: readonly string[]) =>
    testsAffectedBy({
      changed,
      files,
      read: (file) => readFileSync(`${root}${file}`, 'utf8'),
      sliceTests,
    });

  it('include the packed release test, and not the version test, when the MCP start helper changes', () => {
    expect(
      affected(
        ['tests/mcp-start.ts'],
        [
          'interfaces/cli/tests/release-mcp-start.test.ts',
          'interfaces/cli/tests/release-version.test.ts',
        ],
      ),
    ).toEqual(['interfaces/cli/tests/release-mcp-start.test.ts']);
  });

  it('can be determined for every helper and fixture beside the CLI tests', () => {
    const cliTests = files.filter((file) => file.startsWith('interfaces/cli/tests/'));
    expect(() =>
      affected(cliTests, globSync('interfaces/cli/tests/*.test.ts', { cwd: root })),
    ).not.toThrow();
  });
});
