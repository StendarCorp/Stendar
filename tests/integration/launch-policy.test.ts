import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'launch-policy(package-bin)';

function lintSource(source: string) {
  const directory = mkdtempSync(join(repositoryRoot, 'control/scripts', 'launch-policy-fixture-'));
  try {
    const file = join(directory, 'build.ts');
    writeFileSync(file, source);
    const result = spawnSync('corepack', ['pnpm', 'lint', file], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    const output = result.stdout + result.stderr;
    return { status: result.status, output, hits: output.split(rule).length - 1 };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('integration: a command that a package installs in node_modules/.bin is not launched by its bare name', () => {
  it.each([
    [
      'spawnSync',
      "import { spawnSync } from 'node:child_process';\nspawnSync('tsc', ['--outDir', 'dist']);",
    ],
    ['spawn', "import { spawn } from 'node:child_process';\nspawn('vitest', ['run']);"],
    [
      'execFileSync',
      "import { execFileSync } from 'node:child_process';\nexecFileSync('oxlint', ['.']);",
    ],
    [
      'a namespace execFile with the name held in a const',
      "import * as child from 'node:child_process';\nconst compiler = 'tsc';\nchild.execFile(compiler, []);",
    ],
  ])('rejects %s of a package command and names the process.execPath route', (_name, source) => {
    const result = lintSource(`${source}\n`);

    expect(result.status).not.toBe(0);
    expect(result.hits).toBe(1);
    expect(result.output).toContain('run it with process.execPath');
  });

  it('accepts a launch of node itself and of commands that no package installs', () => {
    const result = lintSource(
      [
        "import { spawnSync } from 'node:child_process';",
        "spawnSync(process.execPath, ['--version']);",
        "spawnSync('git', ['status']);",
      ].join('\n') + '\n',
    );

    expect(result.hits).toBe(0);
  });
});
