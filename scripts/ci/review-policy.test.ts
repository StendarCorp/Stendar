import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { emergencyWorkflow, parseAuthorization } from './emergency-review.ts';
import {
  heldReadMarginSeconds,
  judgeWorkflow,
  passed,
  refused,
  reviewPolicyFixture,
  type Outcome,
} from './review-policy-fixture.ts';
import { movedClock } from './moved-clock-fixture.ts';
import type { EvidenceTime } from './emergency-evidence.ts';
import { confirmJudged, JudgmentStop, type JudgedState } from './review-judgment.ts';

type Fixture = ReturnType<typeof reviewPolicyFixture>;
type QueuedPullRequest = ReturnType<Fixture['pullRequest']>;

const hour = 60 * 60 * 1000;
const stopKind = (stop: () => unknown) => {
  try {
    stop();
  } catch (error) {
    if (error instanceof JudgmentStop) return error.kind;
    return 'not a judgment stop';
  }
  return 'no stop';
};
const issued = Date.parse('2026-03-02T10:00:00Z');
const sha = (digit: string) => digit.repeat(40);

const authorization = parseAuthorization({
  version: 1,
  repository: 'org/app',
  workflow: emergencyWorkflow,
  ref: 'refs/heads/main',
  run: 40,
  pullRequest: 7,
  base: sha('a'),
  head: sha('b'),
  prRun: 2,
  declaredActor: 'maintainer',
  githubActor: 'operator',
  reason: 'security',
  reviewOutage: false,
  incidentRecordedFirst: true,
  issuedAt: new Date(issued).toISOString(),
  expiresAt: new Date(issued + 4 * hour).toISOString(),
});

const judged: JudgedState = {
  head: sha('b'),
  main: sha('a'),
  record: undefined,
  emergency: { id: 40, sequence: 40 },
};

const recorded = (id: number, sequence: number, actor = 'Stendar-Support') => ({
  id,
  sequence,
  actor,
  base: sha('a'),
});

const unconfirmedNext = (run: string) =>
  `do not hand off or queue PR 7 yet. This does not show that PR 7 has no decision. Run this check again, and if the evidence still cannot be confirmed, check ${run} and the review history by hand before recording anything.`;
const handoffStops = (base: string, head: string, moved: string) => ({
  enforced: {
    'queue facts': `Not ready to hand off: Review coverage could not be confirmed. PR admission requirements are not met: pull request 7 is at ${moved}, not the reviewed head ${head}; review the current head and queue it with that SHA. Repository org/app, PR 7, expected ${base}..${head}, recorded unknown. Next step: ${unconfirmedNext('the decision run')}`,
    'final comparison': `Not ready to hand off: Review coverage could not be confirmed. The PR moved from ${head} to ${moved} during the review policy checks. Repository org/app, PR 7, expected ${base}..${head}, recorded unknown. Next step: do not hand off or queue PR 7. Confirm its current comparison the current comparison of PR 7 and run this check with that head. Record a fresh decision only after verifying the review of that comparison.`,
  },
  advisory: {
    'queue facts': `Not ready to hand off: Review coverage could not be confirmed. PR 7 moved from ${head} to ${moved} during the check, so the comparison for PR 7 cannot be confirmed. Repository org/app, PR 7, expected ${base}..${head}, recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step: ${unconfirmedNext('decision run 3')}`,
    'final comparison': `Not ready to hand off: Review coverage could not be confirmed. PR 7 moved from ${head} to ${moved} during the check, so the comparison for PR 7 cannot be confirmed. Repository org/app, PR 7, expected ${base}..${head}, current ${base}..${moved}, recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step: ${unconfirmedNext('decision run 3')}`,
  },
});

function response(fixture: ReturnType<typeof reviewPolicyFixture>, path: string): unknown {
  return JSON.parse(readFileSync(join(fixture.root, path + '.response'), 'utf8'));
}

describe('protected review policy judge', { timeout: 120_000 }, () => {
  it('names where the workflow definition and the judge scripts came from', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    expect(passed(fixture.admission())).toContain(
      `Workflow .github/workflows/merge-queue.yml at ${fixture.base} defines the judge as at ${fixture.base}, and the judge scripts come from ${fixture.base}`,
    );
    const group = fixture.queue();
    expect(passed(fixture.candidate(group))).toContain(
      `Workflow ${judgeWorkflow} at ${group.candidate} defines the judge as at ${group.next}, and the judge scripts come from ${group.next}`,
    );
    const pinned = {
      GITHUB_WORKFLOW_REF: `org/app/${judgeWorkflow}@${fixture.original}`,
      GITHUB_WORKFLOW_SHA: fixture.original,
    };
    expect(passed(fixture.candidate(group, pinned))).toContain(
      `Workflow ${judgeWorkflow} at ${fixture.original} defines the judge as at ${group.next}`,
    );
    const opened = fixture.spawn('scripts/ci/review-policy.ts', {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_BASE_REF: 'main',
      GITHUB_REF: 'refs/pull/7/merge',
      GITHUB_WORKFLOW_REF: `org/app/${judgeWorkflow}@refs/pull/7/merge`,
      REVIEW_POLICY_SHA: fixture.base,
    });
    expect(passed(opened)).toContain('the judge scripts come from');
  });

  it('refuses a judge run from a proposed workflow definition', () => {
    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    fixture.git('switch', '--detach', fixture.base);
    const proposed = fixture.commit(judgeWorkflow, 'proposed judge without the policy step\n');
    fixture.git('switch', '--detach', fixture.base);
    const group = fixture.queue();
    for (const [env, reason] of [
      [
        {
          GITHUB_WORKFLOW_REF: `org/app/${judgeWorkflow}@refs/heads/proposal`,
          GITHUB_WORKFLOW_SHA: proposed,
        },
        `The workflow definition at ${proposed} differs from the protected review policy workflow`,
      ],
      [
        { GITHUB_WORKFLOW_SHA: 'f'.repeat(40) },
        'differs from the protected review policy workflow',
      ],
      [{ GITHUB_WORKFLOW_SHA: 'main' }, 'differs from the protected review policy workflow'],
      [
        { GITHUB_WORKFLOW_REF: `other/app/${judgeWorkflow}@refs/heads/main` },
        'not from the review policy or queue workflow of org/app',
      ],
      [
        { GITHUB_WORKFLOW_REF: 'org/app/.github/workflows/ci.yml@refs/heads/main' },
        'not from the review policy or queue workflow of org/app',
      ],
      [{ GITHUB_WORKFLOW_REF: `org/app/${judgeWorkflow}` }, 'not from the review policy'],
    ] as const) {
      expect(refused(fixture.admission(env))).toContain(reason);
      expect(refused(fixture.candidate(group, env))).toContain(reason);
    }
    const opened = fixture.spawn('scripts/ci/review-policy.ts', {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_BASE_REF: 'main',
      GITHUB_WORKFLOW_REF: `org/app/${judgeWorkflow}@refs/pull/7/merge`,
      GITHUB_WORKFLOW_SHA: proposed,
      REVIEW_POLICY_SHA: fixture.base,
    });
    expect(refused(opened)).toContain('A definition proposed by this change');
  });

  it('binds coverage to the evidence it judged', () => {
    const changed = (fixture: ReturnType<typeof reviewPolicyFixture>, reason: string) => {
      expect(refused(fixture.admission())).toContain(reason);
    };

    const held = reviewPolicyFixture();
    held.emergency();
    held.decide('hold');
    const hold = response(held, held.pilotHistory);
    held.api(held.pilotHistory, { total_count: 0, workflow_runs: [] });
    held.later(held.pilotHistory, hold);
    changed(held, 'Review decision changed during comparison. A new decision, including a hold');

    const replaced = reviewPolicyFixture();
    replaced.decide('primary-ready');
    const first = response(replaced, replaced.pilotHistory);
    replaced.decide('hold', replaced.head, 4);
    const holdLater = response(replaced, replaced.pilotHistory);
    replaced.api(replaced.pilotHistory, first);
    replaced.later(replaced.pilotHistory, holdLater);
    changed(replaced, 'Review decision changed during comparison');

    const relisted = reviewPolicyFixture();
    relisted.decide('primary-ready');
    const judgedListing = response(relisted, relisted.pilotHistory) as {
      workflow_runs: Record<string, unknown>[];
    };
    relisted.later(relisted.pilotHistory, {
      ...judgedListing,
      workflow_runs: judgedListing.workflow_runs.map((run) =>
        run.display_title === 'Review coverage for PR 7'
          ? { ...run, actor: { login: 'someone-else' } }
          : run,
      ),
    });
    const relistedOutcome = refused(relisted.admission());
    expect(relistedOutcome).toContain(
      'Review history could not be confirmed again during the review policy checks: it lists decision run 3 again with different details',
    );
    expect(relistedOutcome).not.toContain('Review decision changed');

    const vanished = reviewPolicyFixture();
    vanished.decide('primary-ready');
    vanished.later(vanished.pilotHistory, { total_count: 0, workflow_runs: [] });
    const vanishedOutcome = refused(vanished.admission());
    expect(vanishedOutcome).toContain(
      'Review history could not be confirmed again during the review policy checks: it lists no decision where it listed decision run 3',
    );
    expect(vanishedOutcome).not.toContain('Emergency exception for PR 7');

    const renewed = reviewPolicyFixture();
    renewed.emergency();
    const runs = response(renewed, renewed.emergencyHistory);
    const [run] = Array.isArray((runs as { workflow_runs?: unknown }).workflow_runs)
      ? (runs as { workflow_runs: Record<string, unknown>[] }).workflow_runs
      : [];
    renewed.later(renewed.emergencyHistory, {
      total_count: 2,
      workflow_runs: [{ ...run, id: 41, run_number: 41 }, run],
    });
    changed(renewed, 'Emergency exception changed during comparison');

    const unsettled = reviewPolicyFixture();
    unsettled.emergency();
    const [settled] = (
      response(unsettled, unsettled.emergencyHistory) as {
        workflow_runs: Record<string, unknown>[];
      }
    ).workflow_runs;
    unsettled.later(unsettled.emergencyHistory, {
      total_count: 2,
      workflow_runs: [{ ...settled, id: 41, run_number: 41, conclusion: 'mystery' }, settled],
    });
    const unsettledOutcome = refused(unsettled.admission());
    expect(unsettledOutcome).toContain(
      'Emergency exception history could not be confirmed: run 41 is listed with a state it cannot confirm (completed, mystery)',
    );
    expect(unsettledOutcome).not.toContain('Emergency exception changed during comparison');

    for (const [ineligible, reason] of [
      [{ run_attempt: 2 }, 'Emergency run 40 was rerun'],
      [{ conclusion: 'failure' }, 'Emergency run 40 did not complete successfully'],
      [{ head_branch: 'copy-of-main' }, 'Emergency run 40 ran from copy-of-main'],
    ] as const) {
      const lapsed = reviewPolicyFixture();
      lapsed.emergency();
      const listed = response(lapsed, lapsed.emergencyHistory) as {
        workflow_runs: Record<string, unknown>[];
      };
      lapsed.later(lapsed.emergencyHistory, {
        ...listed,
        workflow_runs: listed.workflow_runs.map((run) => ({ ...run, ...ineligible })),
      });
      const outcome = refused(lapsed.admission());
      expect(outcome).toContain(reason);
      expect(outcome).not.toContain('Emergency exception for PR 7');
    }

    const expired = reviewPolicyFixture();
    expired.decide('primary-ready');
    const artifacts = 'actions/runs/3/artifacts?name=review-decision';
    const listing = response(expired, artifacts) as { artifacts: Record<string, unknown>[] };
    expired.later(artifacts, {
      ...listing,
      artifacts: listing.artifacts.map((artifact) => ({ ...artifact, expired: true })),
    });
    const lapsedRecord = refused(expired.admission());
    expect(lapsedRecord).toContain('Invalid or expired review-decision artifact for run 3');
    expect(lapsedRecord).not.toContain('Primary review reported ready');

    for (const path of ['emergency', 'reviewed'] as const) {
      const moved = reviewPolicyFixture();
      if (path === 'emergency') moved.emergency();
      else moved.decide('primary-ready');
      const pull = response(moved, 'pulls/7');
      moved.later('pulls/7', pull, {
        ...(pull as Record<string, unknown>),
        head: { sha: moved.reviewed, repo: { id: 1, full_name: 'org/app' } },
      });
      changed(moved, `The PR moved from ${moved.head} to ${moved.reviewed}`);

      const merged = reviewPolicyFixture();
      if (path === 'emergency') merged.emergency();
      else merged.decide('primary-ready');
      const open = response(merged, 'pulls/7');
      merged.later('pulls/7', open, { ...(open as Record<string, unknown>), merged: true });
      changed(merged, 'The PR merged during the review policy checks');

      const advanced = reviewPolicyFixture();
      if (path === 'emergency') advanced.emergency();
      else advanced.decide('primary-ready');
      advanced.later('commits/main', { sha: advanced.original });
      changed(advanced, 'Main moved during review policy checks');
    }
  });

  it('classifies the final evaluation from the same history read it confirmed', () => {
    for (const path of ['reviewed', 'emergency'] as const) {
      const fixture = reviewPolicyFixture();
      if (path === 'emergency') fixture.emergency();
      fixture.decide('primary-ready');
      const listing = response(fixture, fixture.pilotHistory);
      fixture.later(fixture.pilotHistory, listing, { total_count: 0, workflow_runs: [] });
      const outcome = passed(fixture.admission());
      expect(outcome).toContain('Primary review reported ready');
      expect(outcome).not.toContain('No review decision is recorded');
      expect(outcome).not.toContain('Emergency exception for PR 7');
    }
  });

  it('reads review history back to when the PR opened before it trusts an exception', () => {
    const opened = '2026-03-01T00:00:00Z';
    const others = (page: number, createdAt?: string) => ({
      total_count: 1500,
      workflow_runs: Array.from({ length: 100 }, (_, index) => ({
        id: 5000 - (page - 1) * 100 - index,
        run_number: 2000 - (page - 1) * 100 - index,
        display_title: 'Review coverage for PR 8',
        ...(createdAt === undefined ? {} : { created_at: createdAt }),
      })),
    });
    const listing = (fixture: ReturnType<typeof reviewPolicyFixture>) => {
      const pull = response(fixture, 'pulls/7');
      fixture.api('pulls/7', { ...(pull as Record<string, unknown>), created_at: opened });
    };

    const held = reviewPolicyFixture();
    held.emergency();
    held.decide('hold');
    listing(held);
    const [hold] = (response(held, held.pilotHistory) as { workflow_runs: unknown[] })
      .workflow_runs as Record<string, unknown>[];
    held.api(held.pilotHistory, others(1, '2026-03-02T00:00:00Z'));
    const secondPage = others(2, '2026-03-02T00:00:00Z');
    held.api(held.pilotHistory + '&page=2', {
      ...secondPage,
      workflow_runs: [{ ...hold, run_number: 1900 }, ...secondPage.workflow_runs.slice(1)],
    });
    expect(refused(held.admission())).toContain(
      'Review of PR 7 is on hold. A hold stays in force until a new decision replaces it, and an emergency exception does not lift it',
    );

    const older = reviewPolicyFixture();
    older.emergency();
    listing(older);
    older.api(older.pilotHistory, others(1, '2026-02-28T00:00:00Z'));
    expect(passed(older.admission())).toContain('Emergency exception for PR 7');

    const endless = reviewPolicyFixture();
    endless.emergency();
    listing(endless);
    for (let page = 1; page <= 10; page += 1)
      endless.api(endless.pilotHistory + (page === 1 ? '' : '&page=' + page), others(page));
    expect(refused(endless.admission())).toContain(
      'Review history could not be read back to when PR 7 opened',
    );

    const capped = reviewPolicyFixture();
    capped.emergency();
    listing(capped);
    capped.api(capped.pilotHistory, others(1));
    capped.api(capped.pilotHistory + '&page=2', { total_count: 1500, workflow_runs: [] });
    expect(refused(capped.admission())).toContain(
      'Review history could not be confirmed: page 2 lists 0 of the 100 runs GitHub counts for it',
    );

    const uncounted = reviewPolicyFixture();
    uncounted.emergency();
    listing(uncounted);
    uncounted.api(uncounted.pilotHistory, others(1));
    uncounted.api(uncounted.pilotHistory + '&page=2', { workflow_runs: [] });
    expect(refused(uncounted.admission())).toContain(
      'Review history could not be confirmed: GitHub returned page 2 without its runs and their count',
    );
  });

  it.each([
    [
      'a newer row has a blank title',
      { display_title: ' ' },
      'a run on page 1 has no valid id, number or title',
    ],
    ['a newer row has no branch', { head_branch: null }, 'is listed without main as its branch'],
    [
      'a newer row says it is unfinished yet succeeded',
      { status: 'in_progress', conclusion: 'success' },
      'is listed with a state it cannot confirm (in_progress, success)',
    ],
  ])(
    'never falls back to an emergency exception or an older pass when %s',
    (_case, change, reason) => {
      const fixture = reviewPolicyFixture();
      fixture.emergency();
      fixture.decide('primary-ready');
      const listed = response(fixture, fixture.pilotHistory) as {
        workflow_runs: Record<string, unknown>[];
      };
      const [pass] = listed.workflow_runs as [Record<string, unknown>];
      fixture.api(fixture.pilotHistory, {
        total_count: 2,
        workflow_runs: [
          {
            ...pass,
            ...change,
            id: Number(pass.id) + 1,
            run_number: Number(pass.run_number) + 1,
          },
          pass,
        ],
      });
      const result = refused(fixture.admission());
      expect(result).toContain('Review history could not be confirmed: ');
      expect(result).toContain(reason);
      expect(result).not.toContain('Emergency exception for PR 7');
    },
  );

  it('checks the deadline and identity again before it reports coverage', () => {
    const readAt = (time: number) => time as EvidenceTime;
    expect(() =>
      confirmJudged(judged, judged, authorization, readAt(issued + 4 * hour - 1)),
    ).not.toThrow();
    expect(() => confirmJudged(judged, judged, authorization, readAt(issued + 4 * hour))).toThrow(
      'four hours after it was issued',
    );
    expect(() => confirmJudged(judged, judged, authorization, readAt(issued - 1))).toThrow(
      'expired',
    );
    for (const [current, reason] of [
      [
        { ...judged, emergency: { id: 41, sequence: 41 } },
        'Emergency exception changed during comparison',
      ],
      [
        { ...judged, emergency: undefined },
        'Emergency exception history could not be confirmed again during the review policy checks: it lists no exception where it listed exception run 40 (run number 40)',
      ],
      [
        { ...judged, emergency: { id: 40, sequence: 41 } },
        'Emergency exception history could not be confirmed again during the review policy checks: it lists exception run 40 (run number 41) where it listed exception run 40 (run number 40)',
      ],
      [
        { ...judged, emergency: { id: 41, sequence: 39 } },
        'Emergency exception history could not be confirmed again during the review policy checks: it lists exception run 41 (run number 39) where it listed exception run 40 (run number 40)',
      ],
      [{ ...judged, record: recorded(3, 3) }, 'Review decision changed'],
      [{ ...judged, head: sha('c') }, 'The PR moved'],
      [{ ...judged, main: sha('c') }, 'Main moved'],
    ] as const)
      expect(() => confirmJudged(judged, current, authorization, readAt(issued + hour))).toThrow(
        reason,
      );
    const queued = { ...judged, main: undefined, record: recorded(3, 3), emergency: undefined };
    expect(() =>
      confirmJudged(
        queued,
        { ...queued, main: sha('c'), emergency: { id: 41, sequence: 41 } },
        undefined,
        readAt(0),
      ),
    ).not.toThrow();
  });

  it.each([
    [
      'the decision it judged disappears',
      undefined,
      'it lists no decision where it listed decision run 3',
    ],
    [
      'the decision it judged comes back with another actor',
      recorded(3, 3, 'someone-else'),
      'it lists decision run 3 again with different details',
    ],
    [
      'the decision it judged comes back with another number',
      recorded(3, 4),
      'it lists decision run 3 again with different details',
    ],
    [
      'an older run takes the place of the decision it judged',
      recorded(2, 2),
      'it lists run 2 in place of decision run 3, and run 2 was not recorded after it',
    ],
  ])('stops as unconfirmed, not as a new decision, when %s', (_case, record, fact) => {
    const queued = { ...judged, main: undefined, record: recorded(3, 3), emergency: undefined };
    const stop = () => confirmJudged(queued, { ...queued, record }, undefined, 0 as EvidenceTime);
    expect(stop).toThrow(
      `Review history could not be confirmed again during the review policy checks: ${fact}`,
    );
    expect(stop).not.toThrow('Review decision changed');
    expect(stopKind(stop)).toBe('unconfirmed');
  });

  it('refuses admission with no judgment while a required check is pending, then judges the same decision once it passes', () => {
    const fixture = reviewPolicyFixture();
    const { base, head } = fixture;
    fixture.decide('primary-ready');
    fixture.requiredCheck('pending');
    const waiting = fixture.admission();
    expect(waiting.status).toBe(1);
    expect(waiting.summary).toBe(
      `Review coverage is not confirmed: PR admission requirements are not met: required check ci has not passed at ${head}; wait for it to succeed, or fix the change and review the new head\n`,
    );
    expect(waiting.output).toBe('');

    fixture.requiredCheck('success');
    const admitted = fixture.admission();
    expect(passed(admitted)).toBe(
      `Primary review reported ready. PR 7, current ${base}..${head}, required reviewers 1, policy ${base}. Workflow .github/workflows/merge-queue.yml at ${base} defines the judge as at ${base}, and the judge scripts come from ${base}.\n`,
    );
    expect(admitted.output).toBe(
      `judgment=${JSON.stringify({ pullRequest: 7, base, head, runAttempt: 1 })}\n`,
    );
  });

  describe('never says review coverage was confirmed when GitHub reports two heads for the PR', () => {
    const moved = 'c'.repeat(40);
    function headsDiffer(read: 'queue facts' | 'final comparison') {
      const fixture = reviewPolicyFixture();
      fixture.decide('primary-ready');
      const pull = response(fixture, 'pulls/7') as { head: Record<string, unknown> };
      const other = { ...pull, head: { ...pull.head, sha: moved } };
      fixture.later('pulls/7', ...(read === 'queue facts' ? [other, pull] : [pull, other]));
      return fixture;
    }
    const decoded = (stdout: string) => {
      const prefix = '::error title=Not ready to hand off::';
      expect(stdout.startsWith(prefix), stdout).toBe(true);
      return stdout
        .slice(prefix.length)
        .trimEnd()
        .replaceAll('%0A', '\n')
        .replaceAll('%0D', '\r')
        .replaceAll('%25', '%');
    };

    it.each([
      ['enforced', 'queue facts'],
      ['enforced', 'final comparison'],
      ['advisory', 'queue facts'],
      ['advisory', 'final comparison'],
    ] as const)('in %s handoff when the %s read sees another head', (mode, read) => {
      const fixture = headsDiffer(read);
      fixture.enforce(mode);
      const { base, head } = fixture;
      const result = fixture.handoff();
      expect(result.status).toBe(1);
      const annotation = decoded(result.stdout);
      expect(result.summary).toBe(`Observation only. ${annotation}\n`);
      expect(annotation).toBe(handoffStops(base, head, moved)[mode][read]);
    });

    it.each(['queue facts', 'final comparison'] as const)(
      'and the protected admission still refuses when the %s read sees another head',
      (read) => {
        const fixture = headsDiffer(read);
        fixture.enforce('enforced');
        const { head } = fixture;
        const result = fixture.admission();
        expect(result.status).toBe(1);
        expect(result.output).toBe('');
        expect(result.summary).toBe(
          `Review coverage is not confirmed: ${
            read === 'queue facts'
              ? `PR admission requirements are not met: pull request 7 is at ${moved}, not the reviewed head ${head}; review the current head and queue it with that SHA`
              : `The PR moved from ${head} to ${moved} during the review policy checks`
          }\n`,
        );
      },
    );
  });

  it.each(['actor', 'base', 'sequence', 'a field added later'])(
    'stops as unconfirmed when the same decision run is listed again with another %s',
    (field) => {
      const queued = { ...judged, main: undefined, record: recorded(3, 3), emergency: undefined };
      const relisted = { ...recorded(3, 3), [field]: 'other' };
      expect(
        stopKind(() =>
          confirmJudged(queued, { ...queued, record: relisted }, undefined, 0 as EvidenceTime),
        ),
      ).toBe('unconfirmed');
    },
  );

  it('still reports a decision recorded after the one it judged as a new decision', () => {
    const queued = { ...judged, main: undefined, record: recorded(3, 3), emergency: undefined };
    const stop = () =>
      confirmJudged(queued, { ...queued, record: recorded(9, 4) }, undefined, 0 as EvidenceTime);
    expect(stop).toThrow('Review decision changed during comparison');
    expect(stopKind(stop)).toBe('changed');
    const atHour = (issued + hour) as EvidenceTime;
    for (const [emergency, kind] of [
      [{ id: 41, sequence: 41 }, 'changed'],
      [{ id: 39, sequence: 41 }, 'changed'],
      [{ id: 41, sequence: 39 }, 'unconfirmed'],
      [{ id: 41, sequence: 40 }, 'unconfirmed'],
      [{ id: 39, sequence: 39 }, 'unconfirmed'],
      [undefined, 'unconfirmed'],
    ] as const)
      expect(
        stopKind(() => confirmJudged(judged, { ...judged, emergency }, authorization, atHour)),
      ).toBe(kind);
  });

  it('refuses an exception that expires while the last evidence is read', () => {
    const lapsing = reviewPolicyFixture();
    const issuedSeconds = Math.floor(Date.now() / 1000) - 4 * 60 * 60 + heldReadMarginSeconds;
    lapsing.emergency({}, new Date(issuedSeconds * 1000).toISOString().replace('.000Z', 'Z'));
    const lastRead = lapsing.waitBefore(
      'actions/artifacts/40/zip',
      0,
      issuedSeconds + 4 * 60 * 60 + 1,
    );
    const outcome = refused(lapsing.admission());
    expect(lastRead()).toBe(true);
    expect(lastRead.startedAt()).toHaveLength(1);
    const [stalled] = lastRead.startedAt();
    expect(stalled).toBeLessThan(issuedSeconds + 4 * 60 * 60);
    expect(outcome).toContain('four hours after it was issued');
    expect(outcome).not.toContain('Emergency exception for PR 7');
  });

  it('carries a review to a later queue base but never an emergency', () => {
    const reviewed = reviewPolicyFixture();
    reviewed.decide('primary-ready');
    const carried = reviewed.queue({ advance: true });
    expect(passed(reviewed.candidate(carried))).toContain(
      `Primary review reported ready. PR 7, current ${carried.next}..${reviewed.head}`,
    );
    const financial = reviewed.queue({ advance: true, path: 'control/src/other.ts' });
    expect(refused(reviewed.candidate(financial))).toContain(
      'control/src/other.ts changes the money-path or custody module control',
    );
    reviewed.pullRequestAt(reviewed.reviewed);
    expect(refused(reviewed.candidate(carried))).toContain(
      `covers head ${reviewed.head}, but the PR is at ${reviewed.reviewed}`,
    );
    const exact = reviewPolicyFixture();
    exact.emergency();
    expect(refused(exact.candidate(exact.queue({ advance: true })))).toContain(
      'A changed base ends the exception',
    );
    expect(passed(exact.candidate(exact.queue()))).toContain('Emergency exception for PR 7');
  });

  it.each([
    ['shares a module', { ahead: true, path: 'docs/src/other.md' }],
    ['changes a repository-wide input', { ahead: true, path: '.github/workflows/other.yml' }],
    ['has just landed', { advance: true, path: 'docs/src/other.md' }],
  ])('accepts a pull request reviewed on top of one ahead that %s', (_case, queued) => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue(queued);
    fixture.decide('primary-ready', fixture.head, 3, group.tree);
    const outcome = fixture.candidate(group);
    expect(outcome.summary + outcome.stderr).toContain(
      `Primary review reported ready. PR 7, current ${group.next}..${fixture.head}`,
    );
    expect(outcome.status).toBe(0);
  });

  it('refuses a pull request behind others that nobody reviewed together', () => {
    const fixture = reviewPolicyFixture();
    const reviewed = fixture.queue({ ahead: true, text: 'reviewed' });
    const group = fixture.queue({ ahead: true });
    for (const tree of [undefined, reviewed.tree]) {
      fixture.decide('primary-ready', fixture.head, 3, tree);
      expect(refused(fixture.candidate(group))).toContain('was not reviewed on top of');
    }
    fixture.decide('hold', fixture.head, 3);
    expect(refused(fixture.candidate(group))).toContain('is on hold');
  });

  it.each([
    [
      'a file both change',
      false,
      'docs/src/content/docs/reference/demo.md',
      'change',
      'overlaps the reviewed paths',
    ],
    ['money code ahead', false, 'control/src/other.ts', 'other', 'touches money'],
    ['a guide in a money module ahead', false, 'control/guide.md', 'other', 'touches money'],
    ['money code of its own', true, 'docs/src/other.md', 'other', 'touches money'],
  ])('refuses a group reviewed together over %s', (_case, dual, path, text, reason) => {
    const fixture = reviewPolicyFixture({ dual });
    const group = fixture.queue({ ahead: true, path, text });
    fixture.decide(dual ? 'both-ready' : 'primary-ready', fixture.head, 3, group.tree);
    expect(refused(fixture.candidate(group))).toContain(reason);
  });

  it.each<[string, (fixture: Fixture) => QueuedPullRequest, string?, string?]>([
    ['is sound', (fixture) => fixture.pullRequest(8, { 'notes/two.md': 'two' })],
    [
      'shares a file with the first',
      (fixture) => fixture.pullRequest(8, { 'notes/one.md': 'one', 'notes/two.md': 'two' }),
      'overlaps the reviewed paths',
    ],
    [
      'changes money code',
      (fixture) => fixture.pullRequest(8, { 'control/src/other.ts': 'other' }),
      'touches money',
      'control/src/other.ts touches money',
    ],
    [
      'changes a guide in a money module',
      (fixture) => fixture.pullRequest(8, { 'control/guide.mdx': 'guide' }),
      'control/guide.mdx touches money',
      'control/guide.mdx touches money',
    ],
    [
      'is held',
      (fixture) => {
        const second = fixture.pullRequest(8, { 'notes/two.md': 'two' });
        return { ...second, decide: () => second.decide('hold') };
      },
      'is on hold',
    ],
    [
      'was not reviewed with the first',
      (fixture) => {
        const second = fixture.pullRequest(8, { 'notes/two.md': 'two' });
        return { ...second, decide: (verdict) => second.decide(verdict) };
      },
      'was not reviewed on top of',
    ],
    [
      'no longer meets the admission rules',
      (fixture) => {
        const second = fixture.pullRequest(8, { 'notes/two.md': 'two' });
        fixture.requiredCheck('failure', second.head);
        return second;
      },
      'PR admission requirements are not met',
    ],
  ])(
    'judges three in a row, each on its own review, when the second %s',
    (_case, second, fault, content) => {
      const fixture = reviewPolicyFixture();
      const members = [
        fixture.pullRequest(9, { 'notes/one.md': 'one' }),
        second(fixture),
        {
          number: 7,
          head: fixture.head,
          decide: (verdict: 'primary-ready', tree?: string) =>
            fixture.decide(verdict, fixture.head, 3, tree),
        },
      ];
      let next = fixture.base;
      const [first, middle, last] = members.map(({ number, head, decide }) => {
        const group = fixture.enqueue(number, head, next, fixture.base, number * 10 + 5);
        decide('primary-ready', next === fixture.base ? undefined : group.tree);
        next = group.candidate;
        return fixture.candidate(group);
      }) as [Outcome, Outcome, Outcome];
      passed(first);
      if (fault === undefined) passed(middle);
      else expect(refused(middle)).toContain(fault);
      if (content === undefined)
        expect(passed(last)).toContain('Primary review reported ready. PR 7');
      else expect(refused(last)).toContain(content);
    },
  );

  it('asks GitHub the same questions behind another pull request as alone', () => {
    const fixture = reviewPolicyFixture();
    const asked = (group: ReturnType<Fixture['queue']>) => {
      fixture.decide('primary-ready', fixture.head, 3, group.tree);
      passed(fixture.candidate(group));
      return fixture.reads().map((path) => path.replace(group.candidate, 'the queue commit'));
    };
    const alone = asked(fixture.queue());
    expect(alone).toContain('commits/the queue commit');
    expect(asked(fixture.queue({ ahead: true }))).toEqual(alone);
  });

  it.each<[string, (fixture: Fixture, queueBase: string) => void, string]>([
    [
      'a hold is recorded',
      (fixture) => {
        const ready = response(fixture, fixture.pilotHistory);
        fixture.decide('hold', fixture.head, 4);
        const held = response(fixture, fixture.pilotHistory);
        fixture.api(fixture.pilotHistory, ready);
        fixture.later(fixture.pilotHistory, held);
      },
      'Review decision changed during comparison',
    ],
    [
      'the queue is rebuilt',
      (fixture) => fixture.later('commits/main', { sha: fixture.reviewed }),
      'The queue was rebuilt',
    ],
    [
      'the queue turns out to be rebuilt already',
      (fixture) => fixture.api('commits/main', { sha: fixture.reviewed }),
      'The queue was rebuilt',
    ],
    [
      'another change lands on its queue base',
      (fixture, queueBase) => {
        fixture.git('switch', '--detach', queueBase);
        const other = fixture.commit('notes/unrelated.md', 'unrelated');
        fixture.git('switch', '--detach', fixture.base);
        fixture.later('commits/main', { sha: other });
      },
      'The queue was rebuilt',
    ],
    [
      'it turns out to be merged already',
      (fixture) => {
        fixture.pullRequestAt(fixture.head, { merged: true });
        fixture.api('commits/main', { sha: fixture.reviewed });
      },
      'The PR merged during the review policy checks',
    ],
    [
      'it merges',
      (fixture) => {
        const open = response(fixture, 'pulls/7') as Record<string, unknown>;
        fixture.later('pulls/7', open, { ...open, merged: true });
      },
      'The PR merged during the review policy checks',
    ],
  ])('refuses a pull request behind another when, while it is judged, %s', (_c, change, why) => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue({ ahead: true });
    fixture.decide('primary-ready', fixture.head, 3, group.tree);
    change(fixture, group.next);
    expect(refused(fixture.candidate(group))).toContain(why);
  });

  it('still passes when main reaches its own queue commit before the pull request reads as merged', () => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue({ ahead: true });
    fixture.decide('primary-ready', fixture.head, 3, group.tree);
    const landed = { sha: group.candidate };
    fixture.later('commits/main', landed);
    passed(fixture.candidate(group));
    expect(response(fixture, 'commits/main')).toEqual(landed);
    passed(fixture.candidate(group));
  });

  it('waits until merge group CI has saved its plan', () => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue({ ahead: true });
    fixture.decide('primary-ready', fixture.head, 3, group.tree);
    const artifacts = 'actions/runs/5/artifacts?name=stendar-review-plan';
    const saved = response(fixture, artifacts);
    fixture.api(artifacts, { total_count: 0, artifacts: [] });
    fixture.later(artifacts, saved);
    passed(fixture.candidate(group));
    expect(response(fixture, artifacts)).toEqual(saved);
  });

  it('refuses a merge group whose CI never saved one plan, once the wait is over', () => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue();
    fixture.decide('primary-ready');
    const artifacts = 'actions/runs/5/artifacts?name=stendar-review-plan';
    const { artifacts: saved } = response(fixture, artifacts) as { artifacts: unknown[] };
    const clock = join(fixture.root, 'clock');
    for (const copies of [[], [...saved, ...saved]]) {
      fixture.api(artifacts, { total_count: copies.length, artifacts: copies });
      expect(refused(fixture.candidate(group, movedClock(clock)))).toContain(
        `Merge group CI has not saved one readable plan for candidate ${group.candidate}; the candidate stays unconfirmed. Expected one stendar-review-plan artifact for run 5`,
      );
      expect(readFileSync(clock, 'utf8')).toBe('240000');
    }
  });

  it.each([
    [
      'the CI run list',
      ({ candidate }: { candidate: string }) =>
        `actions/workflows/ci.yml/runs?event=merge_group&head_sha=${candidate}&per_page=100`,
      ({ candidate }: { candidate: string }) => `The CI run list of merge group ${candidate}`,
    ],
    [
      'the artifact list',
      () => 'actions/runs/5/artifacts?name=stendar-review-plan',
      () => 'The stendar-review-plan artifact list of run 5',
    ],
  ])(
    'reads %s again when GitHub sends it as broken JSON, and refuses at once when the read itself fails',
    (_list, pathOf, nameOf) => {
      const fixture = reviewPolicyFixture();
      const group = fixture.queue();
      fixture.decide('primary-ready');
      const path = pathOf(group);
      const file = join(fixture.root, `${path}.response`);
      const clock = join(fixture.root, 'clock');
      const saved = response(fixture, path);
      fixture.write(file, '{"total_count": 1, "wor');
      fixture.later(path, saved);
      passed(fixture.candidate(group, movedClock(clock)));
      expect(readFileSync(clock, 'utf8')).toBe('10000');
      fixture.write(file, '{"total_count": 1, "wor');
      expect(refused(fixture.candidate(group, movedClock(clock)))).toContain(
        `the candidate stays unconfirmed. ${nameOf(group)} could not be confirmed: GitHub returned it as text that is not valid JSON`,
      );
      expect(readFileSync(clock, 'utf8')).toBe('240000');
      rmSync(file);
      expect(refused(fixture.candidate(group, movedClock(clock)))).toContain(
        'Unable to read Git or GitHub evidence',
      );
      expect(readFileSync(clock, 'utf8')).toBe('0');
    },
  );

  it('refuses at once a merge group plan that is saved as broken JSON', () => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue();
    fixture.decide('primary-ready');
    fixture.write(join(fixture.root, 'stendar-review-plan.json'), '{"version": 2, "ba');
    fixture.upload(5, 'stendar-review-plan');
    const clock = join(fixture.root, 'clock');
    expect(refused(fixture.candidate(group, movedClock(clock)))).toContain('in JSON at position');
    expect(readFileSync(clock, 'utf8')).toBe('0');
  });

  it('refuses a merge group plan that CI could not have made from main', () => {
    const fixture = reviewPolicyFixture();
    const group = fixture.queue({ ahead: true });
    fixture.decide('primary-ready', fixture.head, 3, group.tree);
    fixture.plan(5, group.next, group.candidate);
    expect(refused(fixture.candidate(group))).toContain('which is not a main commit');
    fixture.plan(5, fixture.original, group.candidate);
    expect(refused(fixture.candidate(group))).toContain('which is not a main commit');
    fixture.plan(5, fixture.base, group.candidate, { reviewerCount: 2 });
    expect(refused(fixture.candidate(group))).toContain('differs from the protected replay');
  });
});
