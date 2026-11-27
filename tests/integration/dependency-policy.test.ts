import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const ruleName = 'dependency-policy(declared-import)';

interface Manifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

function lintPackage(manifest: Manifest, files: Readonly<Record<string, string>>) {
  const directory = mkdtempSync(join(repositoryRoot, 'scripts/ci', 'dependency-policy-fixture-'));
  try {
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ name: '@fixture/subject', type: 'module', ...manifest }),
    );
    const paths = Object.entries(files).map(([path, source]) => {
      const file = join(directory, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source);
      return file;
    });
    const result = spawnSync('corepack', ['pnpm', 'lint', ...paths], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('integration: a package imports only packages its manifest declares, so a packed install resolves every import', () => {
  it.each([
    [
      'a static import',
      "import { logRedactor } from '@stendar/core/logger';\nexport const used = [logRedactor];",
    ],
    ['a re-export', "export { logRedactor } from '@stendar/core/logger';"],
    ['an export of every binding', "export * from '@stendar/core/logger';"],
    ['a dynamic import', "export const loaded = import('@stendar/core/logger');"],
    ['a side-effect import', "import '@stendar/core/logger';"],
  ])('rejects %s of an undeclared workspace package in shipped source', (_name, source) => {
    const result = lintPackage({ dependencies: {} }, { 'src/entry.ts': source });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(ruleName);
    expect(result.output).toContain("'@stendar/core'");
  });

  it('rejects shipped source that loads a development dependency at run time', () => {
    const result = lintPackage(
      { devDependencies: { effect: '4.0.0-rc.112' } },
      { 'src/entry.ts': "import { Effect } from 'effect';\nexport const used = [Effect];" },
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(ruleName);
    expect(result.output).toContain('devDependencies');
  });

  it('rejects a test that imports a package the manifest does not declare at all', () => {
    const result = lintPackage(
      { devDependencies: {} },
      { 'tests/entry.test.ts': "import { parse } from 'yaml';\nexport const used = [parse];" },
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(ruleName);
  });

  it('accepts shipped source whose run-time imports are declared dependencies, builtins, its own name, or relative paths', () => {
    const result = lintPackage(
      {
        dependencies: { '@stendar/core': 'workspace:*' },
        peerDependencies: { effect: '4.0.0-rc.112' },
        devDependencies: { yaml: '2.8.4', '@types/js-yaml': '4.0.9' },
      },
      {
        'src/entry.ts': [
          "import { logRedactor } from '@stendar/core/logger';",
          "import { Effect } from 'effect';",
          "import { readFileSync } from 'node:fs';",
          "import { join } from 'path';",
          "import type { Document } from 'yaml';",
          "import type { LoadOptions } from 'js-yaml';",
          "import { helper } from './helper.ts';",
          "export { own } from '@fixture/subject';",
          'export type Loaded = [Document, LoadOptions];',
          'export const used = [logRedactor, Effect, readFileSync, join, helper];',
        ].join('\n'),
        'src/helper.ts': 'export const helper = 1;',
      },
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a development dependency outside shipped source', () => {
    const result = lintPackage(
      { devDependencies: { yaml: '2.8.4' } },
      { 'tests/entry.test.ts': "import { parse } from 'yaml';\nexport const used = [parse];" },
    );
    expect(result.status, result.output).toBe(0);
  });
});
