import { lookUntil } from '../../control/src/resources/wait.ts';
import { completeRows, UnavailableEvidence } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export async function waitFor<Evidence>(
  read: () => Evidence | undefined,
  { within, pause = 10_000, missing }: { within: number; pause?: number; missing: string },
): Promise<Evidence> {
  const { evidence, gap } = await lookUntil(
    () => {
      try {
        return { evidence: read(), gap: missing };
      } catch (error) {
        if (!(error instanceof UnavailableEvidence)) throw error;
        return { evidence: undefined, gap: `${missing}. ${error.message}` };
      }
    },
    (look) => look.evidence !== undefined,
    { within, pause },
  );
  if (evidence === undefined) throw new UnavailableEvidence(gap);
  return evidence;
}

export const mergeGroupCiName = (head: string) => `The CI run list of merge group ${head}`;

export function mergeGroupCi(listing: unknown, repo: string, head: string) {
  const name = mergeGroupCiName(head);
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
