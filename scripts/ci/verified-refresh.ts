import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Schema } from 'effect';
import { verifiedRefreshProblem } from './main-refresh.ts';
import { fullSha } from './review-decision.ts';
import { repository } from './review-dispatch.ts';
import { reason } from './review-git.ts';
import { readyHandoff } from './review-record.ts';
import { fieldOf } from './unknown-fields.ts';

type Pair = { readonly base: string; readonly head: string };

type Evidence = Readonly<Record<string, string | null>>;

export type EvidenceDigests = Readonly<Record<string, string>>;

export interface RefreshRequest {
  readonly summary: string;
  readonly pullRequest: number;
}

export interface RefreshedChecks {
  readonly steps: readonly string[];
  readonly selectsIntegration: boolean;
}

export type VerifiedRefresh =
  | {
      readonly kind: 'carried';
      readonly verified: Pair;
      readonly handoff: ReturnType<typeof readyHandoff>;
      readonly evidence: Evidence;
      readonly digests: EvidenceDigests;
    }
  | { readonly kind: 'refused'; readonly problem: string };

const fullRunSchema = Schema.Struct({
  base: Schema.String,
  head: Schema.String,
  comparison: Schema.String,
  merged: Schema.String,
  status: Schema.Literal('passed'),
  reason: Schema.Literal('full-verifier-passed'),
  evidence: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  digests: Schema.Record(Schema.String, Schema.String),
});

const sha256 = (content: Buffer | string) => createHash('sha256').update(content).digest('hex');

function digestOf(path: string): string {
  if (!statSync(path).isDirectory()) return sha256(readFileSync(path));
  const files = readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return sha256(
    JSON.stringify(files.map((file) => [relative(path, file), sha256(readFileSync(file))])),
  );
}

export const evidenceDigests = (evidence: Evidence): EvidenceDigests =>
  Object.fromEntries(
    Object.entries(evidence).flatMap(([step, path]) =>
      path === null || step === 'summary' ? [] : [[step, digestOf(path)]],
    ),
  );

function readFullRun(summary: string, steps: readonly string[]) {
  let run: typeof fullRunSchema.Type;
  try {
    run = Schema.decodeUnknownSync(fullRunSchema)(JSON.parse(readFileSync(summary, 'utf8')));
  } catch {
    throw new Error('The earlier summary does not record a passing full verifier run');
  }
  const { base, head, evidence, digests } = run;
  if (!fullSha(base) || !fullSha(head) || run.comparison !== `${base}..${head}`)
    throw new Error('The earlier run did not verify one head that contains its base');
  if (run.merged !== head) throw new Error('The earlier run verified another tree than its head');
  const uncovered = steps.find((step) => !evidence[step]);
  if (uncovered) throw new Error(`The earlier run has no ${uncovered} evidence`);
  let kept: EvidenceDigests;
  try {
    kept = evidenceDigests(evidence);
  } catch {
    throw new Error('The evidence of the earlier run cannot be read');
  }
  const changed = Object.keys({ ...kept, ...digests }).find((step) => kept[step] !== digests[step]);
  if (changed) throw new Error(`The ${changed} evidence is not what the earlier run recorded`);
  const manifest = join(evidence.verifier ?? '', 'manifest.json');
  if (fieldOf(JSON.parse(readFileSync(manifest, 'utf8')), 'result') !== 'passed')
    throw new Error('The end states of the earlier run did not pass');
  return { verified: { base, head }, evidence, digests };
}

export function carryVerification(
  cwd: string,
  current: Pair,
  { summary, pullRequest }: RefreshRequest,
  { steps, selectsIntegration }: RefreshedChecks,
): VerifiedRefresh {
  try {
    const run = readFullRun(summary, steps);
    const problem =
      verifiedRefreshProblem(cwd, run.verified, current) ??
      (selectsIntegration ? 'The refreshed change selects integration tests' : undefined);
    if (problem) return { kind: 'refused', problem };
    return {
      kind: 'carried',
      ...run,
      handoff: readyHandoff(repository, pullRequest, run.verified),
    };
  } catch (error) {
    return { kind: 'refused', problem: reason(error) };
  }
}
