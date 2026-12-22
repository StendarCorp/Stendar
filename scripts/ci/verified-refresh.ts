import { verifiedRefreshProblem } from './main-refresh.ts';
import { liveMain, verifiedHandoff } from './review-dispatch.ts';
import { reason } from './review-git.ts';

export type VerifiedRefresh =
  | { readonly kind: 'carried'; readonly handoff: ReturnType<typeof verifiedHandoff> }
  | { readonly kind: 'refused'; readonly problem: string };

export function carryVerification(
  cwd: string,
  current: { readonly base: string; readonly head: string },
  handoffRun: number,
  selectsIntegration: boolean,
): VerifiedRefresh {
  try {
    const handoff = verifiedHandoff(handoffRun);
    const main = liveMain();
    if (main !== current.base) throw new Error(`Main is at ${main}, not ${current.base}`);
    const problem =
      verifiedRefreshProblem(cwd, handoff.decision, current) ??
      (selectsIntegration ? 'The refreshed change selects integration tests' : undefined);
    return problem ? { kind: 'refused', problem } : { kind: 'carried', handoff };
  } catch (error) {
    return { kind: 'refused', problem: reason(error) };
  }
}
