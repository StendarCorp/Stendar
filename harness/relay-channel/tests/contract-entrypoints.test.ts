import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;
const traceDirectory = mkdtempSync(resolve(tmpdir(), 'stendar-relay-channel-entrypoints-'));
const loaderPath = resolve(traceDirectory, 'trace-loader.mjs');
writeFileSync(
  loaderPath,
  'export async function resolve(specifier, context, nextResolve) { const result = await nextResolve(specifier, context); process.stderr.write(`STENDAR_RESOLVE ${result.url}\\n`); return result; }\n',
);

const importInFreshProcess = (options: {
  readonly specifier: string;
  readonly traceResolution: boolean;
}): { readonly status: number | null; readonly stdout: string; readonly stderr: string } => {
  const child = spawnSync(
    process.execPath,
    [
      ...(options.traceResolution ? ['--experimental-loader', loaderPath] : []),
      '--input-type=module',
      '--eval',
      `await import(${JSON.stringify(options.specifier)}).then(() => process.stdout.write('imported'), (error) => process.stdout.write(error.code));`,
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
};

describe('relay-channel contract entrypoint', () => {
  afterAll(() => {
    rmSync(traceDirectory, { recursive: true, force: true });
  });

  it('resolves only its own built files, with no dependency and no Node builtin, so a browser page can load it as it is', () => {
    const child = importInFreshProcess({
      specifier: '@stendar/relay-channel',
      traceResolution: true,
    });
    const resolvedUrls = child.stderr
      .split('\n')
      .filter((line) => line.startsWith('STENDAR_RESOLVE '))
      .map((line) => line.slice('STENDAR_RESOLVE '.length));

    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe('imported');
    expect(resolvedUrls).toContain(`${distUrl}/index.js`);
    expect(resolvedUrls.filter((url) => !url.startsWith(`${distUrl}/`))).toEqual([]);
  }, 90_000);

  it('refuses a deep import of the internal Noise module, whose handshake accepts a fixed ephemeral key', () => {
    const child = importInFreshProcess({
      specifier: '@stendar/relay-channel/dist/noise.js',
      traceResolution: false,
    });

    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
  }, 90_000);
});
