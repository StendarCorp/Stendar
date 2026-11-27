import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const traceDirectory = mkdtempSync(resolve(tmpdir(), 'stendar-provider-coinbase-entrypoints-'));
const loaderPath = resolve(traceDirectory, 'trace-loader.mjs');
writeFileSync(
  loaderPath,
  'export async function resolve(specifier, context, nextResolve) { const result = await nextResolve(specifier, context); process.stderr.write(`STENDAR_RESOLVE ${result.url} FROM ${context.parentURL}\\n`); return result; }\n',
);
const canonicalJsonUrl = pathToFileURL(
  resolve(packageRoot, '../../control/dist/contracts/canonical-json.js'),
).href;

const traceContractEntrypoint = (): {
  readonly resolutions: ReadonlyArray<{ readonly url: string; readonly parentUrl: string }>;
  readonly loadedModules: readonly string[];
} => {
  const child = spawnSync(
    process.execPath,
    [
      '--experimental-loader',
      loaderPath,
      '--input-type=module',
      '--eval',
      "await import('@stendar/provider-coinbase'); process.stdout.write(JSON.stringify(process.moduleLoadList));",
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  expect(child.status, child.stderr).toBe(0);
  return {
    resolutions: child.stderr
      .split('\n')
      .filter((line) => line.startsWith('STENDAR_RESOLVE '))
      .map((line) => {
        const [url = '', parentUrl = ''] = line.slice('STENDAR_RESOLVE '.length).split(' FROM ');
        return { url, parentUrl };
      }),
    loadedModules: JSON.parse(child.stdout) as string[],
  };
};

describe('Coinbase provider contract entrypoint', () => {
  afterAll(() => {
    rmSync(traceDirectory, { recursive: true, force: true });
  });

  it('loads no assembly module and none of node:https, node:http, node:fs, or node:child_process in a fresh process', () => {
    const { resolutions, loadedModules } = traceContractEntrypoint();
    const resolvedUrls = resolutions.map(({ url }) => url);
    expect(resolvedUrls).toContain(pathToFileURL(resolve(packageRoot, 'dist/index.js')).href);
    expect(resolvedUrls.filter((url) => url.endsWith('/assembly.js'))).toEqual([]);
    for (const builtin of ['https', 'http', 'fs', 'child_process']) {
      expect(
        resolvedUrls.filter(
          (url) => url === `node:${builtin}` || url.startsWith(`node:${builtin}/`),
        ),
        builtin,
      ).toEqual([]);
    }
    for (const builtin of ['https', 'http', 'child_process']) {
      expect(
        loadedModules.filter(
          (name) =>
            name === `NativeModule ${builtin}` || name.startsWith(`NativeModule ${builtin}/`),
        ),
        builtin,
      ).toEqual([]);
    }
  }, 90_000);

  it("imports node:crypto only from control's canonical JSON hashing module, so no provider-coinbase contract module imports it", () => {
    const { resolutions } = traceContractEntrypoint();
    expect(
      resolutions
        .filter(({ url }) => url === 'node:crypto' || url.startsWith('node:crypto/'))
        .map(({ parentUrl }) => parentUrl),
    ).toEqual([canonicalJsonUrl]);
  }, 90_000);

  it('has a distinct assembly entrypoint in the package export map', () => {
    const packageJson = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
      readonly exports: Readonly<Record<string, unknown>>;
    };
    expect(Object.keys(packageJson.exports).sort()).toEqual(['.', './assembly']);
  });
});
