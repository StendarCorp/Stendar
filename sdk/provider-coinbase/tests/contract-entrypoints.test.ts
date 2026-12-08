import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { traceModuleResolution, type ModuleResolution } from '../../../tests/module-trace.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const controlContractsUrl = pathToFileURL(
  resolve(packageRoot, '../../control/dist/contracts'),
).href;
const canonicalJsonUrl = `${controlContractsUrl}/canonical-json.js`;

const traceContractEntrypoint = (): {
  readonly resolutions: readonly ModuleResolution[];
  readonly loadedModules: readonly string[];
} => {
  const { stdout, resolutions } = traceModuleResolution({
    cwd: packageRoot,
    script:
      "await import('@stendar/provider-coinbase'); process.stdout.write(JSON.stringify(process.moduleLoadList));",
  });
  return { resolutions, loadedModules: JSON.parse(stdout) as string[] };
};

describe('Coinbase provider contract entrypoint', () => {
  it('loads no assembly module and none of node:https, node:http, node:fs, or node:child_process in a fresh process', () => {
    const { resolutions, loadedModules } = traceContractEntrypoint();
    const resolvedUrls = resolutions.map(({ url }) => url);
    expect(resolvedUrls).toContain(pathToFileURL(resolve(packageRoot, 'dist/index.js')).href);
    expect(resolvedUrls).toContain(`${controlContractsUrl}/index.js`);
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
