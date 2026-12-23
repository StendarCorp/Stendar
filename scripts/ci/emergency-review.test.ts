import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTypeScriptImportResolver } from './typescript-import-resolver.ts';
import {
  declaredActors,
  emergencyPolicyFiles,
  emergencyReasons,
  emergencyWorkflow,
} from './emergency-review.ts';
import { passed, refused, reviewPolicyFixture, type Outcome } from './review-policy-fixture.ts';

const fourHours = 4 * 60 * 60 * 1000;
const at = (time: number) => new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');

function notRecorded(outcome: Outcome) {
  expect(outcome.status, outcome.stdout).not.toBe(0);
  expect(outcome.summary).toBe('No emergency exception was recorded.\n');
  return outcome.stderr;
}

function publishedException(fixture: ReturnType<typeof reviewPolicyFixture>) {
  const listing = JSON.parse(
    readFileSync(join(fixture.root, fixture.emergencyHistory + '.response'), 'utf8'),
  ) as { workflow_runs: Record<string, unknown>[] };
  const [run] = listing.workflow_runs;
  if (!run) throw new Error('No emergency exception is published');
  return run;
}

function bothPaths(fixture: ReturnType<typeof reviewPolicyFixture>) {
  return [fixture.admission(), fixture.candidate(fixture.queue())];
}

const variables = (base: string, head: string) => {
  const setting = JSON.stringify({
    pullRequest: 7,
    base,
    head,
    reason: 'incident',
    issuedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  return {
    STENDAR_EMERGENCY_REVIEW: setting,
    REVIEW_EXCEPTION: setting,
    EMERGENCY_REASON: 'security',
    EMERGENCY_DECLARED_ACTOR: 'maintainer',
    STENDAR_REVIEW_FIX_PROOF: '{}',
  };
};

describe('emergency review exception', { timeout: 60_000 }, () => {
  it('lists the recording workflow and every module it runs as protected policy', () => {
    const resolver = createTypeScriptImportResolver({ repoRoot: process.cwd() });
    const closure = new Set<string>();
    const pending = ['scripts/ci/emergency-review.ts'];
    while (pending.length) {
      const file = pending.pop()!;
      if (closure.has(file)) continue;
      closure.add(file);
      for (const edge of resolver.resolve(file))
        if (edge.kind === 'repository' && edge.resolvedFile) pending.push(edge.resolvedFile);
        else expect(['external', 'path-literal']).toContain(edge.kind);
    }
    expect([...emergencyPolicyFiles].sort()).toEqual([emergencyWorkflow, ...closure].sort());
    const workflow = readFileSync(emergencyWorkflow, 'utf8');
    expect(workflow).toContain('run: node scripts/ci/emergency-review.ts');
    expect(workflow).not.toMatch(/\bvars\.|\bsecrets\./);
  });

  it('accepts eligible trusted main record', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    for (const outcome of bothPaths(fixture)) {
      const summary = passed(outcome);
      expect(summary).toContain(
        `Emergency exception for PR 7, ${fixture.base}..${fixture.head}, declared by the implementer through operator for main-ci-blocked, recorded by run 40`,
      );
      expect(summary).toContain('retrospective review is due within 24 hours of merge');
    }
  });

  it('stops when it cannot confirm the emergency exception history', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const exception = publishedException(fixture);
    const newer = {
      ...exception,
      id: 41,
      run_number: 41,
      display_title: 'Emergency review for PR 8',
    };
    for (const [listing, fact] of [
      [{ total_count: 2, workflow_runs: [exception] }, 'page 1 lists 1 of the 2 runs'],
      [{ total_count: 1, workflow_runs: [newer, exception] }, 'page 1 lists 2 of the 1 runs'],
      [
        { total_count: 2, workflow_runs: [{ ...newer, display_title: ' ' }, exception] },
        'a run on page 1 has no valid id, number or title',
      ],
      [
        { total_count: 2, workflow_runs: [{ ...newer, display_title: null }, exception] },
        'a run on page 1 has no valid id, number or title',
      ],
      [
        { total_count: 2, workflow_runs: [{ ...newer, id: null }, exception] },
        'a run on page 1 has no valid id, number or title',
      ],
      [
        { total_count: 2, workflow_runs: [{ ...newer, run_number: 0 }, exception] },
        'a run on page 1 has no valid id, number or title',
      ],
      [
        { total_count: 2, workflow_runs: [exception, newer] },
        'its runs are not in a single newest-first order',
      ],
      [
        { total_count: 1, workflow_runs: [{ ...exception, conclusion: 'mystery' }] },
        'run 40 is listed with a state it cannot confirm (completed, mystery)',
      ],
      [
        { total_count: 1, workflow_runs: [{ ...exception, status: 'mystery', conclusion: null }] },
        'run 40 is listed with a state it cannot confirm (mystery, null)',
      ],
      [
        { total_count: 2, workflow_runs: [{ ...newer, id: 40 }, exception] },
        'its runs are not in a single newest-first order',
      ],
    ] as const) {
      fixture.api(fixture.emergencyHistory, listing);
      for (const outcome of bothPaths(fixture)) {
        const stopped = refused(outcome);
        expect(stopped).toContain(`Emergency exception history could not be confirmed: ${fact}`);
        expect(stopped).not.toContain('Emergency exception for PR 7');
      }
    }
  });

  it('reads emergency exception history back to when the PR opened', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const exception = publishedException(fixture);
    const newer = Array.from({ length: 100 }, (_, index) => ({
      ...exception,
      id: 141 - index,
      run_number: 141 - index,
      display_title: 'Emergency review for PR 8',
    }));
    fixture.api(fixture.emergencyHistory, { total_count: 101, workflow_runs: newer });
    fixture.api(`${fixture.emergencyHistory}&page=2`, {
      total_count: 101,
      workflow_runs: [exception],
    });
    for (const outcome of bothPaths(fixture))
      expect(passed(outcome)).toContain('recorded by run 40');
    fixture.api(`${fixture.emergencyHistory}&page=2`, { total_count: 101, workflow_runs: [] });
    for (const outcome of bothPaths(fixture))
      expect(refused(outcome)).toContain(
        'Emergency exception history could not be confirmed: page 2 lists 0 of the 1 runs',
      );
  });

  it('rejects non-main run even with identical workflow', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    fixture.publishEmergency({ head_branch: 'copy-of-main' });
    for (const outcome of bothPaths(fixture))
      expect(refused(outcome)).toContain('ran from copy-of-main, not refs/heads/main');
    expect(notRecorded(fixture.record({ GITHUB_REF: 'refs/heads/copy-of-main' }))).toContain(
      'first attempt of a run on main',
    );
  });

  it('rejects edited branch workflow', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    fixture.git('switch', '--detach', fixture.base);
    const edited = fixture.commit(emergencyWorkflow, 'edited to always pass\n');
    fixture.git('switch', '--detach', fixture.base);
    fixture.publishEmergency({ head_branch: 'edited', head_sha: edited });
    expect(refused(fixture.admission())).toContain('ran from edited, not refs/heads/main');
    fixture.publishEmergency({ head_sha: edited });
    expect(refused(fixture.admission())).toContain('Unverifiable provenance');
  });

  it('rejects wrong repository or workflow path', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    for (const [change, reason] of [
      [{ repository: { full_name: 'other/app' } }, 'did not run in org/app'],
      [{ head_repository: { full_name: 'fork/app' } }, 'did not run in org/app'],
      [{ path: '.github/workflows/other.yml' }, 'not a dispatch of the trusted workflow'],
      [{ event: 'repository_dispatch' }, 'not a dispatch of the trusted workflow'],
    ] as const) {
      fixture.publishEmergency(change);
      for (const outcome of bothPaths(fixture)) expect(refused(outcome)).toContain(reason);
    }
    fixture.forge({ repository: 'other/app' });
    fixture.publishEmergency();
    expect(refused(fixture.admission())).toContain('does not match its GitHub run');
  });

  it('rejects changed workflow or policy code', () => {
    for (const path of emergencyPolicyFiles) {
      const fixture = reviewPolicyFixture();
      fixture.emergency();
      fixture.git('switch', '--detach', fixture.base);
      const changed = fixture.commit(path, 'changed policy\n');
      fixture.api('commits/main', { sha: changed });
      const outcome = fixture.admission({ GITHUB_SHA: changed, REVIEW_POLICY_SHA: changed });
      expect(refused(outcome)).toContain(
        `differs from the protected version at ${changed}: ${path}`,
      );
    }
  });

  it('rejects unverifiable provenance', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    fixture.git('switch', '--orphan', 'unrelated');
    const unrelated = fixture.commit('scripts/ci/review-plan.ts', 'planner');
    fixture.git('switch', '--detach', fixture.base);
    for (const sha of ['f'.repeat(40), unrelated, fixture.head]) {
      fixture.publishEmergency({ head_sha: sha });
      for (const outcome of bothPaths(fixture))
        expect(refused(outcome)).toContain('Unverifiable provenance');
    }
    for (const [change, field] of [
      [{ head_sha: fixture.base.slice(0, 12) }, 'head_sha'],
      [{ created_at: 'yesterday' }, 'created_at'],
    ] as const) {
      fixture.publishEmergency(change);
      for (const outcome of bothPaths(fixture))
        expect(refused(outcome)).toContain(`Emergency run metadata is incomplete: ${field}`);
    }
  });

  it('rejects failed or incomplete run', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    for (const change of [
      { conclusion: 'failure' },
      { conclusion: 'cancelled' },
      { status: 'in_progress', conclusion: null },
      { status: 'queued', conclusion: null },
    ]) {
      fixture.publishEmergency(change);
      for (const outcome of bothPaths(fixture))
        expect(refused(outcome)).toContain('did not complete successfully');
    }
    fixture.publishEmergency();
    fixture.api('actions/runs/40/artifacts?name=emergency-review-authorization', {
      total_count: 0,
      artifacts: [],
    });
    expect(refused(fixture.admission())).toContain('Expected one emergency-review-authorization');
  });

  it('rejects variable-only authorization', () => {
    const fixture = reviewPolicyFixture();
    const env = variables(fixture.base, fixture.head);
    for (const outcome of [fixture.admission(env), fixture.candidate(fixture.queue(), env)])
      expect(refused(outcome)).toContain(
        'No review decision is recorded for PR 7. No emergency exception applies either',
      );
    fixture.decide('emergency');
    expect(refused(fixture.admission(env))).toContain('emergency simulation');
  });

  it('variables cannot repair invalid evidence', () => {
    const fixture = reviewPolicyFixture();
    const env = variables(fixture.base, fixture.head);
    fixture.emergency();
    for (const [change, reason] of [
      [{ conclusion: 'failure' }, 'did not complete successfully'],
      [{ head_branch: 'feature' }, 'not refs/heads/main'],
      [{ run_attempt: 2 }, 'was rerun'],
    ] as const) {
      fixture.publishEmergency(change);
      for (const outcome of [fixture.admission(env), fixture.candidate(fixture.queue(), env)])
        expect(refused(outcome)).toContain(reason);
    }
    expect(notRecorded(fixture.record({ ...env, EMERGENCY_REASON: 'slow-review' }))).toContain(
      'does not qualify',
    );
  });

  it('variables cannot alter valid authorization', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const group = fixture.queue();
    const plain = [passed(fixture.admission()), passed(fixture.candidate(group))];
    for (const env of [
      variables(fixture.base, fixture.head),
      { STENDAR_EMERGENCY_REVIEW: '', REVIEW_EXCEPTION: '' },
      { STENDAR_EMERGENCY_REVIEW: '{"pullRequest":8,"reason":"availability"}' },
    ])
      expect([passed(fixture.admission(env)), passed(fixture.candidate(group, env))]).toEqual(
        plain,
      );
  });

  it('each authorized actor can invoke independently', () => {
    for (const actor of declaredActors) {
      const fixture = reviewPolicyFixture();
      fixture.emergency({ EMERGENCY_DECLARED_ACTOR: actor });
      expect(fixture.authorization()).toMatchObject({
        declaredActor: actor,
        githubActor: 'operator',
      });
      for (const outcome of bothPaths(fixture))
        expect(passed(outcome)).toContain(`declared by the ${actor} through operator`);
    }
  });

  it('rejects unknown declared actor', () => {
    const fixture = reviewPolicyFixture();
    for (const actor of ['contractor', 'owner', 'Maintainer', ''])
      expect(notRecorded(fixture.record({ EMERGENCY_DECLARED_ACTOR: actor || ' ' }))).toContain(
        'The declared actor must be one of maintainer, implementer, reviewer, team-lead',
      );
    fixture.emergency();
    fixture.forge({ declaredActor: 'contractor' });
    fixture.publishEmergency();
    for (const outcome of bothPaths(fixture))
      expect(refused(outcome)).toContain('The declared actor must be one of');
  });

  it('rejects ineligible reasons including outage alone', () => {
    const fixture = reviewPolicyFixture();
    for (const reason of [
      'review-outage',
      'slow-review',
      'convenience',
      'rounds-exhausted',
      'incident',
    ])
      for (const outage of ['true', 'false'])
        expect(
          notRecorded(
            fixture.record({ EMERGENCY_REASON: reason, EMERGENCY_REVIEW_OUTAGE: outage }),
          ),
        ).toContain('does not qualify, and a review outage qualifies only alongside one of them');
    expect(notRecorded(fixture.record({ EMERGENCY_REVIEW_OUTAGE: 'maybe' }))).toContain(
      'outage flag',
    );
    for (const reason of emergencyReasons) {
      fixture.emergency({ EMERGENCY_REASON: reason, EMERGENCY_REVIEW_OUTAGE: 'true' });
      expect(passed(fixture.admission())).toContain(`for ${reason} with a review outage`);
    }
    fixture.forge({ reason: 'review-outage' });
    fixture.publishEmergency();
    expect(refused(fixture.admission())).toContain('does not qualify');
  });

  it('rejects missing prior incident', () => {
    const fixture = reviewPolicyFixture();
    for (const recorded of ['false', 'yes'])
      expect(notRecorded(fixture.record({ EMERGENCY_INCIDENT_RECORDED: recorded }))).toContain(
        'Open the private incident ticket before recording',
      );
    fixture.emergency();
    fixture.forge({ incidentRecordedFirst: false });
    fixture.publishEmergency();
    for (const outcome of bothPaths(fixture))
      expect(refused(outcome)).toContain('Open the private incident ticket before recording');
  });

  it('rejects wrong PR or changed base or head', () => {
    const fixture = reviewPolicyFixture();
    expect(notRecorded(fixture.record({ EMERGENCY_HEAD: fixture.reviewed }))).toContain(
      `PR 7 is at ${fixture.head}`,
    );
    expect(notRecorded(fixture.record({ EMERGENCY_BASE: fixture.original }))).toContain(
      'main commit this run started from',
    );
    expect(notRecorded(fixture.record({ EMERGENCY_PR_RUN: '1' }))).toContain(
      'does not cover the PR head',
    );
    fixture.emergency();
    fixture.forge({ pullRequest: 8 });
    fixture.publishEmergency();
    expect(refused(fixture.admission())).toContain('does not match its GitHub run');
    fixture.emergency();
    const moved = fixture.reviewed;
    fixture.pullRequestAt(moved);
    expect(refused(fixture.admission({ REVIEW_HEAD: moved }))).toContain('A changed head ends');
    expect(refused(fixture.candidate(fixture.queue()))).toContain('A changed head ends');
    fixture.pullRequestAt(fixture.head);
    const group = fixture.queue({ advance: true });
    expect(refused(fixture.candidate(group))).toContain('A changed base ends');
    fixture.api('commits/main', { sha: group.next });
    expect(
      refused(fixture.admission({ GITHUB_SHA: group.next, REVIEW_POLICY_SHA: group.next })),
    ).toContain('A changed base ends');
  });

  it('expires at four hours', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency({}, at(Date.now() - fourHours + 120_000));
    expect(fixture.authorization()).toMatchObject({
      expiresAt: new Date(
        Date.parse(String(fixture.authorization().issuedAt)) + fourHours,
      ).toISOString(),
    });
    for (const outcome of bothPaths(fixture)) passed(outcome);
    fixture.emergency({}, at(Date.now() - fourHours));
    for (const outcome of bothPaths(fixture))
      expect(refused(outcome)).toContain('four hours after it was issued');
    fixture.emergency({}, at(Date.now() + 120_000));
    expect(refused(fixture.admission())).toContain('expired');
    fixture.emergency();
    fixture.forge({ expiresAt: at(Date.now() + 2 * fourHours) });
    fixture.publishEmergency();
    expect(refused(fixture.admission())).toContain('Invalid emergency authorization');
  });

  it('rejects reuse after merge', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    fixture.pullRequestAt(fixture.head, { state: 'closed', merged: true });
    expect(refused(fixture.admission())).toContain('already merged');
    fixture.pullRequestAt(fixture.head);
    fixture.git('switch', '--detach', fixture.head);
    const landed = fixture.commit('docs/src/content/docs/reference/after.md', 'after');
    fixture.git('switch', '--detach', fixture.base);
    expect(refused(fixture.admission({ GITHUB_SHA: landed, REVIEW_POLICY_SHA: landed }))).toContain(
      'already merged',
    );
  });

  it('rerun cannot extend expiry', () => {
    const fixture = reviewPolicyFixture();
    const expired = at(Date.now() - fourHours - 60_000);
    fixture.emergency({}, expired);
    fixture.publishEmergency({ run_attempt: 2 });
    for (const outcome of bothPaths(fixture)) expect(refused(outcome)).toContain('was rerun');
    fixture.publishEmergency();
    const renewed = Date.now() - 60_000;
    fixture.forge({ issuedAt: at(renewed), expiresAt: at(renewed + fourHours) });
    fixture.publishEmergency({ created_at: expired });
    expect(refused(fixture.admission())).toContain('does not match its GitHub run');
    expect(notRecorded(fixture.record({ GITHUB_RUN_ATTEMPT: '2' }))).toContain(
      'first attempt of a run on main',
    );
  });

  it('preserves failed checks missing verification and holds', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    fixture.requiredCheck('failure');
    for (const outcome of bothPaths(fixture))
      expect(refused(outcome)).toContain('required check ci has not passed');
    fixture.requiredCheck('success');
    fixture.pullRequestAt(fixture.head, { labels: [{ name: 'outside-bug-request' }] });
    for (const outcome of bothPaths(fixture))
      expect(refused(outcome)).toContain('carries outside-bug-request');
    fixture.pullRequestAt(fixture.head);
    fixture.decide('hold');
    for (const outcome of bothPaths(fixture)) expect(refused(outcome)).toContain('on hold');
    fixture.decide('primary-ready', fixture.reviewed);
    fixture.ci(2, fixture.base, fixture.head, 'failure');
    expect(refused(fixture.admission())).toContain('Missing successful PR planning job');
    fixture.ci(2, fixture.base, fixture.head);
    const group = fixture.queue();
    fixture.api('actions/runs/5/jobs?per_page=100', {
      total_count: 1,
      jobs: [
        {
          id: 1,
          run_id: 5,
          name: 'Plan change verification and review',
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    });
    expect(refused(fixture.candidate(group))).toContain('did not plan the candidate');
    const signed = fixture.queue();
    fixture.api('commits/' + signed.candidate, {
      sha: signed.candidate,
      parents: [{ sha: signed.next }],
      committer: { login: 'web-flow' },
      commit: { verification: { verified: false }, tree: { sha: 'f'.repeat(40) } },
    });
    expect(refused(fixture.candidate(signed))).toContain('verified signature');
    expect(passed(fixture.admission())).toContain('Emergency exception for PR 7');
  });

  it('keeps the fix proof obligation through an emergency', () => {
    const fixture = reviewPolicyFixture({ fix: true });
    fixture.emergency();
    for (const outcome of bothPaths(fixture))
      expect(passed(outcome)).toContain(
        'PR fix proof is checked privately before queueing and cannot be supplied or waived here.',
      );
    const plain = passed(fixture.admission());
    expect(passed(fixture.admission({ STENDAR_REVIEW_FIX_PROOF: '{"verdict":"proven"}' }))).toBe(
      plain,
    );
    const proof = fixture.spawn('scripts/ci/emergency-incident.ts', {
      STENDAR_EMERGENCY_INCIDENT: JSON.stringify({
        ticket: 'PRIVATE-1',
        invoker: 'fixture invoker',
        declaredActor: 'implementer',
        githubIdentity: 'operator',
        repository: 'org/app',
        pullRequest: 7,
        base: fixture.base,
        head: fixture.head,
        reason: 'main-ci-blocked',
        reviewOutage: false,
        whyReviewCannotWait: 'fixture',
        openedAt: '2026-01-01T00:00:00Z',
      }),
    });
    expect(proof.status).toBe(1);
    expect(proof.stderr).toContain('This PR owes fix proof');
    const mismatched = fixture.spawn('scripts/ci/emergency-incident.ts', {
      STENDAR_EMERGENCY_INCIDENT: JSON.stringify({
        ticket: 'PRIVATE-1',
        invoker: 'fixture invoker',
        declaredActor: 'implementer',
        githubIdentity: 'operator',
        repository: 'org/app',
        pullRequest: 7,
        base: fixture.base,
        head: fixture.head,
        reason: 'main-ci-blocked',
        reviewOutage: false,
        whyReviewCannotWait: 'fixture',
        openedAt: '2026-01-01T00:00:00Z',
      }),
      STENDAR_REVIEW_FIX_PROOF: JSON.stringify({
        base: fixture.original,
        head: fixture.head,
        fixCommits: [],
        exemptions: [],
        verdict: 'proven',
        assertion: null,
      }),
    });
    expect(mismatched.status).toBe(1);
    expect(mismatched.stderr).toContain('The fix proof covers different commits');
  });
});
