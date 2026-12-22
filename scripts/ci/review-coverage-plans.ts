import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReviewPlans } from './compare-review-plans.ts';
import { githubJson, readArtifact } from './review-artifacts.ts';
import { fullSha, type ReviewDecision } from './review-decision.ts';
import { requireRun, UnavailableEvidence, type Candidate } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const text = (value: unknown) => typeof value === 'string' && value.trim() !== '';

function planArtifact(repo: string, id: number) {
  return readArtifact(repo, id, 'stendar-review-plan', 'stendar-review-plan.json');
}

function prPlan(repo: string, id: number, directory: string) {
  const path = `repos/${repo}/actions/runs/${id}`;
  const run = githubJson(path);
  if (requireRun(run, repo, 'pull_request', 'ci.yml').id !== id)
    throw new UnavailableEvidence('The CI run does not match the requested run');
  const entries = fieldOf(githubJson(path + '/jobs?per_page=100'), 'jobs');
  const planning = Array.isArray(entries)
    ? entries.filter(
        (job: unknown) => fieldOf(job, 'name') === 'Plan change verification and review',
      )
    : [];
  if (!planning.some((job: unknown) => fieldOf(job, 'conclusion') === 'success')) {
    const finished = planning.filter(
      (job: unknown) => fieldOf(job, 'status') === 'completed' && text(fieldOf(job, 'conclusion')),
    );
    if (!finished.length || finished.length !== planning.length)
      throw new UnavailableEvidence(
        'Missing successful PR planning job: it is not listed or has not finished',
      );
    throw new Error('Missing successful PR planning job');
  }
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

export function checkPlans(repo: string, decision: ReviewDecision, candidate?: Candidate) {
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
    if (candidate) args.push('--queue-base', candidate.base);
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
