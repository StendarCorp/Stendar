import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ruleGuards, ruleOwners } from '../rule-owners.js';
import { lintAsWorkspaceFile, lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const locationRule = 'packaged-program-policy(no-module-location)';
const seaRule = 'packaged-program-policy(one-sea-reader)';
const databaseRule = 'packaged-program-policy(one-database-opener)';

const hits = (output: string, rule: string): number => output.split(rule).length - 1;

const lintSource = (
  source: string,
  options: { readonly under?: string; readonly name?: string } = {},
) =>
  lintWorkspaceFixture({
    parent: options.under ?? 'interfaces/cli/src/integration',
    files: { [options.name ?? 'module.ts']: `${source}\n` },
  });

const moduleLocations = [
  [
    'the module URL the password list was read from',
    [
      "import { readFileSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      "export const list = readFileSync(fileURLToPath(new URL('./list', import.meta.url)), 'utf8');",
    ].join('\n'),
    1,
  ],
  [
    'the require the CLI read its own package manifest with',
    [
      "import { createRequire } from 'node:module';",
      "export const engines = createRequire(import.meta.url)('../package.json');",
    ].join('\n'),
    2,
  ],
  [
    'the require built from the default export of the loader module',
    [
      "import loader from 'node:module';",
      "export const engines = loader.createRequire(import.meta.url)('../package.json');",
    ].join('\n'),
    2,
  ],
  [
    'the require built from every export of the loader module',
    [
      "import * as loader from 'node:module';",
      "export const engines = loader.createRequire(import.meta.url)('../package.json');",
    ].join('\n'),
    2,
  ],
  [
    'a dynamic import of the loader module',
    "export const loader = async () => import('node:module');",
    1,
  ],
  [
    'the loader module taken from the running process',
    "export const loader = process.getBuiltinModule('module');",
    1,
  ],
  [
    'the loader module taken from the process of the global object',
    "export const loader = globalThis.process.getBuiltinModule('module');",
    1,
  ],
  [
    'the loader module taken through a computed reader name',
    "export const loader = process['getBuiltinModule']('module');",
    1,
  ],
  ['a re-export of the loader module', "export { createRequire } from 'node:module';", 1],
  [
    'the resolve the daemon entry was found with',
    [
      "import { createRequire } from 'node:module';",
      "export const entry = createRequire(import.meta.url).resolve('local-runtime');",
    ].join('\n'),
    2,
  ],
  ['the directory of the module', 'export const here = import.meta.dirname;', 1],
  ['the path of the module', 'export const here = import.meta.filename;', 1],
  [
    'a module resolved against the module',
    "export const found = import.meta.resolve('./other');",
    1,
  ],
  [
    'a module location this rule cannot read',
    "export const read = (key: 'url') => import.meta[key];",
    1,
  ],
  ['import.meta kept as a value', 'export const meta = import.meta;', 1],
  ['require.resolve', "export const found = require.resolve('local-runtime');", 1],
  ['__dirname', 'export const here = __dirname;', 1],
  ['__filename', 'export const here = __filename;', 1],
] as const;

const databaseOpeners = [
  [
    'the default import the stores opened a database with',
    [
      "import Database from 'better-sqlite3-multiple-ciphers';",
      'export const open = (path: string) => new Database(path);',
    ].join('\n'),
  ],
  [
    'a dynamic import of the library',
    "export const load = async () => import('better-sqlite3-multiple-ciphers');",
  ],
  ['a re-export of the library', "export * from 'better-sqlite3-multiple-ciphers';"],
  [
    'a require of the library',
    [
      "import Database = require('better-sqlite3-multiple-ciphers');",
      'export const open = (path: string) => new Database(path);',
    ].join('\n'),
  ],
  [
    'a named re-export of the library',
    "export { default as Database } from 'better-sqlite3-multiple-ciphers';",
  ],
] as const;

describe('integration: shipped code takes its own files from the packaged-resource owner', () => {
  it.each(moduleLocations)('rejects %s and names the owner', (_name, source, causes) => {
    const result = lintSource(source);

    expect(result.status, result.output).toBe(1);
    expect(hits(result.output, locationRule), result.output).toBe(causes);
    expect(result.output).toContain('@stendar/control/resources/packaged');
  });

  it('accepts other import.meta members, a packaged read and the venue that is not shipped', () => {
    const result = lintSource(
      [
        "import { packagedAddonPath, packagedText } from '@stendar/control/resources/packaged';",
        "export const list = packagedText('registration-inventory');",
        "export const addon = packagedAddonPath('peer-uid');",
        'export const hot = import.meta.hot;',
        "export const named = (key: string) => key === 'url';",
        "export const paths = { url: 'https://example.invalid' };",
        'export const read = (meta: { url: string }) => meta.url;',
      ].join('\n'),
    );

    expect(result.status, result.output).toBe(0);
  });

  it('leaves the verification venue, which no release ships, to find its own entry', () => {
    const result = lintSource(
      [
        "import { fileURLToPath } from 'node:url';",
        'export const here = fileURLToPath(import.meta.url);',
      ].join('\n'),
      { under: 'tooling/verification-venue/src' },
    );

    expect(hits(result.output, locationRule), result.output).toBe(0);
  });
});

describe('integration: one module asks node:sea what program is running', () => {
  const seaReads = [
    [
      'the release question asked of node:sea',
      ["import { isSea } from 'node:sea';", 'export const packaged = isSea();'].join('\n'),
    ],
    [
      'a release asset read from node:sea',
      [
        "import sea from 'node:sea';",
        "export const text = sea.getAsset('inventory', 'utf8');",
      ].join('\n'),
    ],
    ['a dynamic import of node:sea', "export const load = async () => import('node:sea');"],
    [
      'node:sea taken from the running process',
      "export const sea = process.getBuiltinModule('node:sea');",
    ],
    [
      'node:sea taken from the process of the global object',
      "export const sea = globalThis.process.getBuiltinModule('node:sea');",
    ],
    [
      'node:sea taken through a computed reader name',
      "export const sea = process['getBuiltinModule']('node:sea');",
    ],
  ] as const;

  it.each(seaReads)('rejects %s and names the owner', (_name, source) => {
    const result = lintSource(source);

    expect(result.status, result.output).toBe(1);
    expect(hits(result.output, seaRule), result.output).toBe(1);
    expect(result.output).toContain('@stendar/control/resources/packaged');
  });

  it('accepts the program layout the packaged-resource module reports', () => {
    const result = lintSource(
      [
        "import { programLayout } from '@stendar/control/resources/packaged';",
        "export const packaged = programLayout.kind === 'release';",
      ].join('\n'),
    );

    expect(result.status, result.output).toBe(0);
  });

  it.each(ruleOwners('packaged-program-policy/one-sea-reader').map((owner) => [owner.path]))(
    '%s exists and still reads the packaged program with node:sea',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);

      const source = readFileSync(absolute, 'utf8');
      const result = lintAsWorkspaceFile({ path, source });

      expect(hits(result.output, seaRule), result.output).toBe(0);
      expect(
        source.includes("from 'node:sea'"),
        `${path} no longer reads node:sea; remove it from the owners`,
      ).toBe(true);
    },
  );
});

describe('integration: the no-module-location owners list', () => {
  it.each(ruleOwners('packaged-program-policy/no-module-location').map((owner) => [owner.path]))(
    '%s exists and still reads a module location',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);

      const result = lintSource(readFileSync(absolute, 'utf8').trimEnd(), {
        name: basename(path),
      });

      expect(
        hits(result.output, locationRule),
        `${path} no longer reads a module location; remove it from the owners`,
      ).toBeGreaterThan(0);
    },
  );
});

describe('integration: the no-module-location guards list', () => {
  const guards = ruleGuards('packaged-program-policy/no-module-location');

  it.each(guards.map((guard) => [guard.path]))(
    '%s exists and still compares its own module URL with the invoked path',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);

      const source = readFileSync(absolute, 'utf8');
      expect(
        source.includes('import.meta.url'),
        `${path} no longer reads its own module URL; remove it from the guards`,
      ).toBe(true);

      const result = lintAsWorkspaceFile({ path, source });
      expect(hits(result.output, locationRule), result.output).toBe(0);
    },
  );

  it.each(guards.map((guard) => [guard.path]))(
    '%s may read its module URL and still may not read any other module location',
    (path) => {
      const result = lintAsWorkspaceFile({
        path,
        source: [
          'export const guard = (invoked: string | undefined): boolean =>',
          '  invoked === import.meta.url;',
          'export const here = import.meta.dirname;',
          '',
        ].join('\n'),
      });

      expect(result.status, result.output).toBe(1);
      expect(hits(result.output, locationRule), result.output).toBe(1);
      expect(result.output).toContain('only to tell whether node ran it directly');
    },
  );
});

describe('integration: one module opens a SQLite database in shipped code', () => {
  it.each(databaseOpeners)('rejects %s and names the opener', (_name, source) => {
    const result = lintSource(source, { under: 'apps/local-runtime/src/adapters' });

    expect(result.status, result.output).toBe(1);
    expect(hits(result.output, databaseRule), result.output).toBe(1);
    expect(result.output).toContain('openSqliteConnection');
  });

  it('accepts the opener and the type it re-exports', () => {
    const result = lintSource(
      [
        "import { openSqliteConnection, type SqliteConnection } from './sqlite-connection.js';",
        'export const open = (path: string): SqliteConnection => openSqliteConnection(path);',
      ].join('\n'),
      { under: 'apps/local-runtime/src/adapters' },
    );

    expect(result.status, result.output).toBe(0);
  });

  it.each(ruleOwners('packaged-program-policy/one-database-opener').map((owner) => [owner.path]))(
    '%s exists and still imports the database library',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);

      const source = readFileSync(absolute, 'utf8');
      const result = lintAsWorkspaceFile({ path, source });

      expect(hits(result.output, databaseRule), result.output).toBe(0);
      expect(
        source.includes("from 'better-sqlite3-multiple-ciphers'"),
        `${path} no longer imports the database library; remove it from the owners`,
      ).toBe(true);
    },
  );
});
