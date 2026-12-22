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

const objectId = /^[0-9a-f]{40}$/;

function readOnce<Value>(
  known: Map<string, Value>,
  objects: readonly string[],
  read: () => Value,
): Value {
  if (!objects.every((object) => objectId.test(object))) return read();
  const key = objects.join(' ');
  const earlier = known.get(key);
  if (earlier !== undefined) return earlier;
  const value = read();
  known.set(key, value);
  return value;
}

type Pair = { readonly base: string; readonly head: string };
type DiffFormat = '--raw' | '--name-only';

const diffs = { '--raw': new Map<string, Buffer>(), '--name-only': new Map<string, Buffer>() };

export function reviewDiff(repo: string, { base, head }: Pair, format: DiffFormat) {
  return readOnce(diffs[format], [base, head], () =>
    reviewGit(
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
    ),
  );
}

export function changedPaths(repo: string, comparison: Pair) {
  const fields = reviewDiff(repo, comparison, '--raw').toString('utf8').split('\0');
  const before: string[] = [];
  const after: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index]!.at(-1);
    const path = fields[index + 1]!;
    if (status !== 'A') before.push(path);
    if (status !== 'D') after.push(path);
  }
  return { before, after, all: [...new Set([...before, ...after])].sort() };
}

export interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly object: string;
}

const trees = new Map<string, ReadonlyMap<string, TreeEntry>>();

export function reviewTree(repo: string, revision: string): ReadonlyMap<string, TreeEntry> {
  return readOnce(trees, [revision], () => {
    const entries = new Map<string, TreeEntry>();
    const listing = reviewGitText(repo, 'ls-tree', '-r', '-t', '-z', '--full-tree', revision);
    for (const line of listing.split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t');
      const [mode, type, object] = line.slice(0, tab).split(' ') as [string, string, string];
      entries.set(line.slice(tab + 1), { mode, type, object });
    }
    return entries;
  });
}

function refuseUnreadable(repo: string, object: string): never {
  reviewGit(repo, 'cat-file', '-e', object);
  throw new Error(`Git object ${object} changed while it was read`);
}

const askGit = (repo: string, form: '--batch' | '--batch-check', objects: readonly string[]) =>
  runGit(repo, ['cat-file', form], `${objects.join('\n')}\n`);

export function requireObjects(repo: string, revisions: readonly string[]): void {
  const objects = new Set<string>();
  for (const revision of revisions)
    for (const { type, object } of reviewTree(repo, revision).values())
      if (type !== 'commit') objects.add(object);
  const answers = askGit(repo, '--batch-check', [...objects])
    .toString('utf8')
    .split('\n');
  const missing = answers.find((answer) => answer.endsWith(' missing'));
  if (missing) refuseUnreadable(repo, missing.slice(0, missing.indexOf(' ')));
}

const blobs = new Map<string, string>();

export function loadBlobs(repo: string, objects: Iterable<string>): void {
  const unread = [...new Set(objects)].filter((object) => !blobs.has(object));
  if (!unread.length) return;
  const output = askGit(repo, '--batch', unread);
  let offset = 0;
  for (const object of unread) {
    const start = output.indexOf('\n', offset) + 1;
    const [, type, size] = output.toString('utf8', offset, start - 1).split(' ');
    if (type !== 'blob') refuseUnreadable(repo, object);
    const end = start + Number(size);
    blobs.set(object, output.toString('utf8', start, end));
    offset = end + 1;
  }
}

export function reviewBlob(repo: string, object: string): string | undefined {
  loadBlobs(repo, [object]);
  return blobs.get(object);
}

export function reviewFile(repo: string, revision: string, path: string): string | undefined {
  const entry = reviewTree(repo, revision).get(path);
  return entry && entry.type !== 'tree' ? reviewBlob(repo, entry.object) : undefined;
}

export function reason(error: unknown) {
  if (error instanceof Error && 'stderr' in error) return 'Unable to read Git or GitHub evidence';
  return error instanceof Error ? error.message : String(error);
}
