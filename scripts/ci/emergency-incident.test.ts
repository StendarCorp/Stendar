import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  advanceRetrospective,
  auditRecord,
  linkIncident,
  notifyOwner,
  ownerChat,
  parseAuditRecord,
  parseIncident,
  recordMerge,
  recordRetrospective,
  storeRecord,
  type ChatDestination,
  type FollowUpRequest,
  type IncidentPorts,
  type PrivateIncident,
} from './emergency-incident.ts';
import { matching } from '../../tests/matchers.js';
import { emergencyWorkflow, parseAuthorization } from './emergency-review.ts';
import { passed, reviewPolicyFixture } from './review-policy-fixture.ts';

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

function ports(records = new Map<string, string>()) {
  const sent: { destination: ChatDestination; text: string }[] = [];
  const followUps: FollowUpRequest[] = [];
  const failures = { write: false, keep: true };
  const port: IncidentPorts = {
    send: (destination, text) => {
      sent.push({ destination, text });
    },
    openFollowUp: (request) => {
      followUps.push(request);
      return 'PRIVATE-FOLLOW-' + followUps.length;
    },
    writeRecord: (ticket, record) => {
      if (failures.write) throw new Error('the private tracker is unavailable');
      if (failures.keep) records.set(ticket, record);
    },
    readRecord: (ticket) => records.get(ticket),
  };
  return { port, sent, followUps, records, failures };
}

function stored(link = linkIncident(incident(), authorization())) {
  const opened = ports();
  storeRecord(auditRecord(link), opened.port);
  return opened;
}

const at = (time: number) => new Date(time).toISOString();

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
    expect(operator.stdout).toContain(
      'Declared invoker: Fixture Invoker Person (implementer, GitHub operator)',
    );
    expect(operator.stdout).toContain('Incident: PRIVATE-4821');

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
    const [, stored] = ok.stdout.split('read it back, and only then send the notice:\n');
    expect(parseAuditRecord(JSON.parse(stored ?? 'null'))).toMatchObject({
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
            workflow_runs: [run, { ...run, id: 41, run_number: 41 }],
          });
        },
        'Emergency exception changed during the private incident check',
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
    for (const destination of [
      { app: 'slack', kind: 'channel', members: ['team-lead', 'maintainer'] },
      { app: 'slack', kind: 'direct', members: ['team-lead', 'maintainer'] },
      { app: 'grok-bot', kind: 'group', members: ['team-lead', 'maintainer'] },
      { app: 'grok-bot', kind: 'channel', members: ['team-lead', 'maintainer'] },
      { app: 'grok-bot', kind: 'direct', members: ['team-lead', 'implementer'] },
      { app: 'grok-bot', kind: 'direct', members: ['team-lead', 'maintainer', 'reviewer'] },
      { app: 'grok-bot', kind: 'direct', members: ['team-lead', 'team-lead'] },
    ] as const) {
      const { port, sent } = stored();
      expect(() => notifyOwner('PRIVATE-4821', destination, port, issued)).toThrow(
        "only to the team lead's direct Grok Bot chat with the maintainer, never Slack",
      );
      expect(sent).toEqual([]);
    }
    const { port, sent } = stored();
    notifyOwner(
      'PRIVATE-4821',
      { app: 'grok-bot', kind: 'direct', members: ['maintainer', 'team-lead'] },
      port,
      issued,
    );
    expect(sent).toEqual([
      {
        destination: ownerChat,
        text: [
          'Emergency review exception used.',
          'Declared invoker: Fixture Invoker Person (team-lead, GitHub operator)',
          'Reason: security with a review outage',
          `PR: org/app PR 6, ${sha('a')}..${sha('b')}`,
          'Incident: PRIVATE-4821',
          'Authorization run 96, issued 2026-03-02T10:00:00.000Z, expires 2026-03-02T14:00:00.000Z',
        ].join('\n'),
      },
    ]);
  });

  it('escalates review overdue at 24 hours', () => {
    const merged = issued + hour;
    const { port, sent, followUps } = stored();
    expect(advanceRetrospective('PRIVATE-4821', merged + 25 * hour, port).followUp).toBe(undefined);
    expect([sent, followUps]).toEqual([[], []]);
    recordMerge('PRIVATE-4821', at(merged), port);
    let state = advanceRetrospective('PRIVATE-4821', merged + 60_000, port);
    expect(followUps).toEqual([
      {
        linkedTo: 'PRIVATE-4821',
        private: true,
        title: 'Retrospective review for org/app PR 6',
        body: matching.stringContaining('within 24 hours of the merge'),
      },
    ]);
    expect(state.followUp).toBe('PRIVATE-FOLLOW-1');
    state = advanceRetrospective('PRIVATE-4821', merged + 24 * hour - 1, port);
    expect(sent).toEqual([]);
    state = advanceRetrospective('PRIVATE-4821', merged + 24 * hour, port);
    expect(sent).toEqual([
      {
        destination: ownerChat,
        text: `Retrospective review overdue for org/app PR 6: due ${at(merged + 24 * hour)}, follow-up PRIVATE-FOLLOW-1, incident PRIVATE-4821.`,
      },
    ]);
    expect(state.escalatedAt).toBe(at(merged + 24 * hour));
    advanceRetrospective('PRIVATE-4821', merged + 30 * hour, port);
    expect([sent.length, followUps.length]).toEqual([1, 1]);
  });

  it('escalates a missed deadline once even when the review finished late', () => {
    const merged = issued + hour;
    const due = merged + 24 * hour;
    const run = (reviewedAt: number, checks: readonly number[]) => {
      const { port, sent } = stored();
      recordMerge('PRIVATE-4821', at(merged), port);
      advanceRetrospective('PRIVATE-4821', merged + 60_000, port);
      recordRetrospective('PRIVATE-4821', at(reviewedAt), port);
      const states = checks.map((now) => advanceRetrospective('PRIVATE-4821', now, port));
      return { sent: sent.map(({ text }) => text), last: states.at(-1) };
    };
    const timely = run(due - 1, [due, due + hour, due + 48 * hour]);
    expect([timely.sent, timely.last?.escalatedAt]).toEqual([[], undefined]);
    const late = run(due, [due + 1, due + hour, due + 48 * hour]);
    expect(late.sent).toEqual([
      `Retrospective review overdue for org/app PR 6: due ${at(due)}, follow-up PRIVATE-FOLLOW-1, incident PRIVATE-4821. It was completed late at ${at(due)}.`,
    ]);
    expect(late.last?.escalatedAt).toBe(at(due + 1));
    const lateAfterCheck = run(due + 2 * hour, [due + 3 * hour, due + 4 * hour]);
    expect(lateAfterCheck.sent).toHaveLength(1);
  });

  it('keeps the private audit link through write, readback and restart', () => {
    const link = linkIncident(incident(), authorization());
    const records = new Map<string, string>();
    const first = ports(records);
    first.failures.keep = false;
    expect(() => storeRecord(auditRecord(link), first.port)).toThrow(
      'did not keep the audit record',
    );
    expect(() => notifyOwner('PRIVATE-4821', ownerChat, first.port, issued)).toThrow(
      'holds no audit record',
    );
    expect(first.sent).toEqual([]);
    first.failures.keep = true;
    storeRecord(auditRecord(link), first.port);
    notifyOwner('PRIVATE-4821', ownerChat, first.port, issued + 60_000);

    const restarted = ports(records);
    expect(notifyOwner('PRIVATE-4821', ownerChat, restarted.port, issued + hour).noticeSentAt).toBe(
      at(issued + 60_000),
    );
    expect(restarted.sent).toEqual([]);
    const merged = issued + 2 * hour;
    recordMerge('PRIVATE-4821', at(merged), restarted.port);
    restarted.failures.write = true;
    expect(() => advanceRetrospective('PRIVATE-4821', merged + hour, restarted.port)).toThrow(
      'Follow-up PRIVATE-FOLLOW-1 was opened, but the private tracker is unavailable',
    );

    storeRecord(
      {
        ...parseAuditRecord(JSON.parse(records.get('PRIVATE-4821') ?? 'null')),
        followUp: 'PRIVATE-FOLLOW-1',
      },
      ports(records).port,
    );
    const recovered = ports(records);
    expect(advanceRetrospective('PRIVATE-4821', merged + hour, recovered.port).followUp).toBe(
      'PRIVATE-FOLLOW-1',
    );
    const again = ports(records);
    expect(advanceRetrospective('PRIVATE-4821', merged + 2 * hour, again.port).followUp).toBe(
      'PRIVATE-FOLLOW-1',
    );
    expect([
      restarted.followUps.length,
      recovered.followUps.length,
      again.followUps.length,
    ]).toEqual([1, 0, 0]);
    const escalated = advanceRetrospective('PRIVATE-4821', merged + 25 * hour, ports(records).port);
    expect(advanceRetrospective('PRIVATE-4821', merged + 26 * hour, again.port)).toEqual(escalated);
    expect(again.sent).toEqual([]);

    const kept = parseAuditRecord(JSON.parse(records.get('PRIVATE-4821') ?? 'null'));
    expect(kept).toEqual({
      version: 1,
      ...link,
      noticeSentAt: at(issued + 60_000),
      mergedAt: at(merged),
      followUp: 'PRIVATE-FOLLOW-1',
      escalatedAt: at(merged + 25 * hour),
    });
    records.set('PRIVATE-9', records.get('PRIVATE-4821') ?? '');
    expect(() => advanceRetrospective('PRIVATE-9', merged, ports(records).port)).toThrow(
      'belongs to PRIVATE-4821',
    );
    for (const forged of [
      { ...kept, version: 2 },
      { ...kept, extra: true },
      { ...kept, mergedAt: 'yesterday' },
      { ...kept, followUp: ' ' },
      { ...kept, authorization: { ...kept.authorization, head: sha('c') } },
      {
        version: 1,
        incident: kept.incident,
        authorization: kept.authorization,
        reviewedAt: at(merged),
      },
    ])
      expect(() => parseAuditRecord(forged)).toThrow();
  });

  it('outstanding review allows another eligible emergency', () => {
    const merged = issued + hour;
    const { port, sent } = stored();
    recordMerge('PRIVATE-4821', at(merged), port);
    const outstanding = advanceRetrospective('PRIVATE-4821', merged + 30 * hour, port);
    expect([outstanding.reviewedAt, outstanding.escalatedAt]).toEqual([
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
    storeRecord(auditRecord(next), port);
    notifyOwner('PRIVATE-4822', ownerChat, port, Date.now());
    expect(sent.map(({ text }) => text.split('\n')[0])).toEqual([
      'Retrospective review overdue for org/app PR 6: due 2026-03-03T11:00:00.000Z, follow-up PRIVATE-FOLLOW-1, incident PRIVATE-4821.',
      'Emergency review exception used.',
    ]);
  });
});
