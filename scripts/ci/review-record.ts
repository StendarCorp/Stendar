import { githubJson, githubPages, readArtifact } from './review-artifacts.ts';
import { parseDecision } from './review-decision.ts';
import {
  earlierRun,
  latestRecord,
  observeRecord,
  runIdentity,
  type ReviewRecord,
} from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const history = (repo: string) =>
  'repos/' +
  repo +
  '/actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100';

const historyPage = (repo: string) => githubPages(history(repo));

export function earlierDecisionRun(repo: string, pullRequest: number, running: number) {
  return earlierRun(historyPage(repo), repo, pullRequest, running);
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

export function readyHandoff(
  repo: string,
  pullRequest: number,
  { base, head }: { readonly base: string; readonly head: string },
) {
  const listing = githubJson(
    `repos/${repo}/actions/workflows/review-handoff.yml/runs?event=workflow_dispatch&branch=main&per_page=100`,
  );
  const runs = fieldOf(listing, 'workflow_runs');
  const title = new RegExp(
    `^Review (?:handoff|prequeue) PR ${pullRequest} ${head} decision [1-9]\\d*$`,
  );
  const passed = (Array.isArray(runs) ? (runs as unknown[]) : []).find(
    (run) =>
      title.test(String(fieldOf(run, 'display_title'))) &&
      fieldOf(run, 'head_branch') === 'main' &&
      fieldOf(run, 'head_sha') === base &&
      fieldOf(run, 'status') === 'completed' &&
      fieldOf(run, 'conclusion') === 'success' &&
      runIdentity(run, repo, 'workflow_dispatch', 'review-handoff.yml'),
  );
  if (!passed) throw new Error(`No handoff check passed for PR ${pullRequest} at ${base}..${head}`);
  return Number(fieldOf(passed, 'id'));
}

export function observedRecord(repo: string, pullRequest: number, openedAt?: string) {
  return observeRecord(historyPage(repo), repo, pullRequest, openedAt);
}
