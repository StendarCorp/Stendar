import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';
import { createTypeScriptImportResolver } from '../typescript-import-resolver.ts';
import { testsAffectedBy } from './changed-tests.ts';

const sources: Readonly<Record<string, string>> = {
  'interfaces/cli/tests/prompt.test.ts':
    "import { matching } from '../../../tests/matchers.js';\nimport { terminal } from './terminal.js';",
  'interfaces/cli/tests/terms.test.ts':
    "import { matching } from '../../../tests/matchers.js';\nimport { advice } from '../../../scripts/lint/advice.ts';\nreadFileSync(`${root}/control/tests/fixtures/terms.json`);",
  'interfaces/cli/tests/version.test.ts': "readFileSync('interfaces/cli/package.json');",
  'interfaces/cli/tests/types.test.ts':
    "readdirSync(new URL('./fixtures/types/', import.meta.url));",
  'interfaces/cli/tests/terminal.ts': 'spawn(`./terminal-child.ts`);',
  'interfaces/cli/tests/terminal-child.ts': "import '../../../control/tests/support/clock.js';",
  'interfaces/cli/tests/fixtures/types/copy.ts': '',
  'interfaces/cli/tests/unnamed.json': '{}',
  'interfaces/cli/src/run.ts': '',
  'control/tests/support/clock.ts': '',
  'control/tests/fixtures/terms.json': '{}',
  'control/tests/unnamed.json': '{}',
  'control/tests/clock.test.ts': "readFileSync(new URL('./clock.json', import.meta.url));",
  'control/tests/clock.json': '{}',
  'sdk/tests/unnamed.json': '{}',
  'scripts/lint/advice.ts': "import './sentences.ts';",
  'scripts/lint/sentences.ts': '',
  'scripts/lint/run.ts': '',
  'tests/matchers.ts': '',
  'tests/home.ts': "import './home-paths.js';",
  'tests/home-paths.ts': '',
  'tests/unused-here.ts': '',
  'tests/other.test.ts': "import './unused-here.js';",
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
    tests: [version, terms, prompt],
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

  it('include every test that reads a changed helper from the repository scripts', () => {
    expect(affectedBy('scripts/lint/advice.ts')).toEqual([terms]);
    expect(affectedBy('scripts/lint/sentences.ts')).toEqual([terms]);
  });

  it('include a test that builds the path of a changed fixture from a root and a fixed rest', () => {
    expect(affectedBy('control/tests/fixtures/terms.json')).toEqual([terms]);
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
        tests: [version, terms],
      }),
    ).toEqual([terms]);
  });

  it('are none for product code, tests of other packages, scripts no CLI test reads, and helpers only other tests read', () => {
    expect(
      affectedBy(
        'interfaces/cli/src/run.ts',
        'control/tests/clock.test.ts',
        'control/tests/clock.json',
        'sdk/tests/unnamed.json',
        'scripts/lint/run.ts',
        'tests/unused-here.ts',
        'scripts/ci/mutation/setup.test.ts',
      ),
    ).toEqual([]);
  });

  it.each(['interfaces/cli/tests/unnamed.json', 'control/tests/unnamed.json'])(
    'cannot be determined for %s, which no test names in a test folder the CLI tests read',
    (file) => {
      expect(() => affectedBy(version, file)).toThrow(`the test or helper that reads it:\n${file}`);
    },
  );
});

describe('the CLI tests a change to this repository affects', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const tests = files.filter((file) => /^interfaces\/cli\/tests\/[^/]+\.test\.ts$/u.test(file));
  const affected = (...changed: readonly string[]) =>
    testsAffectedBy({
      changed,
      files,
      read: (file) => readFileSync(`${root}${file}`, 'utf8'),
      tests,
    });

  it('include the packed release test, and not the version test, when the MCP start helper changes', () => {
    const selected = affected('tests/mcp-start.ts');
    expect(selected).toContain('interfaces/cli/tests/release-mcp-start.test.ts');
    expect(selected).not.toContain('interfaces/cli/tests/release-version.test.ts');
  });

  it('include each test that imports a changed file outside the test folders and the product source', () => {
    const resolver = createTypeScriptImportResolver({ repoRoot: root });
    const isProduct = (file: string): boolean => file.split('/').includes('src');
    const known = new Map<string, readonly string[]>();
    const importsOf = (file: string): readonly string[] => {
      const imports =
        known.get(file) ??
        resolver
          .resolve(file)
          .flatMap((edge) => (edge.kind === 'repository' ? [edge.resolvedFile] : []))
          .filter((imported) => /\.[cm]?tsx?$/u.test(imported) && !isProduct(imported));
      known.set(file, imports);
      return imports;
    };
    const importers = new Map<string, string[]>();
    for (const test of tests) {
      const reached = new Set([test]);
      for (const file of reached) for (const imported of importsOf(file)) reached.add(imported);
      for (const file of reached) {
        if (!file.split('/').includes('tests')) {
          importers.set(file, [...(importers.get(file) ?? []), test]);
        }
      }
    }

    expect([...importers.keys()]).toContain('scripts/lint/rerun-advice.ts');
    for (const [file, importing] of importers) {
      expect(affected(file), file).toEqual(matching.arrayContaining(importing));
    }
  }, 120_000);

  it('can be determined for every file of the repository', () => {
    expect(affected(...files)).toEqual(tests.toSorted());
  }, 60_000);
});
