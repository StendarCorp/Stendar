import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { githubJson, githubPages, githubReadTimeoutMs } from './review-artifacts.ts';
import { positiveId } from './review-decision.ts';
import {
  type Candidate,
  completeRows,
  knownConclusion,
  runPages,
  type HistoryRun,
  requireRun,
  runIdentity,
  timeOf,
} from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export const repository = 'StendarCorp/Stendar';
type Workflow = 'review-coverage.yml' | 'review-handoff.yml' | 'merge-queue.yml';

function post(path: string, body: unknown): unknown {
  const result = execFileSync('gh', ['api', '--method', 'POST', path, '--input', '-'], {
    env: { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN },
    input: JSON.stringify(body),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: githubReadTimeoutMs,
  });
  return JSON.parse(result);
}

export function dispatch(workflow: Workflow, inputs: Readonly<Record<string, string>>) {
  const path = `repos/${repository}/actions/workflows/${workflow}/dispatches`;
  let id: unknown;
  try {
    id = fieldOf(post(path, { ref: 'main', return_run_details: true, inputs }), 'workflow_run_id');
  } catch {
    throw new Error(`Unknown ${workflow} dispatch outcome. Reconcile before retrying.`);
  }
  if (!positiveId(id)) throw new Error(`Missing ${workflow} run ID. Reconcile before retrying.`);
  process.stderr.write(`${workflow} https://github.com/${repository}/actions/runs/${id}\n`);
  return id;
}

const query = `query($owner:String!, $name:String!, $number:Int!) {
  viewer { login }
  repository(owner:$owner,name:$name) {
    ref(qualifiedName:"refs/heads/main") { target { oid } }
    pullRequest(number:$number) {
      number createdAt state baseRefName headRefOid mergeQueueEntry { id }
    }
  }
}`;

export function liveComparison(pullRequest: number, base: string, head: string) {
  const [owner, name] = repository.split('/');
  const response = post('graphql', { query, variables: { owner, name, number: pullRequest } });
  const data = fieldOf(response, 'data');
  const actor = fieldOf(fieldOf(data, 'viewer'), 'login');
  const repo = fieldOf(data, 'repository');
  const pull = fieldOf(repo, 'pullRequest');
  const main = fieldOf(fieldOf(repo, 'ref'), 'target');
  const openedAt = fieldOf(pull, 'createdAt');
  if (
    fieldOf(response, 'errors') !== undefined ||
    fieldOf(pull, 'number') !== pullRequest ||
    typeof actor !== 'string' ||
    !actor ||
    typeof openedAt !== 'string' ||
    !Number.isFinite(Date.parse(openedAt))
  )
    throw new Error(`Could not confirm PR ${pullRequest} and the current account`);
  if (fieldOf(pull, 'state') !== 'OPEN' || fieldOf(pull, 'baseRefName') !== 'main')
    throw new Error(`Expected open PR ${pullRequest} into main`);
  if (fieldOf(main, 'oid') !== base)
    throw new Error(`Main has moved or cannot be confirmed at ${base}`);
  if (fieldOf(pull, 'headRefOid') !== head)
    throw new Error(`PR ${pullRequest} has moved or cannot be confirmed at ${head}`);
  if (fieldOf(pull, 'mergeQueueEntry') !== null)
    throw new Error(`PR ${pullRequest} may already be queued. Reconcile before retrying.`);
  return { actor, openedAt };
}

function successful(value: unknown) {
  return fieldOf(value, 'status') === 'completed' && fieldOf(value, 'conclusion') === 'success';
}

function requireHandoffJob(path: string, id: number) {
  const listing = githubJson(path + '/attempts/1/jobs?per_page=100');
  const jobs = completeRows(listing, 'jobs', `The job list of run ${id}`);
  const observer = jobs.length === 1 ? jobs[0] : undefined;
  const job = observer?.row;
  const steps = fieldOf(job, 'steps');
  const checks = Array.isArray(steps)
    ? steps.filter((step: unknown) => fieldOf(step, 'name') === 'Observe the review decision')
    : [];
  if (
    !observer ||
    fieldOf(job, 'run_id') !== id ||
    fieldOf(job, 'name') !== 'check / observe' ||
    !successful(job) ||
    checks.length !== 1 ||
    !successful(checks[0])
  )
    throw new Error(`Run ${id} lacks a successful observer job and step on attempt 1`);
  return observer.id;
}

export type CheckPurpose = 'handoff' | 'prequeue';

function checkTitle(purpose: CheckPurpose, pullRequest: number, head: string, decision: number) {
  return `Review ${purpose} PR ${pullRequest} ${head} decision ${decision}`;
}

type RunIdentity = ReturnType<typeof requireRun>;

function deliveryEvidence(
  repo: string,
  row: unknown,
  identity: RunIdentity,
  purpose: CheckPurpose,
) {
  const { id } = identity;
  const sequence = fieldOf(row, 'run_number');
  if (!positiveId(sequence)) throw new Error(`Invalid ${purpose} number for run ${id}`);
  const at = timeOf(fieldOf(row, purpose === 'handoff' ? 'updated_at' : 'created_at'));
  if (at === undefined) throw new Error(`Invalid ${purpose} timestamp for run ${id}`);
  const job = requireHandoffJob(`repos/${repo}/actions/runs/${id}`, id);
  return { ...identity, sequence, job, at };
}

export type DeliveryEvidence = ReturnType<typeof deliveryEvidence>;

export function currentDelivery(
  repo: string,
  comparison: Candidate,
  decision: number | undefined,
  openedAt: string,
) {
  if (!decision) throw new Error('No decision to check before queue entry');
  const { pullRequest, base, head } = comparison;
  const path = `repos/${repo}/actions/workflows/review-handoff.yml/runs?event=workflow_dispatch&branch=main&per_page=100`;
  const handoffTitle = checkTitle('handoff', pullRequest, head, decision);
  const prequeueTitle = checkTitle('prequeue', pullRequest, head, decision);
  const check = (run: HistoryRun, purpose: CheckPurpose) => {
    const { id, row } = run;
    const identity = requireRun(row, repo, 'workflow_dispatch', 'review-handoff.yml');
    if (
      id === decision ||
      fieldOf(row, 'head_branch') !== 'main' ||
      fieldOf(row, 'head_sha') !== base
    )
      throw new Error(`Run ${id} does not confirm ${purpose} on main at ${base}`);
    return deliveryEvidence(repo, row, identity, purpose);
  };
  const history = 'Delivery checks';
  let prequeue: DeliveryEvidence | undefined;
  let earliest: DeliveryEvidence | undefined;
  for (const page of runPages(githubPages(path), history, pullRequest, openedAt)) {
    const matching = page.filter(({ title }) => title === handoffTitle || title === prequeueTitle);
    for (const { id, row } of matching) knownConclusion(row, history, id);
    for (const run of matching) {
      if (run.title === prequeueTitle) {
        const attempt = check(run, 'prequeue');
        prequeue ??= attempt;
        if (!earliest || attempt.at < earliest.at) earliest = attempt;
        continue;
      }
      const handoff = check(run, 'handoff');
      if (earliest && handoff.at >= earliest.at)
        throw new Error(
          `Prequeue check ${earliest.id} must follow successful handoff ${handoff.id}`,
        );
      return { handoff, prequeue };
    }
  }
  throw new Error(`Missing handoff check for PR ${pullRequest} at ${head} on decision ${decision}`);
}

export function requireDeliveryChecks(...target: Parameters<typeof currentDelivery>) {
  const { handoff, prequeue } = currentDelivery(...target);
  if (!prequeue) throw new Error(`Missing prequeue check after handoff ${handoff.id}`);
  return { handoff, prequeue };
}

const pending = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

async function awaitSuccessfulRun<T>(
  workflow: Exclude<Workflow, 'merge-queue.yml'>,
  id: number,
  base: string,
  title: string,
  confirm: (row: unknown, identity: RunIdentity) => T,
) {
  const path = `repos/${repository}/actions/runs/${id}`;
  const deadline = performance.now() + 20 * 60_000;
  while (performance.now() < deadline) {
    const run = githubJson(path);
    const identity = runIdentity(run, repository, 'workflow_dispatch', workflow);
    if (
      identity?.id !== id ||
      fieldOf(run, 'head_branch') !== 'main' ||
      fieldOf(run, 'head_sha') !== base ||
      fieldOf(run, 'display_title') !== title
    )
      throw new Error(`Run ${id} does not match the expected first dispatch on main for ${title}`);
    if (successful(run)) {
      const result = confirm(run, identity);
      if (performance.now() >= deadline) break;
      return result;
    }
    const status = fieldOf(run, 'status');
    if (typeof status !== 'string' || !pending.has(status) || fieldOf(run, 'conclusion') !== null)
      throw new Error(`Run ${id} did not pass. Inspect its results before continuing.`);
    await sleep(Math.min(5000, Math.max(0, deadline - performance.now())));
  }
  throw new Error(`Timed out waiting for run ${id}. Reconcile before retrying.`);
}

export function verifyDecisionRun(id: number, base: string, pullRequest: number) {
  return awaitSuccessfulRun(
    'review-coverage.yml',
    id,
    base,
    `Review coverage for PR ${pullRequest}`,
    () => undefined,
  );
}

export function verifyCheck(
  { decision, recordId }: { decision: Candidate; recordId: number },
  purpose: CheckPurpose,
  id: number,
) {
  const title = checkTitle(purpose, decision.pullRequest, decision.head, recordId);
  return awaitSuccessfulRun('review-handoff.yml', id, decision.base, title, (row, identity) =>
    deliveryEvidence(repository, row, identity, purpose),
  );
}
