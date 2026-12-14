import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  newestEmergencyRun,
  readLiveComparison,
  requireExactComparison,
  requireUnexpired,
  verifyEmergency,
} from './emergency-evidence.ts';
import {
  describeAuthorization,
  parseAuthorization,
  requireEligibility,
  utcInstant,
  type DeclaredActor,
  type EmergencyAuthorization,
  type EmergencyReason,
} from './emergency-review.ts';
import { requireReviewFixProof } from './prove-fix.ts';
import { checkPlans } from './review-coverage-plans.ts';
import { githubJson } from './review-artifacts.ts';
import { fullSha } from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import { fieldOf } from './unknown-fields.ts';

export type PrivateIncident = {
  readonly ticket: string;
  readonly invoker: string;
  readonly declaredActor: DeclaredActor;
  readonly githubIdentity: string;
  readonly repository: string;
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
  readonly reason: EmergencyReason;
  readonly reviewOutage: boolean;
  readonly whyReviewCannotWait: string;
  readonly openedAt: string;
};

export type IncidentLink = {
  readonly incident: PrivateIncident;
  readonly authorization: EmergencyAuthorization;
};

export type ChatDestination = {
  readonly app: string;
  readonly kind: 'direct' | 'group' | 'channel';
  readonly members: readonly string[];
};

export const ownerChat: ChatDestination = {
  app: 'grok-bot',
  kind: 'direct',
  members: ['team-lead', 'maintainer'],
};

type FollowUpRequest = {
  readonly linkedTo: string;
  readonly private: true;
  readonly title: string;
  readonly body: string;
};

export type AuditRecord = IncidentLink & {
  readonly version: 1;
  readonly noticeSentAt?: string;
  readonly mergedAt?: string;
  readonly followUp?: string;
  readonly reviewedAt?: string;
  readonly reviewRecordedAt?: string;
  readonly escalatedAt?: string;
};

export type IncidentFacts = {
  readonly mergedAt?: string | undefined;
  readonly followUp?: string | undefined;
  readonly reviewedAt?: string | undefined;
};

export type IncidentAction =
  | { readonly kind: 'notice' | 'escalation'; readonly to: ChatDestination; readonly text: string }
  | { readonly kind: 'follow-up'; readonly request: FollowUpRequest };

const retrospectiveWindow = 24 * 60 * 60 * 1000;
const lifecycle = [
  'noticeSentAt',
  'mergedAt',
  'reviewedAt',
  'reviewRecordedAt',
  'escalatedAt',
] as const;

const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

export function parseIncident(value: unknown): PrivateIncident {
  const pullRequest = fieldOf(value, 'pullRequest');
  const values = {
    ticket: fieldOf(value, 'ticket'),
    invoker: fieldOf(value, 'invoker'),
    githubIdentity: fieldOf(value, 'githubIdentity'),
    repository: fieldOf(value, 'repository'),
    whyReviewCannotWait: fieldOf(value, 'whyReviewCannotWait'),
    openedAt: fieldOf(value, 'openedAt'),
  };
  const { ticket, invoker, githubIdentity, repository, whyReviewCannotWait, openedAt } = values;
  const base = fieldOf(value, 'base');
  const head = fieldOf(value, 'head');
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.keys(value).length !== 12 ||
    !text(ticket) ||
    !text(invoker) ||
    !text(githubIdentity) ||
    !text(repository) ||
    !text(whyReviewCannotWait) ||
    !Number.isFinite(utcInstant(openedAt)) ||
    typeof openedAt !== 'string' ||
    typeof pullRequest !== 'number' ||
    !Number.isSafeInteger(pullRequest) ||
    pullRequest < 1 ||
    !fullSha(base) ||
    !fullSha(head)
  )
    throw new Error(
      'Record the private incident with its ticket, declared invoker, GitHub identity, repository, PR, full base and head SHAs, reason, review outage flag, why review cannot wait and when it was opened',
    );
  return {
    ticket,
    invoker,
    githubIdentity,
    repository,
    pullRequest,
    base,
    head,
    whyReviewCannotWait,
    openedAt,
    ...requireEligibility(
      fieldOf(value, 'declaredActor'),
      fieldOf(value, 'reason'),
      fieldOf(value, 'reviewOutage'),
    ),
  };
}

export function linkIncident(incident: PrivateIncident, authorization: EmergencyAuthorization) {
  const checked = parseIncident(incident);
  const mismatched = (
    [
      ['repository', checked.repository, authorization.repository],
      ['PR', checked.pullRequest, authorization.pullRequest],
      ['base', checked.base, authorization.base],
      ['head', checked.head, authorization.head],
      ['declared actor', checked.declaredActor, authorization.declaredActor],
      ['GitHub identity', checked.githubIdentity, authorization.githubActor],
      ['reason', checked.reason, authorization.reason],
      ['review outage', checked.reviewOutage, authorization.reviewOutage],
    ] as const
  ).filter(([, recorded, issued]) => recorded !== issued);
  if (mismatched.length)
    throw new Error(
      `The private incident and authorization run ${authorization.run} disagree on ${mismatched.map(([name]) => name).join(', ')}`,
    );
  if (!(utcInstant(checked.openedAt) <= utcInstant(authorization.issuedAt)))
    throw new Error(
      `Open the private incident before recording the exception. Authorization run ${authorization.run} was issued before the incident was opened`,
    );
  return { incident: checked, authorization } satisfies IncidentLink;
}

function ownerNotice({ incident, authorization }: IncidentLink) {
  const outage = authorization.reviewOutage ? ' with a review outage' : '';
  return [
    'Emergency review exception used.',
    `Declared invoker: ${incident.invoker} (${authorization.declaredActor}, GitHub ${authorization.githubActor})`,
    `Reason: ${authorization.reason}${outage}`,
    `PR: ${authorization.repository} PR ${authorization.pullRequest}, ${authorization.base}..${authorization.head}`,
    `Incident: ${incident.ticket}`,
    `Authorization run ${authorization.run}, issued ${authorization.issuedAt}, expires ${authorization.expiresAt}`,
  ].join('\n');
}

export function parseAuditRecord(value: unknown): AuditRecord {
  const allowed = new Set(['version', 'incident', 'authorization', 'followUp', ...lifecycle]);
  if (
    typeof value !== 'object' ||
    value === null ||
    fieldOf(value, 'version') !== 1 ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw new Error('The private audit record is not a version 1 record');
  const link = linkIncident(
    parseIncident(fieldOf(value, 'incident')),
    parseAuthorization(fieldOf(value, 'authorization')),
  );
  const times: Partial<Record<(typeof lifecycle)[number], string>> = {};
  for (const key of lifecycle) {
    const time = fieldOf(value, key);
    if (time === undefined) continue;
    if (typeof time !== 'string' || !Number.isFinite(utcInstant(time)))
      throw new Error(`The private audit record has an invalid ${key}`);
    times[key] = time;
  }
  const followUp = fieldOf(value, 'followUp');
  if (followUp !== undefined && !text(followUp))
    throw new Error('The private audit record has an invalid follow-up');
  const at = (key: (typeof lifecycle)[number]) =>
    times[key] === undefined ? undefined : utcInstant(times[key]);
  const merged = at('mergedAt');
  const reviewed = at('reviewedAt');
  const reviewRecorded = at('reviewRecordedAt');
  if ((reviewed !== undefined || followUp !== undefined) && merged === undefined)
    throw new Error('The private audit record has a retrospective before the merge');
  if (merged !== undefined && merged < utcInstant(link.authorization.issuedAt))
    throw new Error('The private audit record has a merge before the exception was issued');
  if (reviewed !== undefined && merged !== undefined && reviewed < merged)
    throw new Error('The private audit record has a review that finished before the merge');
  if ((reviewed === undefined) !== (reviewRecorded === undefined))
    throw new Error('The private audit record must keep when the review was recorded');
  if (reviewed !== undefined && reviewRecorded !== undefined && reviewRecorded < reviewed)
    throw new Error('The private audit record has a review recorded before it finished');
  return { version: 1, ...link, ...times, ...(followUp === undefined ? {} : { followUp }) };
}

const serialize = (record: AuditRecord) => JSON.stringify(record);

export function auditRecord(link: IncidentLink): AuditRecord {
  return parseAuditRecord({ version: 1, ...link });
}

export function recordDigest(record: AuditRecord) {
  return createHash('sha256')
    .update(serialize(parseAuditRecord(record)))
    .digest('hex');
}

function confirmStored(readBack: unknown, digest: string | undefined) {
  const record = parseAuditRecord(readBack);
  if (digest === undefined || recordDigest(record) !== digest)
    throw new Error(
      `The private incident ${record.incident.ticket} does not hold the audit record the last step printed. Store that record again and read it back before the next step`,
    );
  return record;
}

function once<Key extends keyof IncidentFacts>(
  record: AuditRecord,
  key: Key,
  value: IncidentFacts[Key],
): AuditRecord {
  if (value === undefined || record[key] === value) return record;
  if (record[key] !== undefined)
    throw new Error(`The private audit record already holds ${key} ${record[key]}`);
  return { ...record, [key]: value };
}

function withFacts(record: AuditRecord, facts: IncidentFacts, now: number) {
  if (facts.reviewedAt !== undefined && utcInstant(facts.reviewedAt) > now)
    throw new Error('Record reviewedAt once it has happened, not ahead of time');
  let next = once(record, 'mergedAt', facts.mergedAt);
  next = once(next, 'followUp', facts.followUp);
  const reviewed = once(next, 'reviewedAt', facts.reviewedAt);
  if (reviewed !== next) next = { ...reviewed, reviewRecordedAt: new Date(now).toISOString() };
  return parseAuditRecord(next);
}

function overdue(record: AuditRecord, due: number, now: number) {
  const { reviewedAt, reviewRecordedAt } = record;
  if (reviewedAt === undefined || reviewRecordedAt === undefined)
    return now >= due ? '' : undefined;
  if (utcInstant(reviewedAt) >= due) return ` It was completed late at ${reviewedAt}.`;
  if (utcInstant(reviewRecordedAt) >= due)
    return ` It was completed at ${reviewedAt} but recorded late at ${reviewRecordedAt}.`;
  return undefined;
}

export function advanceRecord(
  stored: AuditRecord,
  facts: IncidentFacts,
  now: number,
): { readonly record: AuditRecord; readonly action: IncidentAction | undefined } {
  const record = withFacts(parseAuditRecord(stored), facts, now);
  const time = new Date(now).toISOString();
  if (record.noticeSentAt === undefined)
    return {
      record: { ...record, noticeSentAt: time },
      action: { kind: 'notice', to: ownerChat, text: ownerNotice(record) },
    };
  if (record.mergedAt === undefined) return { record, action: undefined };
  const { incident, authorization } = record;
  const subject = `${authorization.repository} PR ${authorization.pullRequest}`;
  const due = utcInstant(record.mergedAt) + retrospectiveWindow;
  const late = overdue(record, due, now);
  if (late !== undefined && record.escalatedAt === undefined)
    return {
      record: { ...record, escalatedAt: time },
      action: {
        kind: 'escalation',
        to: ownerChat,
        text: `Retrospective review overdue for ${subject}: due ${new Date(due).toISOString()}, follow-up ${record.followUp ?? 'not opened'}, incident ${incident.ticket}.${late}`,
      },
    };
  if (record.followUp !== undefined) return { record, action: undefined };
  return {
    record,
    action: {
      kind: 'follow-up',
      request: {
        linkedTo: incident.ticket,
        private: true,
        title: `Retrospective review for ${subject}`,
        body: `Complete the normal independent review of ${authorization.base}..${authorization.head} within 24 hours of the merge at ${record.mergedAt}. Authorization run ${authorization.run} deferred it for ${authorization.reason}. Include any exemption rationale.`,
      },
    },
  };
}

function instructions(action: IncidentAction | undefined) {
  if (action === undefined) return 'Nothing is due now.';
  if (action.kind === 'follow-up')
    return `Open a private follow-up linked to ${action.request.linkedTo}, titled "${action.request.title}":\n${action.request.body}\nRun the next step with its ID in STENDAR_EMERGENCY_FOLLOW_UP.`;
  return `Send this ${action.kind} only in the team lead's direct Grok Bot chat with the maintainer, never Slack or a shared channel:\n${action.text}`;
}

function printRecord(record: AuditRecord) {
  return `Private audit record. Store it on the incident, read it back and pass the readback to the next step with this digest:\n${serialize(record)}\nDigest: ${recordDigest(record)}`;
}

function emergencyFixProof(
  cwd: string,
  authorization: EmergencyAuthorization,
  proof: string | undefined,
) {
  const { fixProof } = checkPlans(authorization.repository, {
    pullRequest: authorization.pullRequest,
    base: authorization.base,
    head: authorization.head,
    prRun: authorization.prRun,
    round: 0,
    verdict: 'emergency',
  });
  if (!fixProof) return 'not-required';
  if (!proof)
    throw new Error(
      'This PR owes fix proof. An emergency defers only independent review, so provide the current PR fix proof in STENDAR_REVIEW_FIX_PROOF',
    );
  return requireReviewFixProof(
    {
      cwd,
      base: fixProof.base,
      head: fixProof.head,
      comparison: `${fixProof.mergeBase}..${fixProof.head}`,
    },
    proof,
  );
}

function checkCurrent(
  cwd: string,
  policy: string,
  authorization: EmergencyAuthorization,
  now: number,
) {
  const live = readLiveComparison(authorization.repository, authorization.pullRequest);
  if (live.main !== policy)
    throw new Error(
      `This checkout is at ${policy}, but main is at ${live.main}. Run the check from a fresh checkout of main`,
    );
  requireExactComparison({ authorization, live, base: live.main, queued: false, cwd, policy });
  requireUnexpired(authorization, now);
  return live;
}

function mergeTime({ authorization, mergedAt }: AuditRecord) {
  const { repository, pullRequest } = authorization;
  const live = githubJson(`repos/${repository}/pulls/${pullRequest}`);
  const merged = fieldOf(live, 'merged_at');
  if (fieldOf(live, 'number') !== pullRequest || merged === undefined)
    throw new Error(`Could not read when PR ${pullRequest} merged`);
  if (merged === null) {
    if (mergedAt !== undefined)
      throw new Error(
        `The private audit record holds a merge at ${mergedAt}, but GitHub reports PR ${pullRequest} unmerged`,
      );
    return undefined;
  }
  if (typeof merged !== 'string' || !Number.isFinite(utcInstant(merged)))
    throw new Error(`Could not read when PR ${pullRequest} merged`);
  return merged;
}

function step(env: NodeJS.ProcessEnv, now: number) {
  const stored = confirmStored(
    JSON.parse(env.STENDAR_EMERGENCY_RECORD ?? 'null'),
    env.STENDAR_EMERGENCY_RECORD_DIGEST,
  );
  const fact = (name: string) => {
    const value = env[name];
    return value === undefined || value === '' ? undefined : value;
  };
  const { record, action } = advanceRecord(
    stored,
    {
      mergedAt: mergeTime(stored),
      followUp: fact('STENDAR_EMERGENCY_FOLLOW_UP'),
      reviewedAt: fact('STENDAR_EMERGENCY_REVIEWED_AT'),
    },
    now,
  );
  return `${instructions(action)}\n\n${printRecord(record)}\n`;
}

function check() {
  const incident = parseIncident(JSON.parse(process.env.STENDAR_EMERGENCY_INCIDENT ?? 'null'));
  const cwd = process.cwd();
  const policy = reviewGitText(cwd, 'rev-parse', 'HEAD').trim();
  const authorization = verifyEmergency({
    repo: incident.repository,
    pullRequest: incident.pullRequest,
    policy,
    cwd,
    now: Date.now(),
  });
  const record = auditRecord(linkIncident(incident, authorization));
  const before = checkCurrent(cwd, policy, authorization, Date.now());
  const proof = emergencyFixProof(cwd, authorization, process.env.STENDAR_REVIEW_FIX_PROOF);
  const after = checkCurrent(cwd, policy, authorization, Date.now());
  if (after.head !== before.head || after.main !== before.main)
    throw new Error('The PR or main moved during the private incident check');
  if (
    fieldOf(newestEmergencyRun(incident.repository, incident.pullRequest), 'id') !==
    authorization.run
  )
    throw new Error('Emergency exception changed during the private incident check');
  process.stdout.write(
    `${describeAuthorization(authorization)}. Fix proof: ${proof}.\n\nRun the step command with this record to get the notice.\n\n${printRecord(record)}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'step') process.stdout.write(step(process.env, Date.now()));
    else check();
  } catch (error) {
    process.stderr.write(
      (error instanceof Error && !('stderr' in error)
        ? error.message
        : 'Unable to read Git or GitHub evidence') + '\n',
    );
    process.exitCode = 1;
  }
}
