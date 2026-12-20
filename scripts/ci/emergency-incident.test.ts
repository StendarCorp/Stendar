import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EvidenceTime } from './emergency-evidence.ts';
import {
  advanceRecord as advanceAt,
  auditRecord,
  classify,
  linkIncident,
  ownerChat,
  parseAuditRecord,
  parseIncident,
  recordDigest,
  type AuditRecord,
  type IncidentAction,
  type IncidentFacts,
  type PrivateIncident,
} from './emergency-incident.ts';
import { matching } from '../../tests/matchers.js';
import { traceModuleResolution } from '../../tests/module-trace.js';
import { emergencyWorkflow, parseAuthorization } from './emergency-review.ts';
import { heldReadMarginSeconds, passed, reviewPolicyFixture } from './review-policy-fixture.ts';

const hour = 60 * 60 * 1000;
const sha = (digit: string) => digit.repeat(40);
const issued = Date.parse('2026-03-02T10:00:00Z');

const authorization = (pullRequest = 6) =>
  parseAuthorization({
    version: 1,
    repository: 'org/app',
    workflow: emergencyWorkflow,
    ref: 'refs/heads/main',
    run: 90 + pullRequest,
    pullRequest,
    base: sha('a'),
    head: sha('b'),
    prRun: 12,
    declaredActor: 'team-lead',
    githubActor: 'operator',
    reason: 'security',
    reviewOutage: true,
    incidentRecordedFirst: true,
    issuedAt: new Date(issued).toISOString(),
    expiresAt: new Date(issued + 4 * hour).toISOString(),
  });

const incident = (changes: Partial<Record<keyof PrivateIncident, unknown>> = {}) =>
  parseIncident({
    ticket: 'PRIVATE-4821',
    invoker: 'Fixture Invoker Person',
    declaredActor: 'team-lead',
    githubIdentity: 'operator',
    repository: 'org/app',
    pullRequest: 6,
    base: sha('a'),
    head: sha('b'),
    reason: 'security',
    reviewOutage: true,
    whyReviewCannotWait: 'fixture-only private incident detail',
    openedAt: new Date(issued - 5 * 60 * 1000).toISOString(),
    ...changes,
  });

const fresh = () => auditRecord(linkIncident(incident(), authorization()));
const at = (time: number) => new Date(time).toISOString();
const landed = (time: number, landing: 'covered' | 'superseded' = 'covered') =>
  ({ mergedAt: at(time), landedCommit: sha('d'), landing }) as const;
const messages = (actions: readonly (IncidentAction | undefined)[]) =>
  actions.flatMap((action) => (action && action.kind !== 'follow-up' ? [action] : []));

function drive(record: AuditRecord, steps: readonly (readonly [number, IncidentFacts])[]) {
  const actions: (IncidentAction | undefined)[] = [];
  let state = record;
  for (const [now, facts] of steps) {
    const next = advanceRecord(state, facts, now);
    actions.push(next.action);
    state = next.record;
  }
  return { record: state, actions };
}

function printed(stdout: string) {
  const lines = stdout.trimEnd().split('\n');
  const json = lines.at(-2) ?? 'null';
  const digest = (lines.at(-1) ?? '').replace(/^Digest: /, '');
  return { json, digest, record: parseAuditRecord(JSON.parse(json)) };
}

type Fixture = ReturnType<typeof reviewPolicyFixture>;

function fixtureRecord(fixture: Fixture, openedAt = Date.now() - 10 * 60 * 1000) {
  return auditRecord(
    linkIncident(
      incident({
        pullRequest: 7,
        base: fixture.base,
        head: fixture.head,
        declaredActor: 'implementer',
        reason: 'main-ci-blocked',
        reviewOutage: false,
        openedAt: new Date(openedAt).toISOString(),
      }),
      parseAuthorization(fixture.authorization()),
    ),
  );
}

function runStep(
  fixture: Fixture,
  readBack: string,
  digest: string,
  facts: Record<string, string> = {},
) {
  const outcome = fixture.spawn(
    'scripts/ci/emergency-incident.ts',
    { STENDAR_EMERGENCY_RECORD: readBack, STENDAR_EMERGENCY_RECORD_DIGEST: digest, ...facts },
    ['step'],
  );
  return { ...outcome, ...(outcome.status === 0 ? printed(outcome.stdout) : {}) };
}

function land(
  fixture: Fixture,
  {
    head = fixture.head,
    tree = '',
    parents = [fixture.base] as readonly string[],
    mergedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  } = {},
) {
  const landedTree = tree || fixture.git('merge-tree', '--write-tree', fixture.base, head);
  const commit = fixture.git(
    'commit-tree',
    landedTree,
    ...parents.flatMap((parent) => ['-p', parent]),
    '-m',
    'land',
  );
  fixture.git('switch', '--detach', commit);
  fixture.api('commits/main', { sha: commit });
  fixture.pullRequestAt(head, {
    state: 'closed',
    merged: true,
    merged_at: mergedAt,
    merge_commit_sha: commit,
  });
  return { commit, mergedAt };
}

function recordedRun(fixture: Fixture) {
  return JSON.parse(readFileSync(join(fixture.root, 'actions/runs/40.response'), 'utf8')) as Record<
    string,
    unknown
  >;
}

function emergencyRuns(fixture: Fixture) {
  const listed = JSON.parse(
    readFileSync(join(fixture.root, fixture.emergencyHistory + '.response'), 'utf8'),
  ) as { workflow_runs: Record<string, unknown>[] };
  return listed.workflow_runs;
}

const advanceRecord = (stored: AuditRecord, facts: IncidentFacts, now: number) =>
  advanceAt(stored, facts, now as EvidenceTime);

const landingWords = {
  covered: 'the change this exception covered',
  unverified: 'the covered head, but the landed tree was not shown to be the covered change',
  superseded: 'a different head from the one this exception covered',
} as const;
describe('private emergency incident', { timeout: 60_000 }, () => {
  it('records private incident without public disclosure', () => {
    const fixture = reviewPolicyFixture();
    const privateIncident = {
      ticket: 'PRIVATE-4821',
      invoker: 'Fixture Invoker Person',
      declaredActor: 'implementer',
      githubIdentity: 'operator',
      repository: 'org/app',
      pullRequest: 7,
      base: fixture.base,
      head: fixture.head,
      reason: 'main-ci-blocked',
      reviewOutage: false,
      whyReviewCannotWait: 'fixture-only private incident detail',
      openedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    };
    const recorded = fixture.record();
    passed(recorded);
    fixture.publishEmergency();
    const artifact = readFileSync(
      join(fixture.root, 'emergency-review-authorization.json'),
      'utf8',
    );
    const judged = [fixture.admission(), fixture.candidate(fixture.queue())];
    for (const outcome of judged) passed(outcome);
    const publicOutputs = [
      artifact,
      ...[recorded, ...judged].flatMap(({ stdout, stderr, summary }) => [stdout, stderr, summary]),
      readFileSync(emergencyWorkflow, 'utf8'),
      readFileSync('.github/workflows/review-policy.yml', 'utf8'),
    ].join('\n');
    const privateIdentifiers = [
      privateIncident.ticket,
      privateIncident.invoker,
      privateIncident.whyReviewCannotWait,
      'PRIVATE-',
    ];
    expect(privateIdentifiers.filter((value) => publicOutputs.includes(value))).toEqual([]);
    expect(Object.keys(parseAuthorization(JSON.parse(artifact) as unknown)).sort()).toEqual(
      [
        'version',
        'repository',
        'workflow',
        'ref',
        'run',
        'pullRequest',
        'base',
        'head',
        'prRun',
        'declaredActor',
        'githubActor',
        'reason',
        'reviewOutage',
        'incidentRecordedFirst',
        'issuedAt',
        'expiresAt',
      ].sort(),
    );

    const operator = fixture.spawn('scripts/ci/emergency-incident.ts', {
      STENDAR_EMERGENCY_INCIDENT: JSON.stringify(privateIncident),
    });
    expect(operator.status, operator.stderr).toBe(0);
    expect(operator.summary).toBe('');
    expect(operator.stdout).toContain('Fix proof: not-required.');
    const opened = printed(operator.stdout);
    expect(opened.record.incident).toMatchObject({
      ticket: 'PRIVATE-4821',
      invoker: 'Fixture Invoker Person',
      githubIdentity: 'operator',
    });
    const notice = fixture.spawn(
      'scripts/ci/emergency-incident.ts',
      { STENDAR_EMERGENCY_RECORD: opened.json, STENDAR_EMERGENCY_RECORD_DIGEST: opened.digest },
      ['step'],
    );
    expect(notice.status, notice.stderr).toBe(0);
    expect(notice.stdout).toContain(
      'Declared invoker: Fixture Invoker Person (implementer, GitHub operator)',
    );
    expect(notice.stdout).toContain('Incident: PRIVATE-4821');
    expect(notice.summary).toBe('');

    const late = fixture.spawn('scripts/ci/emergency-incident.ts', {
      STENDAR_EMERGENCY_INCIDENT: JSON.stringify({
        ...privateIncident,
        openedAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    });
    expect(late.status).toBe(1);
    expect(late.stderr).toContain('Open the private incident before recording the exception');
    const disagreeing = fixture.spawn('scripts/ci/emergency-incident.ts', {
      STENDAR_EMERGENCY_INCIDENT: JSON.stringify({
        ...privateIncident,
        githubIdentity: 'someone-else',
        reason: 'security',
      }),
    });
    expect(disagreeing.status).toBe(1);
    expect(disagreeing.stderr).toContain('disagree on GitHub identity, reason');
    for (const missing of ['ticket', 'invoker', 'whyReviewCannotWait', 'openedAt'])
      expect(() => incident({ [missing]: undefined })).toThrow('Record the private incident');
  });

  it('checks the live comparison before the private notice reports', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const privateIncident = JSON.stringify({
      ticket: 'PRIVATE-4821',
      invoker: 'Fixture Invoker Person',
      declaredActor: 'implementer',
      githubIdentity: 'operator',
      repository: 'org/app',
      pullRequest: 7,
      base: fixture.base,
      head: fixture.head,
      reason: 'main-ci-blocked',
      reviewOutage: false,
      whyReviewCannotWait: 'fixture-only private incident detail',
      openedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    });
    const check = () =>
      fixture.spawn('scripts/ci/emergency-incident.ts', {
        STENDAR_EMERGENCY_INCIDENT: privateIncident,
      });
    const ok = check();
    expect(ok.status, ok.stderr).toBe(0);
    expect(printed(ok.stdout).record).toMatchObject({
      version: 1,
      incident: { ticket: 'PRIVATE-4821' },
      authorization: { run: 40, head: fixture.head },
    });
    const pull = JSON.parse(readFileSync(join(fixture.root, 'pulls/7.response'), 'utf8')) as Record<
      string,
      unknown
    >;
    const refusals: [() => void, string][] = [
      [
        () =>
          fixture.later('pulls/7', {
            ...pull,
            head: { sha: fixture.reviewed, repo: { id: 1, full_name: 'org/app' } },
          }),
        'A changed head ends the exception',
      ],
      [() => fixture.later('pulls/7', { ...pull, merged: true }), 'already merged'],
      [() => fixture.later('commits/main', { sha: fixture.original }), 'This checkout is at'],
      [
        () => fixture.api('commits/main', { sha: fixture.original }),
        `but main is at ${fixture.original}`,
      ],
      [
        () => {
          const runs = JSON.parse(
            readFileSync(join(fixture.root, fixture.emergencyHistory + '.response'), 'utf8'),
          ) as { workflow_runs: Record<string, unknown>[] };
          const [run] = runs.workflow_runs;
          fixture.later(fixture.emergencyHistory, {
            total_count: 2,
            workflow_runs: [{ ...run, id: 41, run_number: 41 }, run],
          });
        },
        'Emergency exception changed during the private incident check',
      ],
      [
        () =>
          fixture.later(fixture.emergencyHistory, {
            total_count: 1,
            workflow_runs: emergencyRuns(fixture).map((run) => ({ ...run, run_attempt: 2 })),
          }),
        'it lists exception run 40 with a different run_attempt from the earlier read',
      ],
    ];
    for (const [change, reason] of refusals) {
      for (const path of ['pulls/7', 'commits/main', fixture.emergencyHistory])
        for (const step of ['next', 'later'])
          rmSync(join(fixture.root, `${path}.${step}.response`), { force: true });
      fixture.pullRequestAt(fixture.head);
      fixture.api('commits/main', { sha: fixture.base });
      fixture.publishEmergency();
      change();
      const outcome = check();
      expect(outcome.status, outcome.stdout).toBe(1);
      expect(outcome.stderr).toContain(reason);
      expect(outcome.stdout).toBe('');
    }
  });

  it('notifies only ETL’s Grok Bot chat with Stendar and never Slack', () => {
    expect(ownerChat).toEqual({
      app: 'grok-bot',
      kind: 'direct',
      members: ['team-lead', 'maintainer'],
    });
    const merged = issued + hour;
    const { actions } = drive(fresh(), [
      [issued, {}],
      [merged, landed(merged)],
      [merged + hour, { followUp: 'PRIVATE-FOLLOW-1' }],
      [merged + 25 * hour, {}],
    ]);
    expect(actions[0]).toEqual({
      kind: 'notice',
      to: ownerChat,
      text: [
        'Emergency review exception used.',
        'Declared invoker: Fixture Invoker Person (team-lead, GitHub operator)',
        'Reason: security with a review outage',
        `PR: org/app PR 6, ${sha('a')}..${sha('b')}`,
        'Incident: PRIVATE-4821',
        'Authorization run 96, issued 2026-03-02T10:00:00.000Z, expires 2026-03-02T14:00:00.000Z',
      ].join('\n'),
    });
    expect(messages(actions).map(({ kind, to }) => [kind, to])).toEqual([
      ['notice', ownerChat],
      ['escalation', ownerChat],
    ]);

    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const record = fixtureRecord(fixture);
    const step = runStep(fixture, JSON.stringify(record), recordDigest(record));
    expect(step.status, step.stderr).toBe(0);
    expect(step.stdout).toContain(
      "Send this notice only in the team lead's direct Grok Bot chat with the maintainer, never Slack or a shared channel:\nEmergency review exception used.",
    );
  });

  it('escalates review overdue at 24 hours', () => {
    const merged = issued + hour;
    const noticed = advanceRecord(fresh(), {}, issued).record;
    expect(advanceRecord(noticed, {}, merged + 25 * hour)).toEqual({
      record: noticed,
      action: undefined,
    });
    const asked = advanceRecord(noticed, landed(merged), merged + 60_000);
    expect(advanceRecord(noticed, landed(merged), merged - 60_000).record.mergedAt).toBe(
      at(merged),
    );
    expect(asked.action).toEqual({
      kind: 'follow-up',
      request: {
        linkedTo: 'PRIVATE-4821',
        private: true,
        title: 'Retrospective review for org/app PR 6',
        body: matching.stringContaining('within 24 hours of the merge'),
      },
    });
    expect(advanceRecord(asked.record, {}, merged + hour).action?.kind).toBe('follow-up');
    const unopened = advanceRecord(asked.record, {}, merged + 24 * hour);
    expect(unopened.action).toEqual({
      kind: 'escalation',
      to: ownerChat,
      text: `Retrospective review overdue for org/app PR 6: due ${at(merged + 24 * hour)}, follow-up not opened, incident PRIVATE-4821.`,
    });
    expect(advanceRecord(unopened.record, {}, merged + 25 * hour).action?.kind).toBe('follow-up');
    const opened = advanceRecord(asked.record, { followUp: 'PRIVATE-FOLLOW-1' }, merged + hour);
    expect(opened.action).toBe(undefined);
    expect(advanceRecord(opened.record, {}, merged + 24 * hour - 1).action).toBe(undefined);
    const due = advanceRecord(opened.record, {}, merged + 24 * hour);
    expect(due.action).toEqual({
      kind: 'escalation',
      to: ownerChat,
      text: `Retrospective review overdue for org/app PR 6: due ${at(merged + 24 * hour)}, follow-up PRIVATE-FOLLOW-1, incident PRIVATE-4821.`,
    });
    expect(due.record.escalatedAt).toBe(at(merged + 24 * hour));
    expect(advanceRecord(due.record, {}, merged + 30 * hour)).toEqual({
      record: due.record,
      action: undefined,
    });
  });

  it('escalates a missed deadline once even when the review finished late', () => {
    const merged = issued + hour;
    const due = merged + 24 * hour;
    const opened = drive(fresh(), [
      [issued, {}],
      [merged + 60_000, { ...landed(merged), followUp: 'PRIVATE-FOLLOW-1' }],
    ]).record;
    const run = (steps: readonly (readonly [number, IncidentFacts])[]) => {
      const driven = drive(opened, steps);
      return { sent: messages(driven.actions).map(({ text }) => text), record: driven.record };
    };
    const overdue = `Retrospective review overdue for org/app PR 6: due ${at(due)}, follow-up PRIVATE-FOLLOW-1, incident PRIVATE-4821.`;

    const timely = run([
      [due - 1, { reviewedAt: at(due - hour) }],
      [due, {}],
      [due + 48 * hour, {}],
    ]);
    expect([timely.sent, timely.record.escalatedAt]).toEqual([[], undefined]);

    const late = run([
      [due + 1, { reviewedAt: at(due) }],
      [due + hour, {}],
      [due + 48 * hour, {}],
    ]);
    expect(late.sent).toEqual([`${overdue} It was completed late at ${at(due)}.`]);
    expect(late.record.escalatedAt).toBe(at(due + 1));

    const backdated = run([
      [due + 3 * hour, { reviewedAt: at(due - hour) }],
      [due + 4 * hour, {}],
    ]);
    expect(backdated.sent).toEqual([
      `${overdue} It was completed at ${at(due - hour)} but recorded late at ${at(due + 3 * hour)}.`,
    ]);

    const afterEscalation = run([
      [due + hour, {}],
      [due + 2 * hour, { reviewedAt: at(due + 2 * hour) }],
      [due + 3 * hour, {}],
    ]);
    expect(afterEscalation.sent).toEqual([overdue]);

    const recorded = advanceRecord(opened, { reviewedAt: at(due - hour) }, due - 1).record;
    expect(advanceRecord(recorded, { reviewedAt: at(due - hour) }, due + hour).record).toEqual(
      recorded,
    );
    for (const [record, facts, now, reason] of [
      [recorded, { reviewedAt: at(due - 2 * hour) }, due - 1, 'already holds reviewedAt'],
      [opened, { reviewedAt: at(due) }, due - 1, 'not ahead of time'],
      [opened, { reviewedAt: at(merged - 1) }, due, 'finished before the merge'],
      [opened, landed(merged + 1), due, 'already holds mergedAt'],
      [opened, { ...landed(merged), landedCommit: sha('e') }, due, 'already holds landedCommit'],
      [opened, landed(merged, 'superseded'), due, 'already holds landing'],
      [opened, { followUp: 'PRIVATE-FOLLOW-2' }, due, 'already holds followUp'],
    ] as const)
      expect(() => advanceRecord(record, facts, now)).toThrow(reason);
  });

  it('checks the exception again just before the first private notice', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const opened = fixtureRecord(fixture);
    const json = JSON.stringify(opened);
    const digest = recordDigest(opened);
    const pull = JSON.parse(readFileSync(join(fixture.root, 'pulls/7.response'), 'utf8')) as Record<
      string,
      unknown
    >;
    const page = recordedRun(fixture);
    const stale: [() => void, string][] = [
      [() => fixture.pullRequestAt(fixture.reviewed), 'A changed head ends the exception'],
      [() => fixture.api('pulls/7', { ...pull, merged: true }), 'already merged'],
      [() => fixture.api('commits/main', { sha: fixture.original }), 'but main is at'],
      [
        () => {
          fixture.api(fixture.emergencyHistory, {
            total_count: 1,
            workflow_runs: emergencyRuns(fixture).map((run) => ({ ...run, run_attempt: 2 })),
          });
          fixture.api('actions/runs/40', { ...recordedRun(fixture), run_attempt: 2 });
        },
        'Emergency run 40 was rerun',
      ],
      [
        () => {
          const [run] = emergencyRuns(fixture);
          fixture.api(fixture.emergencyHistory, {
            total_count: 2,
            workflow_runs: [{ ...run, id: 41, run_number: 41 }, run],
          });
        },
        'Emergency exception changed during the private incident check',
      ],
    ];
    for (const [change, reason] of stale) {
      fixture.pullRequestAt(fixture.head);
      fixture.api('commits/main', { sha: fixture.base });
      fixture.api('actions/runs/40', page);
      fixture.publishEmergency();
      change();
      const outcome = runStep(fixture, json, digest);
      expect(outcome.status, outcome.stdout).toBe(1);
      expect(outcome.stderr).toContain(reason);
      expect(outcome.stdout).toBe('');
    }
    fixture.pullRequestAt(fixture.head);
    fixture.api('commits/main', { sha: fixture.base });
    fixture.api('actions/runs/40', page);
    fixture.publishEmergency();
    const sent = runStep(fixture, json, digest);
    expect(sent.status, sent.stderr).toBe(0);
    expect(sent.stdout).toContain('Send this notice only');

    const lapsed = reviewPolicyFixture();
    const issuedAt = Date.now() - 5 * hour;
    lapsed.emergency({}, new Date(issuedAt).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    const expired = fixtureRecord(lapsed, issuedAt - 10 * 60 * 1000);
    const outcome = runStep(lapsed, JSON.stringify(expired), recordDigest(expired));
    expect(outcome.status, outcome.stdout).toBe(1);
    expect(outcome.stderr).toContain('four hours after it was issued');
    expect(outcome.stdout).toBe('');
  });

  it('stops the private incident check and notice on exception history it cannot confirm', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const opened = fixtureRecord(fixture);
    const check = () =>
      fixture.spawn('scripts/ci/emergency-incident.ts', {
        STENDAR_EMERGENCY_INCIDENT: JSON.stringify(opened.incident),
      });
    const step = () => runStep(fixture, JSON.stringify(opened), recordDigest(opened));
    const [exception] = emergencyRuns(fixture);
    const newer = {
      ...exception,
      id: 41,
      run_number: 41,
      display_title: 'Emergency review for PR 8',
    };
    for (const [listing, fact] of [
      [{ total_count: 2, workflow_runs: [exception] }, 'page 1 lists 1 of the 2 runs'],
      [
        { total_count: 2, workflow_runs: [{ ...newer, display_title: '' }, exception] },
        'a run on page 1 has no valid id, number or title',
      ],
      [
        { total_count: 2, workflow_runs: [{ ...newer, id: 0 }, exception] },
        'a run on page 1 has no valid id, number or title',
      ],
      [
        { total_count: 2, workflow_runs: [exception, newer] },
        'its runs are not in a single newest-first order',
      ],
    ] as const)
      for (const run of [check, step]) {
        fixture.api(fixture.emergencyHistory, listing);
        const outcome = run();
        expect(outcome.status, outcome.stdout).toBe(1);
        expect(outcome.stderr).toContain(
          `Emergency exception history could not be confirmed: ${fact}`,
        );
        expect(outcome.stdout).toBe('');
      }
    fixture.publishEmergency();
    expect(check().status).toBe(0);
    expect(step().stdout).toContain('Send this notice only');
  });

  it('reads the comparison again after the exception and stops on history that contradicts it', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const opened = fixtureRecord(fixture);
    const check = () =>
      fixture.spawn('scripts/ci/emergency-incident.ts', {
        STENDAR_EMERGENCY_INCIDENT: JSON.stringify(opened.incident),
      });
    const step = () => runStep(fixture, JSON.stringify(opened), recordDigest(opened));
    const [run] = emergencyRuns(fixture);
    const pull = JSON.parse(readFileSync(join(fixture.root, 'pulls/7.response'), 'utf8')) as Record<
      string,
      unknown
    >;
    const reset = () => {
      for (const path of ['pulls/7', 'commits/main', fixture.emergencyHistory])
        for (const next of ['next', 'later'])
          rmSync(join(fixture.root, `${path}.${next}.response`), { force: true });
      fixture.pullRequestAt(fixture.head);
      fixture.api('commits/main', { sha: fixture.base });
      fixture.publishEmergency();
    };
    const refusedWith = (outcome: { status: number | null; stdout: string; stderr: string }) => {
      expect(outcome.status, outcome.stdout).toBe(1);
      expect(outcome.stdout).toBe('');
      return outcome.stderr;
    };
    for (const [change, reason] of [
      [
        () =>
          fixture.later('pulls/7', {
            ...pull,
            head: { sha: fixture.reviewed, repo: { id: 1, full_name: 'org/app' } },
          }),
        'A changed head ends the exception',
      ],
      [() => fixture.later('commits/main', { sha: fixture.original }), 'This checkout is at'],
    ] as const)
      for (const runIt of [check, step]) {
        reset();
        change();
        expect(refusedWith(runIt())).toContain(reason);
      }
    const unconfirmed =
      'Emergency exception history could not be confirmed again during the private incident check: ';
    for (const [listing, fact] of [
      [{ total_count: 0, workflow_runs: [] }, 'it lists no exception'],
      [
        { total_count: 1, workflow_runs: [{ ...run, id: 41, run_number: 39 }] },
        'it lists exception run 41 (run number 39)',
      ],
      [
        { total_count: 1, workflow_runs: [{ ...run, run_number: 41 }] },
        'it lists exception run 40 (run number 41)',
      ],
    ] as const) {
      const reason = `${unconfirmed}${fact} where it listed exception run 40 (run number 40)`;
      reset();
      fixture.later(fixture.emergencyHistory, listing);
      expect(refusedWith(check())).toContain(reason);
      reset();
      fixture.api(fixture.emergencyHistory, listing);
      expect(refusedWith(step())).toContain(reason);
    }
    reset();
    expect(check().status).toBe(0);
    expect(step().stdout).toContain('Send this notice only');
  });

  it('reconciles the exception run and reads the comparison only after verifying it', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const opened = fixtureRecord(fixture);
    const check = () =>
      fixture.spawn('scripts/ci/emergency-incident.ts', {
        STENDAR_EMERGENCY_INCIDENT: JSON.stringify(opened.incident),
      });
    const step = () => runStep(fixture, JSON.stringify(opened), recordDigest(opened));
    const [run] = emergencyRuns(fixture);
    const page = recordedRun(fixture);
    const pull = JSON.parse(readFileSync(join(fixture.root, 'pulls/7.response'), 'utf8')) as Record<
      string,
      unknown
    >;
    const artifacts = 'actions/runs/40/artifacts?name=emergency-review-authorization';
    const listing: unknown = JSON.parse(
      readFileSync(join(fixture.root, artifacts + '.response'), 'utf8'),
    );
    const reset = () => {
      for (const path of ['pulls/7', 'commits/main', fixture.emergencyHistory])
        for (const next of ['next', 'later', 'last'])
          rmSync(join(fixture.root, `${path}.${next}.response`), { force: true });
      fixture.pullRequestAt(fixture.head);
      fixture.api('commits/main', { sha: fixture.base });
      fixture.api('actions/runs/40', page);
      fixture.api(artifacts, listing);
      fixture.publishEmergency();
    };
    const refusedWith = (outcome: { status: number | null; stdout: string; stderr: string }) => {
      expect(outcome.status, outcome.stdout).toBe(1);
      expect(outcome.stdout).toBe('');
      return outcome.stderr;
    };
    const again =
      'Emergency exception history could not be confirmed again during the private incident check: ';

    for (const [change, fields] of [
      [{ status: 'in_progress', conclusion: null }, 'status, conclusion'],
      [{ run_attempt: 2 }, 'run_attempt'],
      [{ actor: { login: 'someone-else' } }, 'actor'],
    ] as const) {
      reset();
      fixture.api('actions/runs/40', { ...page, ...change });
      expect(refusedWith(step())).toContain(
        `${again}it lists exception run 40 with a different ${fields} from its own run page`,
      );
    }

    const unsettled = {
      total_count: 2,
      workflow_runs: [{ ...run, id: 41, run_number: 41, conclusion: 'mystery' }, run],
    };
    const unknownState =
      'Emergency exception history could not be confirmed: run 41 is listed with a state it cannot confirm (completed, mystery)';
    reset();
    fixture.later(fixture.emergencyHistory, unsettled);
    expect(refusedWith(check())).toContain(unknownState);
    reset();
    fixture.api(fixture.emergencyHistory, unsettled);
    expect(refusedWith(step())).toContain(unknownState);

    for (const runIt of [check, step]) {
      reset();
      fixture.pullRequestAt(fixture.reviewed);
      fixture.api(artifacts, { total_count: 0, artifacts: [] });
      const stderr = refusedWith(runIt());
      expect(stderr).toContain('Expected one emergency-review-authorization artifact for run 40');
      expect(stderr).not.toContain('A changed head');
    }

    const unreadable = {
      ...pull,
      head: { sha: 'not-a-commit', repo: { id: 1, full_name: 'org/app' } },
    };
    const tip = { sha: fixture.base };
    const unknownTip = { sha: 'not-a-commit' };
    const consumed = (path: string) =>
      ['next', 'later', 'last'].every(
        (step) => !existsSync(join(fixture.root, `${path}.${step}.response`)),
      );
    for (const [runIt, path, reads, reason] of [
      [check, 'pulls/7', [unreadable], 'Could not read the head of PR 7'],
      [check, 'pulls/7', [pull, pull, unreadable], 'Could not read the head of PR 7'],
      [step, 'pulls/7', [pull, unreadable], 'Could not read the head of PR 7'],
      [check, 'commits/main', [unknownTip], 'Could not read the tip of main'],
      [check, 'commits/main', [tip, tip, unknownTip], 'Could not read the tip of main'],
      [step, 'commits/main', [unknownTip], 'Could not read the tip of main'],
    ] as const) {
      reset();
      fixture.later(path, ...reads);
      const outcome = runIt();
      expect(refusedWith(outcome)).toContain(reason);
      expect(outcome.stdout).not.toContain('Private audit record');
      expect(consumed(path)).toBe(true);
    }

    reset();
    expect(check().status).toBe(0);
    expect(step().stdout).toContain('Send this notice only');
  });

  it('stops at the deadline when it passes during the last reads', () => {
    const lastRead = 'commits/main';
    function lapsing() {
      const fixture = reviewPolicyFixture();
      const issuedSeconds = Math.floor(Date.now() / 1000) - 4 * 60 * 60 + heldReadMarginSeconds;
      fixture.emergency({}, new Date(issuedSeconds * 1000).toISOString().replace('.000Z', 'Z'));
      const opened = fixtureRecord(fixture, issuedSeconds * 1000 - 10 * 60 * 1000);
      return { fixture, opened, expired: issuedSeconds + 4 * 60 * 60 + 1 };
    }
    const noticed = lapsing();
    const noticeRead = noticed.fixture.waitBefore(lastRead, noticed.expired);
    const notice = runStep(
      noticed.fixture,
      JSON.stringify(noticed.opened),
      recordDigest(noticed.opened),
    );
    expect(noticeRead()).toBe(true);
    expect(noticeRead.startedAt()).toHaveLength(1);
    expect(noticeRead.startedAt()[0]).toBeLessThan(noticed.expired - 1);
    expect(notice.status, notice.stdout).toBe(1);
    expect(notice.stderr).toContain('four hours after it was issued');
    expect(notice.stdout).toBe('');

    const timed = reviewPolicyFixture();
    timed.emergency();
    const unsent = fixtureRecord(timed);
    const readDone = Math.floor(Date.now() / 1000) + 2;
    const timedRead = timed.waitBefore(lastRead, readDone);
    const sent = runStep(timed, JSON.stringify(unsent), recordDigest(unsent));
    expect(timedRead()).toBe(true);
    expect(sent.status, sent.stderr).toBe(0);
    expect(Date.parse(sent.record?.noticeSentAt ?? '')).toBeGreaterThanOrEqual(readDone * 1000);

    const checked = lapsing();
    const checkRead = checked.fixture.waitBefore(lastRead, 0, checked.expired);
    const check = checked.fixture.spawn('scripts/ci/emergency-incident.ts', {
      STENDAR_EMERGENCY_INCIDENT: JSON.stringify(checked.opened.incident),
    });
    expect(checkRead()).toBe(true);
    expect(checkRead.startedAt()).toHaveLength(1);
    expect(checkRead.startedAt()[0]).toBeLessThan(checked.expired - 1);
    expect(check.status, check.stdout).toBe(1);
    expect(check.stderr).toContain('four hours after it was issued');
    expect(check.stdout).toBe('');
  }, 120_000);

  it('compares a landing by its commits alone, whatever merge attributes the checkout holds', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const { authorization } = fixtureRecord(fixture);
    fixture.git('switch', '--detach', fixture.base);
    const root = fixture.commit('notes.txt', 'one\ntwo\nthree\nfour\nfive\n', 'notes');
    const main = fixture.commit('notes.txt', 'ONE\ntwo\nthree\nfour\nfive\n', 'main side');
    fixture.git('switch', '--detach', root);
    const head = fixture.commit('notes.txt', 'one\ntwo\nthree\nfour\nFIVE\n', 'head side');
    const commit = fixture.git(
      'commit-tree',
      fixture.git('merge-tree', '--write-tree', main, head),
      '-p',
      main,
      '-p',
      head,
      '-m',
      'land',
    );
    fixture.git('switch', '--detach', commit);
    const covered = { ...authorization, base: main, head };
    expect(classify(fixture.repo, covered, { commit, head })).toBe('covered');
    writeFileSync(join(fixture.repo, '.gitattributes'), 'notes.txt -merge\n');
    const info = join(fixture.repo, fixture.git('rev-parse', '--git-path', 'info'));
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, 'attributes'), '* -merge\n');
    expect(() => fixture.git('merge-tree', '--write-tree', main, head)).toThrow();
    expect(classify(fixture.repo, covered, { commit, head })).toBe('covered');
  });

  it('keeps the private audit link through write, readback and restart', () => {
    const fixture = reviewPolicyFixture();
    fixture.emergency();
    const opened = fixtureRecord(fixture);
    const tracker = new Map<string, string>();
    const step = (readBack: string, digest: string, facts: Record<string, string> = {}) =>
      runStep(fixture, readBack, digest, facts);
    const openedDigest = recordDigest(opened);
    const { authorization: kept, ...lossy } = opened;
    expect(kept.run).toBe(40);
    for (const [readBack, digest] of [
      [JSON.stringify({ ...lossy, authorization: { ...kept, head: sha('c') } }), openedDigest],
      [JSON.stringify({ ...opened, noticeSentAt: at(issued) }), openedDigest],
      [JSON.stringify(opened), recordDigest({ ...opened, noticeSentAt: at(issued) })],
      [JSON.stringify(opened), ''],
    ] as const) {
      const refused = step(readBack, digest);
      expect(refused.status).toBe(1);
      expect(refused.stdout).toBe('');
    }
    expect(step(JSON.stringify(opened), '').stderr).toContain(
      'does not hold the audit record the last step printed',
    );

    tracker.set('PRIVATE-4821', JSON.stringify(opened));
    const noticed = step(tracker.get('PRIVATE-4821') ?? '', openedDigest);
    expect(noticed.stdout).toContain('Send this notice only');
    tracker.set('PRIVATE-4821', noticed.json ?? '');
    fixture.api(fixture.emergencyHistory, {
      total_count: 1,
      workflow_runs: emergencyRuns(fixture).map((run) => ({ ...run, run_attempt: 2 })),
    });
    fixture.api('commits/main', { sha: fixture.original });
    const restarted = step(tracker.get('PRIVATE-4821') ?? '', noticed.digest ?? '');
    expect(restarted.stdout.startsWith('Nothing is due now.'), restarted.stderr).toBe(true);
    expect(restarted.record).toEqual(noticed.record);

    const { commit, mergedAt } = land(fixture);
    const asked = step(tracker.get('PRIVATE-4821') ?? '', restarted.digest ?? '');
    expect(asked.stdout, asked.stderr).toContain('Open a private follow-up linked to PRIVATE-4821');
    expect([asked.record?.landedCommit, asked.record?.landing]).toEqual([commit, 'covered']);
    expect(step(tracker.get('PRIVATE-4821') ?? '', asked.digest ?? '').status).toBe(1);
    tracker.set('PRIVATE-4821', asked.json ?? '');
    const askedAgain = step(tracker.get('PRIVATE-4821') ?? '', asked.digest ?? '');
    expect(askedAgain.stdout).toContain(
      'Run the next step with its ID in STENDAR_EMERGENCY_FOLLOW_UP',
    );
    expect(askedAgain.record).toEqual(asked.record);
    const followed = step(tracker.get('PRIVATE-4821') ?? '', asked.digest ?? '', {
      STENDAR_EMERGENCY_FOLLOW_UP: 'PRIVATE-FOLLOW-1',
    });
    expect(followed.stdout.startsWith('Nothing is due now.')).toBe(true);
    tracker.set('PRIVATE-4821', followed.json ?? '');
    const resumed = step(tracker.get('PRIVATE-4821') ?? '', followed.digest ?? '');
    expect(resumed.stdout.startsWith('Nothing is due now.')).toBe(true);
    expect(resumed.record).toEqual({
      version: 1,
      incident: opened.incident,
      authorization: kept,
      noticeSentAt: noticed.record?.noticeSentAt,
      mergedAt,
      landedCommit: commit,
      landing: 'covered',
      followUp: 'PRIVATE-FOLLOW-1',
    });
    const closed = { state: 'closed', merged: true, merge_commit_sha: commit };
    for (const [pull, reason] of [
      [{ ...closed, merged_at: at(Date.now() + hour) }, `already holds mergedAt ${mergedAt}`],
      [
        { ...closed, merged_at: mergedAt, merge_commit_sha: fixture.base },
        `already holds landedCommit ${commit}`,
      ],
      [{ merged: false }, 'GitHub reports PR 7 unmerged'],
      [{ ...closed, merged_at: mergedAt, number: 8 }, 'Could not read when PR 7 merged'],
      [{ ...closed, merged_at: mergedAt, merge_commit_sha: undefined }, 'Could not read when'],
    ] as const) {
      fixture.pullRequestAt(fixture.head, pull);
      expect(step(tracker.get('PRIVATE-4821') ?? '', followed.digest ?? '').stderr).toContain(
        reason,
      );
    }
    fixture.pullRequestAt(fixture.head, { ...closed, merged_at: mergedAt });
    fixture.git('switch', '--detach', fixture.base);
    expect(step(tracker.get('PRIVATE-4821') ?? '', followed.digest ?? '').stderr).toContain(
      `PR 7 landed as ${commit}, which is not in the history of this checkout`,
    );
    fixture.git('switch', '--detach', commit);
    fixture.api('commits/main', { sha: fixture.base });
    expect(step(tracker.get('PRIVATE-4821') ?? '', followed.digest ?? '').stderr).toContain(
      `PR 7 landed as ${commit}, which is not on main at ${fixture.base}`,
    );
    fixture.api('commits/main', { sha: 'e'.repeat(40) });
    expect(step(tracker.get('PRIVATE-4821') ?? '', followed.digest ?? '').stderr).toContain(
      `Fetch main at ${'e'.repeat(40)} into this checkout`,
    );
    fixture.api('commits/main', { sha: commit });

    const shapes = {
      merge: (other: Fixture) => land(other, { parents: [other.base, other.head] }),
      rebase: (other: Fixture) =>
        land(other, {
          parents: [
            other.git(
              'commit-tree',
              other.git('rev-parse', `${other.base}^{tree}`),
              '-p',
              other.base,
              '-m',
              'first',
            ),
          ],
        }),
      detached: (other: Fixture) => land(other, { parents: [other.original] }),
      tree: (other: Fixture) =>
        land(other, { tree: other.git('rev-parse', `${other.base}^{tree}`) }),
      head: (other: Fixture) => land(other, { head: other.reviewed }),
    };
    const outcomes = {
      merge: 'covered',
      rebase: 'covered',
      detached: 'unverified',
      tree: 'unverified',
      head: 'superseded',
    } as const;
    for (const [shape, make] of Object.entries(shapes)) {
      const other = reviewPolicyFixture();
      other.emergency();
      const record = fixtureRecord(other);
      const first = runStep(other, JSON.stringify(record), recordDigest(record));
      expect(first.stdout, first.stderr).toContain('Send this notice only');
      const landing = make(other);
      const settled = runStep(other, first.json ?? '', first.digest ?? '');
      const outcome = outcomes[shape as keyof typeof outcomes];
      expect(
        [shape, settled.record?.landedCommit, settled.record?.landing],
        settled.stderr,
      ).toEqual([shape, landing.commit, outcome]);
      const kept = settled.record;
      if (kept)
        for (const stored of (['covered', 'unverified', 'superseded'] as const).filter(
          (wrong) => wrong !== outcome,
        )) {
          const miscounted = { ...kept, landing: stored };
          const restarted = runStep(other, JSON.stringify(miscounted), recordDigest(miscounted));
          expect([shape, stored, restarted.status]).toEqual([shape, stored, 1]);
          expect(restarted.stderr).toContain(
            `The private audit record says PR 7 landed as ${landingWords[stored]}, but GitHub and this checkout now show ${landingWords[outcome]}`,
          );
          expect(restarted.stdout).toBe('');
        }
      if (outcome === 'covered')
        expect(settled.stdout).toContain(
          `Complete the normal independent review of ${other.base}..${other.head} within 24 hours`,
        );
      else if (outcome === 'unverified') {
        expect(settled.stdout).toContain(
          `Complete the normal independent review of what landed, ${other.base}..${landing.commit}, within 24 hours`,
        );
        expect(settled.stdout).toContain(
          'so its use is not confirmed and this review is owed as a precaution',
        );
      } else {
        expect(settled.stdout).toContain(
          `Nothing is due now. PR 7 landed as ${landing.commit}, a different head from the one this exception covered.`,
        );
        const again = runStep(other, settled.json ?? '', settled.digest ?? '');
        expect(again.record).toEqual(settled.record);
        expect(again.stdout).not.toContain('follow-up');
        expect(
          runStep(other, settled.json ?? '', settled.digest ?? '', {
            STENDAR_EMERGENCY_FOLLOW_UP: 'PRIVATE-FOLLOW-1',
          }).stderr,
        ).toContain('a retrospective for a change this exception did not cover');
      }
    }

    const lapsed = reviewPolicyFixture();
    const issuedAt = Date.now() - 5 * hour;
    lapsed.emergency({}, new Date(issuedAt).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    const unused = fixtureRecord(lapsed, issuedAt - 10 * 60 * 1000);
    const late = land(lapsed);
    const recorded = runStep(lapsed, JSON.stringify(unused), recordDigest(unused));
    expect(recorded.stdout, recorded.stderr).toContain(
      'Emergency review exception use not confirmed. A retrospective review of what landed is owed as a precaution.',
    );
    expect(recorded.stdout).not.toContain('Emergency review exception used.');
    expect(recorded.stdout).toContain(
      `Landed: ${late.commit} at ${late.mergedAt}, the change this exception covered, after the exception expired at ${unused.authorization.expiresAt}`,
    );
    const after = runStep(lapsed, recorded.json ?? '', recorded.digest ?? '');
    expect(after.stdout).toContain(
      `Complete the normal independent review of ${lapsed.base}..${lapsed.head} within 24 hours`,
    );
    expect(after.stdout).toContain(
      `expired at ${unused.authorization.expiresAt}, so its use is not confirmed and this review is owed as a precaution`,
    );
    expect(after.record?.landing).toBe('covered');

    const doubtful = reviewPolicyFixture();
    doubtful.emergency();
    const undecided = fixtureRecord(doubtful);
    const odd = land(doubtful, { tree: doubtful.git('rev-parse', `${doubtful.base}^{tree}`) });
    const told = runStep(doubtful, JSON.stringify(undecided), recordDigest(undecided));
    expect(told.stdout, told.stderr).toContain(
      'Emergency review exception use not confirmed. A retrospective review of what landed is owed as a precaution.',
    );
    expect(told.stdout).not.toContain('Emergency review exception used.');
    expect(told.stdout).toContain(
      `Landed: ${odd.commit} at ${odd.mergedAt}, the covered head, but the landed tree was not shown to be the covered change`,
    );
    const owed = runStep(doubtful, told.json ?? '', told.digest ?? '');
    expect(owed.record?.landing).toBe('unverified');
    expect(owed.stdout).toContain(
      `Complete the normal independent review of what landed, ${doubtful.base}..${odd.commit}, within 24 hours`,
    );
    expect(owed.stdout).toContain(
      'so its use is not confirmed and this review is owed as a precaution',
    );

    const before = reviewPolicyFixture();
    const priorIssue = Date.now() - hour;
    before.emergency({}, at(priorIssue).replace(/\.\d{3}Z$/, 'Z'));
    const preceded = fixtureRecord(before, priorIssue - 10 * 60 * 1000);
    land(before, { mergedAt: at(priorIssue - 60 * 1000).replace(/\.\d{3}Z$/, 'Z') });
    const unusedLanding = runStep(before, JSON.stringify(preceded), recordDigest(preceded));
    expect(unusedLanding.status).toBe(1);
    expect(unusedLanding.stderr).toContain('so it never used this exception');
    expect(unusedLanding.stdout).toBe('');

    const corrupt = reviewPolicyFixture();
    corrupt.emergency();
    const unread = fixtureRecord(corrupt);
    land(corrupt, { parents: [corrupt.original] });
    rmSync(
      join(
        corrupt.repo,
        corrupt.git(
          'rev-parse',
          '--git-path',
          `objects/${corrupt.base.slice(0, 2)}/${corrupt.base.slice(2)}`,
        ),
      ),
    );
    const broken = runStep(corrupt, JSON.stringify(unread), recordDigest(unread));
    expect(broken.status).toBe(1);
    expect(broken.stdout).toBe('');
    expect(broken.stderr).toContain(`Fetch the base ${corrupt.base} of PR 7 into this checkout`);

    const shallow = reviewPolicyFixture();
    shallow.emergency();
    const beforeMerge = fixtureRecord(shallow);
    const merge = land(shallow);
    const full = runStep(shallow, JSON.stringify(beforeMerge), recordDigest(beforeMerge));
    expect(full.stdout, full.stderr).toContain(
      `Landed: ${merge.commit} at ${merge.mergedAt}, the change this exception covered`,
    );
    writeFileSync(
      join(shallow.repo, shallow.git('rev-parse', '--git-path', 'shallow')),
      `${merge.commit}\n`,
    );
    for (const [readBack, digest] of [
      [JSON.stringify(beforeMerge), recordDigest(beforeMerge)],
      [full.json ?? '', full.digest ?? ''],
    ] as const) {
      const cut = runStep(shallow, readBack, digest);
      expect(cut.status).toBe(1);
      expect(cut.stdout).toBe('');
      expect(cut.stderr).toContain('this checkout is shallow');
      expect(cut.stderr).toContain('git fetch --unshallow origin main');
      expect(cut.stderr).not.toContain('The private audit record says');
    }

    const unfetched = reviewPolicyFixture();
    unfetched.emergency();
    const pending = fixtureRecord(unfetched);
    land(unfetched);
    const loose = unfetched.git(
      'rev-parse',
      '--git-path',
      `objects/${unfetched.head.slice(0, 2)}/${unfetched.head.slice(2)}`,
    );
    rmSync(join(unfetched.repo, loose));
    const missing = runStep(unfetched, JSON.stringify(pending), recordDigest(pending));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`Fetch the head ${unfetched.head} of PR 7 into this checkout`);
    expect(missing.stdout).toBe('');

    const early = reviewPolicyFixture();
    early.emergency();
    const unnoticed = fixtureRecord(early);
    const earlyLanding = land(early);
    const notice = runStep(early, JSON.stringify(unnoticed), recordDigest(unnoticed));
    expect(notice.stdout, notice.stderr).toContain(
      `Landed: ${earlyLanding.commit} at ${earlyLanding.mergedAt}, the change this exception covered`,
    );
    expect(notice.record?.landing).toBe('covered');

    const record = resumed.record ?? opened;
    for (const forged of [
      { ...record, version: 2 },
      { ...record, extra: true },
      { ...record, mergedAt: 'yesterday' },
      { ...record, mergedAt: at(issued - 1) },
      { ...record, followUp: ' ' },
      { ...record, landing: undefined },
      { ...record, landedCommit: 'abc' },
      { ...record, landing: 'partial' },
      { ...record, landing: 'superseded' },
      { ...record, mergedAt: undefined, followUp: undefined },
      { ...record, authorization: { ...record.authorization, head: sha('c') } },
      { ...record, reviewedAt: at(issued + 3 * hour) },
      { ...record, reviewedAt: at(issued + hour), reviewRecordedAt: at(issued + 3 * hour) },
      { ...record, reviewedAt: at(issued + 4 * hour), reviewRecordedAt: at(issued + 3 * hour) },
      {
        version: 1,
        incident: record.incident,
        authorization: record.authorization,
        reviewedAt: record.mergedAt,
        reviewRecordedAt: record.mergedAt,
      },
    ])
      expect(() => parseAuditRecord(forged)).toThrow();
  });

  it('outstanding review allows another eligible emergency', () => {
    const merged = issued + hour;
    const outstanding = drive(fresh(), [
      [issued, {}],
      [merged + 30 * hour, { ...landed(merged), followUp: 'PRIVATE-FOLLOW-1' }],
    ]);
    expect([outstanding.record.reviewedAt, outstanding.record.escalatedAt]).toEqual([
      undefined,
      at(merged + 30 * hour),
    ]);

    const fixture = reviewPolicyFixture();
    fixture.emergency({ EMERGENCY_DECLARED_ACTOR: 'team-lead', EMERGENCY_REASON: 'security' });
    expect(passed(fixture.admission())).toContain('Emergency exception for PR 7');
    expect(passed(fixture.candidate(fixture.queue()))).toContain('Emergency exception for PR 7');
    const next = linkIncident(
      incident({
        ticket: 'PRIVATE-4822',
        pullRequest: 7,
        base: fixture.base,
        head: fixture.head,
        reviewOutage: false,
        openedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      }),
      parseAuthorization(fixture.authorization()),
    );
    const sent = messages([
      ...outstanding.actions,
      advanceRecord(auditRecord(next), {}, Date.now()).action,
    ]).map(({ text }) => text.split('\n')[0]);
    expect(sent).toEqual([
      'Emergency review exception used.',
      'Retrospective review overdue for org/app PR 6: due 2026-03-03T11:00:00.000Z, follow-up PRIVATE-FOLLOW-1, incident PRIVATE-4821.',
      'Emergency review exception used.',
    ]);
  });

  it('runs the audit step without loading any package, so each step costs only its own reads', () => {
    const { resolutions } = traceModuleResolution({
      cwd: process.cwd(),
      script: "await import('./scripts/ci/emergency-incident.ts');",
    });
    expect(
      resolutions.filter(({ url }) => url.includes('/node_modules/')).map(({ url }) => url),
    ).toEqual([]);
  });
});
