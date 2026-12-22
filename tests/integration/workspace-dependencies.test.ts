import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { isRecord } from '../../scripts/ci/repository-facts.ts';
import { gitTrackedFiles } from '../../scripts/open-source/check-readiness-classifications.ts';
import { describeUndeclaredRead, readWorkspaceDependencies } from '../workspace-dependencies.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

const lockedPackages = (): readonly string[] => {
  const lockfile = load(readFileSync(join(repositoryRoot, 'pnpm-lock.yaml'), 'utf8'));
  return isRecord(lockfile) && isRecord(lockfile.importers) ? Object.keys(lockfile.importers) : [];
};

describe('the packages of this repository', () => {
  const { filesRead, undeclared } = readWorkspaceDependencies(
    repositoryRoot,
    gitTrackedFiles(repositoryRoot) ?? [],
  );

  it('declare every package whose built output they read', () => {
    expect(undeclared.map(describeUndeclaredRead)).toEqual([]);
  });

  it('are all read, with the files of each one that has scripts', () => {
    expect([...filesRead.keys()].toSorted()).toEqual(lockedPackages().toSorted());
    expect([...filesRead].filter(([, files]) => files === 0).map(([path]) => path)).toEqual([
      'tooling/typescript-config',
    ]);
  });
});

const manifest = (name: string, devDependencies: readonly string[] = [], more: object = {}) =>
  JSON.stringify({
    name,
    devDependencies: Object.fromEntries(devDependencies.map((each) => [each, 'workspace:*'])),
    ...more,
  });

const settings = (compilerOptions: object = {}) =>
  JSON.stringify({
    compilerOptions: { module: 'esnext', moduleResolution: 'bundler', ...compilerOptions },
  });

const readerEntry = 'packages/reader/src/index.ts';
const readsCore = "export { word } from 'core';\n";

const readWorkspace = (files: Readonly<Record<string, string>>) => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-workspace-dependencies-'));
  workspaces.push(root);
  const entries = {
    'package.json': manifest('workspace', ['engine', 'core']),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'turbo.json': JSON.stringify({ tasks: { build: { outputs: ['dist/**'] } } }),
    'tsconfig.json': settings(),
    'packages/core/package.json': manifest('core'),
    'packages/engine/package.json': manifest('engine', ['core']),
    'packages/engine/tsconfig.json': settings(),
    'packages/engine/src/index.ts': readsCore,
    'packages/reader/package.json': manifest('reader'),
    'packages/reader/tsconfig.json': settings(),
    [readerEntry]: 'export {};\n',
    ...files,
  };
  for (const [path, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return readWorkspaceDependencies(root, Object.keys(entries));
};

const undeclaredIn = (files: Readonly<Record<string, string>>) =>
  readWorkspace(files).undeclared.map(({ reader, output }) => `${reader} reads ${output}`);

describe('a package that reads a built output it does not declare', () => {
  it('is named with the imports that lead to the output and the way to declare it', () => {
    const { undeclared } = readWorkspace({
      'tests/helper.ts': "export { word } from '../packages/engine/src/index.js';\n",
      'packages/reader/tests/reader.test.ts': "import { word } from '../../../tests/helper.js';\n",
    });

    expect(undeclared).toEqual([
      {
        manifest: 'packages/reader/package.json',
        reader: 'reader',
        output: 'core',
        chain: [
          'packages/reader/tests/reader.test.ts',
          'tests/helper.ts',
          'packages/engine/src/index.ts',
        ],
      },
    ]);
    expect(undeclared.map(describeUndeclaredRead).join('\n')).toContain(
      "Add 'core': 'workspace:*' to devDependencies in packages/reader/package.json",
    );
  });

  it.each([
    ['a type-only import', "import type { word } from 'core';\n"],
    ['a type taken from an import', "export type Word = typeof import('core').word;\n"],
    ['a type reference', '/// <reference types="core" />\nexport {};\n'],
    ['a dynamic import', "export const loaded = import('core/entry');\n"],
    ['an import assignment', "import core = require('core');\nexport { core };\n"],
    ['a path into the output', "import { word } from '../../core/dist/index.js';\n"],
    ['a path into the output without its extension', "export * from '../../core/dist/index';\n"],
  ])('is found through %s', (_name, source) => {
    expect(undeclaredIn({ [readerEntry]: source })).toEqual(['reader reads core']);
  });

  it.each([
    ['a .js name for a .ts file', '../../../tests/helper.js', { 'tests/helper.ts': readsCore }],
    ['a .ts name', '../../../tests/helper.ts', { 'tests/helper.ts': readsCore }],
    ['no extension', '../../../tests/helper', { 'tests/helper.ts': readsCore }],
    ['a .tsx file', '../../../tests/helper', { 'tests/helper.tsx': readsCore }],
    ['a directory index', '../../../tests/helper', { 'tests/helper/index.ts': readsCore }],
    [
      'the entry a directory names',
      '../../../tests/helper',
      { 'tests/helper/package.json': '{"main":"./entry.js"}', 'tests/helper/entry.ts': readsCore },
    ],
    ['a .js file', '../../../tests/helper.js', { 'tests/helper.js': readsCore }],
    ['a .mjs file', '../../../tests/helper.mjs', { 'tests/helper.mjs': readsCore }],
    ['a .cjs file', '../../../tests/helper.cjs', { 'tests/helper.cjs': "require('core');\n" }],
    [
      'an alias from its own settings',
      '@tests/helper',
      {
        'tests/helper.ts': readsCore,
        'packages/reader/tsconfig.json': settings({ paths: { '@tests/*': ['../../tests/*'] } }),
      },
    ],
    [
      'an alias from its own manifest',
      '#helper',
      {
        'packages/reader/lib/helper.ts': readsCore,
        'packages/reader/package.json': manifest('reader', [], {
          imports: { '#helper': './lib/helper.js' },
        }),
      },
    ],
  ])('is found through a helper imported by %s', (_name, specifier, files) => {
    expect(undeclaredIn({ ...files, [readerEntry]: `import '${specifier}';\n` })).toEqual([
      'reader reads core',
    ]);
  });

  it('is found when only a build of its own task writes the output', () => {
    expect(
      undeclaredIn({
        'turbo.json': JSON.stringify({ tasks: { 'core#build': { outputs: ['generated/**'] } } }),
        [readerEntry]: "import '../../core/generated/words.js';\n",
      }),
    ).toEqual(['reader reads core']);
  });
});

it.each([
  ['itself', ['core']],
  ['through a package it declares', ['engine']],
])('accepts an output that the reading package declares %s', (_name, declared) => {
  expect(
    undeclaredIn({
      'packages/reader/package.json': manifest('reader', declared),
      [readerEntry]: "import '../../engine/src/index.js';\n",
    }),
  ).toEqual([]);
});

it.each([
  ['a file it cannot find', { [readerEntry]: "import './missing.js';\n" }, './missing.js'],
  ['settings it cannot parse', { 'packages/reader/tsconfig.json': '{' }, 'reader/tsconfig.json'],
  [
    'settings that extend a missing file',
    { 'packages/reader/tsconfig.json': '{"extends":"./missing.json"}' },
    'reader/tsconfig.json',
  ],
  [
    'scripts without settings',
    { 'packages/core/src/index.ts': 'export const word = 1;\n' },
    'packages/core has scripts and no',
  ],
  ['no build output to look for', { 'turbo.json': '{"tasks":{}}' }, 'turbo.json'],
])('fails on %s', (_name, files, named) => {
  expect(() => readWorkspace(files)).toThrow(named);
});
