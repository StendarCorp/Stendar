import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { traceModuleResolution } from '../../../tests/module-trace.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;

const importScript =
  "const before = new Set(process.moduleLoadList); await import('@stendar/messaging'); const added = process.moduleLoadList.filter((name) => !before.has(name)); process.stdout.write(JSON.stringify(added));";

describe('messaging contract entrypoint', () => {
  it('resolves only its own built files and zod, and no Node builtin, so it imports nothing from control', () => {
    const resolvedUrls = traceModuleResolution({
      cwd: packageRoot,
      script: importScript,
    }).resolutions.map(({ url }) => url);
    expect(resolvedUrls).toContain(`${distUrl}/index.js`);
    expect(resolvedUrls).toContain(`${distUrl}/telegram.js`);
    expect(
      resolvedUrls.filter(
        (url) => !url.startsWith(`${distUrl}/`) && !url.includes('/node_modules/zod/'),
      ),
    ).toEqual([]);
  }, 90_000);

  it('loads no network, DNS, or process module of Node when imported', () => {
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', importScript], {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(child.status, child.stderr).toBe(0);
    const modulesLoadedByImport = z.array(z.string()).parse(JSON.parse(child.stdout));
    const ioModules = [
      'http',
      'https',
      'http2',
      'net',
      'tls',
      'dgram',
      'dns',
      'child_process',
      'worker_threads',
    ];
    expect(
      modulesLoadedByImport.filter((name) =>
        ioModules.some(
          (builtin) =>
            name === `NativeModule ${builtin}` || name.startsWith(`NativeModule ${builtin}/`),
        ),
      ),
    ).toEqual([]);
  }, 90_000);
});
