import { isDeepStrictEqual } from 'node:util';
import { githubJson } from './review-artifacts.ts';
import { reviewGitText } from './review-git.ts';
import { fieldOf } from './unknown-fields.ts';
import { reviewedComparison } from './review-coverage-plans.ts';
import { fullSha, positiveId, type ReviewDecision } from './review-decision.ts';
import { mainMergeProblem } from './main-refresh.ts';
import { earlierDecisionRun, readDecision } from './review-record.ts';

const counts = 'so this round counts toward the limit. Record it with the next round number';

const recoverCarry = 'Recover valid evidence for the carry or check which round was reviewed';

function predecessorError(decision: ReviewDecision, reason: string) {
  return new Error(decision.refreshOf ? `${reason}, ${counts}` : `${reason}. ${recoverCarry}`);
}

function earlierRecord(repo: string, decision: ReviewDecision, running: number) {
  const { pullRequest } = decision;
  const earlier = earlierDecisionRun(repo, pullRequest, running);
  if (earlier.kind === 'none')
    throw predecessorError(
      decision,
      `No earlier decision for PR ${pullRequest} in the recent review history`,
    );
  if (earlier.kind === 'unfinished') {
    const next = decision.refreshOf ? 'recording a refresh-only round' : 'retrying the carry';
    throw new Error(
      `An earlier decision for PR ${pullRequest} is still being recorded. Wait for it to finish before ${next}`,
    );
  }
  if (earlier.kind === 'unsuccessful')
    throw predecessorError(
      decision,
      `The newest earlier decision run for PR ${pullRequest} did not succeed. No ready decision is confirmed`,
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
    throw predecessorError(
      decision,
      `The latest decision for PR ${pullRequest} is ${previous.verdict}, not ready`,
    );
  if (reviewed !== refreshOf)
    throw predecessorError(
      decision,
      previous.reviewedRun === undefined
        ? `The latest decision for PR ${pullRequest} covers head ${previous.head}, not ${refreshOf}`
        : `The latest decision for PR ${pullRequest} carries a review of head ${reviewed}, not ${refreshOf}`,
    );
  if (previous.round !== decision.round || previous.goAhead !== decision.goAhead) {
    const requirement = `keeps round ${previous.round}${previous.goAhead ? ' and its go-ahead note' : ''} from the latest decision for PR ${pullRequest}`;
    if (decision.refreshOf) throw new Error(`A refresh-only round ${requirement}`);
    throw predecessorError(decision, `A carry ${requirement}`);
  }
}

function checkMerges(cwd: string, base: string, head: string, refreshOf: string) {
  const problem = mainMergeProblem(cwd, base, head, refreshOf);
  if (problem) throw new Error(`${problem}, ${counts}`);
}

function checkPredecessor(
  repo: string,
  decision: ReviewDecision,
  refreshOf: string,
  running: number,
  reviewedBase?: string,
) {
  const { pullRequest, base, head } = decision;
  const record = earlierRecord(repo, decision, running);
  const readEvidence = () => {
    const { decision: previous } = readDecision(repo, pullRequest, record);
    const reviewed =
      previous.reviewedRun === undefined
        ? previous
        : reviewedComparison(repo, previous.reviewedRun);
    return { previous, reviewed };
  };
  const evidence = readEvidence();
  const { previous, reviewed } = evidence;
  const recordedAgain =
    reviewedBase === undefined &&
    previous.base === base &&
    previous.head === head &&
    previous.refreshOf;
  checkLatest(previous, recordedAgain || reviewed.head, decision, refreshOf);
  if (reviewedBase !== undefined && reviewed.base !== reviewedBase)
    throw predecessorError(
      decision,
      `The latest decision for PR ${pullRequest} covers a different base`,
    );
  return () => {
    if (
      !isDeepStrictEqual(evidence, readEvidence()) ||
      !isDeepStrictEqual(record, earlierRecord(repo, decision, running))
    )
      throw predecessorError(
        decision,
        `The prior decision for PR ${pullRequest} changed during recording`,
      );
  };
}

export function checkRefresh(
  cwd: string,
  repo: string,
  decision: ReviewDecision,
  refreshOf: string,
  running: number,
) {
  const { base, head } = decision;
  const confirm = checkPredecessor(repo, decision, refreshOf, running);
  checkMerges(cwd, base, head, refreshOf);
  return confirm;
}

function completeReview(review: unknown) {
  const state = fieldOf(review, 'state');
  return (
    fullSha(fieldOf(review, 'commit_id')) &&
    (state === 'APPROVED' ||
      state === 'CHANGES_REQUESTED' ||
      state === 'DISMISSED' ||
      state === 'COMMENTED')
  );
}

function mergeApproval(repo: string, decision: ReviewDecision, actor: string) {
  const reviews = githubJson(`repos/${repo}/pulls/${decision.pullRequest}/reviews?per_page=100`);
  if (!Array.isArray(reviews) || reviews.length >= 100 || !reviews.every(completeReview))
    throw new Error('Cannot confirm the complete list of approvals for this merge');
  const latest: unknown = reviews.findLast(
    (review: unknown) =>
      fieldOf(review, 'commit_id') === decision.head && fieldOf(review, 'state') !== 'COMMENTED',
  );
  const id = fieldOf(latest, 'id');
  const reviewer = fieldOf(latest, 'user');
  const login = fieldOf(reviewer, 'login');
  const association = fieldOf(latest, 'author_association');
  if (
    !positiveId(id) ||
    fieldOf(latest, 'state') !== 'APPROVED' ||
    (association !== 'OWNER' && association !== 'MEMBER' && association !== 'COLLABORATOR') ||
    fieldOf(reviewer, 'type') !== 'User' ||
    typeof login !== 'string' ||
    !login.trim() ||
    login.toLowerCase() === actor.toLowerCase()
  )
    return;
  const access = githubJson(`repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
  const permission = fieldOf(access, 'permission');
  if (permission !== 'admin' && permission !== 'maintain' && permission !== 'write') return;
  return { id, login: login.toLowerCase() };
}

export function checkReviewOrigin(
  cwd: string,
  repo: string,
  decision: ReviewDecision,
  reviewed: Pick<ReviewDecision, 'base' | 'head'>,
  actor: string,
  running: number,
) {
  if (decision.verdict === 'hold' || decision.verdict === 'emergency') return;
  const { base, head } = decision;
  if (reviewed.head !== head || reviewed.base !== base)
    return checkPredecessor(repo, decision, reviewed.head, running, reviewed.base);
  const [, first, second] = reviewGitText(cwd, 'rev-list', '-1', '--parents', head)
    .trim()
    .split(' ');
  if (!first || second !== base || mainMergeProblem(cwd, base, head, first)) return;
  const approval = mergeApproval(repo, decision, actor);
  if (!approval)
    throw new Error(
      `A counted review of clean main merge ${head} needs independent maintainer approval on that commit. For a refresh, supply the last recorded head`,
    );
  return () => {
    const current = mergeApproval(repo, decision, actor);
    if (current?.id !== approval.id || current.login !== approval.login)
      throw new Error(`Cannot reconfirm the same independent maintainer approval on ${head}`);
  };
}
