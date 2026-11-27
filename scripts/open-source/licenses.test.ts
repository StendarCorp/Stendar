import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  assetFailures,
  compiledNoticeFailures,
  dependencyFailures,
  installedFailures,
  licenseCategory,
  licenseCheck,
  productionDependencies,
  refreshedRecord,
  workspaceFailures,
} from './check-licenses.ts';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const lockfile = {
  importers: {
    '.': { devDependencies: { vitest: { specifier: '4.1.8', version: '4.1.8' } } },
    'sdk/core': { dependencies: { zod: { specifier: '4.4.1', version: '4.4.1' } } },
    'interfaces/cli': {
      dependencies: {
        '@stendar/core': { specifier: 'workspace:*', version: 'link:../../sdk/core' },
        sqlite: {
          specifier: 'npm:better-sqlite3@13.0.3',
          version: 'better-sqlite3@13.0.3(patch_hash=abc)',
        },
      },
      optionalDependencies: { fsevents: { specifier: '2.3.3', version: '2.3.3' } },
    },
  },
  snapshots: {
    'vitest@4.1.8': { dependencies: { tinyspy: '4.0.0' } },
    'tinyspy@4.0.0': {},
    'zod@4.4.1': {},
    'better-sqlite3@13.0.3(patch_hash=abc)': {
      dependencies: { bindings: '1.5.0(@types/node@22.19.17)' },
    },
    'bindings@1.5.0(@types/node@22.19.17)': {},
    'fsevents@2.3.3': {},
  },
};

const sdkAndCli = new Map([
  ['sdk/core', 'Apache-2.0'],
  ['interfaces/cli', 'AGPL-3.0-only'],
]);

describe('production dependencies from the lockfile', () => {
  it('follow dependencies, optional dependencies, aliases, peer suffixes and workspace links, but not dev dependencies', () => {
    const { packages } = productionDependencies(lockfile);

    expect(Object.fromEntries(packages)).toEqual({
      'better-sqlite3@13.0.3': ['interfaces/cli'],
      'bindings@1.5.0': ['interfaces/cli'],
      'fsevents@2.3.3': ['interfaces/cli'],
      'zod@4.4.1': ['interfaces/cli', 'sdk/core'],
    });
  });
});

describe('production dependencies through a workspace cycle', () => {
  it('reach every external package of each package in the cycle', () => {
    const { packages } = productionDependencies({
      importers: {
        'sdk/a': {
          dependencies: {
            b: { specifier: 'workspace:*', version: 'link:../b' },
            left: { specifier: '1.0.0', version: '1.0.0' },
          },
        },
        'sdk/b': {
          dependencies: {
            a: { specifier: 'workspace:*', version: 'link:../a' },
            right: { specifier: '1.0.0', version: '1.0.0' },
          },
        },
      },
      snapshots: { 'left@1.0.0': {}, 'right@1.0.0': {} },
    });

    expect(Object.fromEntries(packages)).toEqual({
      'left@1.0.0': ['sdk/a', 'sdk/b'],
      'right@1.0.0': ['sdk/a', 'sdk/b'],
    });
  });
});

describe('dependency licence check', () => {
  const packages = new Map([
    ['zod@4.4.1', ['interfaces/cli', 'sdk/core']],
    ['copyleft@1.0.0', ['interfaces/cli']],
  ]);

  it('fails for a production dependency with no recorded licence and for a stale record', () => {
    expect(
      dependencyFailures({
        packages,
        licenseOf: sdkAndCli,
        record: { 'copyleft@1.0.0': { license: 'MIT' }, 'gone@1.0.0': { license: 'MIT' } },
      }),
    ).toEqual([
      'zod@4.4.1 has no recorded licence in scripts/open-source/dependency-licenses.json; run pnpm check:licenses --write, or record a package that is not installed on this platform by hand with a note',
      'scripts/open-source/dependency-licenses.json records gone@1.0.0, which is no longer a production dependency',
    ]);
  });

  it('accepts strong copyleft under the runtime licence and refuses it for a package an Apache-2.0 SDK package uses', () => {
    expect(
      dependencyFailures({
        packages,
        licenseOf: sdkAndCli,
        record: {
          'zod@4.4.1': { license: 'GPL-3.0-only' },
          'copyleft@1.0.0': { license: 'GPL-3.0-only' },
        },
      }),
    ).toEqual([
      'zod@4.4.1 is GPL-3.0-only, which an Apache-2.0 package cannot depend on: sdk/core',
    ]);
  });

  it('accepts an expression with one known alternative and refuses a licence it does not know', () => {
    expect(
      dependencyFailures({
        packages,
        licenseOf: sdkAndCli,
        record: {
          'zod@4.4.1': { license: '(MIT OR GPL-3.0-only)' },
          'copyleft@1.0.0': { license: 'SEE LICENSE IN LICENSE.md' },
        },
      }),
    ).toEqual([
      'copyleft@1.0.0 has licence SEE LICENSE IN LICENSE.md, which the licence check does not know; review it and record a known SPDX licence with a note',
    ]);
  });

  it('names a record entry that holds no licence', () => {
    expect(
      dependencyFailures({
        packages,
        licenseOf: sdkAndCli,
        record: { 'zod@4.4.1': { license: 'MIT' }, 'copyleft@1.0.0': { note: 'unfinished' } },
      }),
    ).toEqual([
      'scripts/open-source/dependency-licenses.json records copyleft@1.0.0 without a licence',
    ]);
  });

  it('fails when an installed package declares a licence other than the recorded one, noted or not', () => {
    expect(
      installedFailures({
        packages,
        record: {
          'zod@4.4.1': { license: 'MIT' },
          'copyleft@1.0.0': { license: 'MIT', note: 'reviewed by hand' },
        },
        installed: new Map([
          ['zod@4.4.1', 'ISC'],
          ['copyleft@1.0.0', 'GPL-3.0-only'],
        ]),
      }),
    ).toEqual([
      'zod@4.4.1 declares ISC in its installed package.json, not the recorded MIT; run pnpm check:licenses --write',
      'copyleft@1.0.0 declares GPL-3.0-only in its installed package.json, not the recorded MIT; run pnpm check:licenses --write',
    ]);
  });

  it('trusts a noted licence only for an installed package whose package.json declares none', () => {
    expect(
      installedFailures({
        packages,
        record: {
          'zod@4.4.1': { license: 'Unlicense', note: 'LICENSE.md is the Unlicense' },
          'copyleft@1.0.0': { license: 'MIT', note: 'not installed here' },
        },
        installed: new Map([['zod@4.4.1', undefined]]),
      }),
    ).toEqual([]);
  });

  it('refreshes from installed manifests and keeps noted and uninstalled entries', () => {
    expect(
      refreshedRecord({
        packages: new Map([
          ['zod@4.4.1', ['sdk/core']],
          ['noted@1.0.0', ['sdk/core']],
          ['darwin-only@1.0.0', ['sdk/core']],
          ['new@1.0.0', ['sdk/core']],
        ]),
        record: {
          'zod@4.4.1': { license: 'ISC' },
          'noted@1.0.0': { license: 'Unlicense', note: 'LICENSE.md is the Unlicense' },
          'darwin-only@1.0.0': { license: 'MIT', note: 'from the registry' },
          'gone@1.0.0': { license: 'MIT' },
        },
        installed: new Map([
          ['zod@4.4.1', 'MIT'],
          ['noted@1.0.0', undefined],
          ['new@1.0.0', 'BSD-3-Clause'],
        ]),
      }),
    ).toEqual({
      'zod@4.4.1': { license: 'MIT' },
      'noted@1.0.0': { license: 'Unlicense', note: 'LICENSE.md is the Unlicense' },
      'darwin-only@1.0.0': { license: 'MIT', note: 'from the registry' },
      'new@1.0.0': { license: 'BSD-3-Clause' },
    });
  });
});

describe('SPDX licence expressions', () => {
  it('keep their grouping, so a strong-copyleft conjunct outweighs a permissive choice inside it', () => {
    expect(licenseCategory('(MIT OR Apache-2.0) AND AGPL-3.0-only')).toBe('strong-copyleft');
  });

  it('take the least restrictive known alternative of a disjunction', () => {
    expect(licenseCategory('GPL-3.0-only OR (MIT AND LGPL-3.0-only)')).toBe('weak-copyleft');
  });

  it('are unknown when a conjunct is unknown or the expression is malformed', () => {
    expect([
      licenseCategory('MIT AND Custom'),
      licenseCategory('(MIT'),
      licenseCategory('MIT OR'),
    ]).toEqual([undefined, undefined, undefined]);
  });
});

describe('workspace licence check', () => {
  const workspace = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-licenses-'));
    scratch.push(root);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    return root;
  };
  const agplText = readFileSync(join(repositoryRoot, 'LICENSE'), 'utf8');
  const apacheText = readFileSync(join(repositoryRoot, 'sdk/core/LICENSE'), 'utf8');
  const permissionText = readFileSync(
    join(repositoryRoot, 'LICENSE-ADDITIONAL-PERMISSION'),
    'utf8',
  );

  it('names each package without the runtime or SDK licence, its unmodified text, or an SDK dependency set free of runtime code', () => {
    const root = workspace({
      LICENSE: agplText,
      'LICENSE-ADDITIONAL-PERMISSION': `${permissionText}\nExtra terms.\n`,
      'sdk/http/LICENSE': `${apacheText}\nExtra terms.\n`,
    });

    expect(
      workspaceFailures({
        repositoryRoot: root,
        packages: [
          { path: '.', manifest: { name: 'root', license: 'AGPL-3.0-only' } },
          { path: 'control', manifest: { name: '@stendar/control', license: 'AGPL-3.0-only' } },
          { path: 'sdk/core', manifest: { name: '@stendar/core', license: 'Apache-2.0' } },
          { path: 'sdk/http', manifest: { name: '@stendar/http', license: 'Apache-2.0' } },
          { path: 'docs', manifest: { name: '@stendar/docs', license: 'UNLICENSED' } },
        ],
        workspaceDependencies: new Map([['sdk/http', new Set(['control'])]]),
      }),
    ).toEqual([
      'sdk/core/LICENSE is missing; a package licensed Apache-2.0 carries the Apache-2.0 text',
      'sdk/http/LICENSE is not the unmodified Apache-2.0 text',
      '@stendar/http is Apache-2.0 but depends on control, which is AGPL-3.0-only; license it AGPL-3.0-only or remove the dependency',
      'docs/package.json declares license UNLICENSED; use AGPL-3.0-only for the runtime or Apache-2.0 for an SDK package',
      'LICENSE-ADDITIONAL-PERMISSION differs from the approved permission text; a change to it is a licence change, so update its digest in this check only with that decision',
    ]);
  });

  it('accepts a root with the runtime licence and its additional permission, and an SDK package with the Apache-2.0 text', () => {
    const root = workspace({
      LICENSE: agplText,
      'LICENSE-ADDITIONAL-PERMISSION': permissionText,
      'sdk/core/LICENSE': apacheText,
    });

    expect(
      workspaceFailures({
        repositoryRoot: root,
        packages: [
          { path: '.', manifest: { name: 'root', license: 'AGPL-3.0-only' } },
          { path: 'sdk/core', manifest: { name: '@stendar/core', license: 'Apache-2.0' } },
        ],
        workspaceDependencies: new Map(),
      }),
    ).toEqual([]);
  });
});

describe('compiled code notices', () => {
  const component = { component: 'SQLite 3.53.4', license: 'blessing', text: ['May you do good.'] };
  const entry = { binary: 'build/Release/x.node', source: 'deps/x.c', components: [component] };

  it('accept an entry for a recorded package that names its binary, source and components', () => {
    expect(
      compiledNoticeFailures({ compiled: { 'x@1.0.0': entry }, record: { 'x@1.0.0': {} } }),
    ).toEqual([]);
  });

  it('name an entry for a package the dependency record does not list, and a component without licence text', () => {
    expect(
      compiledNoticeFailures({
        compiled: {
          'x@1.0.0': entry,
          'y@1.0.0': { ...entry, components: [{ ...component, text: [' '] }] },
        },
        record: { 'y@1.0.0': {} },
      }),
    ).toEqual([
      'scripts/open-source/compiled-notices.json records compiled code for x@1.0.0, which scripts/open-source/dependency-licenses.json does not list; remove the entry or record the version that ships',
      'scripts/open-source/compiled-notices.json entry y@1.0.0 has a component without a name, a licence, and its licence text',
    ]);
  });
});

describe('asset licences', () => {
  const recorded = { source: 'Example Font 1.0', license: 'OFL-1.1', text: ['font licence'] };

  it('accept a listed asset', () => {
    expect(
      assetFailures({
        trackedFiles: ['docs/public/font.woff2', 'docs/index.md'],
        assets: { 'docs/public/font.woff2': recorded },
      }),
    ).toEqual([]);
  });

  it('name an unlisted asset, a listed file the repository does not hold, and an entry without licence text', () => {
    expect(
      assetFailures({
        trackedFiles: ['docs/public/icon.svg', 'docs/public/font.woff2'],
        assets: {
          'docs/public/font.woff2': { ...recorded, text: [] },
          'docs/public/gone.png': recorded,
        },
      }),
    ).toEqual([
      'docs/public/icon.svg is a font, icon, image or media file with no licence in scripts/open-source/asset-licenses.json; record where it comes from, its licence, and the licence text',
      'scripts/open-source/asset-licenses.json entry docs/public/font.woff2 must give its source, licence, and licence text',
      'scripts/open-source/asset-licenses.json lists docs/public/gone.png, which the repository does not hold',
    ]);
  });
});

describe('repository licences', () => {
  it('record a known licence for every production dependency and match every package licence', () => {
    expect(licenseCheck({ repositoryRoot })).toEqual([]);
  });
});
