import { describe, expect, it } from 'vitest';
import { checkCandidate, CoverageStop, latestRecord, queueCandidate } from './review-run.ts';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const tree = 'c'.repeat(40);

describe('review history', () => {
  const repo = 'org/repo';
  const repository = { full_name: repo };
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
  const lookup = (...runs: unknown[]) =>
    latestRecord({ total_count: runs.length, workflow_runs: runs }, repo, 27);

  it('selects the latest decision for this PR, independent of completion order', () => {
    const newer = { ...record, run_number: 4, id: 57 };
    expect(
      lookup(
        { ...newer, display_title: 'Review coverage for PR 270', run_number: 5, id: 58 },
        newer,
        record,
      ),
    ).toEqual({ id: 57, base, actor: 'maintainer', sequence: 4 });
  });

  const newer = { ...record, run_number: 4, id: 43 };
  function stop(...runs: unknown[]) {
    try {
      lookup(...runs);
    } catch (error) {
      if (error instanceof CoverageStop) return error;
      throw error;
    }
    throw new Error('Expected the history to stop the selection');
  }

  it('selects a valid newer dispatch listed newest first over the older pass', () => {
    expect(lookup(newer, record)).toEqual({ id: 43, base, actor: 'maintainer', sequence: 4 });
  });

  it.each([
    [{ status: 'in_progress', conclusion: null }, 'pending', /run 43 for PR 27 has not finished/],
    [{ conclusion: 'failure' }, 'failed', /run 43 for PR 27 ended failure/],
    [{ conclusion: null }, 'unconfirmed', /does not fully describe run 43/],
    [{ conclusion: 'mystery' }, 'unconfirmed', /gives run 43 a state it cannot confirm/],
    [
      { status: 'mystery', conclusion: null },
      'unconfirmed',
      /gives run 43 a state it cannot confirm/,
    ],
    [{ run_attempt: 2 }, 'unconfirmed', /does not confirm how run 43 was recorded/],
    [{ actor: { login: ' ' } }, 'unconfirmed', /does not confirm how run 43 was recorded/],
    [{ event: 'pull_request' }, 'unconfirmed', /does not confirm how run 43 was recorded/],
    [
      { path: '.github/workflows/ci.yml' },
      'unconfirmed',
      /does not confirm how run 43 was recorded/,
    ],
    [
      { head_repository: { full_name: 'fork/repo' } },
      'unconfirmed',
      /does not confirm how run 43 was recorded/,
    ],
    [{ head_branch: 'feature' }, 'unconfirmed', /lists run 43 outside main/],
    [{ head_sha: 'main' }, 'unconfirmed', /does not give the main commit of run 43/],
  ] as const)(
    'never resurrects an old pass after a superseding dispatch %#',
    (change, kind, message) => {
      const error = stop({ ...newer, ...change }, record);
      expect(error.kind).toBe(kind);
      expect(error.message).toMatch(message);
      expect(error.run).toBe(kind === 'unconfirmed' ? undefined : 43);
    },
  );

  it.each([
    ['a repeated run number', [{ ...newer, run_number: 3 }, record], /single newest-first order/],
    [
      'a missing run number',
      [{ ...newer, run_number: null }, record],
      /without its id, number or title/,
    ],
    ['the older run listed first', [record, newer], /single newest-first order/],
  ])('refuses history with %s without selecting either run', (_what, runs, message) => {
    const error = stop(...runs);
    expect(error.kind).toBe('unconfirmed');
    expect(error.message).toMatch(message);
    expect(error.run).toBeUndefined();
  });

  it('leaves coverage pending if the decision is unavailable, and says how to record one', () => {
    expect(() => lookup()).toThrow(
      /No recent review decision from main for PR 27\. Record one with Observe review coverage/,
    );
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
