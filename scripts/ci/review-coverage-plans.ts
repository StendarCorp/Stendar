import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReviewPlans } from './compare-review-plans.ts';
import { githubJson, readArtifact } from './review-artifacts.ts';
import { fullSha, type ReviewDecision } from './review-decision.ts';
import {
  completeRows,
  filled,
  knownConclusion,
  requireRun,
  UnavailableEvidence,
  type Candidate,
} from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const planJob = 'Plan change verification and review';
export const planStep = 'Save the plan';

type Entry = { readonly row: unknown; readonly conclusion: unknown };

function named(entries: readonly Entry[], name: string, what: string) {
  if (entries.some(({ row }) => !filled(fieldOf(row, 'name'))))
    throw new UnavailableEvidence(`${what} lists an entry without a name`);
  const matching = entries.filter(({ row }) => fieldOf(row, 'name') === name);
  if (matching.length > 1)
    throw new Error(`${what} lists "${name}" more than once, so its plan is unknown`);
  return matching[0];
}

function planningJob(repo: string, id: number) {
  const listing = githubJson(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`);
  const jobs = completeRows(listing, 'jobs', `The job list of CI run ${id}`);
  if (jobs.some(({ row }) => fieldOf(row, 'run_id') !== id))
    throw new UnavailableEvidence(`The job list of CI run ${id} holds a job of another run`);
  return named(jobs, planJob, `CI run ${id}`);
}

export function planSaved(repo: string, id: number) {
  const planning = planningJob(repo, id);
  if (planning === undefined) return false;
  const what = `The planning job of CI run ${id}`;
  const steps = fieldOf(planning.row, 'steps');
  const entries = (Array.isArray(steps) ? steps : []).map((row: unknown) => ({
    row,
    conclusion: knownConclusion(row, `The step list of ${what}`, id),
  }));
  const saved = named(entries, planStep, what)?.conclusion;
  for (const conclusion of [planning.conclusion, saved])
    if (typeof conclusion === 'string' && conclusion !== 'success')
      throw new Error(`Merge group CI run ${id} did not plan the candidate successfully`);
  const running = fieldOf(planning.row, 'status') === 'in_progress';
  return saved === 'success' && (running || planning.conclusion === 'success');
}

function planArtifact(repo: string, id: number) {
  return readArtifact(repo, id, 'stendar-review-plan', 'stendar-review-plan.json');
}

function prPlan(repo: string, id: number, directory: string) {
  const path = `repos/${repo}/actions/runs/${id}`;
  const run = githubJson(path);
  if (requireRun(run, repo, 'pull_request', 'ci.yml').id !== id)
    throw new UnavailableEvidence('The CI run does not match the requested run');
  const planning = planningJob(repo, id);
  if (planning?.conclusion !== 'success')
    throw typeof planning?.conclusion === 'string'
      ? new Error('Missing successful PR planning job')
      : new UnavailableEvidence(
          'Missing successful PR planning job: it is not listed or has not finished',
        );
  const artifact = planArtifact(repo, id);
  const plan: unknown = JSON.parse(artifact.toString('utf8'));
  const base = fieldOf(plan, 'base');
  const head = fieldOf(plan, 'head');
  const count = fieldOf(plan, 'reviewerCount');
  if (!fullSha(base) || !fullSha(head))
    throw new UnavailableEvidence('Expected full plan base and head SHAs');
  if (fieldOf(run, 'head_sha') !== head)
    throw new Error('The CI run does not cover the reviewed head');
  if (count !== 1 && count !== 2) throw new UnavailableEvidence('Unknown reviewer count');
  const file = join(directory, `${id}.json`);
  writeFileSync(file, artifact);
  return { file, base, head, count } as const;
}

export function reviewedHead(repo: string, run: number) {
  const directory = mkdtempSync(join(tmpdir(), 'coverage-'));
  try {
    return prPlan(repo, run, directory).head;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function checkPlans(
  repo: string,
  decision: ReviewDecision,
  candidate?: Candidate & { readonly main: string },
) {
  const { prRun, reviewedRun = prRun, base, head, groupTree } = decision;
  const directory = mkdtempSync(join(tmpdir(), 'coverage-'));
  try {
    const current = prPlan(repo, prRun, directory);
    if (current.base !== base || current.head !== head)
      throw new Error('The current PR plan does not cover the requested base and head');
    const original = reviewedRun === prRun ? current : prPlan(repo, reviewedRun, directory);
    const args = [
      candidate ? 'queue' : 'pr',
      process.cwd(),
      base,
      head,
      original.file,
      current.file,
    ];
    if (candidate) {
      const queuePath = join(directory, 'queue.json');
      writeFileSync(queuePath, planArtifact(repo, candidate.run));
      args.push(candidate.head, queuePath);
    }
    args.push('--reviewed', original.base, original.head);
    if (candidate) args.push('--queue-base', candidate.base, '--main', candidate.main);
    if (candidate && groupTree) args.push('--group-tree', groupTree);
    const { requiredPrProof } = compareReviewPlans(args);
    return {
      count: original.count,
      reviewed: { base: original.base, head: original.head },
      needsFixProof: requiredPrProof !== undefined,
      fixProof: requiredPrProof,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
