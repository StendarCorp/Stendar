import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { ruleOwners } from '../rule-owners.js';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'temp-directory-policy(outside-repository)';

function lintTest(source: string, parent = 'tests/integration', name = 'contract.test.ts') {
  const result = lintWorkspaceFixture({ parent, files: { [name]: source } });
  return { ...result, hits: result.output.split(rule).length - 1 };
}

const fsSync = "import { mkdtempSync } from 'node:fs';\n";
const pathJoin = "import { join } from 'node:path';\n";
const pathResolve = "import { join, resolve } from 'node:path';\n";

const inRepository = [
  [
    'a prefix joined to import.meta.dirname',
    `${fsSync}${pathJoin}export const directory = mkdtempSync(join(import.meta.dirname, 'fixture-'));`,
  ],
  [
    'a repository root held in a const',
    `${fsSync}${pathResolve}const repositoryRoot = resolve(import.meta.dirname, '../..');\nexport const make = (parent: string) => mkdtempSync(join(repositoryRoot, parent, 'fixture-'));`,
  ],
  [
    'a root resolved from process.cwd()',
    `${fsSync}${pathResolve}const REPO_ROOT = resolve(process.cwd());\nexport const directory = mkdtempSync(join(REPO_ROOT, 'tests', 'lane-fixture-'));`,
  ],
  [
    'a file URL made from import.meta.url',
    "import { mkdtemp } from 'node:fs/promises';\nimport { join } from 'node:path';\nimport { fileURLToPath } from 'node:url';\nconst cache = fileURLToPath(new URL('../node_modules/.cache/', import.meta.url));\nexport const make = () => mkdtemp(join(cache, 'harness-'));",
  ],
  [
    'a template literal prefix',
    `${fsSync}export const directory = mkdtempSync(\`\${import.meta.dirname}/fixture-\`);`,
  ],
  [
    'a prefix concatenated to __dirname',
    `${fsSync}export const directory = mkdtempSync(__dirname + '/fixture-');`,
  ],
  [
    'the directory of import.meta.filename',
    `${fsSync}import { dirname, join } from 'node:path';\nexport const directory = mkdtempSync(join(dirname(import.meta.filename), 'fixture-'));`,
  ],
  [
    'a renamed import from fs',
    "import { mkdtempSync as makeTemporary } from 'fs';\nexport const directory = makeTemporary(`${import.meta.dirname}/fixture-`);",
  ],
  [
    'a namespace import of node:fs',
    "import * as fs from 'node:fs';\nimport path from 'node:path';\nexport const directory = fs.mkdtempSync(path.join(import.meta.dirname, 'fixture-'));",
  ],
  [
    'the promises member of a default fs import',
    "import fs from 'node:fs';\nexport const directory = await fs.promises.mkdtemp(`${process.cwd()}/fixture-`);",
  ],
  [
    'a variable later assigned a repository path',
    `${fsSync}${pathJoin}import { tmpdir } from 'node:os';\nlet root = tmpdir();\nroot = import.meta.dirname;\nexport const directory = mkdtempSync(join(root, 'fixture-'));`,
  ],
  [
    'a bare prefix relative to the working directory',
    `${fsSync}export const directory = mkdtempSync('fixture-');`,
  ],
  [
    'a prefix joined to a path relative to the working directory',
    `${fsSync}${pathJoin}export const directory = mkdtempSync(join('tests', 'fixture-'));`,
  ],
  [
    'a let prefix later assigned a path relative to the working directory',
    `${fsSync}${pathJoin}import { tmpdir } from 'node:os';\nlet prefix = join(tmpdir(), 'stendar-');\nprefix = 'fixture-';\nexport const directory = mkdtempSync(prefix);`,
  ],
] as const;

describe('integration: tests make temporary directories outside the repository', () => {
  it.each(inRepository)('rejects %s', (_name, source) => {
    const result = lintTest(`${source}\n`);
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
  });

  it('rejects a repository prefix in a package test directory', () => {
    const result = lintTest(`${inRepository[0][1]}\n`, 'control/tests', 'harness.ts');
    expect(result.hits, result.output).toBe(1);
  });

  it('names the shared fixture helper and the system temp directory as the fix', () => {
    const result = lintTest(`${inRepository[0][1]}\n`);
    expect(result.output).toContain('tests/workspace-fixture.ts');
    expect(result.output).toContain('join(tmpdir(), ...)');
    expect(result.output).toContain('A suppression comment is not the fix');
  });

  it('accepts directories made under the system temp directory', () => {
    const result = lintTest(
      [
        "import { mkdtempSync } from 'node:fs';",
        "import { mkdtemp } from 'node:fs/promises';",
        "import os, { tmpdir } from 'node:os';",
        "import path, { join, resolve } from 'node:path';",
        "export const root = mkdtempSync(join(tmpdir(), 'stendar-fixture-'));",
        "export const reset = mkdtempSync(resolve('fixture', tmpdir(), 'stendar-reset-'));",
        "export const moved = mkdtempSync(path.resolve(import.meta.dirname, os.tmpdir(), 'stendar-moved-'));",
        "export const rooted = mkdtempSync(resolve('fixture', '/tmp', 'stendar-rooted-'));",
        "export const nested = mkdtempSync(join(root, 'step-'));",
        "export const later = mkdtemp(path.join(os.tmpdir(), 'stendar-later-'));",
        "export const named = (parent: string) => mkdtempSync(join(parent, 'fixture-'));",
        "export const absolute = mkdtempSync('/tmp/stendar-absolute-');",
        '',
      ].join('\n'),
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a mkdtempSync that is not the node:fs function', () => {
    const result = lintTest(
      'const mkdtempSync = (prefix: string): string => prefix;\nexport const name = mkdtempSync(`${import.meta.dirname}/fixture-`);\n',
    );
    expect(result.status, result.output).toBe(0);
  });
});

const shippedRule = 'temp-directory-policy(no-shipped-temp-directory)';
const shippedHits = (source: string, parent: string, name = 'snapshot.ts'): number =>
  lintWorkspaceFixture({ parent, files: { [name]: source } }).output.split(shippedRule).length - 1;

describe('integration: shipped code stays out of the system temp directory', () => {
  it.each([
    ['a named import', "import { tmpdir } from 'node:os';\nexport const root = tmpdir();\n"],
    ['a renamed import', "import { tmpdir as temp } from 'os';\nexport const root = temp();\n"],
    ['a default import', "import os from 'node:os';\nexport const root = os.tmpdir();\n"],
    ['a namespace import', "import * as os from 'node:os';\nexport const root = os.tmpdir();\n"],
  ])('rejects tmpdir through %s', (_name, source) => {
    expect(shippedHits(source, 'apps/local-runtime/src/adapters')).toBe(1);
  });

  it.each(['control/src/lifecycle', 'interfaces/cli/src/integration', 'ai/mcp/src'])(
    'covers %s',
    (parent) => {
      expect(
        shippedHits("import { tmpdir } from 'node:os';\nexport const root = tmpdir();\n", parent),
      ).toBe(1);
    },
  );

  it('accepts tmpdir in tests', () => {
    expect(
      shippedHits(
        "import { tmpdir } from 'node:os';\nexport const root = tmpdir();\n",
        'apps/local-runtime/tests/redesign',
      ),
    ).toBe(0);
  });

  it.each(
    ruleOwners('temp-directory-policy/no-shipped-temp-directory').map(
      (owner) => [owner.path] as const,
    ),
  )('%s still reads the system temp directory', (owner) => {
    const source = readFileSync(join(repositoryRoot, owner), 'utf8');
    expect(
      shippedHits(source, 'apps/local-runtime/src/adapters'),
      `${owner} no longer reads the system temp directory; remove it from the owners`,
    ).toBeGreaterThan(0);
  });
});

describe('integration: the temp-directory-policy owners list', () => {
  it.each(
    ruleOwners('temp-directory-policy/outside-repository').map((owner) => [owner.path] as const),
  )('%s exists and still makes its temporary directory inside the repository', (path) => {
    const absolute = join(repositoryRoot, path);
    expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
    const result = lintTest(readFileSync(absolute, 'utf8'), 'tests/integration', basename(path));
    expect(
      result.hits,
      `${path} no longer makes a temporary directory inside the repository; remove it from the owners`,
    ).toBeGreaterThan(0);
  });
});
