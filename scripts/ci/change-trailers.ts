import { execFileSync } from 'node:child_process';

function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

export function changeRanges(cwd: string, base: string, head: string, queuedSquash: boolean) {
  if (!queuedSquash) return [{ base, head }];
  const commits = git(cwd, ['rev-list', '--first-parent', '--reverse', `${base}..${head}`])
    .trim()
    .split('\n')
    .filter(Boolean);
  return commits.map((commit, index) => ({ base: commits[index - 1] ?? base, head: commit }));
}

const constituentSubject =
  /^\* (?=(?:(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(?:\([^()\s]+\))?!?: \S|Merge (?:branch|remote-tracking branch|pull request) \S|Apply suggestions? from code review$))/mu;
const gitRevertSubject =
  /^\* (?=(?:Revert|Reapply) ".+"\n\nThis reverts commit (?:[a-f0-9]{40}|[a-f0-9]{64})(?:, reversing\nchanges made to (?:[a-f0-9]{40}|[a-f0-9]{64}))?\.$)/mu;
const appendedCoauthors =
  /\n\n(?:---------\n\n)?(?:co-authored-by:[^\n]+\n)*co-authored-by:[^\n]+$/iu;

export function trailerValuesInMessage(
  cwd: string,
  message: string,
  trailer: string,
  queuedSquash: boolean,
): string[] {
  const key = trailer.toLowerCase();
  const prefix = key + ':';
  const parts = queuedSquash
    ? message
        .trimEnd()
        .replace(appendedCoauthors, '')
        .split(constituentSubject)
        .flatMap((part) => part.split(gitRevertSubject))
    : [message];
  return parts
    .filter((part) => part.toLowerCase().includes(key))
    .flatMap((part) =>
      git(cwd, ['interpret-trailers', '--parse'], part.trimEnd() + '\n').split('\n'),
    )
    .filter((line) => line.toLowerCase().startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim())
    .filter(Boolean);
}

export function changeMessages(
  cwd: string,
  base: string,
  head: string,
  queuedSquash: boolean,
  firstParentOnly = false,
): string[] {
  if (queuedSquash) return [git(cwd, ['show', '-s', '--format=%B', head])];
  return git(cwd, [
    'log',
    ...(firstParentOnly ? ['--first-parent'] : []),
    '-z',
    '--format=%B',
    `${base}..${head}`,
  ]).split('\0');
}

export function changeTrailerValues(
  cwd: string,
  base: string,
  head: string,
  trailer: string,
  queuedSquash = false,
): string[] {
  return changeMessages(cwd, base, head, queuedSquash).flatMap((message) =>
    trailerValuesInMessage(cwd, message, trailer, queuedSquash),
  );
}
