import { readFileSync } from 'node:fs';
import { Schema } from 'effect';
import { mainMergeProblem, verifiedRefreshProblem } from './main-refresh.ts';
import {
  parseReviewFixProof,
  requireReviewFixProof,
  reviewProofSchema,
  type FixProofComparison,
} from './prove-fix.ts';
import { fullSha } from './review-decision.ts';
import { repository } from './review-dispatch.ts';
import { reason } from './review-git.ts';
import { readyHandoff } from './review-record.ts';

type Pair = { readonly base: string; readonly head: string };

export interface RefreshRequest {
  readonly summary: string;
  readonly pullRequest: number;
}

export type VerifiedRefresh =
  | {
      readonly kind: 'carried';
      readonly verified: Pair;
      readonly ready: ReturnType<typeof readyHandoff>;
      readonly fixProof: typeof reviewProofSchema.Type | null;
    }
  | { readonly kind: 'refused'; readonly problem: string };

const fullRunSchema = Schema.Struct({
  base: Schema.String,
  head: Schema.String,
  status: Schema.Literal('passed'),
  reason: Schema.Literal('full-verifier-passed'),
  reviewFixProof: Schema.NullOr(reviewProofSchema),
});

function readFullRun(path: string) {
  let run: typeof fullRunSchema.Type;
  try {
    run = Schema.decodeUnknownSync(fullRunSchema)(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw new Error('The earlier summary does not record a passing full verifier run');
  }
  if (!fullSha(run.base) || !fullSha(run.head))
    throw new Error('The earlier summary does not name full commit SHAs');
  return run;
}

export function requireRefreshedFixProof(input: FixProofComparison, json: string) {
  const { base, head } = parseReviewFixProof(json);
  if (base === input.base && head === input.head) return requireReviewFixProof(input, json);
  const { cwd } = input;
  const problem =
    fullSha(base) && fullSha(head)
      ? verifiedRefreshProblem(cwd, { base, head }, input)
      : 'It names no full commit SHAs';
  if (problem) throw new Error(`The fix proof covers different commits. ${problem}`);
  return requireReviewFixProof({ cwd, base, head, comparison: `${base}...${head}` }, json);
}

export function carryVerification(
  cwd: string,
  current: Pair,
  { summary, pullRequest }: RefreshRequest,
  needsFixProof: boolean,
): VerifiedRefresh {
  try {
    const { base, head, reviewFixProof: fixProof } = readFullRun(summary);
    const verified = { base, head };
    const problem = verifiedRefreshProblem(cwd, verified, current);
    if (problem) return { kind: 'refused', problem };
    if (needsFixProof)
      requireReviewFixProof(
        { cwd, ...verified, comparison: `${base}...${head}` },
        JSON.stringify(fixProof),
      );
    const ready = readyHandoff(repository, pullRequest);
    const unreviewed =
      ready.head === current.head
        ? undefined
        : mainMergeProblem(cwd, current.base, current.head, ready.head);
    if (unreviewed)
      return {
        kind: 'refused',
        problem: `The latest review of PR ${pullRequest} does not cover this change: ${unreviewed}`,
      };
    return { kind: 'carried', verified, ready, fixProof };
  } catch (error) {
    return { kind: 'refused', problem: reason(error) };
  }
}
