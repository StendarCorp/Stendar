import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let compilerOutput = '';
let compilerStatus: number | null = null;

describe('governance acknowledgment type contract', () => {
  beforeAll(() => {
    const project = resolve(packageRoot, 'tests/fixtures/governance-compile-fail/tsconfig.json');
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

  it('rejects recordAcknowledgment without a transaction context', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('record-without-context.ts');
    expect(compilerOutput).toContain('Expected 2 arguments, but got 1');
  });

  it('rejects updateAcknowledgment because acknowledgment records have no update operation', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('acknowledgment-update.ts');
    expect(compilerOutput).toContain(
      "Property 'updateAcknowledgment' does not exist on type 'GovernanceAcknowledgmentRecords'",
    );
  });

  it('rejects deleteAcknowledgment because acknowledgment records have no delete operation', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('acknowledgment-delete.ts');
    expect(compilerOutput).toContain(
      "Property 'deleteAcknowledgment' does not exist on type 'GovernanceAcknowledgmentRecords'",
    );
  });
});
