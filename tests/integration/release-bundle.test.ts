import type { Metafile } from 'esbuild';
import { describe, expect, it } from 'vitest';

import {
  bundledModuleFailures,
  bundledPackages,
  bundledSourceFiles,
  bundledStorePackage,
  bundledWorkspaceDirectories,
  esbuildNodeTarget,
} from '../../scripts/ci/release-bundle.ts';
import type { Module } from '../../scripts/ci/modules.ts';

const metafileOf = (inputs: readonly string[]): Metafile => ({
  inputs: Object.fromEntries(inputs.map((input) => [input, { bytes: 1, imports: [] }])),
  outputs: {},
});

const modules: readonly Module[] = [
  { id: 'package-control', roots: ['control/src'] },
  { id: 'package-cli', roots: ['interfaces/cli/src'] },
  { id: 'tooling-verifier', roots: ['tooling/verify-stendar/src'], tooling: true },
  { id: 'test-support', roots: ['tests'], testOnly: true },
];

describe('the dependencies the release bundle holds', () => {
  it('names each store package and the version its store directory records, once per package', () => {
    const metafile = metafileOf([
      'node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js',
      'node_modules/.pnpm/zod@4.6.7/node_modules/zod/v4/parse.js',
      'node_modules/.pnpm/@modelcontextprotocol+server@2.3.0/node_modules/@modelcontextprotocol/server/dist/index.js',
      'node_modules/.pnpm/ws@8.23.1_bufferutil@4.1.0_utf-8-validate@6.0.6/node_modules/ws/index.js',
      'node_modules/.pnpm/better-sqlite3-multiple-ciphers@13.0.3_patch_hash=0b54ee/node_modules/better-sqlite3-multiple-ciphers/lib/index.js',
      'control/dist/index.js',
    ]);

    expect(
      bundledPackages(metafile).map(({ name, version, directory }) => ({
        name,
        version,
        directory,
      })),
    ).toEqual([
      {
        name: '@modelcontextprotocol/server',
        version: '2.3.0',
        directory:
          'node_modules/.pnpm/@modelcontextprotocol+server@2.3.0/node_modules/@modelcontextprotocol/server',
      },
      {
        name: 'better-sqlite3-multiple-ciphers',
        version: '13.0.3',
        directory:
          'node_modules/.pnpm/better-sqlite3-multiple-ciphers@13.0.3_patch_hash=0b54ee/node_modules/better-sqlite3-multiple-ciphers',
      },
      {
        name: 'ws',
        version: '8.23.1',
        directory:
          'node_modules/.pnpm/ws@8.23.1_bufferutil@4.1.0_utf-8-validate@6.0.6/node_modules/ws',
      },
      { name: 'zod', version: '4.6.7', directory: 'node_modules/.pnpm/zod@4.6.7/node_modules/zod' },
    ]);
  });

  it('refuses a store directory that does not name the package and its version, which would ship an unrecorded version', () => {
    const metafile = metafileOf([
      'node_modules/.pnpm/node_modules/zod/index.js',
      'node_modules/.pnpm/leftpad@1.3.0/node_modules/zod/index.js',
    ]);

    expect(() => bundledPackages(metafile)).toThrow(
      'whose store directory leftpad@1.3.0 does not name zod and its version',
    );
  });
});

describe('the store package one bundled input belongs to', () => {
  it('is the package and the version its store directory records', () => {
    expect(
      bundledStorePackage('node_modules/.pnpm/zod@4.6.7/node_modules/zod/v4/parse.js'),
    ).toEqual({
      name: 'zod',
      version: '4.6.7',
      directory: 'node_modules/.pnpm/zod@4.6.7/node_modules/zod',
    });
  });

  it('is nothing for a built file of this repository, which belongs to no package of the install', () => {
    expect(bundledStorePackage('control/dist/index.js')).toBeUndefined();
  });

  it('refuses a store directory that does not name the package, so no reader of a bundled input may pass over it', () => {
    expect(() =>
      bundledStorePackage('node_modules/.pnpm/leftpad@1.3.0/node_modules/zod/index.js'),
    ).toThrow('whose store directory leftpad@1.3.0 does not name zod and its version');
  });
});

describe('the esbuild target of the release bundle', () => {
  it('is the Node major version of the artifact the release carries', () => {
    expect(esbuildNodeTarget('26.14.0')).toBe('node26');
  });

  it('refuses a pinned version that names no major version, rather than bundling for another runtime', () => {
    expect(() => esbuildNodeTarget('latest')).toThrow('which has no major version');
  });
});

describe('the repository sources the release bundle holds', () => {
  it('names the TypeScript source that each built file in the bundle came from, once each', () => {
    const metafile = metafileOf([
      'control/dist/index.js',
      'interfaces/cli/dist/release/release-launcher.js',
      'node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js',
    ]);

    expect(bundledSourceFiles(metafile)).toEqual([
      'control/src/index.ts',
      'interfaces/cli/src/release/release-launcher.ts',
    ]);
  });

  it('names a JSON file the bundle holds at its own path, which no build step rewrote', () => {
    const metafile = metafileOf([
      'interfaces/cli/package.json',
      'apps/local-runtime/.generated/registration-inventory.json',
      'control/dist/index.js',
    ]);

    expect(bundledSourceFiles(metafile)).toEqual([
      'apps/local-runtime/.generated/registration-inventory.json',
      'control/src/index.ts',
      'interfaces/cli/package.json',
    ]);
  });

  it('refuses a file that is neither a package of the install nor a built file of this repository', () => {
    expect(() => bundledSourceFiles(metafileOf(['/usr/lib/node/x.js']))).toThrow(
      'which is neither a file of this repository nor a package of its install',
    );
    expect(() => bundledSourceFiles(metafileOf(['control/src/index.ts']))).toThrow(
      "which is not a built JavaScript file under a package's dist directory",
    );
  });

  it('names each workspace directory that owns a source in the bundle', () => {
    const metafile = metafileOf([
      'control/dist/index.js',
      'node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js',
    ]);

    expect(
      bundledWorkspaceDirectories({
        metafile,
        directories: ['.', 'control', 'interfaces/cli', 'sdk/core'],
      }),
    ).toEqual(['control']);
  });
});

describe('the modules the release bundle may hold', () => {
  it('accepts a bundle whose every source belongs to one shipped module', () => {
    const metafile = metafileOf([
      'control/dist/index.js',
      'interfaces/cli/dist/release/release-launcher.js',
    ]);

    expect(bundledModuleFailures({ metafile, modules })).toEqual([]);
  });

  it('refuses a source that no declared module root owns', () => {
    const metafile = metafileOf(['apps/local-runtime/dist/composition/daemon.js']);

    expect(bundledModuleFailures({ metafile, modules })).toEqual([
      'apps/local-runtime/src/composition/daemon.ts is in the release bundle and no module roots own it; give it exactly one root in scripts/ci/modules.json',
    ]);
  });

  it('refuses a source that two declared module roots own', () => {
    const metafile = metafileOf(['control/dist/index.js']);

    expect(
      bundledModuleFailures({
        metafile,
        modules: [...modules, { id: 'package-control-again', roots: ['control/src/index.ts'] }],
      }),
    ).toEqual([
      'control/src/index.ts is in the release bundle and 2 declared module roots own it; give it exactly one root in scripts/ci/modules.json',
    ]);
  });

  it('refuses a source of a tooling module, which no release ships', () => {
    const metafile = metafileOf(['tooling/verify-stendar/dist/runner.js']);

    expect(bundledModuleFailures({ metafile, modules })).toEqual([
      'tooling/verify-stendar/src/runner.ts is in the release bundle and belongs to tooling-verifier, which scripts/ci/modules.json marks as tooling; the release ships neither',
    ]);
  });

  it('refuses a source of a test-only module, which no release ships', () => {
    const metafile = metafileOf(['tests/dist/helper.js']);

    expect(bundledModuleFailures({ metafile, modules })).toEqual([
      'tests/src/helper.ts is in the release bundle and belongs to test-support, which scripts/ci/modules.json marks as test-only; the release ships neither',
    ]);
  });
});
