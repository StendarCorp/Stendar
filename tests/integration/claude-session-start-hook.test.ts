import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { systemNow } from '../test-clock.ts';

const HOOK = resolve(process.cwd(), '.claude/hooks/session-start.sh');
const dirs: string[] = [];

function makeFakeBin(options?: {
  pnpm?: (log: string) => string;
  shallow?: boolean;
  git?: boolean;
}): { bin: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'session-start-hook-'));
  dirs.push(dir);
  const bin = join(dir, 'bin');
  const log = join(dir, 'calls.log');
  mkdirSync(bin);
  const shallow = options?.shallow ?? true;
  writeFileSync(
    join(bin, 'corepack'),
    options?.pnpm?.(log) ?? `#!/usr/bin/env bash\necho "$*" >> "${log}"\nexit 1\n`,
  );
  chmodSync(join(bin, 'corepack'), 0o755);
  if (options?.git !== false) {
    writeFileSync(
      join(bin, 'git'),
      `#!/usr/bin/env bash
echo "git $*" >> "${log}"
if [ "$1" = rev-parse ] && [ "$2" = --is-shallow-repository ]; then
  echo ${shallow ? 'true' : 'false'}
  exit 0
fi
exit 1
`,
    );
    chmodSync(join(bin, 'git'), 0o755);
  }
  return { bin, log };
}

function pnpmThatCreatesNodeModules(log: string, exitCode: 0 | 1): string {
  return `#!/usr/bin/env bash
echo "$*" >> "${log}"
mkdir -p node_modules
exit ${exitCode}
`;
}

function recordedCalls(log: string): string[] {
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0);
}

function runHook(env: Record<string, string>, projectDir: string) {
  return spawnSync('bash', [HOOK], {
    env: { ...env, PATH: `${env.PATH}:/usr/bin:/bin`, CLAUDE_PROJECT_DIR: projectDir },
    encoding: 'utf8',
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Claude Code SessionStart hook', () => {
  it('does nothing outside Claude Code on the web', () => {
    const { bin, log } = makeFakeBin();
    const project = mkdtempSync(join(tmpdir(), 'session-start-project-'));
    dirs.push(project);
    const result = runHook({ PATH: bin }, project);
    expect(result.status).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it('exits 0 after recording a failed frozen install and a failed origin/main fetch', () => {
    const { bin, log } = makeFakeBin();
    const project = mkdtempSync(join(tmpdir(), 'session-start-project-'));
    dirs.push(project);
    const result = runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project);
    expect(result.status).toBe(0);
    expect(
      recordedCalls(log).filter((line) => line.startsWith('pnpm ') || line.startsWith('git fetch')),
    ).toEqual([
      'pnpm install --frozen-lockfile',
      'git fetch --unshallow origin +refs/heads/main:refs/remotes/origin/main',
    ]);
    expect(result.stderr).toContain('pnpm install --frozen-lockfile failed');
    expect(result.stderr).toContain(
      'git fetch --unshallow origin +refs/heads/main:refs/remotes/origin/main failed',
    );
  });

  it('skips install after a successful install when the lockfile is unchanged', () => {
    const { bin, log } = makeFakeBin({
      shallow: false,
      pnpm: (callLog) => pnpmThatCreatesNodeModules(callLog, 0),
    });
    const project = mkdtempSync(join(tmpdir(), 'session-start-project-'));
    dirs.push(project);
    writeFileSync(join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    expect(runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project).status).toBe(0);
    expect(runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project).status).toBe(0);
    expect(recordedCalls(log).filter((line) => line.startsWith('pnpm '))).toEqual([
      'pnpm install --frozen-lockfile',
    ]);
  });

  it('runs install again when node_modules is removed after a successful install', () => {
    const { bin, log } = makeFakeBin({
      shallow: false,
      pnpm: (callLog) => pnpmThatCreatesNodeModules(callLog, 0),
    });
    const project = mkdtempSync(join(tmpdir(), 'session-start-project-'));
    dirs.push(project);
    writeFileSync(join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    expect(runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project).status).toBe(0);
    rmSync(join(project, 'node_modules'), { recursive: true, force: true });
    expect(runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project).status).toBe(0);
    expect(recordedCalls(log).filter((line) => line.startsWith('pnpm '))).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm install --frozen-lockfile',
    ]);
  });

  it('runs install again when the lockfile is newer than the last successful install', () => {
    const { bin, log } = makeFakeBin({
      shallow: false,
      pnpm: (callLog) => pnpmThatCreatesNodeModules(callLog, 0),
    });
    const project = mkdtempSync(join(tmpdir(), 'session-start-project-'));
    dirs.push(project);
    const lockfile = join(project, 'pnpm-lock.yaml');
    writeFileSync(lockfile, 'lockfileVersion: 9.0\n');
    expect(runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project).status).toBe(0);
    const later = new Date(systemNow() + 60_000);
    utimesSync(lockfile, later, later);
    expect(runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project).status).toBe(0);
    expect(recordedCalls(log).filter((line) => line.startsWith('pnpm '))).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm install --frozen-lockfile',
    ]);
  });

  it('does not fetch when the repository is not shallow', () => {
    const { bin, log } = makeFakeBin({ shallow: false });
    const project = mkdtempSync(join(tmpdir(), 'session-start-project-'));
    dirs.push(project);
    const result = runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project);
    expect(result.status).toBe(0);
    expect(recordedCalls(log).some((line) => line.startsWith('git fetch'))).toBe(false);
  });

  it('runs install again after a failed install leaves node_modules newer than the lockfile', () => {
    const { bin, log } = makeFakeBin({
      shallow: false,
      pnpm: (callLog) => pnpmThatCreatesNodeModules(callLog, 1),
    });
    const project = mkdtempSync(join(tmpdir(), 'session-start-project-'));
    dirs.push(project);
    writeFileSync(join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const first = runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project);
    const second = runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, project);
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(recordedCalls(log).filter((line) => line.startsWith('pnpm '))).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm install --frozen-lockfile',
    ]);
  });

  it('records origin/main and clears the shallow state for a single-branch clone', () => {
    const root = mkdtempSync(join(tmpdir(), 'session-start-git-'));
    dirs.push(root);
    const source = join(root, 'source');
    mkdirSync(source);
    const gitIn = (cwd: string, args: string[]) => {
      const result = spawnSync(
        'git',
        [
          '-c',
          'user.name=Stendar',
          '-c',
          'user.email=216351538+StendarCorp@users.noreply.github.com',
          ...args,
        ],
        { cwd, encoding: 'utf8' },
      );
      expect(result.status, result.stderr).toBe(0);
      return (result.stdout ?? '').trim();
    };
    gitIn(source, ['init', '-b', 'main']);
    gitIn(source, ['commit', '--allow-empty', '-m', 'base']);
    writeFileSync(join(source, 'history'), 'main\n');
    gitIn(source, ['add', 'history']);
    gitIn(source, ['commit', '-m', 'main history']);
    gitIn(source, ['checkout', '-b', 'feature']);
    writeFileSync(join(source, 'feature'), 'feature\n');
    gitIn(source, ['add', 'feature']);
    gitIn(source, ['commit', '-m', 'feature tip']);
    const clone = join(root, 'clone');
    const cloned = spawnSync(
      'git',
      ['clone', '--depth', '1', '--branch', 'feature', `file://${source}`, clone],
      { encoding: 'utf8' },
    );
    expect(cloned.status, cloned.stderr).toBe(0);
    expect(
      spawnSync('git', ['rev-parse', '--is-shallow-repository'], {
        cwd: clone,
        encoding: 'utf8',
      }).stdout.trim(),
    ).toBe('true');
    expect(
      spawnSync('git', ['config', '--get', 'remote.origin.fetch'], {
        cwd: clone,
        encoding: 'utf8',
      }).stdout.trim(),
    ).toBe('+refs/heads/feature:refs/remotes/origin/feature');
    expect(
      spawnSync('git', ['rev-parse', '--verify', 'refs/remotes/origin/main'], {
        cwd: clone,
        encoding: 'utf8',
      }).status,
    ).not.toBe(0);

    const { bin } = makeFakeBin({
      git: false,
      pnpm: (callLog) => pnpmThatCreatesNodeModules(callLog, 0),
    });
    const result = runHook({ PATH: bin, CLAUDE_CODE_REMOTE: 'true' }, clone);
    expect(result.status).toBe(0);
    expect(
      spawnSync('git', ['rev-parse', '--is-shallow-repository'], {
        cwd: clone,
        encoding: 'utf8',
      }).stdout.trim(),
    ).toBe('false');
    expect(
      spawnSync('git', ['rev-parse', '--verify', 'refs/remotes/origin/main'], {
        cwd: clone,
        encoding: 'utf8',
      }).status,
    ).toBe(0);
    expect(
      spawnSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: clone, encoding: 'utf8' })
        .status,
    ).toBe(0);
    expect(
      spawnSync('git', ['fetch', 'origin', 'feature'], { cwd: clone, encoding: 'utf8' }).status,
    ).toBe(0);
    expect(
      spawnSync('git', ['rev-parse', '--verify', 'refs/remotes/origin/main'], {
        cwd: clone,
        encoding: 'utf8',
      }).status,
    ).toBe(0);
  });
});
