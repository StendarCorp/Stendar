import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeGroupCi, waitFor } from './queue-runs.ts';
import { reason } from './review-git.ts';
import { UnavailableEvidence } from './review-run.ts';

vi.mock('node:timers/promises', () => ({
  setTimeout: (pause: number) => vi.advanceTimersByTimeAsync(pause),
}));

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
});

describe('the wait for evidence', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function waiting(within: number, look: (at: number) => string | undefined) {
    const start = performance.now();
    const looks: number[] = [];
    const read = () => {
      const at = performance.now() - start;
      looks.push(at);
      return look(at);
    };
    const outcome = await waitFor(read, { within, missing: 'CI has not saved a plan' }).then(
      (evidence) => ({ evidence }),
      (error: unknown) => ({ refusal: reason(error) }),
    );
    return { ...outcome, ended: performance.now() - start, looks };
  }
  const incomplete = () => {
    throw new UnavailableEvidence('The list is incomplete');
  };

  it('accepts evidence that arrives during the last partial pause', async () => {
    const saved = (at: number) => (at > 20_001 ? 'plan' : incomplete());
    expect(await waiting(25_000, saved)).toEqual({
      evidence: 'plan',
      ended: 25_000,
      looks: [0, 10_000, 20_000, 25_000],
    });
  });

  it.each([
    [25_000, [0, 10_000, 20_000, 25_000]],
    [20_000, [0, 10_000, 20_000]],
    [3_000, [0, 3_000]],
  ])('refuses missing evidence only once all %i ms have passed', async (within, looks) => {
    expect(await waiting(within, () => undefined)).toEqual({
      refusal: 'CI has not saved a plan',
      ended: within,
      looks,
    });
    expect(await waiting(within, incomplete)).toEqual({
      refusal: 'CI has not saved a plan. The list is incomplete',
      ended: within,
      looks,
    });
  });

  it('looks once more when a slow answer outlasts the time', async () => {
    const slow = (at: number) => {
      if (at > 0) return 'plan';
      vi.advanceTimersByTime(4_000);
      return undefined;
    };
    expect(await waiting(3_000, slow)).toEqual({
      evidence: 'plan',
      ended: 4_000,
      looks: [0, 4_000],
    });
  });

  it('passes on a refusal at once', async () => {
    const rerun = () => {
      throw new Error('CI was rerun');
    };
    expect(await waiting(25_000, rerun)).toEqual({ refusal: 'CI was rerun', ended: 0, looks: [0] });
  });
});
