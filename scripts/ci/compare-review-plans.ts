import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { planChange, type ReviewPlan } from './review-plan.ts';

function matchArtifact(path: string, expected: ReviewPlan, source: string) {
  const actual: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `${source} plan differs from the protected replay for ${expected.base}..${expected.head}`,
    );
  }
}

export function compareReviewPlans(args: readonly string[]) {
  const [mode, repo, base, head, reviewedFile, prFile, candidate, queueFile] = args;
  if (
    !repo ||
    !base ||
    !head ||
    !reviewedFile ||
    !prFile ||
    !(
      (mode === 'pr' && args.length === 6) ||
      (mode === 'queue' && args.length === 8 && candidate && queueFile)
    )
  ) {
    throw new Error(
      'Usage: compare-review-plans.ts <pr|queue> <repo> <baseSHA> <prHeadSHA> <reviewed.json> <pr.json> [<candidateSHA> <queue.json>]',
    );
  }
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('Expected the full protected base SHA');
  const planner = execFileSync(
    'git',
    ['--no-replace-objects', '-C', repo, 'ls-tree', base, '--', 'scripts/ci/review-plan.ts'],
    { encoding: 'utf8' },
  );
  if (!/^100(?:644|755) blob [a-f0-9]{40}\tscripts\/ci\/review-plan\.ts\n$/.test(planner))
    throw new Error('The base has no protected change planner');
  const reviewed = planChange({ repo, base, head });
  matchArtifact(reviewedFile, reviewed, 'Reviewed');
  matchArtifact(prFile, reviewed, 'Pull request CI');

  if (mode === 'queue' && candidate && queueFile) {
    const queued = planChange({ repo, base, head: candidate });
    matchArtifact(queueFile, queued, 'Merge queue CI');
    if (queued.mergeBase !== base)
      throw new Error('The queue candidate is not based on the reviewed base');
    if (
      queued.wardenCount > reviewed.wardenCount ||
      queued.verificationDepth > reviewed.verificationDepth ||
      queued.checks.some((check) => !reviewed.checks.includes(check)) ||
      queued.models.some((model) => !reviewed.models.includes(model))
    ) {
      throw new Error('The queue candidate requires additional verification or review');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  compareReviewPlans(process.argv.slice(2));
  console.log('Plan comparison passed');
}
