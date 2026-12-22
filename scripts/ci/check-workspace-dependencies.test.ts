import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const check = join(import.meta.dirname, 'check-workspace-dependencies.ts');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const manifest = (name: string, devDependencies: readonly string[] = []) =>
  JSON.stringify({
    name,
    devDependencies: Object.fromEntries(devDependencies.map((each) => [each, 'workspace:*'])),
  });

const checkWorkspace = (files: Readonly<Record<string, string>>) => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-workspace-dependencies-'));
  roots.push(root);
  const entries = {
    'package.json': manifest('workspace', ['engine', 'core']),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/core/package.json': manifest('core'),
    'packages/core/src/index.ts': 'export const word = 1;\n',
    'packages/engine/package.json': manifest('engine', ['core']),
    'packages/engine/src/index.ts': "export { word } from 'core';\n",
    'packages/reader/package.json': manifest('reader'),
    ...files,
  };
  for (const [path, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['add', '--all'], { cwd: root });
  const { status, stdout, stderr } = spawnSync(process.execPath, [check], {
    cwd: root,
    encoding: 'utf8',
  });
  return { status, output: `${stdout}${stderr}` };
};

const readsThroughSharedHelper = {
  'tests/helper.ts': "export { word } from '../packages/engine/src/index.js';\n",
  'packages/reader/tests/reader.test.ts': "import { word } from '../../../tests/helper.js';\n",
};

describe('a workspace package declares each package whose built output it reads', () => {
  it('names the package and the imports that lead to the output when a shared test helper reaches it', () => {
    const { status, output } = checkWorkspace(readsThroughSharedHelper);

    expect(output).toContain('packages/reader/package.json: reader reads the built output of core');
    expect(output.match(/packages\/\S+\.ts|tests\/\S+\.ts/gu)).toEqual([
      'packages/reader/tests/reader.test.ts',
      'tests/helper.ts',
      'packages/engine/src/index.ts',
    ]);
    expect(status).toBe(1);
  });

  it.each([
    ['a type-only import', "import type { word } from 'core';\n"],
    ['a type taken from an import', "export type Word = typeof import('core').word;\n"],
    ['a dynamic import', "export const loaded = import('core/entry');\n"],
    ['a path into the output', "import { word } from '../../core/dist/index.js';\n"],
  ])('refuses %s of an undeclared package', (_name, source) => {
    const { status, output } = checkWorkspace({ 'packages/reader/src/index.ts': source });

    expect(output).toContain('reader reads the built output of core');
    expect(status).toBe(1);
  });

  it.each([
    ['itself', ['core']],
    ['through a package it declares', ['engine']],
  ])('accepts an output that the reading package declares %s', (_name, declared) => {
    const { status, output } = checkWorkspace({
      ...readsThroughSharedHelper,
      'packages/reader/package.json': manifest('reader', declared),
    });

    expect(output).toContain('Every workspace package declares');
    expect(status).toBe(0);
  });
});
