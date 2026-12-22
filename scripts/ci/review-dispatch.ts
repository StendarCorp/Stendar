import { setTimeout as sleep } from 'node:timers/promises';

import { github, GitHubFailure, githubJson, githubPages } from './review-artifacts.ts';
import { positiveId } from './review-decision.ts';
import { finishedAs, onlyJobStep, runIdentity } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export const repository = 'StendarCorp/Stendar';
type Workflow = 'review-coverage.yml' | 'review-handoff.yml' | 'merge-queue.yml';

export function dispatch(workflow: Workflow, inputs: Readonly<Record<string, string>>) {
  const path = `repos/${repository}/actions/workflows/${workflow}/dispatches`;
  let id: unknown;
  try {
    const run = github('POST', path, { ref: 'main', return_run_details: true, inputs });
    id = fieldOf(JSON.parse(run.toString('utf8')), 'workflow_run_id');
  } catch (error) {
    const cause = error instanceof GitHubFailure ? ` ${error.message}.` : '';
    throw new Error(`Unknown ${workflow} dispatch outcome. Reconcile before retrying.${cause}`, {
      cause: error,
    });
  }
  if (!positiveId(id)) throw new Error(`Missing ${workflow} run ID. Reconcile before retrying.`);
  process.stderr.write(`${workflow} https://github.com/${repository}/actions/runs/${id}\n`);
  return id;
}

const eventPages = 10;

function mayBeQueued(pullRequest: number) {
  const read = githubPages(`repos/${repository}/issues/${pullRequest}/events?per_page=100`);
  let latest = { id: 0, queued: false };
  for (let page = 1; page <= eventPages; page += 1) {
    const events = read(page);
    if (!Array.isArray(events)) return true;
    for (const entry of events as unknown[]) {
      const id = fieldOf(entry, 'id');
      const event = fieldOf(entry, 'event');
      if (!positiveId(id) || typeof event !== 'string') return true;
      if (/^(?:added_to|removed_from)_merge_queue$/.test(event) && id > latest.id)
        latest = { id, queued: event === 'added_to_merge_queue' };
    }
    if (events.length < 100) return latest.queued;
  }
  return true;
}

export function liveComparison(pullRequest: number, base: string, head: string) {
  const actor = fieldOf(githubJson('user'), 'login');
  const pull = githubJson(`repos/${repository}/pulls/${pullRequest}`);
  const openedAt = fieldOf(pull, 'created_at');
  if (
    fieldOf(pull, 'number') !== pullRequest ||
    typeof actor !== 'string' ||
    !actor ||
    typeof openedAt !== 'string' ||
    !Number.isFinite(Date.parse(openedAt))
  )
    throw new Error(`Could not confirm PR ${pullRequest} and the current account`);
  if (fieldOf(pull, 'state') !== 'open' || fieldOf(fieldOf(pull, 'base'), 'ref') !== 'main')
    throw new Error(`Expected open PR ${pullRequest} into main`);
  if (fieldOf(githubJson(`repos/${repository}/commits/main`), 'sha') !== base)
    throw new Error(`Main has moved or cannot be confirmed at ${base}`);
  if (fieldOf(fieldOf(pull, 'head'), 'sha') !== head)
    throw new Error(`PR ${pullRequest} has moved or cannot be confirmed at ${head}`);
  if (mayBeQueued(pullRequest))
    throw new Error(`PR ${pullRequest} may already be queued. Reconcile before retrying.`);
  return { actor, openedAt };
}

function requireHandoffJob(path: string, id: number) {
  const listing = githubJson(path + '/attempts/1/jobs?per_page=100');
  const found = onlyJobStep(listing, id, 'check / observe', 'Observe the review decision');
  if (!found || !finishedAs(found.job, 'success') || !finishedAs(found.step, 'success'))
    throw new Error(`Run ${id} lacks a successful observer job and step on attempt 1`);
}

const detailsWithinMs = 60_000;
const pending = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

export async function awaitSuccessfulRun(
  workflow: Exclude<Workflow, 'merge-queue.yml'>,
  id: number,
  base: string,
  title: string,
) {
  const path = `repos/${repository}/actions/runs/${id}`;
  const started = performance.now();
  const deadline = started + 20 * 60_000;
  while (performance.now() < deadline) {
    const run = githubJson(path);
    const status = fieldOf(run, 'status');
    const matches =
      typeof status === 'string' &&
      runIdentity(run, repository, 'workflow_dispatch', workflow)?.id === id &&
      fieldOf(run, 'head_branch') === 'main' &&
      fieldOf(run, 'head_sha') === base &&
      fieldOf(run, 'display_title') === title;
    if (!matches && (status === 'completed' || performance.now() - started >= detailsWithinMs))
      throw new Error(`Run ${id} does not match the expected first dispatch on main for ${title}`);
    if (matches && finishedAs(run, 'success')) {
      if (workflow === 'review-handoff.yml') requireHandoffJob(path, id);
      if (performance.now() >= deadline) break;
      return;
    }
    if (matches && (!pending.has(status) || fieldOf(run, 'conclusion') !== null))
      throw new Error(`Run ${id} did not pass. Inspect its results before continuing.`);
    await sleep(Math.min(matches ? 5000 : 1000, Math.max(0, deadline - performance.now())));
  }
  throw new Error(`Timed out waiting for run ${id}. Reconcile before retrying.`);
}
