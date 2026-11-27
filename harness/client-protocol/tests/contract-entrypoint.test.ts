import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const traceDirectory = mkdtempSync(resolve(tmpdir(), 'stendar-client-protocol-entrypoint-'));
const loaderPath = resolve(traceDirectory, 'trace-loader.mjs');
writeFileSync(
  loaderPath,
  'export async function resolve(specifier, context, nextResolve) { const result = await nextResolve(specifier, context); process.stderr.write(`STENDAR_RESOLVE ${specifier} ${result.url}\\n`); return result; }\n',
);

describe('client protocol package entrypoint', () => {
  afterAll(() => {
    rmSync(traceDirectory, { recursive: true, force: true });
  });

  it('imports control through the domain-envelope contract entrypoint and loads no legacy package', () => {
    const child = spawnSync(
      process.execPath,
      [
        '--experimental-loader',
        loaderPath,
        '--input-type=module',
        '--eval',
        'await import("@stendar/client-protocol");',
      ],
      {
        cwd: packageRoot,
        encoding: 'utf8',
        timeout: 15_000,
      },
    );

    expect(child.status, child.stderr).toBe(0);
    const resolvedModules = child.stderr
      .split('\n')
      .filter((line) => line.startsWith('STENDAR_RESOLVE '));
    expect(
      resolvedModules.some((line) => line.includes('@stendar/control/contracts/domain-envelopes')),
    ).toBe(true);
    expect(resolvedModules.some((line) => line.includes('/harness/control-plane/'))).toBe(false);
    expect(resolvedModules.some((line) => line.includes('/apps/local-runtime/'))).toBe(false);
  }, 90_000);
});
