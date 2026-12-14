import { fieldOf } from './unknown-fields.ts';

export type Candidate = { pullRequest: number; base: string; head: string; run: number };

export function queueCandidate(ref: string, base: string, head: string, run: number): Candidate {
  const match = /^(?:refs\/heads\/)?gh-readonly-queue\/main\/pr-([1-9]\d*)-([a-f0-9]{40})$/.exec(
    ref,
  );
  if (
    !match ||
    match[2] !== base ||
    !/^[a-f0-9]{40}$/.test(head) ||
    !Number.isSafeInteger(Number(match[1])) ||
    !Number.isSafeInteger(run) ||
    run < 1
  )
    throw new Error('Expected one main queue entry pinned to the group base');
  return { pullRequest: Number(match[1]), base, head, run };
}

export function requireRun(run: unknown, repo: string, event: string, path: string) {
  const id = fieldOf(run, 'id');
  const actor = fieldOf(fieldOf(run, 'actor'), 'login');
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof actor !== 'string' ||
    !actor ||
    fieldOf(run, 'path') !== '.github/workflows/' + path ||
    fieldOf(run, 'event') !== event ||
    fieldOf(run, 'run_attempt') !== 1 ||
    fieldOf(fieldOf(run, 'repository'), 'full_name') !== repo ||
    fieldOf(fieldOf(run, 'head_repository'), 'full_name') !== repo ||
    fieldOf(run, 'conclusion') !== 'success'
  )
    throw new Error('Expected a successful first attempt of the selected GitHub workflow');
  return { id, actor };
}

export type CoverageStopKind =
  | 'missing'
  | 'pending'
  | 'failed'
  | 'unreadable'
  | 'old-request'
  | 'stale'
  | 'mismatch';

export class CoverageStop extends Error {
  readonly kind: CoverageStopKind;
  readonly run: number | undefined;

  constructor(kind: CoverageStopKind, message: string, run?: number) {
    super(message);
    this.kind = kind;
    this.run = run;
  }
}

export function latestRecord(listing: unknown, repo: string, pullRequest: number) {
  const runs = fieldOf(listing, 'workflow_runs');
  if (!Array.isArray(runs))
    throw new CoverageStop('unreadable', 'GitHub returned review history that could not be read');
  const matching: unknown[] = runs.filter(
    (run: unknown) => fieldOf(run, 'display_title') === 'Review coverage for PR ' + pullRequest,
  );
  const numbers = matching.map((run) => fieldOf(run, 'run_number'));
  if (
    !numbers.every(
      (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
    ) ||
    new Set(numbers).size !== numbers.length
  )
    throw new CoverageStop('unreadable', 'The review history is ambiguous');
  const [run] = matching.toSorted(
    (a, b) => Number(fieldOf(b, 'run_number')) - Number(fieldOf(a, 'run_number')),
  );
  if (!run || fieldOf(run, 'head_branch') !== 'main')
    throw new CoverageStop(
      'missing',
      `No recent review decision from main for PR ${pullRequest}. Record one with Observe review coverage at its current head before it is queued, including when it is queued by hand.`,
    );
  const conclusion = fieldOf(run, 'conclusion');
  if (conclusion !== 'success') {
    const id = fieldOf(run, 'id');
    const finished = fieldOf(run, 'status') === 'completed';
    throw new CoverageStop(
      finished ? 'failed' : 'pending',
      `The latest review decision run ${String(id)} for PR ${pullRequest} ${finished ? `ended ${String(conclusion)}. Record a fresh decision with Observe review coverage at its current head` : 'has not finished. Wait for it to finish, then check again'}. An earlier decision never covers the PR in its place.`,
      typeof id === 'number' ? id : undefined,
    );
  }
  return {
    ...requireRun(run, repo, 'workflow_dispatch', 'review-coverage.yml'),
    base: fieldOf(run, 'head_sha'),
  };
}

export function checkCandidate(commit: unknown, candidate: Candidate, expectedTree: string) {
  const data = fieldOf(commit, 'commit');
  const parents = fieldOf(commit, 'parents');
  const sha = fieldOf(commit, 'sha');
  if (sha !== candidate.head)
    throw new Error(`Queue commit ${String(sha)} is not the merge group head ${candidate.head}`);
  const parentShas = Array.isArray(parents) ? parents.map((parent) => fieldOf(parent, 'sha')) : [];
  if (parentShas.length !== 1 || parentShas[0] !== candidate.base)
    throw new Error(
      `Queue commit parents [${parentShas.join(', ')}] are not the group base alone, ${candidate.base}`,
    );
  const committer = fieldOf(fieldOf(commit, 'committer'), 'login');
  if (committer !== 'web-flow')
    throw new Error(`Queue commit was committed by ${String(committer)}, not GitHub`);
  if (fieldOf(fieldOf(data, 'verification'), 'verified') !== true)
    throw new Error('GitHub does not report a verified signature on the queue commit');
  const tree = fieldOf(fieldOf(data, 'tree'), 'sha');
  if (tree !== expectedTree)
    throw new Error(
      `Queue commit tree ${String(tree)} differs from merging the reviewed head into the group base, ${expectedTree}`,
    );
}
