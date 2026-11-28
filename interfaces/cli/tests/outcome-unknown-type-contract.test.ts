import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('outcome-unknown type contract', () => {
  it('refuses a value with every public field of InvocationOutcomeUnknown as one, so only beginChange can make an outcome-unknown error', () => {
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, '../../node_modules/typescript/bin/tsc'),
        '-p',
        resolve(packageRoot, 'tests/fixtures/outcome-unknown-compile-fail/tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).not.toBe(0);
    expect(output).toContain('outcome-copy.ts');
    expect(output).toContain("'#known'");
  }, 35_000);
});
