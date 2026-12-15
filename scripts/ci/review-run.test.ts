import { describe, expect, it } from 'vitest';
import { checkCandidate, latestRecord, queueCandidate } from './review-run.ts';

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
        newer,
        { ...newer, display_title: 'Review coverage for PR 270', run_number: 5, id: 58 },
        record,
      ),
    ).toEqual({ id: 57, base, actor: 'maintainer', sequence: 4 });
  });

  it.each([
    { conclusion: null },
    { conclusion: 'failure' },
    { run_attempt: 2 },
    { run_number: 3 },
    { run_number: null },
    { event: 'pull_request' },
    { head_branch: 'feature' },
    { path: '.github/workflows/ci.yml' },
    { head_repository: { full_name: 'fork/repo' } },
  ])('never resurrects an old pass after a superseding dispatch %#', (change) => {
    expect(() => lookup(record, { ...record, run_number: 4, id: 43, ...change })).toThrow();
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
