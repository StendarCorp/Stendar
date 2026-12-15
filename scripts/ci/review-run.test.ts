import { describe, expect, it } from 'vitest';
import { checkCandidate, latestRecord, NoReviewDecision, queueCandidate } from './review-run.ts';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const tree = 'c'.repeat(40);

describe('review history', () => {
  const repo = 'org/repo';
  const repository = { full_name: repo };
  const opened = '2026-03-01T00:00:00Z';
  const record = {
    display_title: 'Review coverage for PR 27',
    id: 42,
    run_number: 3,
    run_attempt: 1,
    head_branch: 'main',
    head_sha: base,
    path: '.github/workflows/review-coverage.yml',
    event: 'workflow_dispatch',
    repository,
    head_repository: repository,
    actor: { login: 'maintainer' },
    status: 'completed',
    conclusion: 'success',
  };
  const page = (...runs: unknown[]) => ({ total_count: runs.length, workflow_runs: runs });
  const lookup = (...runs: unknown[]) => latestRecord(() => page(...runs), repo, 27);
  const other = (number: number, change: Record<string, unknown> = {}) => ({
    ...record,
    id: 1000 + number,
    run_number: number,
    display_title: 'Review coverage for PR 270',
    ...change,
  });
  const unconfirmed = /^Review history could not be confirmed: /;

  it('selects the latest decision for this PR, independent of completion order', () => {
    const newer = { ...record, run_number: 4, id: 57 };
    expect(lookup(other(5), newer, record)).toEqual({
      id: 57,
      sequence: 4,
      base,
      actor: 'maintainer',
    });
  });

  it.each([
    { conclusion: 'failure' },
    { status: 'in_progress', conclusion: null },
    { run_attempt: 2 },
    { actor: { login: ' ' } },
    { event: 'pull_request' },
    { path: '.github/workflows/ci.yml' },
    { head_repository: { full_name: 'fork/repo' } },
  ])('never resurrects an old pass under a newer dispatch that did not pass %#', (change) => {
    expect(() => lookup({ ...record, run_number: 4, id: 43, ...change }, record)).toThrow(
      /^Expected a successful first attempt of the selected GitHub workflow$/,
    );
  });

  it('leaves coverage pending if the decision is unavailable, and says how to record one', () => {
    expect(() => lookup()).toThrow(
      /No recent review decision from main for PR 27\. Record one with Observe review coverage/,
    );
    expect(() => lookup(other(9), other(8))).toThrow(NoReviewDecision);
  });

  it.each([
    ['a newer run without a title', { display_title: undefined }],
    ['a newer run with a blank title', { display_title: '  ' }],
    ['a newer run without an id', { id: undefined }],
    ['a newer run without a number', { run_number: null }],
  ])('never selects an older pass under %s', (_case, change) => {
    expect(() => lookup(other(4, change), record)).toThrow(unconfirmed);
  });

  it.each([
    ['a short page', { total_count: 3, workflow_runs: [other(4), record] }],
    ['a page without its count', { workflow_runs: [other(4), record] }],
    ['a page without its runs', { total_count: 2 }],
  ])('never selects an older pass from %s', (_case, listing) => {
    expect(() => latestRecord(() => listing, repo, 27)).toThrow(unconfirmed);
  });

  it.each([
    ['runs out of order', [record, { ...record, id: 43, run_number: 4 }]],
    ['the same number twice', [other(3), record]],
    ['the same run twice', [{ ...other(4), id: 42 }, record]],
  ])('keeps history with %s unconfirmed', (_case, runs) => {
    expect(() => lookup(...runs)).toThrow(unconfirmed);
  });

  it.each([
    [{ head_branch: undefined }, 'listed without main as its branch'],
    [{ head_branch: 'feature' }, 'listed without main as its branch'],
    [{ head_sha: 'main' }, 'listed without a full main commit'],
    [{ status: undefined }, 'listed with a state it cannot confirm'],
    [{ status: 'in_progress' }, 'listed with a state it cannot confirm'],
    [{ status: 'completed', conclusion: null }, 'listed with a state it cannot confirm'],
    [{ status: 'completed', conclusion: 'unknown' }, 'listed with a state it cannot confirm'],
    [{ status: 'paused', conclusion: null }, 'listed with a state it cannot confirm'],
  ])('confirms the newest run %o before calling it a decision or missing', (change, why) => {
    expect(() => lookup({ ...record, ...change })).toThrow(
      new RegExp(`^Review history could not be confirmed: run 42 is ${why}`),
    );
  });

  it('checks identity before it reads the state of the newest run', () => {
    expect(() =>
      lookup({ ...record, actor: { login: '' }, status: 'paused', conclusion: 'success' }),
    ).toThrow(/^Expected a successful first attempt/);
  });

  describe('read back to when the PR opened', () => {
    const run = (number: number, created = '2026-03-02T00:00:00Z') =>
      other(number, { created_at: created });
    const pages = (total: number, ...listed: unknown[][]) => {
      const read: number[] = [];
      return {
        read,
        at: (number: number) => {
          read.push(number);
          return { total_count: total, workflow_runs: listed[number - 1] };
        },
      };
    };
    const full = (top: number, created?: string) =>
      Array.from({ length: 100 }, (_, index) => run(top - index, created));

    it('finds a decision on a later page and reads no further', () => {
      const history = pages(250, full(900), [
        run(800),
        { ...record, run_number: 799 },
        ...full(798).slice(0, 98),
      ]);
      expect(latestRecord(history.at, repo, 27, opened)).toMatchObject({ id: 42, sequence: 799 });
      expect(history.read).toEqual([1, 2]);
    });

    it('calls a decision missing only after the whole history or the PR opening is read', () => {
      expect(() =>
        latestRecord(pages(150, full(900), full(800).slice(0, 50)).at, repo, 27, opened),
      ).toThrow(NoReviewDecision);
      const before = pages(1000, full(900), full(800, '2026-02-28T00:00:00Z'));
      expect(() => latestRecord(before.at, repo, 27, opened)).toThrow(NoReviewDecision);
      expect(before.read).toEqual([1, 2]);
    });

    it.each([
      ['a later page is short', pages(250, full(900), full(800).slice(0, 99))],
      [
        'the count changes between pages',
        { at: (n: number) => ({ total_count: 250 + n, workflow_runs: full(1000 - n * 100) }) },
      ],
      ['a later page repeats runs', pages(250, full(900), full(801))],
      [
        'ten full pages never reach the opening',
        { at: (n: number) => ({ total_count: 5000, workflow_runs: full(5000 - n * 100) }) },
      ],
    ])('stays unconfirmed when %s', (_case, history) => {
      expect(() => latestRecord(history.at, repo, 27, opened)).toThrow(
        /^Review history could not (be confirmed: |be read back to when PR 27 opened$)/,
      );
    });

    it('stays unconfirmed when one page cannot show the PR has no decision', () => {
      expect(() => latestRecord(pages(150, full(900)).at, repo, 27)).toThrow(
        'Review history could not be confirmed: none of the newest 100 of 150 runs is for PR 27',
      );
    });
  });
});

describe('merge queue comparison', () => {
  const ref = 'refs/heads/gh-readonly-queue/main/pr-27-' + base;
  const candidate = queueCandidate(ref, base, head, 123);
  const commit = {
    sha: head,
    parents: [{ sha: base }],
    committer: { login: 'web-flow' },
    commit: { tree: { sha: tree }, verification: { verified: true } },
  };

  it('recognizes a GitHub-signed single-PR squash with the expected merged tree', () => {
    expect(candidate.pullRequest).toBe(27);
    expect(() => checkCandidate(commit, candidate, tree)).not.toThrow();
  });
  it.each([
    ref + '-pr-28',
    ref.replace('main', 'next'),
    ref.replace(base, head),
    'refs/heads/main',
  ])('refuses an ambiguous or unrelated queue ref %#', (other) => {
    expect(() => queueCandidate(other, base, head, 123)).toThrow();
  });
  it.each([
    [{ sha: base }, /is not the merge group head/],
    [{ parents: [{ sha: head }] }, /parents .* not the group base alone/],
    [{ parents: [{ sha: base }, { sha: head }] }, /parents .* not the group base alone/],
    [{ committer: { login: 'other' } }, /committed by other, not GitHub/],
    [{ commit: { ...commit.commit, verification: { verified: false } } }, /signature/],
    [{ commit: { ...commit.commit, tree: { sha: base } } }, /tree .* differs from merging/],
  ])('refuses a replacement, unsigned or mismatched candidate and names why %#', (change, why) => {
    expect(() => checkCandidate({ ...commit, ...change }, candidate, tree)).toThrow(why);
  });
});
