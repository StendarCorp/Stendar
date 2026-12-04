import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const traceDirectory = mkdtempSync(resolve(tmpdir(), 'stendar-exchange-entrypoints-'));
const loaderPath = resolve(traceDirectory, 'trace-loader.mjs');
writeFileSync(
  loaderPath,
  "export async function resolve(specifier, context, nextResolve) { const result = await nextResolve(specifier, context); process.stderr.write(`STENDAR_RESOLVE ${specifier} ${result.url} ${context.parentURL ?? '-'}\\n`); return result; }\n",
);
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

interface TracedResolution {
  readonly specifier: string;
  readonly url: string;
  readonly parentUrl: string;
}

const runTraced = (
  script: string,
): { readonly stdout: string; readonly resolutionLines: readonly string[] } => {
  const child = spawnSync(
    process.execPath,
    ['--experimental-loader', loaderPath, '--input-type=module', '--eval', script],
    { cwd: packageRoot, encoding: 'utf8', timeout: 15_000 },
  );
  expect(child.status, child.stderr).toBe(0);
  return {
    stdout: child.stdout,
    resolutionLines: child.stderr.split('\n').filter((line) => line.startsWith('STENDAR_RESOLVE ')),
  };
};

const traceResolutions = (entrypoints: readonly string[]): readonly TracedResolution[] =>
  runTraced(
    entrypoints.map((entrypoint) => `await import(${JSON.stringify(entrypoint)});`).join(' '),
  ).resolutionLines.map((line) => {
    const [, specifier = '', url = '', parentUrl = ''] = line.split(' ');
    return { specifier, url, parentUrl };
  });
const contractEntrypoints = ['@stendar/feature-exchange'];
const assemblyEntrypoints = ['@stendar/feature-exchange/assembly'];

describe('exchange contract entrypoint', () => {
  afterAll(() => {
    rmSync(traceDirectory, { recursive: true, force: true });
  });

  it('loads no assembly, operation, filesystem, process, other feature, tooling, or application code', () => {
    const { stdout, resolutionLines } = runTraced(
      "await import('@stendar/feature-exchange'); process.stdout.write(JSON.stringify(process.moduleLoadList));",
    );
    const loadedModules = JSON.parse(stdout) as string[];
    const evidence = [...loadedModules, ...resolutionLines];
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
