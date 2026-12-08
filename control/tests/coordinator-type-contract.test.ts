import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let compilerOutput = '';
let compilerStatus: number | null = null;

describe('coordinator transaction context type contract', () => {
  beforeAll(() => {
    const project = resolve(packageRoot, 'tests/fixtures/coordinator-compile-fail/tsconfig.json');
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, '../node_modules/typescript/bin/tsc'),
        '-p',
        project,
        '--pretty',
        'false',
      ],
      {
        cwd: packageRoot,
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    compilerOutput = `${result.stdout}\n${result.stderr}`;
    compilerStatus = result.status;
  }, 35_000);

  it('rejects calling an audit append without a transaction context', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('audit-append-without-context.ts');
    expect(compilerOutput).toContain('Expected 2 arguments, but got 1');
  });

  it('rejects calling an owner write without a transaction context', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('coordinator-write-without-context.ts');
    expect(compilerOutput).toContain('Expected 2 arguments, but got 1');
  });

  it('rejects asynchronous participant operations', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('coordinator-async-operation.ts');
    expect(compilerOutput).toContain('not assignable to type');
  });

  it('exposes no private-key export operation on protected secret custody', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('protected-secret-private-export.ts');
    expect(compilerOutput).toContain(
      "Property 'exportPrivateMaterial' does not exist on type 'ProtectedSecretCustodyResource'",
    );
  });
});
