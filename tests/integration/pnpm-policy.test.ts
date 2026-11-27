import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');

function lintFixture(source: string) {
  const directory = mkdtempSync(join(repositoryRoot, 'scripts/ci', 'pnpm-policy-fixture-'));
  try {
    const file = join(directory, 'runner.mjs');
    writeFileSync(
      file,
      `import { exec, execFileSync, spawn, spawnSync } from 'node:child_process';\nexport const args = ['--version'];\nexport const used = [exec, execFileSync, spawn, spawnSync];\n${source}\n`,
    );
    const result = spawnSync('corepack', ['pnpm', 'lint', file], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const bareShellPnpm = /(?:^|[;&|(!]|\bif|\bthen|\bdo|\belse)\s*pnpm\s/u;

describe('integration: scripts and tests run the pinned pnpm through corepack', () => {
  it.each([
    ['a synchronous spawn', "spawnSync('pnpm', ['lint']);"],
    ['an execFileSync with an argument list', "execFileSync('pnpm', args);"],
    ['a command held in a constant', "const command = 'pnpm';\nspawn(command, args);"],
    [
      'a local runner',
      "const run = (command, list) => spawnSync(command, list);\nrun('pnpm', ['install']);",
    ],
    ['a shell command string', "exec('pnpm install --frozen-lockfile');"],
  ])('rejects %s of a bare pnpm', (_name, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('pnpm-policy(pinned-pnpm)');
  });

  it('accepts pnpm run through corepack', () => {
    const result = lintFixture(
      "spawnSync('corepack', ['pnpm', 'lint']);\nexecFileSync('corepack', ['pnpm', ...args]);\nexec('corepack pnpm install');",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a read of the version of the pnpm on PATH, which reports the ambient pnpm', () => {
    const result = lintFixture("export const version = execFileSync('pnpm', ['--version']);");
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a pnpm string that names no command', () => {
    const result = lintFixture(
      "export const manifest = { packageManager: 'pnpm' };\nexport const named = String('pnpm');",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('finds the shell pattern it scans for', () => {
    expect(bareShellPnpm.test('  if pnpm install --frozen-lockfile >&2; then')).toBe(true);
    expect(bareShellPnpm.test('pnpm exec turbo run build \\')).toBe(true);
    expect(bareShellPnpm.test('corepack pnpm exec turbo run build')).toBe(false);
    expect(bareShellPnpm.test('echo "corepack pnpm install failed" >&2')).toBe(false);
  });

  it('runs no bare pnpm in a tracked shell script', () => {
    const scripts = execFileSync('git', ['ls-files', '*.sh'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((path) => path.length > 0 && !path.startsWith('archive/'));
    const hits = scripts.flatMap((path) =>
      readFileSync(join(repositoryRoot, path), 'utf8')
        .split('\n')
        .flatMap((line, index) => (bareShellPnpm.test(line) ? [`${path}:${index + 1}`] : [])),
    );
    expect(scripts.length).toBeGreaterThan(0);
    expect(hits).toEqual([]);
  });
});
