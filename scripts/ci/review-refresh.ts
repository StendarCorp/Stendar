import { reviewedHead } from './review-coverage-plans.ts';
import type { ReviewDecision } from './review-decision.ts';
import { mainMergeProblem } from './main-refresh.ts';
import { earlierDecisionRun, readDecision } from './review-record.ts';

const counts = 'so this round counts toward the limit. Record it with the next round number';

function earlierRecord(repo: string, pullRequest: number, running: number) {
  const earlier = earlierDecisionRun(repo, pullRequest, running);
  if (earlier.kind === 'none')
    throw new Error(
      `No earlier decision for PR ${pullRequest} in the recent review history, ${counts}`,
    );
  if (earlier.kind === 'unfinished')
    throw new Error(
      `An earlier decision for PR ${pullRequest} is still being recorded. Wait for it to finish before recording a refresh-only round`,
    );
  if (earlier.kind === 'unsuccessful')
    throw new Error(
      `The newest earlier decision run for PR ${pullRequest} did not succeed, so no ready decision is confirmed, ${counts}`,
    );
  return earlier.record;
}

function checkLatest(
  previous: ReviewDecision,
  reviewed: string,
  decision: ReviewDecision,
  refreshOf: string,
) {
  const { pullRequest } = decision;
  if (previous.verdict !== 'primary-ready' && previous.verdict !== 'both-ready')
    throw new Error(
      `The latest decision for PR ${pullRequest} is ${previous.verdict}, not ready, ${counts}`,
    );
  if (reviewed !== refreshOf)
    throw new Error(
      previous.reviewedRun === undefined
        ? `The latest decision for PR ${pullRequest} covers head ${previous.head}, not ${refreshOf}, ${counts}`
        : `The latest decision for PR ${pullRequest} carries a review of head ${reviewed}, not ${refreshOf}, ${counts}`,
    );
  if (previous.round !== decision.round || previous.goAhead !== decision.goAhead)
    throw new Error(
      `A refresh-only round keeps round ${previous.round}${previous.goAhead ? ' and its go-ahead note' : ''} from the latest decision for PR ${pullRequest}`,
    );
}

function checkMerges(cwd: string, base: string, head: string, refreshOf: string) {
  const problem = mainMergeProblem(cwd, base, head, refreshOf);
  if (problem) throw new Error(`${problem}, ${counts}`);
}

export function checkRefresh(
  cwd: string,
  repo: string,
  decision: ReviewDecision,
  refreshOf: string,
  running: number,
) {
  const { pullRequest, base, head } = decision;
  const record = earlierRecord(repo, pullRequest, running);
  const { decision: previous } = readDecision(repo, pullRequest, record);
  const recordedAgain = previous.base === base && previous.head === head && previous.refreshOf;
  const reviewed =
    recordedAgain ||
    (previous.reviewedRun === undefined ? previous.head : reviewedHead(repo, previous.reviewedRun));
  checkLatest(previous, reviewed, decision, refreshOf);
  checkMerges(cwd, base, head, refreshOf);
}
