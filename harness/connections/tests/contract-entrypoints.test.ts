import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const traceDirectory = mkdtempSync(resolve(tmpdir(), 'stendar-connections-entrypoints-'));
const loaderPath = resolve(traceDirectory, 'trace-loader.mjs');
writeFileSync(
  loaderPath,
  'export async function resolve(specifier, context, nextResolve) { const result = await nextResolve(specifier, context); process.stderr.write(`STENDAR_RESOLVE ${result.url}\\n`); return result; }\n',
);

describe('connections contract entrypoint', () => {
  afterAll(() => {
    rmSync(traceDirectory, { recursive: true, force: true });
  });

  it('loads no assembly module and none of node:fs, node:https, node:child_process, better-sqlite3, better-sqlite3-multiple-ciphers, or keytar in a fresh process', () => {
    const child = spawnSync(
      process.execPath,
      [
        '--experimental-loader',
        loaderPath,
        '--input-type=module',
        '--eval',
        "await import('@stendar/connections'); process.stdout.write(JSON.stringify(process.moduleLoadList));",
      ],
      {
        cwd: packageRoot,
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    expect(child.status, child.stderr).toBe(0);
    const resolvedUrls = child.stderr
      .split('\n')
      .filter((line) => line.startsWith('STENDAR_RESOLVE '))
      .map((line) => line.slice('STENDAR_RESOLVE '.length));
    expect(resolvedUrls).toContain(pathToFileURL(resolve(packageRoot, 'dist/index.js')).href);
    expect(resolvedUrls.filter((url) => url.endsWith('/assembly.js'))).toEqual([]);
    for (const builtin of ['fs', 'https', 'child_process']) {
      expect(
        resolvedUrls.filter(
          (url) => url === `node:${builtin}` || url.startsWith(`node:${builtin}/`),
        ),
        builtin,
      ).toEqual([]);
    }
    for (const driver of ['better-sqlite3', 'better-sqlite3-multiple-ciphers', 'keytar']) {
      expect(
        resolvedUrls.filter((url) => url.includes(`/${driver}/`)),
        driver,
      ).toEqual([]);
    }
    const loadedModules = JSON.parse(child.stdout) as string[];
    for (const builtin of ['https', 'child_process']) {
      expect(
        loadedModules.filter(
          (name) =>
            name === `NativeModule ${builtin}` || name.startsWith(`NativeModule ${builtin}/`),
        ),
        builtin,
      ).toEqual([]);
    }
  }, 90_000);

  it('exports the connections.enrollment-request.create contract with its agent scope and durable identity fields when the contract entrypoint is the first module a fresh process loads', () => {
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        [
          "const { enrollmentRequestCreateContract: contract } = await import('@stendar/connections');",
          'const options = contract.input.options.map((option) => Object.keys(option.shape).sort());',
          'process.stdout.write(JSON.stringify({ operationId: contract.operationId, audience: contract.access.audience, requiredScopes: contract.access.requiredScopes, execution: contract.execution, options }));',
        ].join(' '),
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 15_000 },
    );
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      operationId: 'connections.enrollment-request.create',
      audience: 'any',
      requiredScopes: ['connections:request'],
      execution: { kind: 'durable', idempotencyKey: 'required', callerRequestId: 'required' },
      options: [
        [
          'callerRequestId',
          'connectorId',
          'idempotencyKey',
          'kind',
          'label',
          'rail',
          'validityMilliseconds',
        ],
        [
          'callerRequestId',
          'connectorId',
          'idempotencyKey',
          'kind',
          'label',
          'rail',
          'targetConnectionId',
          'validityMilliseconds',
        ],
      ],
    });
  }, 90_000);

  it('has a distinct assembly entrypoint in the package export map', () => {
    const packageJson = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
      readonly exports: Readonly<Record<string, unknown>>;
    };
    expect(Object.keys(packageJson.exports).sort()).toEqual(['.', './assembly']);
  });
});
