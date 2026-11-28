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
    [
      'a dynamic import of a template string',
      'export const loaded = import(`@stendar/core/logger`);',
    ],
    ['a require call', "export const loaded = require('@stendar/core/logger');"],
    [
      'a require made for this file',
      "import { createRequire } from 'node:module';\nexport const loaded = createRequire(import.meta.url)('@stendar/core/logger');",
    ],
    [
      'a resolve through a require made for this file',
      "import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nexport const entry = load.resolve('@stendar/core/logger');",
    ],
    ['an import.meta.resolve', "export const entry = import.meta.resolve('@stendar/core/logger');"],
    [
      'a detached resolve of a require made for this file',
      "import { createRequire } from 'node:module';\nconst resolvePackage = createRequire(import.meta.url).resolve;\nexport const entry = resolvePackage('@stendar/core/logger');",
    ],
    [
      'a require made for the path of this file',
      "import { createRequire } from 'node:module';\nimport { fileURLToPath } from 'node:url';\nexport const loaded = createRequire(fileURLToPath(import.meta.url))('@stendar/core/logger');",
    ],
    [
      'a dynamic import of a template string with a placeholder',
      "const part = 'logger';\nexport const loaded = import(`@stendar/core/${part}`);",
    ],
    [
      'a dynamic import of a joined string',
      "export const loaded = (part: string) => import('@stendar/core/' + part);",
    ],
  ])('rejects %s of an undeclared workspace package in shipped source', (_name, source) => {
    const result = lintPackage({ dependencies: {} }, { 'src/entry.ts': source });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(ruleName);
    expect(result.output).toContain("Add '@stendar/core' to dependencies");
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

  it('rejects a test that imports a package the manifest does not declare, and names devDependencies as the fix', () => {
    const result = lintPackage(
      { devDependencies: {} },
      { 'tests/entry.test.ts': "import { parse } from 'yaml';\nexport const used = [parse];" },
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(ruleName);
    expect(result.output).toContain("Add 'yaml' to devDependencies");
  });

  it('accepts a require made for another package manifest, which resolves from that package', () => {
    const result = lintPackage(
      { dependencies: {} },
      {
        'src/entry.ts': [
          "import { createRequire } from 'node:module';",
          "import { join } from 'node:path';",
          "export const entry = (root: string) => createRequire(join(root, 'package.json')).resolve('local-runtime');",
        ].join('\n'),
      },
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts shipped source whose run-time imports are declared, built in, its own name, relative, subpath or scheme imports, and whose devDependency imports are type-only', () => {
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
          "export type { Document } from 'yaml';",
          "import type { LoadOptions } from 'js-yaml';",
          "import { helper } from './helper.ts';",
          "import { internal } from '#internal';",
          "import { getCollection } from 'astro:content';",
          "export { own } from '@fixture/subject';",
          'export type Loaded = [LoadOptions];',
          'export const used = [logRedactor, Effect, readFileSync, join, helper, internal, getCollection];',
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
