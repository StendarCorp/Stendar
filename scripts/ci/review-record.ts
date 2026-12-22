import { githubJson, githubPages, readArtifact } from './review-artifacts.ts';
import {
  decisionNotice,
  parseDecision,
  parsePublishedDecision,
  positiveId,
  type PublishedDecision,
} from './review-decision.ts';
import {
  earlierRun,
  latestRecord,
  observeRecord,
  requireRun,
  UnavailableEvidence,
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

const rowsOf = (listing: unknown, name?: string): readonly unknown[] => {
  const rows = name === undefined ? listing : fieldOf(listing, name);
  return Array.isArray(rows) ? rows : [];
};

function publishedBy(repo: string, run: number): PublishedDecision {
  const jobs = rowsOf(
    githubJson(`repos/${repo}/actions/runs/${run}/attempts/1/jobs?per_page=100`),
    'jobs',
  );
  const job = fieldOf(jobs[0], 'id');
  if (
    jobs.length !== 1 ||
    !positiveId(job) ||
    fieldOf(jobs[0], 'run_id') !== run ||
    fieldOf(jobs[0], 'conclusion') !== 'success'
  )
    throw new UnavailableEvidence(`Expected one successful job in handoff check ${run}`);
  const notices = rowsOf(
    githubJson(`repos/${repo}/check-runs/${job}/annotations?per_page=100`),
  ).filter((notice) => fieldOf(notice, 'title') === decisionNotice);
  if (notices.length !== 1)
    throw new UnavailableEvidence(`Expected one published decision in handoff check ${run}`);
  try {
    return parsePublishedDecision(JSON.parse(String(fieldOf(notices[0], 'message'))));
  } catch {
    throw new UnavailableEvidence(`Handoff check ${run} published an invalid decision`);
  }
}

export function readyHandoff(
  repo: string,
  pullRequest: number,
  { base, head }: { readonly base: string; readonly head: string },
) {
  const pair = `PR ${pullRequest} at ${base}..${head}`;
  const requested = new RegExp(
    `^Review (?:handoff|prequeue) PR ${pullRequest} ${head} decision ([1-9]\\d*)$`,
  );
  const decisionIn = (row: unknown) => requested.exec(String(fieldOf(row, 'display_title')))?.[1];
  const latest = rowsOf(
    githubJson(
      `repos/${repo}/actions/workflows/review-handoff.yml/runs?event=workflow_dispatch&branch=main&per_page=100`,
    ),
    'workflow_runs',
  ).find(
    (row) =>
      decisionIn(row) !== undefined &&
      fieldOf(row, 'head_branch') === 'main' &&
      fieldOf(row, 'head_sha') === base,
  );
  if (!latest) throw new UnavailableEvidence(`No handoff check ran for ${pair}`);
  const { id } = requireRun(latest, repo, 'workflow_dispatch', 'review-handoff.yml');
  const published = publishedBy(repo, id);
  const { decision, decisionRun } = published;
  if (
    String(decisionRun) !== decisionIn(latest) ||
    decision.pullRequest !== pullRequest ||
    decision.base !== base ||
    decision.head !== head
  )
    throw new Error(`Handoff check ${id} published a decision for another comparison`);
  if (decision.verdict !== 'primary-ready' && decision.verdict !== 'both-ready')
    throw new Error(`Decision ${decisionRun} does not report ${pair} ready`);
  if (decision.reviewedRun !== undefined)
    throw new Error(`Decision ${decisionRun} carries a review of another comparison to ${pair}`);
  return { run: id, ...published };
}

export function observedRecord(repo: string, pullRequest: number, openedAt?: string) {
  return observeRecord(historyPage(repo), repo, pullRequest, openedAt);
}
