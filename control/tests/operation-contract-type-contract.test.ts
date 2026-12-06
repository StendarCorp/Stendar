import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDirectory = 'tests/fixtures/operation-contract-compile-fail';
let compilerOutput = '';
let compilerStatus: number | null = null;

const compilerErrorIn = (fixture: string): string => {
  const reported: string[] = [];
  let inFixture = false;
  for (const line of compilerOutput.split('\n')) {
    if (!line.startsWith(' ')) inFixture = line.startsWith(`${fixtureDirectory}/${fixture}(`);
    if (inFixture) reported.push(line);
  }
  return reported.join('\n');
};

describe('operation contract authority effect type', () => {
  beforeAll(() => {
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, '../node_modules/typescript/bin/tsc'),
        '-p',
        resolve(packageRoot, fixtureDirectory, 'tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
    );
    compilerOutput = `${result.stdout}\n${result.stderr}`;
    compilerStatus = result.status;
  }, 35_000);

  it('refuses to compile a grants authority effect that names no reversal', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerErrorIn('grant-without-reversal.ts')).toContain(
      `Property 'reversals' is missing in type '{ kind: "grants"; }'`,
    );
  });

  it('refuses to compile a grants authority effect whose reversal list is empty', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerErrorIn('grant-with-no-reversals.ts')).toContain("Type '[]' is not assignable");
  });
});
