import { githubJson, readArtifact } from './review-artifacts.ts';
import { parseDecision, type ReviewDecision } from './review-decision.ts';
import { reviewGit, reviewGitText } from './review-git.ts';
import { latestRecord } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const counts = 'so this round counts toward the limit. Record it with the next round number';

function earlierRecord(listing: unknown, repo: string, pullRequest: number, running: number) {
  const runs = fieldOf(listing, 'workflow_runs');
  if (!Array.isArray(runs)) throw new Error('Could not read review history');
  const earlier: unknown[] = runs.filter(
    (run: unknown) =>
      fieldOf(run, 'display_title') === 'Review coverage for PR ' + pullRequest &&
      fieldOf(run, 'id') !== running,
  );
  if (earlier.some((run) => (fieldOf(run, 'conclusion') ?? null) === null))
    throw new Error(
      `An earlier decision for PR ${pullRequest} is still being recorded. Wait for it to finish before recording a refresh-only round`,
    );
  const recorded = earlier.filter((run) => fieldOf(run, 'conclusion') === 'success');
  if (recorded.length === 0)
    throw new Error(
      `No earlier decision for PR ${pullRequest} in the recent review history, ${counts}`,
    );
  return latestRecord({ workflow_runs: recorded }, repo, pullRequest);
}

function checkLatest(previous: ReviewDecision, decision: ReviewDecision, refreshOf: string) {
  const { pullRequest } = decision;
  if (previous.verdict !== 'primary-ready' && previous.verdict !== 'both-ready')
    throw new Error(
      `The latest decision for PR ${pullRequest} is ${previous.verdict}, not ready, ${counts}`,
    );
  if (previous.head !== refreshOf)
    throw new Error(
      `The latest decision for PR ${pullRequest} covers head ${previous.head}, not ${refreshOf}, ${counts}`,
    );
  if (previous.round !== decision.round || previous.goAhead !== decision.goAhead)
    throw new Error(
      `A refresh-only round keeps round ${previous.round}${previous.goAhead ? ' and its go-ahead note' : ''} from the latest decision for PR ${pullRequest}`,
    );
}

function succeeds<T>(read: () => T) {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function checkMerges(cwd: string, base: string, head: string, refreshOf: string) {
  const steps = (
    succeeds(() =>
      reviewGitText(cwd, 'rev-list', '--first-parent', '--parents', `${refreshOf}..${head}`),
    ) ?? ''
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '));
  if (steps.length === 0 || steps.at(-1)?.[1] !== refreshOf)
    throw new Error(`Head ${head} does not extend the last reviewed head ${refreshOf}, ${counts}`);
  for (const [commit, first, second, ...extra] of steps) {
    if (
      !commit ||
      !first ||
      !second ||
      extra.length > 0 ||
      succeeds(() => reviewGit(cwd, 'merge-base', '--is-ancestor', second, base)) === undefined
    )
      throw new Error(`Commit ${String(commit)} is not a merge of main, ${counts}`);
    const merged = succeeds(() => reviewGitText(cwd, 'merge-tree', '--write-tree', first, second));
    if (merged?.trim() !== reviewGitText(cwd, 'rev-parse', `${commit}^{tree}`).trim())
      throw new Error(`Merge ${commit} differs from a clean automatic merge of main, ${counts}`);
  }
  if (steps[0]?.[2] !== base)
    throw new Error(`Head ${head} does not merge the current main ${base}, ${counts}`);
}

export function checkRefresh(
  cwd: string,
  repo: string,
  decision: ReviewDecision,
  refreshOf: string,
  running: number,
) {
  const { pullRequest, base, head } = decision;
  const listing = githubJson(
    'repos/' +
      repo +
      '/actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100',
  );
  const record = earlierRecord(listing, repo, pullRequest, running);
  const raw = readArtifact(repo, record.id, 'review-decision', 'review-decision.json');
  const previous = parseDecision(JSON.parse(raw.toString('utf8')));
  if (previous.base !== record.base || previous.pullRequest !== pullRequest)
    throw new Error('Decision does not match the recording workflow');
  checkLatest(previous, decision, refreshOf);
  checkMerges(cwd, base, head, refreshOf);
}
