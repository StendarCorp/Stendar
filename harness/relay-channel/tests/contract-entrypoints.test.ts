import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { traceModuleResolution } from '../../../tests/module-trace.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;

const importScript = (specifier: string): string =>
  `await import(${JSON.stringify(specifier)}).then(() => process.stdout.write('imported'), (error) => process.stdout.write(error.code));`;

describe('relay-channel contract entrypoint', () => {
  it('resolves only its own built files, with no dependency and no Node builtin, so a browser page can load it as it is', () => {
    const { stdout, resolutions } = traceModuleResolution({
      cwd: packageRoot,
      script: importScript('@stendar/relay-channel'),
    });
    const resolvedUrls = resolutions.map(({ url }) => url);

    expect(stdout).toBe('imported');
    expect(resolvedUrls).toContain(`${distUrl}/index.js`);
    expect(resolvedUrls).toContain(`${distUrl}/channel.js`);
    expect(resolvedUrls.filter((url) => !url.startsWith(`${distUrl}/`))).toEqual([]);
  }, 90_000);

  it('refuses a deep import of the internal Noise module, whose handshake accepts a fixed ephemeral key', () => {
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', importScript('@stendar/relay-channel/dist/noise.js')],
      {
        cwd: packageRoot,
        encoding: 'utf8',
        timeout: 15_000,
      },
    );

    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
  }, 90_000);
});
