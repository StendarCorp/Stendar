import { githubJson, readArtifact } from './review-artifacts.ts';
import { parseDecision } from './review-decision.ts';
import { latestRecord } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const history = (repo: string) =>
  'repos/' +
  repo +
  '/actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100';

const historyPage = 100;
const historyPages = 10;
const forPullRequest = (pullRequest: number) => (run: unknown) =>
  fieldOf(run, 'display_title') === 'Review coverage for PR ' + pullRequest;

export function recordRuns(repo: string, pullRequest: number, openedAt: string | undefined) {
  const opened = openedAt === undefined ? Number.NaN : Date.parse(openedAt);
  const pages = openedAt === undefined ? 1 : historyPages;
  let read = 0;
  for (let page = 1; page <= pages; page += 1) {
    const listing = githubJson(history(repo) + (page === 1 ? '' : '&page=' + page));
    const runs = fieldOf(listing, 'workflow_runs');
    if (!Array.isArray(runs)) throw new Error('Could not read review history');
    const matching: unknown[] = runs.filter(forPullRequest(pullRequest));
    if (matching.length > 0 || pages === 1) return matching;
    read += runs.length;
    const total = fieldOf(listing, 'total_count');
    if (runs.length < historyPage) {
      if (typeof total !== 'number' || read < total) break;
      return matching;
    }
    const oldest = fieldOf(runs.at(-1), 'created_at');
    if (typeof oldest === 'string' && Date.parse(oldest) < opened) return matching;
  }
  throw new Error(
    `Review history could not be read back to when PR ${pullRequest} opened. Record a new review decision for it`,
  );
}

export function currentRecord(repo: string, pullRequest: number, openedAt?: string) {
  return latestRecord(
    { workflow_runs: recordRuns(repo, pullRequest, openedAt) },
    repo,
    pullRequest,
  );
}

export function readDecision(
  repo: string,
  record: ReturnType<typeof latestRecord>,
  pullRequest: number,
) {
  const raw = readArtifact(repo, record.id, 'review-decision', 'review-decision.json');
  const decision = parseDecision(JSON.parse(raw.toString('utf8')));
  if (decision.base !== record.base || decision.pullRequest !== pullRequest)
    throw new Error('Decision does not match the recording workflow');
  return decision;
}

export function loadRecord(repo: string, pullRequest: number, openedAt?: string) {
  const record = currentRecord(repo, pullRequest, openedAt);
  return {
    decision: readDecision(repo, record, pullRequest),
    actor: record.actor,
    recordId: record.id,
  };
}

export function hasRecord(repo: string, pullRequest: number, openedAt?: string) {
  return recordRuns(repo, pullRequest, openedAt).length > 0;
}
