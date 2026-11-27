import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let compilerOutput = '';
let compilerStatus: number | null = null;

describe('coordinator transaction context type contract', () => {
  beforeAll(() => {
    const project = resolve(import.meta.dirname, '../fixtures/redesign/compile-fail/tsconfig.json');
    const result = spawnSync(
      process.execPath,
      [resolve(packageRoot, '../../node_modules/typescript/bin/tsc'), '-p', project],
      {
        cwd: packageRoot,
        encoding: 'utf8',
      },
    );
    compilerOutput = result.stdout;
    compilerStatus = result.status;
  });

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

  it('exposes no installation identity custody store to the composition', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('installation-identity-custody-store-read.ts');
    expect(compilerOutput).toContain(
      "Property 'store' does not exist on type 'ConfiguredProtectedSecretCustody'",
    );
  });

  it('exposes no private-key export on the custody adapter the composition receives', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain(
      "Property 'exportPrivateMaterial' does not exist on type 'ProtectedSecretCustodyAdapter'",
    );
  });
});
