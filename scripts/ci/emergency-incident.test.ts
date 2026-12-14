import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  advanceRetrospective,
  linkIncident,
  notifyOwner,
  ownerChat,
  parseIncident,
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

function ports() {
  const sent: { destination: ChatDestination; text: string }[] = [];
  const followUps: FollowUpRequest[] = [];
  const port: IncidentPorts = {
    send: (destination, text) => {
      sent.push({ destination, text });
    },
    openFollowUp: (request) => {
      followUps.push(request);
      return 'PRIVATE-FOLLOW-' + followUps.length;
    },
  };
  return { port, sent, followUps };
}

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

  it('notifies only ETL’s Grok Bot chat with Stendar and never Slack', () => {
    const link = linkIncident(incident(), authorization());
    for (const destination of [
      { app: 'slack', kind: 'channel', members: ['team-lead', 'maintainer'] },
      { app: 'slack', kind: 'direct', members: ['team-lead', 'maintainer'] },
      { app: 'grok-bot', kind: 'group', members: ['team-lead', 'maintainer'] },
      { app: 'grok-bot', kind: 'channel', members: ['team-lead', 'maintainer'] },
      { app: 'grok-bot', kind: 'direct', members: ['team-lead', 'implementer'] },
      { app: 'grok-bot', kind: 'direct', members: ['team-lead', 'maintainer', 'reviewer'] },
      { app: 'grok-bot', kind: 'direct', members: ['team-lead', 'team-lead'] },
    ] as const) {
      const { port, sent } = ports();
      expect(() => notifyOwner(link, destination, port)).toThrow(
        "only to the team lead's direct Grok Bot chat with the maintainer, never Slack",
      );
      expect(sent).toEqual([]);
    }
    const { port, sent } = ports();
    notifyOwner(
      link,
      { app: 'grok-bot', kind: 'direct', members: ['maintainer', 'team-lead'] },
      port,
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
    const link = linkIncident(incident(), authorization());
    const merged = issued + hour;
    const { port, sent, followUps } = ports();
    let state = advanceRetrospective({ link }, merged + 25 * hour, port);
    expect([state, sent, followUps]).toEqual([{ link }, [], []]);
    state = advanceRetrospective(
      { link, mergedAt: new Date(merged).toISOString() },
      merged + 60_000,
      port,
    );
    expect(followUps).toEqual([
      {
        linkedTo: 'PRIVATE-4821',
        private: true,
        title: 'Retrospective review for org/app PR 6',
        body: matching.stringContaining('within 24 hours of the merge'),
      },
    ]);
    expect(state.followUp).toBe('PRIVATE-FOLLOW-1');
    state = advanceRetrospective(state, merged + 24 * hour - 1, port);
    expect(sent).toEqual([]);
    state = advanceRetrospective(state, merged + 24 * hour, port);
    expect(sent).toEqual([
      {
        destination: ownerChat,
        text: `Retrospective review overdue for org/app PR 6: due ${new Date(merged + 24 * hour).toISOString()}, follow-up PRIVATE-FOLLOW-1, incident PRIVATE-4821.`,
      },
    ]);
    expect(state.escalatedAt).toBe(new Date(merged + 24 * hour).toISOString());
    advanceRetrospective(state, merged + 30 * hour, port);
    expect([sent.length, followUps.length]).toEqual([1, 1]);

    const reviewed = ports();
    const done = advanceRetrospective(
      {
        link,
        mergedAt: new Date(merged).toISOString(),
        reviewedAt: new Date(merged + 3 * hour).toISOString(),
      },
      merged + 48 * hour,
      reviewed.port,
    );
    expect([done.escalatedAt, reviewed.sent]).toEqual([undefined, []]);
  });

  it('outstanding review allows another eligible emergency', () => {
    const earlier = linkIncident(incident(), authorization());
    const merged = issued + hour;
    const { port, sent } = ports();
    const outstanding = advanceRetrospective(
      { link: earlier, mergedAt: new Date(merged).toISOString() },
      merged + 30 * hour,
      port,
    );
    expect([outstanding.reviewedAt, outstanding.escalatedAt]).toEqual([
      undefined,
      new Date(merged + 30 * hour).toISOString(),
    ]);

    const fixture = reviewPolicyFixture();
    fixture.emergency({ EMERGENCY_DECLARED_ACTOR: 'team-lead', EMERGENCY_REASON: 'security' });
    expect(passed(fixture.admission())).toContain('Emergency exception for PR 7');
    expect(passed(fixture.candidate(fixture.queue()))).toContain('Emergency exception for PR 7');
    const next = linkIncident(
      incident({
        pullRequest: 7,
        base: fixture.base,
        head: fixture.head,
        reviewOutage: false,
        openedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      }),
      parseAuthorization(fixture.authorization()),
    );
    notifyOwner(next, ownerChat, port);
    expect(sent.map(({ text }) => text.split('\n')[0])).toEqual([
      'Retrospective review overdue for org/app PR 6: due 2026-03-03T11:00:00.000Z, follow-up PRIVATE-FOLLOW-1, incident PRIVATE-4821.',
      'Emergency review exception used.',
    ]);
  });
});
