import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeGroupCi, waitFor } from './queue-runs.ts';
import { reason } from './review-git.ts';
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
});

describe('the wait for evidence', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function waiting(look: (at: number) => string | undefined) {
    const start = performance.now();
    const outcome = waitFor(() => look(performance.now() - start), {
      within: 25_000,
      missing: 'CI has not saved a plan',
    }).then(
      (evidence) => ({ evidence, after: performance.now() - start }),
      (error: unknown) => ({ refusal: reason(error), after: performance.now() - start }),
    );
    await vi.runAllTimersAsync();
    return outcome;
  }
  const incomplete = () => {
    throw new UnavailableEvidence('The list is incomplete');
  };

  it('accepts evidence that arrives during the last partial pause', async () => {
    expect(await waiting((at) => (at > 20_001 ? 'plan' : incomplete()))).toEqual({
      evidence: 'plan',
      after: 25_000,
    });
  });

  it('refuses missing evidence once the time is over and says what was missing', async () => {
    expect(await waiting(() => undefined)).toEqual({
      refusal: 'CI has not saved a plan',
      after: 25_000,
    });
    expect(await waiting(incomplete)).toEqual({
      refusal: 'CI has not saved a plan. The list is incomplete',
      after: 25_000,
    });
  });

  it('passes on a refusal at once', async () => {
    const rerun = () => {
      throw new Error('CI was rerun');
    };
    expect(await waiting(rerun)).toEqual({ refusal: 'CI was rerun', after: 0 });
  });
});
