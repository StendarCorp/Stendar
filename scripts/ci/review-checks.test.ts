import { describe, expect, it } from 'vitest';
import { passed, reviewPolicyFixture } from './review-policy-fixture.ts';

const history =
  'actions/workflows/review-handoff.yml/runs?event=workflow_dispatch&branch=main&per_page=100';

describe('Checks for the judged decision', { timeout: 60_000 }, () => {
  it('requires both checks even when a grouped candidate enters the queue by hand', () => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue({ ahead: true });
    fixture.decide('primary-ready', fixture.head, 3, group.tree);
    fixture.api(history, { total_count: 0, workflow_runs: [] });
    for (const result of [fixture.admission(), fixture.candidate(group)]) {
      expect(result.status).toBe(1);
      expect(result.output).toBe('');
      expect(result.stderr).toContain('handoff');
    }
  });

  it('refuses a delivery check that stops confirming the decision during judgment', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    fixture.later(history, { total_count: 0, workflow_runs: [] });
    const result = fixture.admission();
    expect(result.status).toBe(1);
    expect(result.output).toBe('');
    expect(result.stderr).toContain('handoff');
  });

  it('rejects a diagnostic, a stale decision, an earlier prequeue run and a skipped observer', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    const repository = { full_name: 'org/app' };
    const check = (id: number, step: string, decision = 3) => ({
      id,
      run_number: id,
      repository,
      head_repository: repository,
      actor: { login: 'operator' },
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
      display_title: `Review ${step} PR 7 ${fixture.head} decision ${decision}`,
      head_branch: 'main',
      head_sha: fixture.base,
      event: 'workflow_dispatch',
      path: '.github/workflows/review-handoff.yml',
      created_at: `2026-01-01T00:0${id}:00Z`,
      updated_at: `2026-01-01T00:0${id}:30Z`,
    });
    const job = (id: number, conclusion: string) =>
      fixture.api(`actions/runs/${id}/attempts/1/jobs?per_page=100`, {
        total_count: 1,
        jobs: [
          {
            id: id + 10,
            run_id: id,
            name: 'check / observe',
            status: 'completed',
            conclusion: 'success',
            steps: [{ name: 'Observe the review decision', status: 'completed', conclusion }],
          },
        ],
      });
    const handoff = check(5, 'handoff');
    const prequeue = check(6, 'prequeue');
    const submit = (...runs: (typeof handoff)[]) => {
      fixture.api(history, { total_count: runs.length, workflow_runs: runs });
      return fixture.admission();
    };
    job(5, 'success');
    job(6, 'success');
    for (const result of [
      submit(handoff),
      submit(prequeue, check(5, 'diagnostic')),
      submit(check(6, 'prequeue', 4), handoff),
      submit(check(6, 'handoff'), check(5, 'prequeue')),
      submit({ ...prequeue, created_at: handoff.created_at }, handoff),
      submit({ ...prequeue, head_sha: fixture.original }, handoff),
      submit({ ...prequeue, run_attempt: 2 }, handoff),
    ])
      expect(result.status).toBe(1);
    job(6, 'skipped');
    expect(submit(prequeue, handoff).status).toBe(1);
    job(6, 'success');
    expect(passed(submit(prequeue, handoff))).toContain('Primary review reported ready');
  });
});
