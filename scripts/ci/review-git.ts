import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

interface GitInput {
  readonly input?: string;
  readonly objects?: string;
}

function runGit(cwd: string, args: readonly string[], { input, objects }: GitInput = {}): Buffer {
  return execFileSync('git', args, {
    cwd,
    input,
    env: {
      PATH: process.env.PATH,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_ATTR_NOSYSTEM: '1',
      ...(objects === undefined ? {} : { GIT_OBJECT_DIRECTORY: objects }),
    },
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

export const reviewGit = (cwd: string, ...args: string[]): Buffer => runGit(cwd, args);

export const reviewGitText = (cwd: string, ...args: string[]): string =>
  reviewGit(cwd, ...args).toString('utf8');

export const reviewGitTrailers = (cwd: string, message: string): string[] =>
  runGit(cwd, ['interpret-trailers', '--parse'], { input: message }).toString('utf8').split('\n');

const isConflict = (error: unknown): boolean =>
  error !== null &&
  typeof error === 'object' &&
  'status' in error &&
  error.status === 1 &&
  'stdout' in error &&
  /^[\da-f]{40,64}\n/u.test(String(error.stdout));

export function mergesOf(cwd: string, folder: string) {
  const facts = ['--git-path', 'objects', '--git-path', 'shallow', '--show-object-format'];
  const [objects, shallow, format] = reviewGitText(
    cwd,
    'rev-parse',
    '--path-format=absolute',
    ...facts,
  ).split('\n') as [string, string, string];
  reviewGit(cwd, 'init', '-q', '--bare', '--template=', `--object-format=${format}`, folder);
  if (existsSync(shallow)) copyFileSync(shallow, join(folder, 'shallow'));
  return (base: string, head: string): string | undefined => {
    const merge = ['merge-tree', '--write-tree', '--no-messages', base, head];
    try {
      return runGit(folder, merge, { objects }).toString('utf8').trim();
    } catch (error) {
      if (isConflict(error)) return undefined;
      throw error;
    }
  };
}

export function mergedTree(cwd: string, base: string, head: string): string | undefined {
  const scratch = mkdtempSync(resolve(tmpdir(), 'stendar-landing-'));
  try {
    return mergesOf(cwd, scratch)(base, head);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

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

export function reviewReader(cwd: string) {
  const answers = new Map<string, string>();
  const trees = new Map<string, ReadonlyMap<string, string>>();
  function git(...args: string[]): string {
    const question = args.join('\0');
    const answer = answers.get(question) ?? reviewGitText(cwd, ...args);
    answers.set(question, answer);
    return answer;
  }
  function entries(revision: string): ReadonlyMap<string, string> {
    const read = trees.get(revision);
    if (read) return read;
    const tree = new Map<string, string>();
    for (const line of git('ls-tree', '-r', '-t', '-z', revision).split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t');
      tree.set(line.slice(tab + 1), line.slice(0, tab));
    }
    trees.set(revision, tree);
    return tree;
  }
  return {
    git,
    entries,
    file: (revision: string, path: string): string | undefined =>
      entries(revision).has(path) ? git('show', `${revision}:${path}`) : undefined,
    changed(comparison: string) {
      const fields = git('diff', '--no-renames', '--raw', '-z', comparison, '--').split('\0');
      const changes = fields.flatMap((path, index) =>
        index % 2 ? [{ path, status: fields[index - 1]!.at(-1) }] : [],
      );
      const except = (excluded?: string) =>
        changes.filter(({ status }) => status !== excluded).map(({ path }) => path);
      return { all: except(), before: except('A'), after: except('D') };
    },
  };
}

export type ReviewReader = ReturnType<typeof reviewReader>;

export function reason(error: unknown) {
  if (error instanceof Error && 'stderr' in error) return 'Unable to read Git or GitHub evidence';
  return error instanceof Error ? error.message : String(error);
}
