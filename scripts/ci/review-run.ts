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

export function runIdentity(run: unknown, repo: string, event: string, path: string) {
  const id = fieldOf(run, 'id');
  const actor = fieldOf(fieldOf(run, 'actor'), 'login');
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof actor !== 'string' ||
    !actor.trim() ||
    fieldOf(run, 'path') !== '.github/workflows/' + path ||
    fieldOf(run, 'event') !== event ||
    fieldOf(run, 'run_attempt') !== 1 ||
    fieldOf(fieldOf(run, 'repository'), 'full_name') !== repo ||
    fieldOf(fieldOf(run, 'head_repository'), 'full_name') !== repo
  )
    return undefined;
  return { id, actor };
}

const notSuccessful = 'Expected a successful first attempt of the selected GitHub workflow';

export function incompleteRunFields(run: unknown): readonly string[] {
  const status = fieldOf(run, 'status');
  const conclusion = fieldOf(run, 'conclusion');
  const checks: readonly (readonly [string, boolean])[] = [
    ['id', positive(fieldOf(run, 'id'))],
    ['actor', filled(fieldOf(fieldOf(run, 'actor'), 'login'))],
    ['repository', filled(fieldOf(fieldOf(run, 'repository'), 'full_name'))],
    ['head_repository', filled(fieldOf(fieldOf(run, 'head_repository'), 'full_name'))],
    ['path', filled(fieldOf(run, 'path'))],
    ['event', filled(fieldOf(run, 'event'))],
    ['run_attempt', positive(fieldOf(run, 'run_attempt'))],
    [
      'head_sha',
      typeof fieldOf(run, 'head_sha') === 'string' &&
        /^[a-f0-9]{40}$/.test(String(fieldOf(run, 'head_sha'))),
    ],
    ['status', filled(status)],
    ['conclusion', status === 'completed' ? filled(conclusion) : true],
  ];
  return checks.filter(([, valid]) => !valid).map(([name]) => name);
}

export function requireRun(run: unknown, repo: string, event: string, path: string) {
  const incomplete = incompleteRunFields(run);
  if (incomplete.length)
    throw new UnavailableEvidence(
      `GitHub listed the selected run without valid ${incomplete.join(', ')}`,
    );
  if (fieldOf(run, 'status') !== 'completed')
    throw new UnavailableEvidence(
      `GitHub run ${String(fieldOf(run, 'id'))} has not finished, so its result is not known yet`,
    );
  const identity = runIdentity(run, repo, event, path);
  if (!identity || fieldOf(run, 'conclusion') !== 'success') throw new Error(notSuccessful);
  return identity;
}

export class UnavailableEvidence extends Error {}

export class UnconfirmedHistory extends UnavailableEvidence {}

type RunHistory = { readonly name: string; readonly title: string };

const reviewHistory = (pullRequest: number): RunHistory => ({
  name: 'Review history',
  title: 'Review coverage for PR ' + pullRequest,
});

const unconfirmedIn = (name: string, fact: string) =>
  new UnconfirmedHistory(`${name} could not be confirmed: ${fact}`);

const unconfirmedReview = (fact: string) => unconfirmedIn('Review history', fact);

export class NoReviewDecision extends Error {
  constructor(pullRequest: number) {
    super(
      `No recent review decision from main for PR ${pullRequest}. Record one with Observe review coverage at its current head before it is queued, including when it is queued by hand.`,
    );
  }
}

const historyPageSize = 100;
const historyPages = 10;

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const filled = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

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

function stateOf(row: unknown) {
  const status = fieldOf(row, 'status');
  const conclusion = fieldOf(row, 'conclusion');
  const known =
    status === 'completed'
      ? typeof conclusion === 'string' && (conclusion === 'success' || unsuccessful.has(conclusion))
      : typeof status === 'string' && unfinished.has(status) && conclusion === null;
  return { known, conclusion, fact: `${String(status)}, ${String(conclusion)}` };
}

export function knownConclusion(row: unknown, history: string, id: number) {
  const state = stateOf(row);
  if (!state.known)
    throw unconfirmedIn(
      history,
      `run ${id} is listed with a state it cannot confirm (${state.fact})`,
    );
  return state.conclusion;
}

const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function timeOf(value: unknown) {
  if (typeof value !== 'string' || !isoTime.test(value)) return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  return new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : undefined;
}

type ListedKind = 'runs' | 'jobs';

const listedKeys: Readonly<Record<ListedKind, string>> = { runs: 'workflow_runs', jobs: 'jobs' };

function countedPage(
  listing: unknown,
  kind: ListedKind,
  unconfirmed: (fact: string) => Error,
  { page = 1, read = 0, total }: { page?: number; read?: number; total?: number | undefined } = {},
) {
  const rows = fieldOf(listing, listedKeys[kind]);
  const counted = fieldOf(listing, 'total_count');
  if (!Array.isArray(rows) || !(positive(counted) || counted === 0))
    throw unconfirmed(`GitHub returned page ${page} without its ${kind} and their count`);
  if (total !== undefined && counted !== total)
    throw unconfirmed(
      `GitHub counted ${total} ${kind} and then ${counted} while the history was read`,
    );
  const expected = Math.min(historyPageSize, counted - read);
  if (rows.length !== expected)
    throw unconfirmed(
      `page ${page} lists ${rows.length} of the ${expected} ${kind} GitHub counts for it`,
    );
  return { rows: rows as readonly unknown[], total: counted };
}

export function completeRows(listing: unknown, kind: ListedKind, name: string) {
  const unconfirmed = (fact: string) => unconfirmedIn(name, fact);
  const { rows, total } = countedPage(listing, kind, unconfirmed);
  if (rows.length !== total)
    throw unconfirmed(`GitHub counts ${total} ${kind}, more than the ${rows.length} it can list`);
  const listed = rows.map((row) => {
    const id = fieldOf(row, 'id');
    if (!positive(id)) throw unconfirmed(`one of its ${kind} has no valid id`);
    return { id, row, conclusion: knownConclusion(row, name, id) };
  });
  if (new Set(listed.map(({ id }) => id)).size !== listed.length)
    throw unconfirmed(`it lists one of its ${kind} twice`);
  return listed;
}

type HistoryRun = { readonly id: number; readonly sequence: number; readonly row: unknown };

function readListing(readPage: (page: number) => unknown, name: string, page: number) {
  try {
    return readPage(page);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw unconfirmedIn(name, `GitHub returned page ${page} as text that is not valid JSON`);
    throw error;
  }
}

function newestRun(
  readPage: (page: number) => unknown,
  { name, title }: RunHistory,
  pullRequest: number,
  openedAt?: string,
  skipped?: number,
): HistoryRun | undefined {
  const unconfirmed = (fact: string) => unconfirmedIn(name, fact);
  const opened = openedAt === undefined ? undefined : timeOf(openedAt);
  if (openedAt !== undefined && opened === undefined)
    throw unconfirmed(`the opening time of PR ${pullRequest} is not a time`);
  const pages = opened === undefined ? 1 : historyPages;
  const ids = new Set<number>();
  let previous = Number.POSITIVE_INFINITY;
  let total: number | undefined;
  let read = 0;
  for (let page = 1; page <= pages; page += 1) {
    const listing = readListing(readPage, name, page);
    const counted = countedPage(listing, 'runs', unconfirmed, { page, read, total });
    const { rows } = counted;
    total = counted.total;
    for (const row of rows) {
      const id = fieldOf(row, 'id');
      const sequence = fieldOf(row, 'run_number');
      const name = fieldOf(row, 'display_title');
      if (!positive(id) || !positive(sequence) || !filled(name))
        throw unconfirmed(`a run on page ${page} has no valid id, number or title`);
      if (ids.has(id) || sequence >= previous)
        throw unconfirmed('its runs are not in a single newest-first order');
      ids.add(id);
      previous = sequence;
    }
    const matching = rows.filter((row) => fieldOf(row, 'display_title') === title);
    const match = matching.find((row) => fieldOf(row, 'id') !== skipped);
    for (const row of matching.filter((row) => row !== match))
      knownConclusion(row, name, Number(fieldOf(row, 'id')));
    if (match !== undefined)
      return {
        id: Number(fieldOf(match, 'id')),
        sequence: Number(fieldOf(match, 'run_number')),
        row: match,
      };
    read += rows.length;
    if (read === total) return undefined;
    if (opened === undefined) continue;
    const created = fieldOf(rows.at(-1), 'created_at');
    if (created === undefined) continue;
    const oldest = timeOf(created);
    if (oldest === undefined)
      throw unconfirmed(
        `run ${String(fieldOf(rows.at(-1), 'id'))} on page ${page} is listed with a creation time that is not a time`,
      );
    if (oldest < opened) return undefined;
  }
  if (opened === undefined)
    throw unconfirmed(`none of the newest ${read} of ${total} runs is for PR ${pullRequest}`);
  throw new UnconfirmedHistory(`${name} could not be read back to when PR ${pullRequest} opened`);
}

export function newestRunSinceOpened(
  readPage: (page: number) => unknown,
  history: RunHistory,
  pullRequest: number,
  openedAt: string,
): HistoryRun | undefined {
  return newestRun(readPage, history, pullRequest, openedAt);
}

export type ReviewRecord = {
  readonly id: number;
  readonly sequence: number;
  readonly actor: string;
  readonly base: string;
  readonly recordedAt: number;
};

function confirmRow(newest: HistoryRun, repo: string) {
  const { id, sequence, row } = newest;
  const identity = runIdentity(row, repo, 'workflow_dispatch', 'review-coverage.yml');
  if (!identity || identity.id !== id) throw new Error(notSuccessful);
  if (fieldOf(row, 'head_branch') !== 'main')
    throw unconfirmedReview(`run ${id} is listed without main as its branch`);
  const base = fieldOf(row, 'head_sha');
  if (typeof base !== 'string' || !/^[a-f0-9]{40}$/.test(base))
    throw unconfirmedReview(`run ${id} is listed without a full main commit`);
  const recordedAt = timeOf(fieldOf(row, 'created_at'));
  if (recordedAt === undefined)
    throw unconfirmedReview(`run ${id} is listed without a valid creation time`);
  const record: ReviewRecord = { id, sequence, actor: identity.actor, base, recordedAt };
  return { record, conclusion: knownConclusion(row, 'Review history', id) };
}

function confirmRecord(newest: HistoryRun, repo: string): ReviewRecord {
  const { record, conclusion } = confirmRow(newest, repo);
  if (conclusion !== 'success') throw new Error(notSuccessful);
  return record;
}

export type EarlierRun =
  | { readonly kind: 'none' }
  | { readonly kind: 'unfinished'; readonly id: number }
  | { readonly kind: 'unsuccessful'; readonly id: number }
  | { readonly kind: 'record'; readonly record: ReviewRecord };

export function earlierRun(
  readPage: (page: number) => unknown,
  repo: string,
  pullRequest: number,
  running: number,
): EarlierRun {
  const newest = newestRun(readPage, reviewHistory(pullRequest), pullRequest, undefined, running);
  if (newest === undefined) return { kind: 'none' };
  const { record, conclusion } = confirmRow(newest, repo);
  if (conclusion === 'success') return { kind: 'record', record };
  return {
    kind: typeof conclusion === 'string' ? 'unsuccessful' : 'unfinished',
    id: record.id,
  };
}

export function observeRecord(
  readPage: (page: number) => unknown,
  repo: string,
  pullRequest: number,
  openedAt?: string,
): ReviewRecord | undefined {
  const newest = newestRun(readPage, reviewHistory(pullRequest), pullRequest, openedAt);
  return newest === undefined ? undefined : confirmRecord(newest, repo);
}

export function latestRecord(
  readPage: (page: number) => unknown,
  repo: string,
  pullRequest: number,
  openedAt?: string,
): ReviewRecord {
  const record = observeRecord(readPage, repo, pullRequest, openedAt);
  if (record === undefined) throw new NoReviewDecision(pullRequest);
  return record;
}

export type RecordChange =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'later'; readonly now: ReviewRecord }
  | { readonly kind: 'unconfirmed'; readonly fact: string };

export function compareRecords(
  read: ReviewRecord | undefined,
  now: ReviewRecord | undefined,
): RecordChange {
  if (read === undefined) return now === undefined ? { kind: 'unchanged' } : { kind: 'later', now };
  if (now === undefined)
    return {
      kind: 'unconfirmed',
      fact: `it lists no decision where it listed decision run ${read.id}`,
    };
  if (now.id === read.id)
    return now.sequence === read.sequence && now.actor === read.actor && now.base === read.base
      ? { kind: 'unchanged' }
      : {
          kind: 'unconfirmed',
          fact: `it lists decision run ${read.id} again with different details`,
        };
  if (now.sequence > read.sequence) return { kind: 'later', now };
  return {
    kind: 'unconfirmed',
    fact: `it lists run ${now.id} in place of decision run ${read.id}, and run ${now.id} was not recorded after it`,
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
