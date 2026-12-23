import { setTimeout as sleep } from 'node:timers/promises';
import { completeRows, queueCandidate, timeOf, UnavailableEvidence } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export async function waitFor<Evidence>(
  read: () => Evidence | undefined,
  { until, pause = 10_000, missing }: { until: number; pause?: number; missing: string },
): Promise<Evidence> {
  for (;;) {
    let gap = new UnavailableEvidence(missing);
    try {
      const evidence = read();
      if (evidence !== undefined) return evidence;
    } catch (error) {
      if (!(error instanceof UnavailableEvidence)) throw error;
      gap = error;
    }
    if (Date.now() + pause > until) throw gap;
    await sleep(pause);
  }
}

export function queueRun(listing: unknown, repo: string, workflow: string, head: string) {
  const name = `The ${workflow} run list of merge group ${head}`;
  const [run, ...others] = completeRows(listing, 'runs', name);
  if (others.length > 0)
    throw new Error(`More than one ${workflow} run claims merge group ${head}`);
  if (run === undefined) return undefined;
  if (
    fieldOf(run.row, 'head_sha') !== head ||
    fieldOf(run.row, 'event') !== 'merge_group' ||
    fieldOf(run.row, 'path') !== '.github/workflows/' + workflow ||
    fieldOf(fieldOf(run.row, 'repository'), 'full_name') !== repo ||
    fieldOf(fieldOf(run.row, 'head_repository'), 'full_name') !== repo
  )
    throw new UnavailableEvidence(`${name} holds run ${run.id}, which does not belong to it`);
  if (fieldOf(run.row, 'run_attempt') !== 1)
    throw new Error(`A rerun of ${workflow} cannot supply evidence for merge group ${head}`);
  return run;
}

export type PassedAhead = {
  readonly pullRequest: number;
  readonly base: string;
  readonly commit: string;
  readonly run: number;
  readonly judgedAt: number;
};

export function passedAhead(
  listing: unknown,
  repo: string,
  { base, commit }: { readonly base: string; readonly commit: string },
): PassedAhead | undefined {
  const found = queueRun(listing, repo, 'review-policy.yml', commit);
  if (typeof found?.conclusion !== 'string') return undefined;
  const { id: run, row, conclusion } = found;
  if (conclusion !== 'success')
    throw new Error(
      `The change queued ahead, at ${commit}, did not pass its own review policy run ${run}`,
    );
  const branch = fieldOf(row, 'head_branch');
  if (typeof branch !== 'string')
    throw new UnavailableEvidence(
      `Review policy run ${run} is listed without the name of its queue branch`,
    );
  const { pullRequest } = queueCandidate(branch, base, commit, run);
  const judgedAt = timeOf(fieldOf(row, 'created_at'));
  if (judgedAt === undefined)
    throw new UnavailableEvidence(`Review policy run ${run} is listed without a valid start time`);
  return { pullRequest, base, commit, run, judgedAt };
}
