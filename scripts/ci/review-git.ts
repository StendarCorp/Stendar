import { mergedTree, pathsBetween, runGit } from '../../formal/git.ts';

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
  const merges = new Map<string, string | undefined>();
  function merged(base: string, head: string): string | undefined {
    const comparison = `${base}..${head}`;
    if (!merges.has(comparison)) merges.set(comparison, mergedTree(cwd, base, head));
    return merges.get(comparison);
  }
  return {
    git,
    entries,
    merged,
    touched: (base: string, head: string) =>
      pathsBetween(cwd, { base, head, merged: merged(base, head) }),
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
