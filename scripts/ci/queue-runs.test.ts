import { describe, expect, it, vi } from 'vitest';
import { passedAhead, waitFor } from './queue-runs.ts';
import { UnavailableEvidence } from './review-run.ts';

const base = 'a'.repeat(40);
const commit = 'c'.repeat(40);
const repository = { full_name: 'org/app' };
const run = {
  id: 1,
  head_sha: commit,
  head_branch: `gh-readonly-queue/main/pr-8-${base}`,
  event: 'merge_group',
  path: '.github/workflows/review-policy.yml',
  repository,
  head_repository: repository,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-01-02T00:00:00Z',
};
const listed = (total_count: unknown, ...runs: readonly unknown[]) =>
  passedAhead({ total_count, workflow_runs: runs }, 'org/app', { base, commit });
const ahead = (...runs: readonly unknown[]) => listed(runs.length, ...runs);

describe('the run directly ahead in the queue', () => {
  it('counts only the review policy run GitHub made for that exact merge group', () => {
    expect(ahead(run)).toEqual({
      pullRequest: 8,
      base,
      commit,
      run: 1,
      judgedAt: Date.UTC(2026, 0, 2),
    });
    for (const other of [
      { head_sha: 'b'.repeat(40) },
      { event: 'workflow_dispatch' },
      { event: 'pull_request' },
      { path: '.github/workflows/ci.yml' },
      { path: null },
      { repository: { full_name: 'fork/app' } },
      { head_repository: { full_name: 'fork/app' } },
    ])
      expect(() => ahead({ ...run, ...other })).toThrow('holds run 1, which does not belong to it');
    expect(ahead({ ...run, status: 'in_progress', conclusion: null })).toBeUndefined();
    expect(ahead()).toBeUndefined();
  });

  it('is unknown when GitHub does not list every run, or lists one it cannot identify', () => {
    const other = { ...run, id: 2, head_sha: base };
    const full = Array.from({ length: 100 }, (_, index) => ({ ...run, id: index + 1 }));
    for (const [rows, total, fact] of [
      [[run], undefined, 'without its runs and their count'],
      [[run], 2, 'page 1 lists 1 of the 2 runs'],
      [[run, other], 1, 'page 1 lists 2 of the 1 runs'],
      [full, 101, 'GitHub counts 101 runs, more than the 100 it can list'],
      [[{ ...run, id: 0 }], 1, 'one of its runs has no valid id'],
      [[run, { ...other, id: 1 }], 2, 'lists one of its runs twice'],
      [[{ ...run, status: 'done' }], 1, 'a state it cannot confirm (done, success)'],
      [[{ ...run, conclusion: null }], 1, 'a state it cannot confirm (completed, null)'],
      [[{ ...run, created_at: null }], 1, 'without a valid start time'],
      [[{ ...run, head_branch: [run.head_branch] }], 1, 'without the name of its queue branch'],
      [[{ ...run, head_branch: null }], 1, 'without the name of its queue branch'],
      [[run, other], 2, 'More than one review-policy.yml run'],
    ] as const)
      expect(() => listed(total, ...rows)).toThrow(fact);
  });

  it('stops waiting at its limit and says what was missing', async () => {
    const wait = (read: () => string | undefined) =>
      waitFor(read, { until: Date.now() + 40, pause: 10, missing: "The run ahead didn't finish" });
    const read = vi.fn(() => undefined);
    await expect(wait(read)).rejects.toThrow("The run ahead didn't finish");
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(read.mock.calls.length).toBeLessThan(6);
  });

  it('reads an incomplete answer again, but not a refusal', async () => {
    const wait = (read: () => string) =>
      waitFor(read, { until: Date.now() + 40, pause: 10, missing: 'nothing' });
    const incomplete = () => {
      throw new UnavailableEvidence('The list is incomplete');
    };
    await expect(wait(incomplete)).rejects.toThrow('The list is incomplete');
    const settled = vi.fn(() => 'complete').mockImplementationOnce(incomplete);
    await expect(wait(settled)).resolves.toBe('complete');
    const refusal = vi.fn(() => {
      throw new Error('The run ahead failed');
    });
    await expect(wait(refusal)).rejects.toThrow('The run ahead failed');
    expect(refusal).toHaveBeenCalledTimes(1);
  });
});
