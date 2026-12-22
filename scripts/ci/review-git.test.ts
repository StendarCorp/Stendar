import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { planChange } from './review-plan.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'review-git-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const policy = 'scripts/ci/integration-selection.json';

function landedChange(propose: (write: (path: string, text: string) => void) => void) {
  const repo = temporaryDirectory();
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
    }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const commit = (message: string) => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  write('package.json', '{"name":"fixture","private":true}');
  write('pnpm-workspace.yaml', 'packages: []\n');
  write(
    'scripts/ci/modules.json',
    JSON.stringify({
      modules: [
        { id: 'orders', roots: ['src/orders'], moneyPath: true },
        { id: 'cli', roots: ['src/cli'] },
        { id: 'root', roots: ['package.json', 'pnpm-workspace.yaml', 'scripts'] },
      ],
    }),
  );
  write('src/orders/send.ts', "export { price } from '../cli/price.ts';\n");
  write('src/cli/price.ts', 'export const price = 4;\n');
  const base = commit('base');
  write('src/cli/price.ts', 'export const price = 5;\n');
  const head = commit('change the price');
  git('switch', '-q', '--detach', base);
  propose(write);
  const proposal = commit('propose');
  const targetContext = {
    reviewed: { base, head: proposal },
    prospective: { base: head, head: proposal },
  };
  return { repo, base, head, targetContext };
}

function recordGitReads() {
  const directory = temporaryDirectory();
  const log = join(directory, 'reads');
  writeFileSync(
    join(directory, 'git'),
    `#!/bin/sh
PATH='${process.env.PATH}'
if [ "$*" = 'cat-file --batch' ]; then
  tee -a '${log}' | git "$@"
else
  printf '%s\\n' "$*" >> '${log}'
  exec git "$@"
fi
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', `${directory}:${process.env.PATH}`);
  return () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

describe('reading the compared commits', { timeout: 30_000 }, () => {
  it('asks Git for each fact once in a plan that reads every compared tree', () => {
    const change = landedChange((write) => write('src/cli/label.ts', 'export const label = 1;\n'));
    const reads = recordGitReads();
    const plan = planChange(change);
    expect(plan.reasons).toContainEqual({
      rule: 'protected-source-dependency',
      path: 'src/cli/price.ts',
      side: 'prospective',
    });
    expect(reads().toSorted()).toEqual([...new Set(reads())].sort());
  });

  it('refuses a policy file that a compared tree replaces with a directory', () => {
    const change = landedChange((write) => write(`${policy}/nested.json`, '{}'));
    expect(() => planChange(change)).toThrow(`${policy} must be a regular file`);
  });
});
