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

function runIdentity(run: unknown, repo: string, event: string, path: string) {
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
    fieldOf(fieldOf(run, 'head_repository'), 'full_name') !== repo
  )
    return undefined;
  return { id, actor };
}

export function requireRun(run: unknown, repo: string, event: string, path: string) {
  const identity = runIdentity(run, repo, event, path);
  if (!identity || fieldOf(run, 'conclusion') !== 'success')
    throw new Error('Expected a successful first attempt of the selected GitHub workflow');
  return identity;
}

export type CoverageStopKind =
  | 'missing'
  | 'pending'
  | 'failed'
  | 'unconfirmed'
  | 'old-request'
  | 'stale'
  | 'mismatch'
  | 'changed';

export class CoverageStop extends Error {
  readonly kind: CoverageStopKind;
  readonly run: number | undefined;

  constructor(kind: CoverageStopKind, message: string, run?: number) {
    super(message);
    this.kind = kind;
    this.run = run;
  }
}

export const historyPageSize = 100;

const sha = /^[a-f0-9]{40}$/;

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const filled = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

type HistoryRun = {
  readonly id: number;
  readonly sequence: number;
  readonly status: string;
  readonly conclusion: string | undefined;
  readonly branch: string;
  readonly row: unknown;
};

export type ReviewHistory = {
  readonly pullRequest: number;
  readonly runs: readonly HistoryRun[];
  readonly listed: number;
  readonly total: number;
};

const unconfirmed = (pullRequest: number, why: string, run?: number) =>
  new CoverageStop(
    'unconfirmed',
    `${why}, so it is unknown whether PR ${pullRequest} has a current decision`,
    run,
  );

export function parseHistory(listing: unknown, pullRequest: number): ReviewHistory {
  const rows = fieldOf(listing, 'workflow_runs');
  const total = fieldOf(listing, 'total_count');
  if (
    !Array.isArray(rows) ||
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    total < 0
  )
    throw unconfirmed(pullRequest, 'GitHub returned review history that could not be read');
  const expected = Math.min(total, historyPageSize);
  if (rows.length !== expected)
    throw unconfirmed(
      pullRequest,
      `GitHub returned ${rows.length} of the ${expected} review runs it should have listed`,
    );
  const title = 'Review coverage for PR ' + pullRequest;
  const runs: HistoryRun[] = [];
  const ids = new Set<number>();
  let previous = Number.POSITIVE_INFINITY;
  for (const row of rows as unknown[]) {
    const id = fieldOf(row, 'id');
    const sequence = fieldOf(row, 'run_number');
    const name = fieldOf(row, 'display_title');
    if (!positive(id) || !positive(sequence) || !filled(name))
      throw unconfirmed(
        pullRequest,
        'The review history has a run without its id, number or title',
      );
    if (ids.has(id) || sequence >= previous)
      throw unconfirmed(pullRequest, 'The review history is not in a single newest-first order');
    ids.add(id);
    previous = sequence;
    if (name !== title) continue;
    const status = fieldOf(row, 'status');
    const conclusion = fieldOf(row, 'conclusion');
    const branch = fieldOf(row, 'head_branch');
    if (
      !filled(status) ||
      !filled(branch) ||
      (status === 'completed'
        ? !filled(conclusion)
        : conclusion !== null && conclusion !== undefined)
    )
      throw unconfirmed(pullRequest, `The review history does not fully describe run ${id}`);
    runs.push({
      id,
      sequence,
      status,
      conclusion: typeof conclusion === 'string' ? conclusion : undefined,
      branch,
      row,
    });
  }
  return { pullRequest, runs, listed: rows.length, total };
}

export type ReviewRecord = {
  readonly id: number;
  readonly sequence: number;
  readonly actor: string;
  readonly base: string;
};

const unfinished = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

const unsuccessful = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'neutral',
  'skipped',
  'stale',
  'startup_failure',
]);

type VerifiedRun = ReviewRecord & { readonly state: 'pending' | 'failed' | 'passed' };

function verifyRun(run: HistoryRun, repo: string, pullRequest: number): VerifiedRun {
  const { id, sequence, status, conclusion } = run;
  const identity = runIdentity(run.row, repo, 'workflow_dispatch', 'review-coverage.yml');
  if (!identity || identity.id !== id)
    throw unconfirmed(
      pullRequest,
      `The review history does not confirm how run ${id} was recorded`,
    );
  if (run.branch !== 'main')
    throw unconfirmed(pullRequest, `The review history lists run ${id} outside main`);
  const base = fieldOf(run.row, 'head_sha');
  if (typeof base !== 'string' || !sha.test(base))
    throw unconfirmed(pullRequest, `The review history does not give the main commit of run ${id}`);
  const state =
    status === 'completed'
      ? conclusion === 'success'
        ? 'passed'
        : conclusion !== undefined && unsuccessful.has(conclusion)
          ? 'failed'
          : undefined
      : unfinished.has(status) && conclusion === undefined
        ? 'pending'
        : undefined;
  if (!state)
    throw unconfirmed(
      pullRequest,
      `The review history gives run ${id} a state it cannot confirm (${status}${conclusion === undefined ? '' : ', ' + conclusion})`,
    );
  return { id, sequence, actor: identity.actor, base, state };
}

function classifyRun(run: HistoryRun, repo: string, pullRequest: number): ReviewRecord {
  const verified = verifyRun(run, repo, pullRequest);
  const { id, state } = verified;
  if (state === 'pending')
    throw new CoverageStop(
      'pending',
      `The latest review decision run ${id} for PR ${pullRequest} has not finished. Wait for it to finish, then check again. An earlier decision never covers the PR in its place.`,
      id,
    );
  if (state === 'failed')
    throw new CoverageStop(
      'failed',
      `The latest review decision run ${id} for PR ${pullRequest} ended ${String(run.conclusion)}. Record a fresh decision with Observe review coverage at its current head. An earlier decision never covers the PR in its place.`,
      id,
    );
  return { id, sequence: verified.sequence, actor: verified.actor, base: verified.base };
}

export function selectRecord(history: ReviewHistory, repo: string): ReviewRecord {
  const { pullRequest, runs, listed, total } = history;
  const [newest] = runs;
  if (newest) return classifyRun(newest, repo, pullRequest);
  if (total > listed)
    throw unconfirmed(
      pullRequest,
      `None of the newest ${listed} of ${total} review runs is for PR ${pullRequest}`,
    );
  throw new CoverageStop(
    'missing',
    `No recent review decision from main for PR ${pullRequest}. Record one with Observe review coverage at its current head before it is queued, including when it is queued by hand.`,
  );
}

export function confirmRecord(history: ReviewHistory, repo: string, selected: ReviewRecord): void {
  const { pullRequest, runs } = history;
  const kept = runs.find((run) => run.id === selected.id);
  const regressed = unconfirmed(
    pullRequest,
    `The review history changed during the check without a newer run, and decision run ${selected.id} is no longer confirmed as the latest record`,
  );
  if (!kept || kept.sequence !== selected.sequence) throw regressed;
  const [newest] = runs;
  if (newest === kept) {
    let again: ReviewRecord;
    try {
      again = classifyRun(kept, repo, pullRequest);
    } catch {
      throw regressed;
    }
    if (again.base !== selected.base || again.actor !== selected.actor) throw regressed;
    return;
  }
  if (!newest || newest.sequence <= selected.sequence) throw regressed;
  classifyRun(newest, repo, pullRequest);
  throw new CoverageStop(
    'changed',
    `The review decision changed during the check: decision run ${newest.id} for PR ${pullRequest} was recorded after decision run ${selected.id} was read`,
    newest.id,
  );
}

export function latestRecord(listing: unknown, repo: string, pullRequest: number) {
  return selectRecord(parseHistory(listing, pullRequest), repo);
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
