import { githubJson, githubPages, readArtifact } from './review-artifacts.ts';
import { parseDecision } from './review-decision.ts';
import {
  earlierRun,
  finishedAs,
  latestRecord,
  observeRecord,
  onlyJobStep,
  type ReviewRecord,
} from './review-run.ts';

const history = (repo: string) =>
  'repos/' +
  repo +
  '/actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100';

const historyPage = (repo: string) => githubPages(history(repo));

export const refusedPassStep = 'Confirm that a refused pass wrote no decision';

function refusedPass(repo: string, id: number) {
  const jobs = githubJson(`repos/${repo}/actions/runs/${id}/attempts/1/jobs?per_page=100`);
  const found = onlyJobStep(jobs, id, 'observe', refusedPassStep);
  return (
    found !== undefined && finishedAs(found.job, 'failure') && finishedAs(found.step, 'success')
  );
}

export function earlierDecisionRun(repo: string, pullRequest: number, running: number) {
  return earlierRun(historyPage(repo), repo, pullRequest, running, (id) => refusedPass(repo, id));
}

export function currentRecord(repo: string, pullRequest: number, openedAt?: string) {
  return latestRecord(historyPage(repo), repo, pullRequest, openedAt);
}

export function loadRecord(repo: string, pullRequest: number, openedAt?: string) {
  return readDecision(repo, pullRequest, currentRecord(repo, pullRequest, openedAt));
}

export function readDecision(repo: string, pullRequest: number, record: ReviewRecord) {
  const raw = readArtifact(repo, record.id, 'review-decision', 'review-decision.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('The review-decision.json file is not valid JSON');
  }
  const decision = parseDecision(parsed);
  if (decision.base !== record.base || decision.pullRequest !== pullRequest)
    throw new Error('Decision does not match the recording workflow');
  return { decision, actor: record.actor, recordId: record.id, record };
}

export function observedRecord(repo: string, pullRequest: number, openedAt?: string) {
  return observeRecord(historyPage(repo), repo, pullRequest, openedAt);
}
