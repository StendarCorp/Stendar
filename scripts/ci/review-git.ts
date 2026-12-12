import { execFileSync } from 'node:child_process';

export function reviewGit(cwd: string, ...args: string[]): Buffer {
  return execFileSync('git', args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1',
    },
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export const reviewGitText = (cwd: string, ...args: string[]): string =>
  reviewGit(cwd, ...args).toString('utf8');

export function reviewDiff(
  repo: string,
  { base, head }: { readonly base: string; readonly head: string },
  format: '--raw' | '--name-only',
) {
  return reviewGit(
    repo,
    'diff-tree',
    '-r',
    '--no-commit-id',
    '--no-renames',
    '--no-abbrev',
    '--ignore-submodules=none',
    '-z',
    format,
    base,
    head,
    '--',
  );
}
