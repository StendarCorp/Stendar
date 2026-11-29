import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'launch-policy(package-bin)';

function lintSource(source: string) {
  const result = lintWorkspaceFixture({ parent: 'control/scripts', files: { 'build.ts': source } });
  return { ...result, hits: result.output.split(rule).length - 1 };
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
      'an aliased spawnSync import',
      "import { spawnSync as launch } from 'node:child_process';\nlaunch('tsc', []);",
    ],
    [
      'a spawnSync read from a required module',
      "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nrequire('node:child_process').spawnSync('tsc', []);",
    ],
    [
      'a node_modules/.bin path built with join',
      "import { spawnSync } from 'node:child_process';\nimport { join } from 'node:path';\nconst tsx = join(import.meta.dirname, 'node_modules', '.bin', 'tsx');\nspawnSync(tsx, []);",
    ],
    [
      'a path into node_modules/.bin',
      "import { spawnSync } from 'node:child_process';\nspawnSync('./node_modules/.bin/esbuild', []);",
    ],
    [
      'a node_modules/.bin path built in a template',
      "import { spawnSync } from 'node:child_process';\nspawnSync(`${process.cwd()}/node_modules/.bin/tsc`, []);",
    ],
    [
      'a namespace execFile with the name held in a const',
      "import * as child from 'node:child_process';\nconst compiler = 'tsc';\nchild.execFile(compiler, []);",
    ],
  ])('rejects %s of a package command and names the process.execPath route', (_name, source) => {
    const result = lintSource(`${source}\n`);

    expect(result.status).not.toBe(0);
    expect(result.hits).toBe(1);
    expect(result.output).toContain('with process.execPath');
  });

  it('accepts a launch of node itself, of commands that no package installs, and of a package command through a shell', () => {
    const result = lintSource(
      [
        "import { execSync, spawnSync } from 'node:child_process';",
        "spawnSync(process.execPath, ['--version']);",
        "spawnSync('git', ['status']);",
        "spawnSync('tsc', ['--version'], { shell: true });",
        "execSync('tsc --version');",
      ].join('\n') + '\n',
    );

    expect(result.hits).toBe(0);
  });

  it('accepts calls that take a package command name but launch no process', () => {
    const result = lintSource(
      [
        'const instance = (name: string) => name;',
        "instance('stendar');",
        'const tasks = { runPromise: (name: string) => name };',
        "tasks.runPromise('vite');",
        'const terminal = { spawn: (name: string) => name };',
        "terminal.spawn('vite');",
      ].join('\n') + '\n',
    );

    expect(result.hits).toBe(0);
  });
});
