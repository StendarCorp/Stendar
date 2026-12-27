import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, describe, expect, it } from 'vitest';
import type { Judgment } from './queue-gate.ts';
import { passed, reviewPolicyFixture } from './review-policy-fixture.ts';

type Fixture = ReturnType<typeof reviewPolicyFixture>;

function judgment(fixture: Fixture, env: Record<string, string> = {}) {
  fixture.enforce('enforced');
  const result = fixture.admission(env);
  passed(result);
  const output = /^judgment=(.+)$/m.exec(result.output)?.[1];
  if (!output) throw new Error('The judge supplied no judgment');
  return output;
}

function admitted(result: ReturnType<Fixture['gate']>, judged: string) {
  passed(result);
  const confirmation = /^enqueue=true\nconfirmation=(.+)\n$/.exec(result.output)?.[1];
  assert(confirmation);
  const { pullRequest, base, head, runAttempt, evidence } = JSON.parse(judged) as Judgment;
  expect(JSON.parse(confirmation)).toMatchObject({
    pullRequest,
    base,
    head,
    runAttempt,
    record: evidence.record,
    exception: evidence.exception,
  });
}

function stopped(result: ReturnType<Fixture['gate']>) {
  expect(result.output, result.summary).toBe('');
  expect(result.status).toBe(1);
  return result.summary;
}

describe('Enforced queue entry', { timeout: 30000 }, () => {
  it('stops queue entry when this PR receives a hold after judgment', () => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue({ ahead: true });
    fixture.decide('primary-ready', fixture.head, 3, group.tree);
    const other = fixture.pullRequest(8, { 'notes/other.md': 'other' });
    const judged = judgment(fixture);
    other.decide('hold');
    const unaffected = fixture.gate(judged);
    passed(unaffected);
    expect(unaffected.output).toMatch(/^enqueue=true$/m);
    fixture.decide('hold', fixture.head, 82);
    expect(stopped(fixture.gate(judged))).toContain('Review of PR 7 is on hold');
  });

  it('emits the matching confirmation when another PR receives a hold', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    const other = fixture.pullRequest(8, { 'notes/other.md': 'other' });
    const judged = judgment(fixture);
    other.decide('hold');
    const result = fixture.gate(judged);
    admitted(result, judged);
    expect(result.summary).toContain('Queue entry requested for PR 7');
  });

  it.each([
    [
      'outside hold',
      (f: Fixture) => f.pullRequestAt(f.head, { labels: [{ name: 'outside-review' }] }),
      'carries outside-review',
    ],
    [
      'failed check',
      (f: Fixture) => f.requiredCheck('failure'),
      'required check ci has not passed',
    ],
    [
      'pending check',
      (f: Fixture) => f.requiredCheck('pending'),
      'required check ci has not passed',
    ],
    ['draft conversion', (f: Fixture) => f.pullRequestAt(f.head, { draft: true }), 'is a draft'],
    [
      'changed target',
      (f: Fixture) => f.pullRequestAt(f.head, { base: { ref: 'other', repo: { id: 1 } } }),
      'targets other',
    ],
  ] as const)('confines a late %s to the affected PR', (_, change, reason) => {
    const fixture = reviewPolicyFixture();
    const other = fixture.pullRequest(8, { 'notes/other.md': 'other' });
    other.decide('primary-ready');
    fixture.decide('primary-ready');
    const judged = judgment(fixture);
    const eligible = judgment(fixture, { REVIEW_PR: '8', REVIEW_HEAD: other.head });
    change(fixture);
    expect(stopped(fixture.gate(judged))).toContain(reason);
    const unaffected = fixture.gate(eligible, { QUEUE_PULL_REQUEST: '8', QUEUE_HEAD: other.head });
    admitted(unaffected, eligible);
  });

  it.each(['author', 'dispatcher', 'operator'])(
    'rechecks write access for the %s after judgment',
    (actor) => {
      const fixture = reviewPolicyFixture();
      fixture.pullRequestAt(fixture.head, { user: { login: 'author' } });
      fixture.api('collaborators/author/permission', { permission: 'write' });
      fixture.api('collaborators/dispatcher/permission', { permission: 'write' });
      fixture.decide('primary-ready');
      const judged = judgment(fixture);
      const dispatch = { GITHUB_TRIGGERING_ACTOR: 'dispatcher' };
      admitted(fixture.gate(judged, dispatch), judged);
      fixture.api(`collaborators/${actor}/permission`, { permission: 'read' });
      expect(stopped(fixture.gate(judged, dispatch))).toContain('has read access');
    },
  );

  it.each([
    ['current', 2],
    ['carried', 1],
  ] as const)('requires the same successful %s CI run and plan through queue entry', (_, run) => {
    const fixture = reviewPolicyFixture();
    const [base, head] =
      run === 2 ? [fixture.base, fixture.head] : [fixture.original, fixture.reviewed];
    fixture.decide('primary-ready', fixture.head, 3, undefined, run === 1 ? run : undefined);
    const judged = judgment(fixture);
    admitted(fixture.gate(judged), judged);
    const refuses = (change: string, reason: string) => {
      const result = fixture.gate(judged);
      expect.soft(result, change).toMatchObject({ status: 1, output: '' });
      expect.soft(result.summary, change).toContain(reason);
    };
    fixture.ciRun(run, head, { run_attempt: 2 });
    refuses('rerun', 'successful first attempt');
    fixture.ciRun(run, head, { status: 'in_progress', conclusion: null });
    refuses('pending', 'has not finished');
    fixture.ciRun(run, head, { conclusion: 'failure' });
    refuses('failed', 'successful first attempt');
    fixture.ciRun(run, head, { actor: { login: 'another' } });
    refuses('different run actor', 'Review evidence changed');
    fixture.ciRun(run, head);
    const listing = `actions/runs/${run}/artifacts?name=stendar-review-plan`;
    const saved = JSON.parse(readFileSync(join(fixture.root, listing + '.response'), 'utf8')) as {
      artifacts: [Record<string, unknown>];
    };
    const [artifact] = saved.artifacts;
    fixture.api(listing, { total_count: 0, artifacts: [] });
    refuses('missing plan', 'Expected one stendar-review-plan');
    fixture.api(listing, { total_count: 1, artifacts: [{ ...artifact, expired: true }] });
    refuses('expired plan', 'Invalid or expired stendar-review-plan');
    const archive = readFileSync(join(fixture.root, `actions/artifacts/${run}/zip.response`));
    fixture.write(join(fixture.root, 'actions/artifacts/90/zip.response'), archive);
    fixture.api(listing, { total_count: 1, artifacts: [{ ...artifact, id: 90 }] });
    refuses('replacement with the same contents', 'Review evidence changed');
    fixture.plan(run, base, head, { reviewerCount: 2 });
    refuses('changed contents', 'Review evidence changed');
  });

  it.each(['hold', 'primary-ready', 'exception', 'head', 'main'])(
    'stops when %s changes during the plan read',
    (change) => {
      const fixture = reviewPolicyFixture();
      if (change === 'exception') fixture.emergency();
      else fixture.decide('primary-ready');
      const judged = judgment(fixture);
      const plan = 'actions/artifacts/2/zip';
      if (change === 'main')
        fixture.afterRead(plan, 'commits/main', () =>
          fixture.api('commits/main', { sha: fixture.original }),
        );
      else if (change === 'head')
        fixture.afterRead(plan, 'pulls/7', () => fixture.pullRequestAt(fixture.reviewed));
      else if (change === 'exception') {
        passed(fixture.record({}, undefined, 41));
        fixture.afterRead(plan, fixture.emergencyHistory, () => fixture.publishEmergency({}, 41));
      } else
        fixture.afterRead(plan, fixture.pilotHistory, () =>
          fixture.decide(change === 'hold' ? 'hold' : 'primary-ready', fixture.head, 4),
        );
      expect(stopped(fixture.gate(judged))).toMatch(
        /Review decision changed|Emergency exception changed|Main moved|PR moved/,
      );
    },
  );

  it('refuses an exception that expires during the final plan read', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const judged = judgment(fixture);
    const expires = Date.parse(String(fixture.authorization().expiresAt));
    const clock = `import { readFileSync } from 'node:fs';
      Date.now = () => readFileSync('../reads', 'utf8').includes('actions/artifacts/2/zip')
        ? ${expires} : ${expires - 1};`;
    const result = fixture.gate(judged, {
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(clock)}`,
    });
    expect(stopped(result)).toContain('exception from run 40 expired');
  });

  it('requires a fresh judgment even when a newer decision gives the same verdict', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    const judged = judgment(fixture);
    fixture.decide('primary-ready', fixture.head, 4);
    expect(stopped(fixture.gate(judged))).toContain('Review decision changed');
  });

  it('refuses queue entry when the decision history is incomplete after judgment', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    const judged = judgment(fixture);
    fixture.api(fixture.pilotHistory, { total_count: 1, workflow_runs: [] });
    expect(stopped(fixture.gate(judged))).toContain('Review history could not be confirmed');
  });

  it('requires the judged exception to remain valid through queue entry', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const judged = judgment(fixture);
    admitted(fixture.gate(judged), judged);
    const clock = `Date.now = () => ${Date.parse(String(fixture.authorization().expiresAt))};`;
    const expired = fixture.gate(judged, {
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(clock)}`,
    });
    expect(stopped(expired)).toContain('exception from run 40 expired');
  });

  it('refuses queue entry when the exception history is incomplete after judgment', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const judged = judgment(fixture);
    fixture.api(fixture.emergencyHistory, { total_count: 1, workflow_runs: [] });
    expect(stopped(fixture.gate(judged))).toContain('Emergency exception history');
  });

  it('refuses a changed decision artifact even if GitHub still lists the same run', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('both-ready');
    const judged = judgment(fixture);
    fixture.decide('primary-ready');
    expect(stopped(fixture.gate(judged))).toContain('Review evidence changed');
  });

  it('refuses an enforced judgment without the evidence that passed', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    const judged = JSON.parse(judgment(fixture)) as Record<string, unknown>;
    delete judged.evidence;
    expect(stopped(fixture.gate(JSON.stringify(judged)))).toContain('incomplete or invalid');
  });

  it('refuses an exception replaced after judgment', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const judged = judgment(fixture);
    passed(fixture.record({}, undefined, 41));
    fixture.publishEmergency({}, 41);
    expect(stopped(fixture.gate(judged))).toContain('Emergency exception changed');
  });

  it('refuses queue entry when GitHub omits the opening time needed to check history', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    const judged = judgment(fixture);
    fixture.pullRequestAt(fixture.head, { created_at: null });
    expect(stopped(fixture.gate(judged))).toContain('when PR 7 opened');
  });
});
