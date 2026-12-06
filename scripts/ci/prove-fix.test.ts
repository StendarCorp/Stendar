import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, assert, describe, expect, it } from 'vitest';

import {
  fixProofExemptionTrailer,
  fixProofScope,
  judgeFixProof,
  proveFix,
  type TestEntry,
} from './prove-fix.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';

const workspaceRoot = resolve(import.meta.dirname, '../..');
const packageManager = (
  JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8')) as {
    readonly packageManager: string;
  }
).packageManager;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const buggyTotal = 'export const total = (a: number, b: number): number => a - b;\n';
const fixedTotal = 'export const total = (a: number, b: number): number => a + b;\n';

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'prove-fix-'));
  roots.push(root);
  const cwd = join(root, 'repository');
  const evidenceDirectory = join(root, 'evidence');
  mkdirSync(cwd);
  mkdirSync(evidenceDirectory);
  const git = (...args: string[]): string => {
    const run = spawnSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd, encoding: 'utf8', env: { ...isolatedChildEnvironment(), PATH: process.env.PATH } },
    );
    if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`);
    return run.stdout.trim();
  };
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  write('.gitignore', 'node_modules\n');
  write(
    'package.json',
    `${JSON.stringify({
      name: 'fixture',
      private: true,
      packageManager,
      scripts: { 'test:integration': 'vitest run --config tests/integration/vitest.config.ts' },
    })}\n`,
  );
  write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
  write(
    'tests/integration/vitest.config.ts',
    "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['tests/integration/**/*.test.ts'] } });\n",
  );
  write('tests/isolated-home.ts', 'export const isolated = true;\n');
  write('src/total.ts', buggyTotal);
  write('README.md', '# Fixture\n');
  symlinkSync(join(workspaceRoot, 'node_modules'), join(cwd, 'node_modules'));
  const base = commit('feat(total): add totals');
  return { cwd, evidenceDirectory, git, write, commit, base };
}

type Fixture = ReturnType<typeof repository>;

const linkModules = ({ tree }: { readonly tree: string }) => {
  symlinkSync(join(workspaceRoot, 'node_modules'), join(tree, 'node_modules'));
  return { status: 0 };
};

const prove = (repo: Fixture, head: string) => {
  const comparison = `${repo.base}..${head}`;
  const scope = fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison });
  assert(scope.kind === 'applicable', `expected an applicable scope, got ${scope.kind}`);
  return proveFix({
    cwd: repo.cwd,
    tree: repo.cwd,
    base: repo.base,
    head,
    merged: head,
    scope,
    evidenceDirectory: repo.evidenceDirectory,
    install: linkModules,
    build: () => ({ status: 0 }),
  });
};

const totalTest = (expectation: string): string =>
  [
    "import { expect, it } from 'vitest';",
    "import { total } from '../../src/total.ts';",
    `it('adds the two amounts', () => { ${expectation} });`,
    '',
  ].join('\n');

describe('a fix proof runs the changed tests on the base and on the merged tree', () => {
  it('proves a fix whose test fails by assertion on the base twice and passes on the merged tree', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(3);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof).toMatchObject({
      verdict: 'proven',
      base: repo.base,
      head,
      fixCommits: [head],
      tests: [
        {
          file: 'tests/integration/total.test.ts',
          test: 'adds the two amounts',
          head: 'passed',
          base: ['assertion-failed', 'assertion-failed'],
        },
      ],
    });
    expect(repo.git('worktree', 'list', '--porcelain')).not.toContain('evidence/base');
  });

  it('refuses a fix whose changed test also passes on the base', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(0, 0)).toBe(0);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof.verdict).toBe('not-reproduced');
    expect(proof.tests).toMatchObject([{ head: 'passed', base: ['passed', 'not-run'] }]);
  });

  it('refuses a fix whose changed test cannot load on the base as unable to run, not as proof', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('src/sum.ts', "export { total as sum } from './total.ts';\n");
    repo.write(
      'tests/integration/total.test.ts',
      [
        "import { expect, it } from 'vitest';",
        "import { sum } from '../../src/sum.ts';",
        "it('adds the two amounts', () => { expect(sum(1, 2)).toBe(3); });",
        '',
      ].join('\n'),
    );
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof.verdict).toBe('base-cannot-run');
    expect(proof.tests).toContainEqual(
      matching.objectContaining({ test: null, base: ['error', 'not-run'] }),
    );
  });

  it('refuses a fix whose changed test fails on the base only because a symbol is missing', () => {
    const repo = repository();
    repo.write('src/total.ts', `${fixedTotal}export const sum = total;\n`);
    repo.write(
      'tests/integration/total.test.ts',
      [
        "import { expect, it } from 'vitest';",
        "import { sum } from '../../src/total.ts';",
        "it('adds the two amounts', () => { expect(sum(1, 2)).toBe(3); });",
        '',
      ].join('\n'),
    );
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof.verdict).toBe('base-cannot-run');
    expect(proof.tests).toMatchObject([{ head: 'passed', base: ['error', 'not-run'] }]);
  });

  it('refuses a fix whose changed test fails on the merged tree without running the base', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(4);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof.verdict).toBe('head-fails');
    expect(proof.tests).toMatchObject([{ head: 'assertion-failed', base: [] }]);
    expect(proof.logs).toHaveLength(1);
  });
});

describe('a fix proof applies only to a fix commit that changes source', () => {
  it('does not apply to a fix that changes only documentation', () => {
    const repo = repository();
    repo.write('README.md', '# Fixture\n\nTotals add.\n');
    const head = repo.commit('fix(docs): say that totals add');

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({ kind: 'not-applicable', fixCommits: [head] });
  });

  it('does not apply to a change without a fix commit', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    const head = repo.commit('feat(total): add the amounts');

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({ kind: 'not-applicable', fixCommits: [] });
  });

  it('reports a fix that changes source without any test as missing its test', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toEqual({ kind: 'missing-test', fixCommits: [head], sources: ['src/total.ts'] });
  });

  it('honours an exemption trailer on any commit of the change and keeps its reason', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.commit('fix(total): add the amounts instead of subtracting them');
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(3);'));
    const head = repo.commit(
      `test(total): cover addition\n\n${fixProofExemptionTrailer}: the base has no total to call\n`,
    );

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({ kind: 'exempt', exemptions: ['the base has no total to call'] });
  });

  it('lays every changed test-side path over the base, including test helpers', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/support/expected.ts', 'export const expected = 3;\n');
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(3);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({
      kind: 'applicable',
      tests: ['tests/integration/total.test.ts'],
      testSidePaths: ['tests/integration/total.test.ts', 'tests/support/expected.ts'],
    });
  });
});

describe('a fix proof counts only repeated assertion failures on the base', () => {
  const entry = (outcome: TestEntry['outcome']): TestEntry => ({
    file: 'tests/integration/total.test.ts',
    test: 'adds the two amounts',
    outcome,
    message: null,
  });

  it('refuses a test that fails by assertion in only one of the two base runs', () => {
    expect(
      judgeFixProof({
        head: [entry('passed')],
        base: [[entry('assertion-failed')], [entry('passed')]],
      }).verdict,
    ).toBe('not-reproduced');
  });
});
