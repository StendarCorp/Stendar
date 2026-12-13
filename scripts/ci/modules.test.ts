import { globSync } from 'node:fs';
import { sep } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  ModulesError,
  contains,
  custodySourceRoots,
  moneyPathSourceRoots,
  ownershipFailures,
  parseModules,
  readModules,
} from './modules.ts';
import { isImportScanned, repositoryImports } from './money-path.ts';
import { registrationInventory } from './registration-inventory.ts';
import { matching } from '../../tests/matchers.js';

const registration = {
  namespace: 'books.read',
  sourcePath: 'control/src/books/operations.ts',
  targetInterface: 'control/src/books/index.ts',
  registeredByModuleId: 'control-books',
};

function failuresOf(modules: unknown): string[] {
  try {
    parseModules(JSON.stringify({ modules }));
  } catch (error) {
    if (error instanceof ModulesError) return error.failures;
    throw error;
  }
  return [];
}

describe('module data', () => {
  it('accepts the repository module data', () => {
    expect(readModules(process.cwd()).length).toBeGreaterThan(0);
  });

  it(
    'keeps control independent of features and each feature independent of its peers',
    { timeout: 30_000 },
    () => {
      const imports = repositoryImports(process.cwd());
      const sources = globSync(['control/src/**/*', 'features/*/src/**/*'])
        .map((file) => file.split(sep).join('/'))
        .filter(isImportScanned);
      expect(sources.length).toBeGreaterThan(0);
      const failures: string[] = [];
      for (const file of sources) {
        const { files, uncertain } = imports(file);
        if (uncertain) failures.push('Unresolved import in ' + file);
        for (const dependency of files) {
          if (!contains('features', dependency)) continue;
          const feature = dependency.split('/').slice(0, 2).join('/');
          if (!contains(feature, file)) failures.push(file + ' imports ' + dependency);
        }
      }
      expect(failures).toEqual([]);
    },
  );

  it('rejects a flag that is not true', () => {
    expect(
      failuresOf([{ id: 'control-books', roots: ['control/src/books'], moneyPath: 'yes' }]),
    ).toEqual(['modules[0].moneyPath: set it to true or remove it']);
  });

  it('rejects a field the checks do not read', () => {
    expect(
      failuresOf([
        { id: 'control-books', roots: ['control/src/books'], migrationState: 'cutover' },
      ]),
    ).toEqual([matching.stringContaining('modules[0].migrationState: remove this field')]);
  });

  it('rejects a module without roots and a root with a trailing slash', () => {
    expect(
      failuresOf([
        { id: 'empty', roots: [] },
        { id: 'slash', roots: ['control/'] },
      ]),
    ).toEqual([
      'modules[0].roots: list at least one repository path',
      'modules[1].roots[0]: use a repository path without a trailing slash',
    ]);
  });

  it('rejects two modules whose roots overlap', () => {
    expect(
      failuresOf([
        { id: 'control', roots: ['control'] },
        { id: 'control-books', roots: ['control/src/books'] },
      ]),
    ).toEqual([
      'control control and control-books control/src/books: overlapping roots; give each path one owner',
    ]);
  });

  it('rejects a registration whose source sits outside its module or names no registering module', () => {
    expect(
      failuresOf([
        {
          id: 'control-books',
          roots: ['control/src/books'],
          registrations: [
            { ...registration, sourcePath: 'control/src/audit/operations.ts' },
            { ...registration, namespace: 'books.write', registeredByModuleId: 'gone' },
          ],
        },
      ]),
    ).toEqual([
      "control-books books.read: move sourcePath control/src/audit/operations.ts under one of this module's roots",
      'control-books books.write: registeredByModuleId gone names no module',
    ]);
  });

  it('rejects a registration namespace declared twice', () => {
    expect(
      failuresOf([
        {
          id: 'control-books',
          roots: ['control/src/books'],
          registrations: [registration, registration],
        },
      ]),
    ).toEqual(['books.read: declare each registration namespace once']);
  });
});

describe('module ownership', () => {
  const modules = [
    { id: 'control-books', roots: ['control/src/books'], registrations: [registration] },
    { id: 'repository-root-tooling', roots: ['package.json', 'docs'] },
  ];

  it('passes when every tracked file has one owner and every path the data names exists', () => {
    expect(
      ownershipFailures({
        modules,
        files: [
          'control/src/books/index.ts',
          'control/src/books/operations.ts',
          'package.json',
          'docs/index.md',
        ],
      }),
    ).toEqual([]);
  });

  it('names a tracked file that no module owns', () => {
    expect(
      ownershipFailures({
        modules,
        files: [
          'control/src/books/index.ts',
          'control/src/books/operations.ts',
          'package.json',
          'docs/index.md',
          'control/src/audit/index.ts',
        ],
      }),
    ).toEqual([
      'control/src/audit/index.ts: assign this file to one module root in scripts/ci/modules.json',
    ]);
  });

  it('names a root and a registration path that point at no tracked file', () => {
    expect(
      ownershipFailures({
        modules,
        files: ['control/src/books/index.ts', 'package.json'],
      }),
    ).toEqual([
      'scripts/ci/modules.json: repository-root-tooling root docs names no tracked file; remove it',
      'scripts/ci/modules.json: control-books books.read sourcePath control/src/books/operations.ts is not a tracked file',
    ]);
  });
});

describe('money-path source roots', () => {
  it('lists the source roots of money-path modules and leaves out their tests', () => {
    expect(
      moneyPathSourceRoots([
        {
          id: 'control-identity',
          roots: ['control/src/identity', 'control/tests/identity-operations.test.ts'],
          moneyPath: true,
        },
        {
          id: 'exchange',
          roots: ['features/exchange/src', 'features/exchange/tests/fixtures'],
          moneyPath: true,
        },
        { id: 'control-resources', roots: ['control/src/resources'], custody: true },
      ]),
    ).toEqual(['control/src/identity', 'features/exchange/src']);
  });
});

describe('custody source roots', () => {
  it('lists the source roots of custody modules and leaves out their tests and other modules', () => {
    expect(
      custodySourceRoots([
        {
          id: 'control-resources',
          roots: ['control/src/resources', 'control/tests/secret-holder.test.ts'],
          custody: true,
        },
        { id: 'cli-integration', roots: ['interfaces/cli/src/integration'], custody: true },
        { id: 'exchange', roots: ['features/exchange/src'], moneyPath: true },
      ]),
    ).toEqual(['control/src/resources', 'interfaces/cli/src/integration']);
  });
});

describe('registration inventory', () => {
  it('derives each module role from its roots and gives every registration its owner', () => {
    expect(
      registrationInventory({
        modules: [
          { id: 'control-books', roots: ['control/src/books'], registrations: [registration] },
          { id: 'feature-exchange', roots: ['features/exchange/src'] },
          { id: 'fixtures', roots: ['apps/local-runtime/tests/fixtures'], testOnly: true },
          { id: 'venue', roots: ['tooling/verification-venue'], tooling: true },
        ],
        packages: [{ name: '@stendar/control', directory: 'control' }],
      }),
    ).toEqual({
      modules: [
        {
          id: 'control-books',
          role: 'control',
          testOnly: false,
          tooling: false,
          roots: ['control/src/books'],
        },
        {
          id: 'feature-exchange',
          role: 'feature',
          testOnly: false,
          tooling: false,
          roots: ['features/exchange/src'],
        },
        {
          id: 'fixtures',
          role: 'other',
          testOnly: true,
          tooling: false,
          roots: ['apps/local-runtime/tests/fixtures'],
        },
        {
          id: 'venue',
          role: 'other',
          testOnly: false,
          tooling: true,
          roots: ['tooling/verification-venue'],
        },
      ],
      registrations: [{ ...registration, ownerModuleId: 'control-books' }],
      packages: [{ name: '@stendar/control', directory: 'control' }],
    });
  });
});
