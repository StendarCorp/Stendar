import { githubJson, readArtifact } from './review-artifacts.ts';
import { parseDecision } from './review-decision.ts';
import { latestRecord } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const history = (repo: string) =>
  'repos/' +
  repo +
  '/actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100';

export function currentRecord(repo: string, pullRequest: number) {
  return latestRecord(githubJson(history(repo)), repo, pullRequest);
}

export function loadRecord(repo: string, pullRequest: number) {
  const record = currentRecord(repo, pullRequest);
  const raw = readArtifact(repo, record.id, 'review-decision', 'review-decision.json');
  const decision = parseDecision(JSON.parse(raw.toString('utf8')));
  if (decision.base !== record.base || decision.pullRequest !== pullRequest)
    throw new Error('Decision does not match the recording workflow');
  return { decision, actor: record.actor, recordId: record.id };
}

export function hasRecord(repo: string, pullRequest: number) {
  const runs = fieldOf(githubJson(history(repo)), 'workflow_runs');
  if (!Array.isArray(runs)) throw new Error('Could not read review history');
  return runs.some(
    (run: unknown) => fieldOf(run, 'display_title') === 'Review coverage for PR ' + pullRequest,
  );
}
