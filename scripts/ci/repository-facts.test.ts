import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveCiWorkflows,
  derivePackageExportMaps,
  deriveWorkspacePackages,
} from './repository-facts.ts';

const repositories: string[] = [];

function createRepository(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'stendar-repository-facts-'));
  repositories.push(root);
  for (const [file, content] of Object.entries(files)) {
    const destination = join(root, file);
    mkdirSync(join(destination, '..'), { recursive: true });
    writeFileSync(destination, content);
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  return root;
}

afterEach(() => {
  for (const repository of repositories.splice(0)) {
    rmSync(repository, { recursive: true, force: true });
  }
});

describe('repository fact derivation', () => {
  it('returns workspace package paths and manifest names from the shared enumeration contract', () => {
    const root = createRepository({
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'tools/standalone'\n",
      'packages/beta/package.json': '{"name":"@fixture/beta"}',
      'packages/alpha/package.json': '{"name":"@fixture/alpha"}',
      'packages/not-a-package/readme.md': 'fixture',
      'tools/standalone/package.json': '{"name":"fixture-tool"}',
    });

    expect(deriveWorkspacePackages(root)).toEqual([
      { path: 'packages/alpha', name: '@fixture/alpha' },
      { path: 'packages/beta', name: '@fixture/beta' },
      { path: 'tools/standalone', name: 'fixture-tool' },
    ]);
  });

  it('returns package export maps without interpreting their conditions', () => {
    const root = createRepository({
      'package.json': JSON.stringify({
        name: 'fixture-root',
        exports: { './tooling': './scripts/tooling.mjs' },
      }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './client': './dist/client.js',
        },
      }),
      'packages/beta/package.json': '{"name":"@fixture/beta"}',
    });

    expect(derivePackageExportMaps(root)).toEqual([
      {
        packagePath: '',
        packageName: 'fixture-root',
        exports: { './tooling': './scripts/tooling.mjs' },
      },
      {
        packagePath: 'packages/alpha',
        packageName: '@fixture/alpha',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './client': './dist/client.js',
        },
      },
      {
        packagePath: 'packages/beta',
        packageName: '@fixture/beta',
        exports: null,
      },
    ]);
  });

  it('rejects a package manifest without a package name', () => {
    const root = createRepository({
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': '{}',
    });

    expect(() => deriveWorkspacePackages(root)).toThrow(
      'packages/alpha/package.json: expected name to be a string',
    );
  });

  it('rejects a CI workflow whose jobs are not mappings', () => {
    const root = createRepository({
      '.github/workflows/ci.yml': 'name: CI\njobs: invalid\n',
    });

    expect(() => deriveCiWorkflows(root)).toThrow(
      '.github/workflows/ci.yml: expected jobs to be an object',
    );
  });

  it('resolves workflow and job directory defaults for steps without an explicit directory', () => {
    const root = createRepository({
      '.github/workflows/ci.yml':
        'defaults: {run: {working-directory: apps/one}}\njobs:\n  first:\n    steps: [{run: pnpm check}]\n  second:\n    defaults: {run: {working-directory: apps/two}}\n    steps: [{run: pnpm check}, {run: pnpm check, working-directory: apps/three}]\n',
    });
    expect(
      deriveCiWorkflows(root)[0]?.jobs.flatMap(({ steps }) =>
        steps.map((step) => step.workingDirectory),
      ),
    ).toEqual(['apps/one', 'apps/two', 'apps/three']);
  });

  it('returns CI workflow jobs and steps as ordered plain data', () => {
    const root = createRepository({
      '.github/workflows/ci.yml':
        'name: CI\njobs:\n  verify:\n    name: Verify repository\n    runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: [ubuntu-latest]\n    steps:\n      - name: Checkout\n        uses: actions/checkout@abc123\n      - name: Test\n        run: pnpm test\n        working-directory: app\n',
      '.github/workflows/empty.yaml': 'name: Empty\n',
    });

    expect(deriveCiWorkflows(root)).toEqual([
      {
        path: '.github/workflows/ci.yml',
        name: 'CI',
        jobs: [
          {
            id: 'verify',
            name: 'Verify repository',
            runsOn: '${{ matrix.os }}',
            uses: null,
            matrix: { os: ['ubuntu-latest'] },
            steps: [
              {
                name: 'Checkout',
                uses: 'actions/checkout@abc123',
                run: null,
                workingDirectory: null,
              },
              {
                name: 'Test',
                uses: null,
                run: 'pnpm test',
                workingDirectory: 'app',
              },
            ],
          },
        ],
      },
      {
        path: '.github/workflows/empty.yaml',
        name: 'Empty',
        jobs: [],
      },
    ]);
  });
});
