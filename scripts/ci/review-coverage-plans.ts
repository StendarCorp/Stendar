import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReviewPlans } from './compare-review-plans.ts';
import type { ReviewDecision } from './review-decision.ts';
import { prPlan, readPrPlans } from './review-plan-evidence.ts';
import type { Candidate } from './review-run.ts';

export function reviewedHead(repo: string, run: number) {
  return prPlan(repo, run).head;
}

export function checkPlans(
  repo: string,
  decision: ReviewDecision,
  candidate?: Candidate & { readonly plan: Buffer; readonly main: string },
) {
  const { base, head, groupTree } = decision;
  const { current, original, identities } = readPrPlans(repo, decision);
  const directory = mkdtempSync(join(tmpdir(), 'coverage-'));
  try {
    const currentPath = join(directory, 'current.json');
    const originalPath = join(directory, 'original.json');
    writeFileSync(currentPath, current.contents);
    writeFileSync(originalPath, original.contents);
    const args = [candidate ? 'queue' : 'pr', process.cwd(), base, head, originalPath, currentPath];
    if (candidate) {
      const queuePath = join(directory, 'queue.json');
      writeFileSync(queuePath, candidate.plan);
      args.push(candidate.head, queuePath);
    }
    args.push('--reviewed', original.base, original.head);
    if (candidate) args.push('--queue-base', candidate.base, '--main', candidate.main);
    if (candidate && groupTree) args.push('--group-tree', groupTree);
    const { requiredPrProof } = compareReviewPlans(args);
    return {
      identities,
      count: original.count,
      reviewed: { base: original.base, head: original.head },
      needsFixProof: requiredPrProof !== undefined,
      fixProof: requiredPrProof,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
