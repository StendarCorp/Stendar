import { describe, expect, it } from 'vitest';
import { passed, reviewPolicyFixture } from './review-policy-fixture.ts';

const history =
  'actions/workflows/review-handoff.yml/runs?event=workflow_dispatch&branch=main&per_page=100';

function delivery(fixture: ReturnType<typeof reviewPolicyFixture>, expected = 3) {
  const repository = { full_name: 'org/app' };
  const check = (id: number, step: string, decision = expected) => ({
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
  const job = (id: number, conclusion: string, changedId?: number) =>
    (changedId ? fixture.later : fixture.api)(`actions/runs/${id}/attempts/1/jobs?per_page=100`, {
      total_count: 1,
      jobs: [
        {
          id: changedId ?? id + 10,
          run_id: id,
          name: 'check / observe',
          status: 'completed',
          conclusion: 'success',
          steps: [{ name: 'Observe the review decision', status: 'completed', conclusion }],
        },
      ],
    });
  return { check, job };
}

function listing(...runs: unknown[]) {
  return { total_count: runs.length, workflow_runs: runs };
}

describe('Checks for the judged decision', { timeout: 60_000 }, () => {
  it('requires both checks even when a grouped candidate enters the queue by hand', () => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue({ ahead: true });
    fixture.decide('primary-ready', fixture.head, 3, group.tree);
    fixture.api(history, listing());
    for (const result of [fixture.admission(), fixture.candidate(group)]) {
      expect(result.status).toBe(1);
      expect(result.output).toBe('');
      expect(result.stderr).toContain('handoff');
    }
  });

  it('refuses a delivery check that stops confirming the decision during judgment', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    fixture.later(history, listing());
    const result = fixture.admission();
    expect(result.status).toBe(1);
    expect(result.output).toBe('');
    expect(result.stderr).toContain('handoff');
  });

  it.each(['ordinary', 'emergency'])(
    'allows the first enforced %s handoff but refuses admission and the candidate without delivery checks',
    (kind) => {
      const fixture = reviewPolicyFixture();
      fixture.enforce('enforced');
      const group = fixture.queue();
      if (kind === 'ordinary') fixture.decide('primary-ready');
      else fixture.emergency();
      fixture.api(history, listing());
      const decision = kind === 'ordinary' ? '3' : '40';
      expect(passed(fixture.handoff({ REVIEW_EXPECTED_DECISION: decision }))).toContain(
        'Ready to hand off',
      );
      for (const result of [fixture.admission(), fixture.candidate(group)]) {
        expect(result.status).toBe(1);
        expect(result.output).toBe('');
        expect(result.stderr).toContain('handoff');
      }
    },
  );

  it.each([
    { change: 'only the latest prequeue disappears', missing: 1 },
    { change: 'a previous pair replaces both runs', missing: 3 },
    { change: 'the handoff ID changes', handoff: { id: 9 } },
    { change: 'the prequeue number changes', prequeue: { run_number: 9 } },
    { change: 'the observer job changes', jobId: 29 },
    { change: 'the handoff completion changes', handoff: { updated_at: '2026-01-01T00:06:45Z' } },
    { change: 'the prequeue start changes', prequeue: { created_at: '2026-01-01T00:08:15Z' } },
  ])('withholds judgment when $change between reads', (next) => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    const { check, job } = delivery(fixture);
    const handoff = check(6, 'handoff');
    const prequeue = check(8, 'prequeue');
    const previous = check(7, 'prequeue');
    const older = [check(5, 'prequeue'), check(4, 'handoff')];
    for (const id of [4, 5, 6, 7, 8, 9]) job(id, 'success');
    fixture.api(history, listing(prequeue, previous, handoff, ...older));
    const current = [{ ...prequeue, ...next.prequeue }, previous, { ...handoff, ...next.handoff }];
    fixture.later(history, listing(...current.slice(next.missing), ...older));
    if (next.jobId) job(6, 'success', next.jobId);
    const result = fixture.admission();
    expect(result.status).toBe(1);
    expect(result.output).toBe('');
    expect(result.stderr).toContain('evidence changed');
  });

  it.each(['2026-01-01T00:06:00Z', 'Jan 1, 2026 00:05:30 GMT'])(
    'requires a valid handoff completion strictly before prequeue starts, rejecting %s',
    (updated_at) => {
      const fixture = reviewPolicyFixture();
      fixture.decide('primary-ready');
      const { check, job } = delivery(fixture);
      job(5, 'success');
      job(6, 'success');
      fixture.api(history, listing(check(6, 'prequeue'), { ...check(5, 'handoff'), updated_at }));
      const result = fixture.admission();
      expect(result.status).toBe(1);
      expect(result.output).toBe('');
    },
  );

  it.each([
    { status: 'completed', conclusion: 'failure' },
    { status: 'in_progress', conclusion: null },
    { status: 'completed', conclusion: 'success', run_attempt: 2 },
  ])('requires a fresh handoff after a prequeue with $status and $conclusion', (state) => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const group = fixture.queue();
    const { check, job } = delivery(fixture, 40);
    const handoff = check(4, 'handoff');
    const failed = { ...check(5, 'prequeue'), ...state };
    const retry = check(6, 'prequeue');
    for (const id of [4, 5, 6, 7, 8]) job(id, 'success');
    fixture.api(history, listing(failed, handoff));
    const stopped = fixture.admission();
    expect(stopped.status).toBe(1);
    expect(stopped.output).toBe('');
    fixture.api(history, listing(retry, failed, handoff));
    const retried = fixture.candidate(group);
    expect(retried.status).toBe(1);
    expect(retried.output).toBe('');
    fixture.api(
      history,
      listing(check(8, 'prequeue'), check(7, 'handoff'), retry, failed, handoff),
    );
    expect(passed(fixture.candidate(group))).toContain('Emergency exception for PR 7');
  });

  it.each([
    { state: 'failed', change: { conclusion: 'failure' } },
    { state: 'overlapping', change: { created_at: '2026-01-01T00:06:29Z' } },
    { state: 'tied', change: { created_at: '2026-01-01T00:06:30Z' } },
    { state: 'ordered', change: { created_at: '2026-01-01T00:06:31Z' } },
  ])(
    'checks the $state prequeue on the next history page before accepting a retry',
    ({ state, change }) => {
      const fixture = reviewPolicyFixture();
      fixture.decide('primary-ready');
      const { check, job } = delivery(fixture);
      for (const id of [6, 7, 8]) job(id, 'success');
      const retry = { ...check(8, 'prequeue'), run_number: 108 };
      const unrelated = Array.from({ length: 99 }, (_, i) => ({
        ...check(8, 'diagnostic'),
        id: 200 - i,
        run_number: 107 - i,
      }));
      const earlier = { ...check(7, 'prequeue'), ...change };
      fixture.api(history, { total_count: 102, workflow_runs: [retry, ...unrelated] });
      fixture.api(history + '&page=2', {
        total_count: 102,
        workflow_runs: [earlier, check(6, 'handoff')],
      });
      const result = fixture.admission();
      if (state === 'ordered') {
        expect(passed(result)).toContain('Primary review reported ready');
      } else {
        expect(result.status).toBe(1);
        expect(result.output).toBe('');
      }
    },
  );

  it('rejects a diagnostic, a stale decision, an earlier prequeue run and a skipped observer', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    const { check, job } = delivery(fixture);
    const handoff = check(5, 'handoff');
    const prequeue = check(6, 'prequeue');
    const submit = (...runs: (typeof handoff)[]) => {
      fixture.api(history, listing(...runs));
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
