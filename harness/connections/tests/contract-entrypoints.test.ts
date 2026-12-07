import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { traceModuleResolution } from '../../../tests/module-trace.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;

describe('connections contract entrypoint', () => {
  it('loads no assembly module and none of node:fs, node:https, node:child_process, better-sqlite3, better-sqlite3-multiple-ciphers, or keytar in a fresh process', () => {
    const { stdout, resolutions } = traceModuleResolution({
      cwd: packageRoot,
      script:
        "await import('@stendar/connections'); process.stdout.write(JSON.stringify(process.moduleLoadList));",
    });
    const resolvedUrls = resolutions.map(({ url }) => url);
    expect(resolvedUrls).toContain(`${distUrl}/index.js`);
    expect(resolvedUrls).toContain(`${distUrl}/model.js`);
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
    const loadedModules = JSON.parse(stdout) as string[];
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
