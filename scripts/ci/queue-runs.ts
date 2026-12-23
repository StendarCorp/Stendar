import { setTimeout as sleep } from 'node:timers/promises';
import { completeRows, UnavailableEvidence } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export async function waitFor<Evidence>(
  read: () => Evidence | undefined,
  { until, pause = 10_000, missing }: { until: number; pause?: number; missing: string },
): Promise<Evidence> {
  for (;;) {
    let gap = missing;
    try {
      const evidence = read();
      if (evidence !== undefined) return evidence;
    } catch (error) {
      if (!(error instanceof UnavailableEvidence)) throw error;
      gap = `${missing}. ${error.message}`;
    }
    if (Date.now() + pause > until) throw new UnavailableEvidence(gap);
    await sleep(pause);
  }
}

export function mergeGroupCi(listing: unknown, repo: string, head: string) {
  const name = `The CI run list of merge group ${head}`;
  const [run, ...others] = completeRows(listing, 'runs', name);
  if (others.length > 0) throw new Error(`More than one CI run claims merge group ${head}`);
  if (run === undefined) return undefined;
  if (
    fieldOf(run.row, 'head_sha') !== head ||
    fieldOf(run.row, 'event') !== 'merge_group' ||
    fieldOf(run.row, 'path') !== '.github/workflows/ci.yml' ||
    fieldOf(fieldOf(run.row, 'repository'), 'full_name') !== repo ||
    fieldOf(fieldOf(run.row, 'head_repository'), 'full_name') !== repo
  )
    throw new UnavailableEvidence(`${name} holds run ${run.id}, which does not belong to it`);
  if (fieldOf(run.row, 'run_attempt') !== 1)
    throw new Error(`A rerun of CI cannot supply the plan for merge group ${head}`);
  return run.id;
}
