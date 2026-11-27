import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const compileFailDirectory = resolve(packageRoot, 'tests/fixtures/disconnect-compile-fail');
let compilerOutput = '';
let compilerStatus: number | null = null;

const compilerErrorIn = (fixture: string): string => {
  const lines = compilerOutput.split('\n');
  const start = lines.findIndex((line) =>
    line.startsWith(`tests/fixtures/disconnect-compile-fail/${fixture}(`),
  );
  if (start === -1) return '';
  const end = lines.findIndex((line, index) => index > start && !line.startsWith(' '));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
};

describe('a disconnect that depends on the open actions it read', () => {
  beforeAll(() => {
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, '../../node_modules/typescript/bin/tsc'),
        '-p',
        resolve(compileFailDirectory, 'tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
    );
    compilerOutput = `${result.stdout}\n${result.stderr}`;
    compilerStatus = result.status;
  }, 35_000);

  it('refuses to compile a disconnect with no proof that its own transaction checked the open actions again', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerErrorIn('disconnect-without-proof.ts')).toContain(
      "Property 'openActions' is missing",
    );
  });

  it('refuses to compile a disconnect whose proof is an object literal', () => {
    expect(compilerErrorIn('disconnect-with-forged-proof.ts')).toContain(
      "Property '#private' is missing",
    );
  });
});
