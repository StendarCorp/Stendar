import { execFileSync } from 'node:child_process';

function runGit(cwd: string, args: readonly string[], input?: string): Buffer {
  return execFileSync('git', args, {
    cwd,
    input,
    env: {
      PATH: process.env.PATH,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1',
    },
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

export const reviewGit = (cwd: string, ...args: string[]): Buffer => runGit(cwd, args);

export const reviewGitText = (cwd: string, ...args: string[]): string =>
  reviewGit(cwd, ...args).toString('utf8');

export const reviewGitTrailers = (cwd: string, message: string): string[] =>
  runGit(cwd, ['interpret-trailers', '--parse'], message).toString('utf8').split('\n');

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

export function reason(error: unknown) {
  if (error instanceof Error && 'stderr' in error) return 'Unable to read Git or GitHub evidence';
  return error instanceof Error ? error.message : String(error);
}
