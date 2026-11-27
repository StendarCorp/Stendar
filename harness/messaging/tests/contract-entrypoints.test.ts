import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;
const traceDirectory = mkdtempSync(resolve(tmpdir(), 'stendar-messaging-entrypoints-'));
const loaderPath = resolve(traceDirectory, 'trace-loader.mjs');
writeFileSync(
  loaderPath,
  'export async function resolve(specifier, context, nextResolve) { const result = await nextResolve(specifier, context); process.stderr.write(`STENDAR_RESOLVE ${result.url}\\n`); return result; }\n',
);

const runInFreshProcess = (options: {
  readonly traceResolution: boolean;
}): { readonly stdout: string; readonly stderr: string } => {
  const child = spawnSync(
    process.execPath,
    [
      ...(options.traceResolution ? ['--experimental-loader', loaderPath] : []),
      '--input-type=module',
      '--eval',
      "const before = new Set(process.moduleLoadList); await import('@stendar/messaging'); const added = process.moduleLoadList.filter((name) => !before.has(name)); process.stdout.write(JSON.stringify(added));",
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  expect(child.status, child.stderr).toBe(0);
  return { stdout: child.stdout, stderr: child.stderr };
};

describe('messaging contract entrypoint', () => {
  afterAll(() => {
    rmSync(traceDirectory, { recursive: true, force: true });
  });

  it('resolves only its own built files and zod, and no Node builtin, so it imports nothing from control', () => {
    const resolvedUrls = runInFreshProcess({ traceResolution: true })
      .stderr.split('\n')
      .filter((line) => line.startsWith('STENDAR_RESOLVE '))
      .map((line) => line.slice('STENDAR_RESOLVE '.length));
    expect(resolvedUrls).toContain(`${distUrl}/index.js`);
    expect(
      resolvedUrls.filter(
        (url) => !url.startsWith(`${distUrl}/`) && !url.includes('/node_modules/zod/'),
      ),
    ).toEqual([]);
  }, 90_000);

  it('loads no network, DNS, or process module of Node when imported', () => {
    const modulesLoadedByImport = z
      .array(z.string())
      .parse(JSON.parse(runInFreshProcess({ traceResolution: false }).stdout));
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
