import { setTimeout as sleep } from 'node:timers/promises';
import { UnavailableEvidence } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export async function waitFor<Evidence>(
  read: () => Evidence | undefined,
  { until, pause = 10_000, missing }: { until: number; pause?: number; missing: string },
): Promise<Evidence> {
  for (;;) {
    const evidence = read();
    if (evidence !== undefined) return evidence;
    if (Date.now() + pause > until) throw new UnavailableEvidence(missing);
    await sleep(pause);
  }
}

export function queueRun(listing: unknown, repo: string, workflow: string, head: string): unknown {
  const runs = fieldOf(listing, 'workflow_runs');
  if (!Array.isArray(runs))
    throw new UnavailableEvidence(`Could not read the ${workflow} runs of merge group ${head}`);
  const claimed: unknown[] = runs.filter(
    (run: unknown) =>
      fieldOf(run, 'head_sha') === head &&
      fieldOf(run, 'event') === 'merge_group' &&
      fieldOf(run, 'path') === '.github/workflows/' + workflow &&
      fieldOf(fieldOf(run, 'repository'), 'full_name') === repo &&
      fieldOf(fieldOf(run, 'head_repository'), 'full_name') === repo,
  );
  if (claimed.length > 1)
    throw new Error(`More than one ${workflow} run claims merge group ${head}`);
  const [run] = claimed;
  if (run !== undefined && fieldOf(run, 'run_attempt') !== 1)
    throw new Error(`A rerun of ${workflow} cannot supply evidence for merge group ${head}`);
  return run;
}

export function passedAhead(listing: unknown, repo: string, base: string) {
  const run = queueRun(listing, repo, 'review-policy.yml', base);
  if (fieldOf(run, 'status') !== 'completed') return undefined;
  if (fieldOf(run, 'conclusion') !== 'success')
    throw new Error(
      `The change queued directly ahead, at ${base}, did not pass its own review policy run ${String(fieldOf(run, 'id'))}`,
    );
  return true;
}
