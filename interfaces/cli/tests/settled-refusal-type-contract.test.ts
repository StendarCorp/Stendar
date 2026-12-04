import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('settled refusal type contract', () => {
  it('refuses a bare message, a copy of every public field, and a string outcome wherever a prompt read the terminal, so only the read layer can mint a refusal', () => {
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, '../../node_modules/typescript/bin/tsc'),
        '-p',
        resolve(packageRoot, 'tests/fixtures/settled-refusal-compile-fail/tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).not.toBe(0);
    expect(output).toContain('refusal-copy.ts');
    expect(output).toContain("'#settledBy'");
    const fixture = readFileSync(
      resolve(packageRoot, 'tests/fixtures/settled-refusal-compile-fail/refusal-copy.ts'),
      'utf8',
    );
    const refused = fixture.match(/^export const /gmu) ?? [];
    const reported = new Set(
      output
        .split('\n')
        .filter((line) => /refusal-copy\.ts\(\d+,/u.test(line))
        .map((line) => line.replace(/^.*refusal-copy\.ts\((\d+),.*$/u, '$1')),
    );

    expect(reported.size).toBe(refused.length);
  }, 35_000);
});
