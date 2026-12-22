import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Schema } from 'effect';
import { verifiedRefreshProblem } from './main-refresh.ts';
import { fullSha } from './review-decision.ts';
import { repository } from './review-dispatch.ts';
import { reason } from './review-git.ts';
import { readyHandoff } from './review-record.ts';
import { fieldOf } from './unknown-fields.ts';

type Pair = { readonly base: string; readonly head: string };

export interface RefreshRequest {
  readonly summary: string;
  readonly pullRequest: number;
}

export type VerifiedRefresh =
  | { readonly kind: 'carried'; readonly verified: Pair; readonly handoff: number }
  | { readonly kind: 'refused'; readonly problem: string };

const fullRunSchema = Schema.Struct({
  base: Schema.String,
  head: Schema.String,
  comparison: Schema.String,
  merged: Schema.String,
  status: Schema.Literal('passed'),
  reason: Schema.Literal('full-verifier-passed'),
  evidence: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});

function readFullRun(summary: string, steps: readonly string[]): Pair {
  let run: typeof fullRunSchema.Type;
  try {
    run = Schema.decodeUnknownSync(fullRunSchema)(JSON.parse(readFileSync(summary, 'utf8')));
  } catch {
    throw new Error('The earlier summary does not record a passing full verifier run');
  }
  const { base, head, evidence } = run;
  if (!fullSha(base) || !fullSha(head) || run.comparison !== `${base}..${head}`)
    throw new Error('The earlier run did not verify one head that contains its base');
  if (run.merged !== head) throw new Error('The earlier run verified another tree than its head');
  const uncovered = steps.find((step) => !existsSync(evidence[step] ?? ''));
  if (uncovered) throw new Error(`The earlier run has no ${uncovered} evidence`);
  let endStates: unknown;
  try {
    endStates = JSON.parse(readFileSync(join(evidence.verifier ?? '', 'manifest.json'), 'utf8'));
  } catch {
    throw new Error('The end-state manifest of the earlier run cannot be read');
  }
  if (fieldOf(endStates, 'result') !== 'passed')
    throw new Error('The end states of the earlier run did not pass');
  return { base, head };
}

export function carryVerification(
  cwd: string,
  current: Pair,
  { summary, pullRequest }: RefreshRequest,
  steps: readonly string[],
): VerifiedRefresh {
  try {
    const verified = readFullRun(summary, steps);
    const problem = verifiedRefreshProblem(cwd, verified, current);
    if (problem) return { kind: 'refused', problem };
    return {
      kind: 'carried',
      verified,
      handoff: readyHandoff(repository, pullRequest, verified),
    };
  } catch (error) {
    return { kind: 'refused', problem: reason(error) };
  }
}
