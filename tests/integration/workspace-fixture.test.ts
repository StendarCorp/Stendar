import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  lintAsWorkspaceFile,
  lintWorkspaceCases,
  lintWorkspaceFixture,
  withWorkspaceFixture,
} from '../workspace-fixture.js';
import { isolatedChildEnvironment } from '../isolated-home.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const parse = "export const value: unknown = JSON.parse('1');\n";

describe('integration: a lint fixture runs in a workspace copy outside the working tree', () => {
  it('lints the fixture under the rules of the repository path it names', () => {
    const control = lintWorkspaceFixture({ parent: 'control/src', files: { 'module.ts': parse } });
    const tests = lintWorkspaceFixture({
      parent: 'tests/integration',
      files: { 'module.ts': parse },
    });

    expect(control.status, control.output).toBe(1);
    expect(control.output).toContain('stored-json(one-owner)');
    expect(tests.status, tests.output).toBe(0);
  });

  it('keeps errors with their own file when linting cases with the same filename', () => {
    const result = lintWorkspaceCases('tests', 'contract.test.ts', [
      "it.todo('future contract');",
      "it('checks', () => { expect(work()).toBe(1); });",
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.errors[0]).toContain('warn-todo');
    expect(result.errors[1]).toBe('');
  });

  it('refuses an ignored batch and removes every case directory', () => {
    const parent = withWorkspaceFixture({ parent: 'tests', files: {} }, dirname);
    const before = readdirSync(parent);

    expect(() => lintWorkspaceCases('tests', 'ignored.astro', [parse, parse])).toThrow(
      'No files found to lint',
    );
    expect(readdirSync(parent)).toStrictEqual(before);
  });

  it('lints a source as the workspace file at the repository path it names, and leaves the repository file alone', () => {
    const path = 'control/src/contracts/shell-words.ts';
    const before = readFileSync(join(repositoryRoot, path));

    const result = lintAsWorkspaceFile({ path, source: parse });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('stored-json(one-owner)');
    expect(result.output).toContain(path);
    expect(readFileSync(join(repositoryRoot, path)).equals(before)).toBe(true);
  });

  it('puts the workspace copy file back once the lint returns, so a later lint reads it as the repository holds it', () => {
    const path = 'control/src/contracts/shell-words.ts';

    lintAsWorkspaceFile({ path, source: parse });

    const inCopy = withWorkspaceFixture(
      { parent: 'control/src', files: { 'module.ts': parse } },
      (directory) => readFileSync(join(directory, '../../..', path), 'utf8'),
    );

    expect(inCopy).toBe(readFileSync(join(repositoryRoot, path), 'utf8'));
  });

  it('lints the fixture with the type-aware root script', () => {
    const result = lintWorkspaceFixture({
      parent: 'tests',
      files: { 'contract.test.ts': "export const value = `${'prefix'}suffix`;\n" },
      script: 'lint:types',
    });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('no-unnecessary-template-expression');
  });

  it('writes the fixture files outside the working tree', () => {
    withWorkspaceFixture(
      { parent: 'control/src', files: { 'nested/module.ts': parse } },
      (directory) => {
        expect(relative(repositoryRoot, directory).startsWith('..')).toBe(true);
        expect(existsSync(join(directory, 'nested/module.ts'))).toBe(true);
        expect(basename(dirname(directory))).toBe('src');
        expect(existsSync(join(repositoryRoot, 'control/src', basename(directory)))).toBe(false);
      },
    );
  });

  it('removes the fixture directory once its use returns', () => {
    const directory = withWorkspaceFixture(
      { parent: 'tests', files: { 'a.ts': parse } },
      (path) => path,
    );

    expect(existsSync(directory)).toBe(false);
  });

  it('removes the fixture directory when its use throws', () => {
    let used = '';
    expect(() =>
      withWorkspaceFixture({ parent: 'tests', files: { 'a.ts': parse } }, (path) => {
        used = path;
        throw new Error('use failed');
      }),
    ).toThrow('use failed');

    expect(used).not.toBe('');
    expect(existsSync(used)).toBe(false);
  });

  it('refuses a fixture parent that a node_modules link resolves outside the copy', () => {
    const linked = join(repositoryRoot, 'node_modules/vitest');
    const before = readdirSync(linked);

    expect(() =>
      withWorkspaceFixture(
        { parent: 'node_modules/vitest', files: { 'a.ts': parse } },
        () => undefined,
      ),
    ).toThrow('outside the workspace copy');
    expect(readdirSync(linked)).toStrictEqual(before);
  });

  it('refuses a fixture file name that leaves the fixture directory', () => {
    expect(() =>
      withWorkspaceFixture({ parent: 'tests', files: { '../escape.ts': parse } }, () => undefined),
    ).toThrow('outside its fixture directory');
    expect(
      withWorkspaceFixture({ parent: 'tests', files: {} }, (directory) =>
        existsSync(join(dirname(directory), 'escape.ts')),
      ),
    ).toBe(false);
  });

  it('removes its workspace copy from the system temp directory when the test file ends', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'stendar-workspace-fixture-temp-'));
    try {
      const child = [
        "import { tmpdir } from 'node:os';",
        "import { expect, it } from 'vitest';",
        `import { lintWorkspaceFixture, withWorkspaceFixture } from ${JSON.stringify(join(repositoryRoot, 'tests/workspace-fixture.ts'))};`,
        "it('lints in a copy under the system temp directory', () => {",
        `  expect(lintWorkspaceFixture({ parent: 'control/src', files: { 'module.ts': ${JSON.stringify(parse)} } }).status).toBe(1);`,
        "  expect(withWorkspaceFixture({ parent: 'tests', files: {} }, (path) => path.startsWith(tmpdir()))).toBe(true);",
        '});',
        '',
      ].join('\n');
      const result = withWorkspaceFixture(
        {
          parent: 'tests',
          files: { 'copy.test.ts': child, 'vitest.config.ts': 'export default {};\n' },
        },
        (directory) =>
          spawnSync(
            'corepack',
            ['pnpm', 'exec', 'vitest', 'run', '--root', directory, '--no-cache'],
            {
              cwd: repositoryRoot,
              encoding: 'utf8',
              env: {
                PATH: process.env.PATH,
                ...isolatedChildEnvironment(),
                TMPDIR: temporary,
              },
            },
          ),
      );

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('1 passed');
      expect(
        readdirSync(temporary).filter((name) =>
          existsSync(join(temporary, name, '.oxlintrc.json')),
        ),
      ).toStrictEqual([]);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});
