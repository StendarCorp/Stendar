import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  MoneyPathError,
  formatTouches,
  markedModules,
  reviewedModuleTouches,
  repositoryImports,
} from '../ci/money-path.ts';
import { readModules, registrationInventoryInputs } from '../ci/modules.ts';
import { matching } from '../../tests/matchers.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const modules = markedModules(readModules(repoRoot));

interface MarkedModule {
  id: string;
  kinds: string[];
  roots: string[];
}

interface TouchOptions {
  modules?: MarkedModule[];
  trackedFiles?: string[];
  importsOf?: (file: string) => string[];
}

const books: MarkedModule = {
  id: 'control-books',
  kinds: ['money path'],
  roots: ['control/src/books'],
};
const noImports = (): string[] => [];

function touchesOf(changedFiles: string[], options: TouchOptions = {}) {
  return reviewedModuleTouches({
    changedFiles,
    modules: options.modules ?? modules,
    trackedFiles: options.trackedFiles ?? [],
    importsOf: options.importsOf ?? noImports,
  });
}

describe('money-path helper', { timeout: 30_000 }, () => {
  it('answers yes for a change to the spending-limit policy code', () => {
    const file = 'control/src/authority/policy/index.ts';
    expect(touchesOf([file])).toEqual([
      { module: 'control-authority', kinds: ['money path'], file, importedBy: null },
    ]);
  });

  it('answers yes for a change to a custody module', () => {
    const file = 'control/src/resources/protected-secret-custody.ts';
    expect(touchesOf([file])).toEqual([
      { module: 'control-resources', kinds: ['custody'], file, importedBy: null },
    ]);
  });

  it('answers no for a README change, even inside a money-path module', () => {
    expect(touchesOf(['README.md', 'sdk/policy-contracts/README.md'])).toEqual([]);
  });

  it('matches owned roots at a path boundary only', () => {
    expect(touchesOf(['control/src/books-report/index.ts'])).toEqual([]);
  });

  it('answers yes for a file that a money-path source file imports', () => {
    const shared = 'control/src/contracts/decimal.ts';
    const importer = 'control/src/books/index.ts';
    expect(
      touchesOf([shared], {
        modules: [books],
        trackedFiles: [importer],
        importsOf: (file) => (file === importer ? [shared] : []),
      }),
    ).toEqual([
      { module: 'control-books', kinds: ['money path'], file: shared, importedBy: importer },
    ]);
  });

  it('does not follow imports past the first level', () => {
    const shared = 'control/src/contracts/decimal.ts';
    const deeper = 'control/src/contracts/rounding.ts';
    const graph = new Map([
      ['control/src/books/index.ts', [shared]],
      [shared, [deeper]],
    ]);
    expect(
      touchesOf([deeper], {
        modules: [books],
        trackedFiles: [...graph.keys()],
        importsOf: (file) => graph.get(file) ?? [],
      }),
    ).toEqual([]);
  });

  it('does not count files that only tests in a money-path module import', () => {
    const fixture = 'tooling/fixtures/ledger.ts';
    const bookTest = 'control/src/books/tests/fixture.ts';
    expect(
      touchesOf([fixture], {
        modules: [books],
        trackedFiles: [bookTest],
        importsOf: (file) => (file === bookTest ? [fixture] : []),
      }),
    ).toEqual([]);
  });

  it('resolves real repository imports, including the barrel they pass through', () => {
    const { files: imports } = repositoryImports(repoRoot)('control/src/books/index.ts');
    expect(imports).toContain('control/src/contracts/decimal.ts');
    expect(imports).toContain('control/src/contracts/index.ts');
  });

  describe('locked external dependency classification', () => {
    function inspect({
      statement,
      lockImporter = 'packages/example',
      declared = '1.2.3',
      lockedSpecifier = declared,
      locked = '1.2.3',
      paths,
    }: {
      statement: string;
      lockImporter?: string;
      declared?: string;
      lockedSpecifier?: string;
      locked?: string;
      paths?: Record<string, string[]>;
    }) {
      const root = mkdtempSync(join(tmpdir(), 'money-path-dependency-'));
      try {
        const workspace = 'packages/example';
        const source = `${workspace}/read.ts`;
        mkdirSync(join(root, workspace), { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture-root' }));
        writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
        writeFileSync(
          join(root, workspace, 'package.json'),
          JSON.stringify({
            name: 'fixture-workspace',
            dependencies: { 'fixture-library': declared },
          }),
        );
        writeFileSync(
          join(root, 'pnpm-lock.yaml'),
          JSON.stringify({
            lockfileVersion: '9.0',
            importers: {
              [lockImporter]: {
                dependencies: {
                  'fixture-library': { specifier: lockedSpecifier, version: locked },
                },
              },
            },
            packages: {
              'fixture-library@1.2.3': {
                resolution: { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` },
              },
            },
            snapshots: { 'fixture-library@1.2.3': {} },
          }),
        );
        if (paths)
          writeFileSync(
            join(root, workspace, 'tsconfig.json'),
            JSON.stringify({ compilerOptions: { paths } }),
          );
        writeFileSync(join(root, source), statement);
        return repositoryImports(root)(source);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    it('recognizes a declared and locked registry namespace in a checkout without installed packages', () => {
      expect(inspect({ statement: 'export { sample } from "fixture-library";' })).toEqual({
        files: [],
        uncertain: false,
      });
    });

    it.each([
      {
        name: 'a lock entry in another workspace',
        statement: 'import "fixture-library";',
        lockImporter: '.',
      },
      {
        name: 'a stale locked specifier',
        statement: 'import "fixture-library";',
        lockedSpecifier: '1.2.4',
      },
      {
        name: 'a workspace link',
        statement: 'import "fixture-library";',
        declared: 'workspace:*',
        locked: 'link:../fixture-library',
      },
      { name: 'an undeclared bare import', statement: 'import "another-library";' },
      {
        name: 'a possible local alias',
        statement: 'import "fixture-library";',
        paths: { 'fixture-*': ['./src/*'] },
      },
      { name: 'a missing relative import', statement: 'import "./unavailable.js";' },
      {
        name: 'an unknown dynamic import',
        statement: 'export const read = (name: string) => import(name);',
      },
    ])('keeps $name unresolved', ({ name: _, ...input }) => {
      expect(inspect(input).uncertain).toBe(true);
    });
  });

  it('answers yes for a change to the module data the daemon reads its boot inventory from', () => {
    for (const file of [
      'scripts/ci/modules.json',
      'scripts/ci/modules.ts',
      'scripts/ci/registration-inventory.ts',
    ]) {
      expect(touchesOf([file]), file).toEqual([
        { module: 'registration-inventory', kinds: ['custody'], file, importedBy: null },
      ]);
    }
  });

  it('rejects module data that marks no module', () => {
    expect(() => markedModules([{ id: 'docs', roots: ['docs'] }])).toThrow(MoneyPathError);
  });

  it('prints the answer first, then each module touched and why', () => {
    expect(formatTouches([])).toBe('money path: no\n');
    expect(
      formatTouches([
        {
          module: 'control-books',
          kinds: ['money path'],
          file: 'control/src/contracts/decimal.ts',
          importedBy: 'control/src/books/index.ts',
        },
      ]),
    ).toBe(
      'money path: yes\ncontrol-books (money path): control/src/contracts/decimal.ts, imported by control/src/books/index.ts\n',
    );
  });

  describe('command', () => {
    const helper = fileURLToPath(new URL('../ci/money-path.ts', import.meta.url));
    let fixture: string;
    let base: string;

    const run = (...args: string[]) =>
      spawnSync(process.execPath, [helper, ...args], { cwd: fixture, encoding: 'utf8' });
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: fixture, encoding: 'utf8' }).trim();
    const commit = (file: string, content: string) => {
      writeFileSync(join(fixture, file), content);
      git('add', '--', file);
      git('commit', '--quiet', '--message', file);
    };

    beforeAll(() => {
      fixture = mkdtempSync(join(tmpdir(), 'money-path-'));
      mkdirSync(join(fixture, 'src/ledger'), { recursive: true });
      mkdirSync(join(fixture, 'src/shared'));
      writeFileSync(join(fixture, 'package.json'), '{"name":"fixture","private":true}\n');
      writeFileSync(join(fixture, 'pnpm-workspace.yaml'), 'packages: []\n');
      mkdirSync(join(fixture, 'scripts/ci'), { recursive: true });
      writeFileSync(
        join(fixture, 'scripts/ci/modules.json'),
        JSON.stringify({ modules: [{ id: 'ledger', roots: ['src/ledger'], moneyPath: true }] }),
      );
      writeFileSync(
        join(fixture, 'src/ledger/index.ts'),
        "import { round } from '../shared/round.js';\nexport const total = round(1);\n",
      );
      writeFileSync(
        join(fixture, 'src/shared/round.ts'),
        'export const round = (n: number) => n;\n',
      );
      writeFileSync(join(fixture, 'README.md'), 'fixture\n');
      git('init', '--quiet', '--initial-branch=main');
      git('config', 'user.email', 'fixture@localhost');
      git('config', 'user.name', 'fixture');
      git('config', 'commit.gpgsign', 'false');
      git('add', '.');
      git('commit', '--quiet', '--message', 'base');
      base = git('rev-parse', 'HEAD');
    });

    afterAll(() => rmSync(fixture, { recursive: true, force: true }));

    it('exits 1 and prints no for a README-only change', () => {
      git('checkout', '--quiet', '-B', 'readme', base);
      commit('README.md', 'changed\n');
      const result = run(base, 'HEAD');
      expect({ status: result.status, stdout: result.stdout }).toEqual({
        status: 1,
        stdout: 'money path: no\n',
      });
    });

    it('exits 0 and names the importer for a file a money-path module imports', () => {
      git('checkout', '--quiet', '-B', 'shared', base);
      commit('src/shared/round.ts', 'export const round = (n: number) => Math.round(n);\n');
      const result = run(base, 'HEAD');
      expect({ status: result.status, stdout: result.stdout }).toEqual({
        status: 0,
        stdout:
          'money path: yes\nledger (money path): src/shared/round.ts, imported by src/ledger/index.ts\n',
      });
    });

    it('exits 2 when it cannot answer for the pinned head', () => {
      git('checkout', '--quiet', '-B', 'other', base);
      const result = run(base, git('rev-parse', 'shared'));
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/check out .+ first/);
    });
  });
});

describe('boot inventory inputs', { timeout: 30_000 }, () => {
  it('lists every file the inventory emitter loads', () => {
    const importsOf = repositoryImports(repoRoot);
    const loaded = new Set<string>();
    const pending = ['scripts/ci/registration-inventory.ts'];
    while (pending.length) {
      const file = pending.pop() as string;
      if (loaded.has(file)) continue;
      loaded.add(file);
      pending.push(...importsOf(file).files);
    }
    expect(registrationInventoryInputs).toEqual(matching.arrayContaining([...loaded]));
  });

  it('matches the root inputs of the local runtime build that emits it', () => {
    const turbo = Schema.decodeUnknownSync(
      Schema.Struct({
        tasks: Schema.Struct({
          'local-runtime#build': Schema.Struct({ inputs: Schema.Array(Schema.String) }),
        }),
      }),
    )(JSON.parse(readFileSync(join(repoRoot, 'turbo.json'), 'utf8')));
    const rootInputs = turbo.tasks['local-runtime#build'].inputs
      .filter((input) => input.startsWith('$TURBO_ROOT$/'))
      .map((input) => input.slice('$TURBO_ROOT$/'.length));
    const { build } = Schema.decodeUnknownSync(
      Schema.Struct({ scripts: Schema.Struct({ build: Schema.String }) }),
    )(JSON.parse(readFileSync(join(repoRoot, 'apps/local-runtime/package.json'), 'utf8'))).scripts;
    expect(build).toContain('scripts/ci/registration-inventory.ts');
    expect([...rootInputs, 'apps/local-runtime/package.json'].sort()).toEqual(
      [...registrationInventoryInputs].sort(),
    );
  });
});
