import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;
const traceDirectory = mkdtempSync(resolve(tmpdir(), 'stendar-relay-protocol-entrypoints-'));
const loaderPath = resolve(traceDirectory, 'trace-loader.mjs');
writeFileSync(
  loaderPath,
  'export async function resolve(specifier, context, nextResolve) { const result = await nextResolve(specifier, context); process.stderr.write(`STENDAR_RESOLVE ${result.url}\\n`); return result; }\n',
);

describe('relay protocol contract entrypoint', () => {
  afterAll(() => {
    rmSync(traceDirectory, { recursive: true, force: true });
  });

  it('resolves only its own built files and zod, and no Node builtin, so a browser page can import it', () => {
    const child = spawnSync(
      process.execPath,
      [
        '--experimental-loader',
        loaderPath,
        '--input-type=module',
        '--eval',
        "const protocol = await import('@stendar/relay-protocol'); await protocol.hashRelayToken(protocol.createRelayToken());",
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 15_000 },
    );
    expect(child.status, child.stderr).toBe(0);
    const resolvedUrls = child.stderr
      .split('\n')
      .filter((line) => line.startsWith('STENDAR_RESOLVE '))
      .map((line) => line.slice('STENDAR_RESOLVE '.length));
    expect(resolvedUrls).toContain(`${distUrl}/index.js`);
    expect(
      resolvedUrls.filter(
        (url) => !url.startsWith(`${distUrl}/`) && !url.includes('/node_modules/zod/'),
      ),
    ).toEqual([]);
  }, 90_000);
});
