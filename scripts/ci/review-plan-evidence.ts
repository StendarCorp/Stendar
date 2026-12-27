import { githubJson, verifiedArtifact } from './review-artifacts.ts';
import { fullSha, type ReviewDecision } from './review-decision.ts';
import { requireRun, UnavailableEvidence } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export function planArtifact(repo: string, id: number) {
  return verifiedArtifact(repo, id, 'stendar-review-plan', 'stendar-review-plan.json');
}

export function prPlan(repo: string, id: number) {
  const path = `repos/${repo}/actions/runs/${id}`;
  const run = githubJson(path);
  const identity = requireRun(run, repo, 'pull_request', 'ci.yml');
  if (identity.id !== id)
    throw new UnavailableEvidence('The CI run does not match the requested run');
  const { id: artifact, digest, contents } = planArtifact(repo, id);
  const plan: unknown = JSON.parse(contents.toString('utf8'));
  const base = fieldOf(plan, 'base');
  const head = fieldOf(plan, 'head');
  const count = fieldOf(plan, 'reviewerCount');
  if (!fullSha(base) || !fullSha(head))
    throw new UnavailableEvidence('Expected full plan base and head SHAs');
  if (fieldOf(run, 'head_sha') !== head)
    throw new Error('The CI run does not cover the reviewed head');
  if (count !== 1 && count !== 2) throw new UnavailableEvidence('Unknown reviewer count');
  return { contents, base, head, count, identity: { run: identity, artifact, digest } } as const;
}

export function readPrPlans(repo: string, decision: ReviewDecision) {
  const { prRun, reviewedRun = prRun, base, head } = decision;
  const current = prPlan(repo, prRun);
  if (current.base !== base || current.head !== head)
    throw new Error('The current PR plan does not cover the requested base and head');
  const original = reviewedRun === prRun ? current : prPlan(repo, reviewedRun);
  return {
    current,
    original,
    identities: { current: current.identity, original: original.identity },
  };
}
