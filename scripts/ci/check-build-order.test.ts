import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

import { Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { checkBuildOrder } from './check-build-order.ts';

const repository = resolve(import.meta.dirname, '../..');
const env = {
  ...isolatedChildEnvironment(),
  PATH: [join(repository, 'node_modules/.bin'), process.env.PATH].join(delimiter),
  TURBO_TELEMETRY_DISABLED: '1',
  pnpm_config_verify_deps_before_run: 'false',
};
const { packageManager } = Schema.decodeUnknownSync(
  Schema.Struct({ packageManager: Schema.String }),
)(JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')));

const workspaces: string[] = [];
afterEach(() => {
  for (const root of workspaces.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Files = Readonly<Record<string, unknown>>;
type Package = {
  readonly declares?: readonly string[];
  readonly scripts?: Readonly<Record<string, string>>;
  readonly files: Files;
};

const compilerOptions = {
  module: 'nodenext',
  target: 'es2023',
  types: [],
  declaration: true,
  rewriteRelativeImportExtensions: true,
};

const builtPackage = (source: string, declares: readonly string[] = []): Package => ({
  declares,
  scripts: { build: 'tsc', typecheck: 'tsc -p tests/tsconfig.json' },
  files: { 'src/index.ts': source, 'tests/own.ts': "import '../src/index.ts';" },
});
const reader = (text: string, declares: readonly string[] = [], name = 'reader.ts'): Package => ({
  declares,
  files: { [`tests/${name}`]: text },
});

const producers = {
  base: builtPackage('export const base = 1;'),
  middle: builtPackage("import { base } from '@sample/base';\nexport const middle = base;", [
    'base',
  ]),
};
const throughRootHelper = "import '../../tests/helper.ts';";

function workspace(packages: Readonly<Record<string, Package>>, overrides: Files = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'stendar-build-order-'));
  workspaces.push(root);
  const files: Record<string, unknown> = {
    '.gitignore': 'node_modules\ndist\nlib\n.turbo\n',
    'package.json': { name: 'sample', private: true, packageManager },
    'pnpm-workspace.yaml': { packages: Object.keys(packages) },
    'pnpm-lock.yaml': {
      lockfileVersion: '9.0',
      importers: Object.fromEntries(['.', ...Object.keys(packages)].map((name) => [name, {}])),
    },
    'turbo.json': {
      tasks: {
        build: { dependsOn: ['^build'], outputs: ['dist/**'] },
        typecheck: { dependsOn: ['build', '^build'], cache: false },
      },
    },
    'tests/helper.ts': "export { middle } from '../middle/src/index.ts';",
  };
  for (const [name, { declares = [], scripts, files: own }] of Object.entries(packages)) {
    files[`${name}/package.json`] = {
      name: `@sample/${name}`,
      version: '1.0.0',
      type: 'module',
      exports: { types: './dist/index.d.ts', default: './dist/index.js' },
      scripts: scripts ?? { typecheck: 'tsc -p tests/tsconfig.json' },
      dependencies: Object.fromEntries(declares.map((need) => [`@sample/${need}`, 'workspace:*'])),
    };
    files[`${name}/tsconfig.json`] = {
      compilerOptions: { ...compilerOptions, rootDir: 'src', outDir: 'dist' },
      include: ['src'],
    };
    files[`${name}/tests/tsconfig.json`] = {
      compilerOptions: { ...compilerOptions, noEmit: true },
      include: ['.'],
    };
    for (const [file, content] of Object.entries(own)) files[`${name}/${file}`] = content;
    mkdirSync(join(root, 'node_modules/@sample'), { recursive: true });
    symlinkSync(join(root, name), join(root, 'node_modules/@sample', name), 'junction');
  }
  for (const [file, content] of Object.entries({ ...files, ...overrides })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(
      join(root, file),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root, env });
  return root;
}

describe('build order of the workspace typechecks', { timeout: 120_000 }, () => {
  it('names each package that reads a build it does not wait for, however it reads it', async () => {
    const root = workspace({
      ...producers,
      'waits-directly': reader(throughRootHelper, ['base']),
      'waits-through-middle': reader(throughRootHelper, ['middle']),
      'reads-source': reader("import '../../base/src/index.ts';"),
      'root-helper': reader(throughRootHelper),
      imported: reader("import '@sample/base';"),
      loaded: reader("export const base = import('@sample/base');"),
      required: reader("import base = require('@sample/base');\nexport = base;", [], 'reader.cts'),
      typed: reader("export type Base = typeof import('@sample/base');"),
    });

    const { typechecks, problems } = await checkBuildOrder(root, env);

    expect(typechecks).toHaveLength(10);
    expect(problems).toEqual(
      ['imported', 'loaded', 'required', 'root-helper', 'typed'].map(
        (name) =>
          `@sample/${name}#typecheck reads base/dist/index.d.ts without waiting for @sample/base#build. Declare @sample/base in ${name}/package.json.`,
      ),
    );
  });

  it('reports a built file that no turbo task declares as its output', async () => {
    const root = workspace({
      ...producers,
      undeclared: reader("import '../lib/made.js';"),
    });
    mkdirSync(join(root, 'undeclared/lib'));
    writeFileSync(join(root, 'undeclared/lib/made.d.ts'), 'export {};');

    expect((await checkBuildOrder(root, env)).problems).toEqual([
      '@sample/undeclared#typecheck reads undeclared/lib/made.d.ts, which is not in the repository and which no turbo task declares as an output.',
    ]);
  });

  it('reports a compiler script that turbo does not plan', async () => {
    const root = workspace({
      base: {
        ...producers.base,
        scripts: { ...producers.base.scripts, 'typecheck:extra': 'tsc -p tests/tsconfig.json' },
      },
    });

    expect((await checkBuildOrder(root, env)).problems).toEqual([
      'base/package.json: the typecheck:extra script runs tsc, but turbo does not plan it. Add the task to turbo.json.',
    ]);
  });

  it.each([
    [
      'a typecheck that is not one compiler command',
      { ...reader('export {};'), scripts: { typecheck: 'node typecheck.js' } },
      {},
      '@sample/subject#typecheck runs "node typecheck.js"',
    ],
    [
      'compiler settings that cannot be read',
      { ...reader('export {};'), files: { 'tests/tsconfig.json': '{ "include": ' } },
      {},
      'The compiler cannot list the files of @sample/subject#typecheck.',
    ],
    [
      'a plan without a typecheck',
      reader('export {};'),
      { 'turbo.json': { tasks: { build: { outputs: ['dist/**'] } } } },
      'The turbo plan holds 1 build and 0 typecheck tasks',
    ],
    ['a turbo plan it cannot read', reader('export {};'), { 'turbo.json': '{ "tasks": ' }, 'JSON'],
    ['a lockfile without packages', reader('export {};'), { 'pnpm-lock.yaml': {} }, 'importers'],
  ])('refuses %s', async (_, subject: Package, overrides: Files, message) => {
    await expect(
      checkBuildOrder(workspace({ base: producers.base, subject }, overrides), env),
    ).rejects.toThrow(message);
  });
});
