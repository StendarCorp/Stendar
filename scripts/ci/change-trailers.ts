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
  const sections = queuedSquash
    ? message
        .trimEnd()
        .replace(appendedCoauthors, '')
        .split(constituentSubject)
        .flatMap((part) => part.split(gitRevertSubject))
    : [message];
  // A multi-commit squash starts with a PR title before its first constituent.
  const parts = sections.length > 1 ? sections.slice(1) : sections;
  return parts
    .filter((part) => part.toLowerCase().includes(key))
    .flatMap((part) =>
      git(cwd, ['interpret-trailers', '--parse'], part.trimEnd() + '\n').split('\n'),
    )
    .filter((line) => line.toLowerCase().startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim())
    .filter(Boolean);
}

export function firstParentMessages(cwd: string, base: string, head: string): string[] {
  return git(cwd, ['log', '--first-parent', '-z', '--format=%B', `${base}..${head}`])
    .split('\0')
    .filter(Boolean);
}

export interface ChangeMessages {
  readonly commitMessages: readonly string[];
  readonly squashConstituents?: readonly string[];
}

export function changeMessages(
  cwd: string,
  base: string,
  head: string,
  queuedSquash: boolean,
): ChangeMessages {
  if (queuedSquash) return { commitMessages: [git(cwd, ['show', '-s', '--format=%B', head])] };
  return {
    commitMessages: firstParentMessages(cwd, base, head),
    squashConstituents: git(cwd, ['log', '-z', '--format=%B', `${base}..${head}`])
      .split('\0')
      .filter(Boolean),
  };
}

const sameReasons = (left: readonly string[], right: readonly string[]): boolean =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

export function changeWaivers(
  cwd: string,
  trailer: string,
  { commitMessages, squashConstituents = commitMessages }: ChangeMessages,
  queuedSquash: boolean,
): { values: string[]; problem?: string } {
  const values = commitMessages.flatMap((message) =>
    trailerValuesInMessage(cwd, message, trailer, queuedSquash),
  );
  if (queuedSquash) return { values };

  const key = trailer.toLowerCase();
  const allReasons: string[] = [];
  for (const message of squashConstituents) {
    if (!message.toLowerCase().includes(key)) continue;
    const native = trailerValuesInMessage(cwd, message, trailer, false);
    const constituent = trailerValuesInMessage(cwd, '* ' + message, trailer, true);
    const single = trailerValuesInMessage(cwd, message, trailer, true);
    if (!sameReasons(native, constituent) || !sameReasons(native, single))
      return {
        values: [],
        problem: `The merge queue would read ${trailer} differently in ${JSON.stringify(message.split('\n')[0])}. Put the waiver and any co-author trailers together in the final paragraph. Remove commit-like bullets around example waivers.`,
      };
    allReasons.push(...native);
  }
  if (!sameReasons(values, allReasons))
    return {
      values: [],
      problem: `The merge queue would include a ${trailer} reason from a merged-in branch. Remove the merged-in waiver from this change's history or provide the required verification without a waiver.`,
    };
  if (values.length && squashConstituents.length > 1) {
    const unrecognized = squashConstituents.find((message) => {
      const bullet = '* ' + message.trimEnd();
      return (
        constituentSubject.exec(bullet)?.index !== 0 && gitRevertSubject.exec(bullet)?.index !== 0
      );
    });
    if (unrecognized)
      return {
        values: [],
        problem: `The merge queue cannot identify ${JSON.stringify(unrecognized.split('\n')[0])} as a commit in a squash using ${trailer}. Use Conventional Commit subjects for the commits in this change, or supply the required verification without a waiver.`,
      };
  }
  return { values };
}
