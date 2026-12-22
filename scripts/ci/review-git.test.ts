import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { selectChangeIntegration } from './exchange-integration.ts';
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

const modules = (...moneyPaths: string[]) =>
  JSON.stringify({
    modules: [
      { id: 'orders', roots: ['src/orders'], moneyPath: true },
      ...[
        { id: 'cli', roots: ['src/cli'] },
        { id: 'cli-integration', roots: ['src/commands'] },
        { id: 'root', roots: ['package.json', 'pnpm-workspace.yaml', 'scripts'] },
      ].map((module) => (moneyPaths.includes(module.id) ? { ...module, moneyPath: true } : module)),
    ],
  });

function repository() {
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
  write('scripts/ci/modules.json', modules());
  write('src/orders/send.ts', "export { price } from '../cli/price.ts';\n");
  write('src/cli/price.ts', 'export const price = 4;\n');
  return { repo, git, write, commit, base: commit('base') };
}

function landedChange(propose: (write: (path: string, text: string) => void) => void) {
  const { repo, git, write, commit, base } = repository();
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

  it.each([policy, 'scripts/ci/modules.json'])(
    'refuses a change that replaces %s with a directory',
    (path) => {
      const { repo, write, commit, base } = repository();
      rmSync(join(repo, path), { force: true });
      write(`${path}/nested.json`, '{}');
      expect(() => planChange({ repo, base, head: commit('replace the policy') })).toThrow();
    },
  );

  it.each([
    ['edits', 'missing'],
    ['edits', 'damaged'],
    ['leaves alone', 'missing'],
    ['leaves alone', 'damaged'],
  ])('refuses to plan again when a file the change %s is %s', (file, state) => {
    const { repo, git, write, commit, base } = repository();
    write('src/cli/changed.md', 'changed\n');
    const head = commit('change a note');
    const plan = () => planChange({ repo, base, head });
    expect(plan().head).toBe(head);
    const path = file === 'edits' ? 'src/cli/changed.md' : 'src/cli/price.ts';
    const object = git('rev-parse', `${head}:${path}`);
    const stored = join(repo, '.git/objects', object.slice(0, 2), object.slice(2));
    if (state === 'missing') rmSync(stored);
    else {
      chmodSync(stored, 0o600);
      writeFileSync(stored, 'damaged');
    }
    expect(plan).toThrow();
  });

  it.each(['file', 'directory'])('reports the command that a former %s held or gains', (former) => {
    const { repo, write, commit } = repository();
    const path = 'src/commands/pay.ts';
    const place = (kind: string) => {
      rmSync(join(repo, path), { recursive: true, force: true });
      if (kind === 'file') write(path, "program.command('pay');\n");
      else write(`${path}/notes.md`, 'notes\n');
      return commit(`make it a ${kind}`);
    };
    const base = place(former);
    const head = place(former === 'file' ? 'directory' : 'file');
    expect(planChange({ repo, base, head }).reasons).toContainEqual({
      rule: 'public-feature-contract',
      path: `CLI command declarations in ${path}`,
      side: 'change',
    });
  });

  it.each([
    ['changed files', 'src/orders/pay.ts', 'export const pay = 1;\n'],
    ['policy', 'scripts/ci/modules.json', modules('cli')],
  ])('reads the %s of a branch again after it moves', (_fact, path, text) => {
    const { repo, git, write, commit, base } = repository();
    git('switch', '-q', '-c', 'moving');
    write('src/cli/price.ts', 'export const price = 5;\n');
    const pinned = commit('change the price');
    const selected = (head: string) =>
      selectChangeIntegration({ cwd: repo, base, mergeBase: base, head }).selected;
    expect([selected('moving'), selected(pinned)]).toEqual([false, false]);
    write(path, text);
    const moved = commit('move the branch');
    expect([selected('moving'), selected(moved), selected(pinned)]).toEqual([true, true, false]);
  });
});
