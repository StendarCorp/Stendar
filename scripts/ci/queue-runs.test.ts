import { describe, expect, it, vi } from 'vitest';
import { passedAhead, waitFor } from './queue-runs.ts';

const base = 'a'.repeat(40);
const repository = { full_name: 'org/app' };
const run = {
  id: 1,
  head_sha: base,
  event: 'merge_group',
  path: '.github/workflows/review-policy.yml',
  repository,
  head_repository: repository,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'success',
};
const ahead = (...runs: readonly unknown[]) =>
  passedAhead({ workflow_runs: runs }, 'org/app', base);

describe('the run directly ahead in the queue', () => {
  it('counts only the review policy run GitHub made for that exact merge group', () => {
    expect(ahead(run)).toBe(true);
    for (const other of [
      { head_sha: 'b'.repeat(40) },
      { event: 'workflow_dispatch' },
      { event: 'pull_request' },
      { path: '.github/workflows/ci.yml' },
      { repository: { full_name: 'fork/app' } },
      { head_repository: { full_name: 'fork/app' } },
      { status: 'in_progress', conclusion: null },
    ])
      expect(ahead({ ...run, ...other })).toBeUndefined();
    expect(() => passedAhead({}, 'org/app', base)).toThrow('Could not read');
  });

  it('stops waiting at its limit and says what was missing', async () => {
    const read = vi.fn(() => undefined);
    await expect(
      waitFor(read, { until: Date.now() + 40, pause: 10, missing: "The run ahead didn't finish" }),
    ).rejects.toThrow("The run ahead didn't finish");
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(read.mock.calls.length).toBeLessThan(6);
  });
});
