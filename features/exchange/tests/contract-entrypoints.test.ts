import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { traceModuleResolution, type ModuleResolution } from '../../../tests/module-trace.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;
const repositoryRoot = resolve(packageRoot, '../..');
const providerRoot = pathToFileURL(resolve(repositoryRoot, 'sdk/provider-coinbase')).href;
const permittedRepositoryRoots = [
  'features/exchange/',
  'control/',
  'sdk/provider-coinbase/',
  'node_modules/',
].map((root) => pathToFileURL(resolve(repositoryRoot, root)).href + '/');
const permittedSharedTables = ['sdk/core/dist/secret-forms.js'].map(
  (file) => pathToFileURL(resolve(repositoryRoot, file)).href,
);

const traceResolutions = (entrypoints: readonly string[]): readonly ModuleResolution[] =>
  traceModuleResolution({
    cwd: packageRoot,
    script: entrypoints
      .map((entrypoint) => `await import(${JSON.stringify(entrypoint)});`)
      .join(' '),
  }).resolutions;

const contractEntrypoints = ['@stendar/feature-exchange'];
const assemblyEntrypoints = ['@stendar/feature-exchange/assembly'];

describe('exchange contract entrypoint', () => {
  it('loads no assembly, operation, filesystem, process, other feature, tooling, or application code', () => {
    const { stdout, resolutions } = traceModuleResolution({
      cwd: packageRoot,
      script:
        "await import('@stendar/feature-exchange'); process.stdout.write(JSON.stringify(process.moduleLoadList));",
    });
    const loadedModules = JSON.parse(stdout) as string[];
    const evidence = [
      ...loadedModules,
      ...resolutions.flatMap(({ specifier, url }) => [specifier, url]),
    ];
    expect(resolutions.map(({ url }) => url)).toContain(`${distUrl}/envelope.js`);
    for (const fragment of ['/assembly.js', '/operations.js', 'node:fs', 'node:child_process']) {
      expect(
        evidence.some((moduleName) => moduleName.includes(fragment)),
        fragment,
      ).toBe(false);
    }
    expect(evidence.some((moduleName) => /\/features\/(?!exchange\/)/u.test(moduleName))).toBe(
      false,
    );
    expect(evidence.some((moduleName) => moduleName.includes('/tooling/'))).toBe(false);
    expect(evidence.some((moduleName) => moduleName.includes('/apps/local-runtime/'))).toBe(false);
  }, 90_000);

  it('reaches the Coinbase provider only through its contract entrypoint, and no other supporting, feature, tooling, or legacy module, from either built entrypoint', () => {
    const resolutions = traceResolutions([...contractEntrypoints, ...assemblyEntrypoints]);
    const providerSpecifiers = resolutions
      .map((resolution) => resolution.specifier)
      .filter((specifier) => specifier.startsWith('@stendar/provider-coinbase'));
    expect(new Set(providerSpecifiers)).toStrictEqual(new Set(['@stendar/provider-coinbase']));
    const providerResolutions = resolutions.filter((resolution) =>
      resolution.url.startsWith(`${providerRoot}/`),
    );
    expect(
      providerResolutions.filter(
        (resolution) =>
          resolution.url.endsWith('/assembly.js') ||
          !(
            resolution.specifier === '@stendar/provider-coinbase' ||
            resolution.parentUrl.startsWith(`${providerRoot}/`)
          ),
      ),
    ).toStrictEqual([]);
    expect(
      resolutions.filter(
        (resolution) =>
          resolution.url.startsWith('file:') &&
          !permittedRepositoryRoots.some((root) => resolution.url.startsWith(root)) &&
          !permittedSharedTables.includes(resolution.url),
      ),
    ).toStrictEqual([]);
  }, 90_000);

  it('has a distinct assembly entrypoint in the package export map', () => {
    const packageJson = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
      readonly exports: Readonly<Record<string, unknown>>;
    };
    expect(Object.keys(packageJson.exports).sort()).toEqual(
      [...contractEntrypoints, ...assemblyEntrypoints]
        .map((entrypoint) => entrypoint.replace('@stendar/feature-exchange', '.'))
        .sort(),
    );
  });
});
