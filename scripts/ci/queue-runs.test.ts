import { describe, expect, it, vi } from 'vitest';
import { mergeGroupCi, waitFor } from './queue-runs.ts';
import { UnavailableEvidence } from './review-run.ts';

const head = 'c'.repeat(40);
const repository = { full_name: 'org/app' };
const run = {
  id: 5,
  head_sha: head,
  event: 'merge_group',
  path: '.github/workflows/ci.yml',
  repository,
  head_repository: repository,
  run_attempt: 1,
  status: 'in_progress',
  conclusion: null,
};
const listed = (total_count: unknown, ...runs: readonly unknown[]) =>
  mergeGroupCi({ total_count, workflow_runs: runs }, 'org/app', head);
const ci = (...runs: readonly unknown[]) => listed(runs.length, ...runs);

describe('the CI run of a merge group', () => {
  it('counts only the run GitHub made for that exact merge group', () => {
    expect(ci(run)).toBe(5);
    expect(ci()).toBeUndefined();
    for (const other of [
      { head_sha: 'b'.repeat(40) },
      { event: 'workflow_dispatch' },
      { event: 'pull_request' },
      { path: '.github/workflows/review-policy.yml' },
      { path: null },
      { repository: { full_name: 'fork/app' } },
      { head_repository: { full_name: 'fork/app' } },
    ])
      expect(() => ci({ ...run, ...other })).toThrow('holds run 5, which does not belong to it');
    expect(() => ci({ ...run, run_attempt: 2 })).toThrow('A rerun of CI');
  });

  it('is unknown when GitHub does not list every run, or lists one it cannot identify', () => {
    const other = { ...run, id: 2 };
    const full = Array.from({ length: 100 }, (_, index) => ({ ...run, id: index + 1 }));
    for (const [rows, total, fact] of [
      [[run], undefined, 'without its runs and their count'],
      [[run], 2, 'page 1 lists 1 of the 2 runs'],
      [[run, other], 1, 'page 1 lists 2 of the 1 runs'],
      [full, 101, 'GitHub counts 101 runs, more than the 100 it can list'],
      [[{ ...run, id: 0 }], 1, 'one of its runs has no valid id'],
      [[run, { ...other, id: 5 }], 2, 'lists one of its runs twice'],
      [[{ ...run, status: 'done' }], 1, 'a state it cannot confirm (done, null)'],
      [[{ ...run, status: 'completed' }], 1, 'a state it cannot confirm (completed, null)'],
      [
        [{ ...run, conclusion: undefined }],
        1,
        'a state it cannot confirm (in_progress, undefined)',
      ],
      [[run, other], 2, 'More than one CI run'],
    ] as const)
      expect(() => listed(total, ...rows)).toThrow(fact);
  });

  it('stops waiting at its limit and says what was missing', async () => {
    const wait = (read: () => string | undefined) =>
      waitFor(read, { until: Date.now() + 40, pause: 10, missing: 'CI has not saved a plan' });
    const read = vi.fn(() => undefined);
    await expect(wait(read)).rejects.toThrow('CI has not saved a plan');
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(read.mock.calls.length).toBeLessThan(6);
  });

  it('reads an incomplete answer again, but not a refusal', async () => {
    const wait = (read: () => string) =>
      waitFor(read, { until: Date.now() + 40, pause: 10, missing: 'nothing' });
    const incomplete = () => {
      throw new UnavailableEvidence('The list is incomplete');
    };
    await expect(wait(incomplete)).rejects.toThrow('nothing. The list is incomplete');
    const settled = vi.fn(() => 'complete').mockImplementationOnce(incomplete);
    await expect(wait(settled)).resolves.toBe('complete');
    const refusal = vi.fn(() => {
      throw new Error('CI was rerun');
    });
    await expect(wait(refusal)).rejects.toThrow('CI was rerun');
    expect(refusal).toHaveBeenCalledTimes(1);
  });
});
