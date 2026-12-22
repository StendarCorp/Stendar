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

const handoffTitle =
  /^Review (?:handoff|prequeue) PR ([1-9]\d*) ([a-f0-9]{40}) decision ([1-9]\d*)$/;

export function readyHandoff(repo: string, pullRequest: number) {
  const { id: decision } = currentRecord(repo, pullRequest);
  const runs = fieldOf(
    githubJson(
      `repos/${repo}/actions/workflows/review-handoff.yml/runs?event=workflow_dispatch&branch=main&per_page=100`,
    ),
    'workflow_runs',
  );
  for (const run of Array.isArray(runs) ? (runs as unknown[]) : []) {
    const [, number, head, decided] =
      handoffTitle.exec(String(fieldOf(run, 'display_title'))) ?? [];
    const identity = runIdentity(run, repo, 'workflow_dispatch', 'review-handoff.yml');
    if (
      head &&
      Number(number) === pullRequest &&
      Number(decided) === decision &&
      identity &&
      fieldOf(run, 'head_branch') === 'main' &&
      fieldOf(run, 'status') === 'completed' &&
      fieldOf(run, 'conclusion') === 'success'
    )
      return { head, decision, handoff: identity.id };
  }
  throw new Error(
    `No handoff check passed for PR ${pullRequest} under its latest decision ${decision}`,
  );
}

export function observedRecord(repo: string, pullRequest: number, openedAt?: string) {
  return observeRecord(historyPage(repo), repo, pullRequest, openedAt);
}
