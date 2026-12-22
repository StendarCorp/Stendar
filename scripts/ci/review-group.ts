import { readLiveComparison } from './emergency-evidence.ts';
import { markedModules, reviewedModuleTouches } from './money-path.ts';
import { modulesPath, parseModules } from './modules.ts';
import type { GroupRequest, ReviewDecision, ReviewGroup } from './review-decision.ts';
import { reviewDiff, reviewGitText } from './review-git.ts';
import { loadRecord, observedRecord } from './review-record.ts';

type Reviewed = Pick<ReviewDecision, 'pullRequest' | 'head' | 'verdict'>;

function changedPaths(cwd: string, base: string, head: string) {
  const mergeBase = reviewGitText(cwd, 'merge-base', base, head).trim();
  return reviewDiff(cwd, { base: mergeBase, head }, '--name-only')
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
}

function groupTree(cwd: string, base: string, heads: readonly string[]) {
  let tip = base;
  for (const head of heads) {
    const tree = reviewGitText(cwd, 'merge-tree', '--write-tree', tip, head).trim();
    const identity = ['-c', 'user.name=review', '-c', 'user.email=review@localhost'];
    tip = reviewGitText(cwd, ...identity, 'commit-tree', tree, '-p', tip, '-m', 'group').trim();
  }
  return reviewGitText(cwd, 'rev-parse', `${tip}^{tree}`).trim();
}

function checkMembers(cwd: string, base: string, members: readonly Reviewed[]) {
  const modules = [base, ...members.map(({ head }) => head)].flatMap((revision) =>
    markedModules(parseModules(reviewGitText(cwd, 'show', `${revision}:${modulesPath}`))),
  );
  const money = modules.filter(({ kinds }) => kinds.includes('money path'));
  const owners = new Map<string, number>();
  for (const { pullRequest, head, verdict } of members) {
    if (verdict !== 'primary-ready')
      throw new Error(
        `PR ${pullRequest} is recorded as ${verdict}. Only primary-ready changes land in a group`,
      );
    const changedFiles = changedPaths(cwd, base, head);
    const touch = reviewedModuleTouches({
      changedFiles,
      modules: money,
      trackedFiles: [],
      importsOf: () => [],
    }).find(({ kinds }) => kinds.includes('money path'));
    if (touch)
      throw new Error(
        `PR ${pullRequest} changes ${touch.file}, which touches money. It lands alone`,
      );
    for (const file of changedFiles) {
      const owner = owners.get(file);
      if (owner !== undefined)
        throw new Error(
          `PRs ${owner} and ${pullRequest} both change ${file}. They land separately`,
        );
      owners.set(file, pullRequest);
    }
  }
}

function readAhead(repo: string, pullRequest: number, base: string) {
  const { head, merged, openedAt } = readLiveComparison(repo, pullRequest);
  if (merged || openedAt === undefined) throw new Error(`PR ${pullRequest} is not open`);
  const { decision, recordId } = loadRecord(repo, pullRequest, openedAt);
  if (decision.base !== base || decision.head !== head)
    throw new Error(
      `The latest review decision for PR ${pullRequest} covers ${decision.base}..${decision.head}, not ${base}..${head}`,
    );
  return { pullRequest, head, verdict: decision.verdict, decisionRun: recordId };
}

export function recordGroup(
  cwd: string,
  repo: string,
  decision: ReviewDecision,
  request: GroupRequest,
): ReviewGroup {
  const { base } = decision;
  const ahead = request.ahead.map((pullRequest) => readAhead(repo, pullRequest, base));
  checkMembers(cwd, base, [...ahead, decision]);
  const tree = groupTree(
    cwd,
    base,
    ahead.map(({ head }) => head),
  );
  if (tree !== request.tree)
    throw new Error(
      `PRs ${request.ahead.join(', ')} on main ${base} make tree ${tree}, not the reviewed tree ${request.tree}`,
    );
  return {
    tree,
    ahead: ahead.map(({ pullRequest, head, decisionRun }) => ({ pullRequest, head, decisionRun })),
  };
}

export function confirmMembers(repo: string, { ahead }: ReviewGroup) {
  for (const { pullRequest, decisionRun } of ahead) {
    const { openedAt } = readLiveComparison(repo, pullRequest);
    const latest = observedRecord(repo, pullRequest, openedAt);
    if (latest?.id !== decisionRun)
      throw new Error(
        `The latest review decision for PR ${pullRequest}, queued ahead, is no longer run ${decisionRun} that this group was recorded with. Record the group again`,
      );
  }
}
