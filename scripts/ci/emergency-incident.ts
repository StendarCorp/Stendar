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

export type FollowUpRequest = {
  readonly linkedTo: string;
  readonly private: true;
  readonly title: string;
  readonly body: string;
};

export interface IncidentPorts {
  send(destination: ChatDestination, text: string): void;
  openFollowUp(request: FollowUpRequest): string;
  writeRecord(ticket: string, record: string): void;
  readRecord(ticket: string): string | undefined;
}

export type AuditRecord = IncidentLink & {
  readonly version: 1;
  readonly noticeSentAt?: string;
  readonly mergedAt?: string;
  readonly followUp?: string;
  readonly reviewedAt?: string;
  readonly escalatedAt?: string;
};

const retrospectiveWindow = 24 * 60 * 60 * 1000;
const lifecycle = ['noticeSentAt', 'mergedAt', 'reviewedAt', 'escalatedAt'] as const;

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

function sameDestination(destination: ChatDestination) {
  return (
    destination.app === ownerChat.app &&
    destination.kind === ownerChat.kind &&
    destination.members.length === ownerChat.members.length &&
    ownerChat.members.every((member) => destination.members.includes(member))
  );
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
  if ((times.reviewedAt !== undefined || followUp !== undefined) && times.mergedAt === undefined)
    throw new Error('The private audit record has a retrospective before the merge');
  return { version: 1, ...link, ...times, ...(followUp === undefined ? {} : { followUp }) };
}

const serialize = (record: AuditRecord) => JSON.stringify(record);

export function auditRecord(link: IncidentLink): AuditRecord {
  return parseAuditRecord({ version: 1, ...link });
}

function readStored(ticket: string, ports: IncidentPorts) {
  const stored = ports.readRecord(ticket);
  if (stored === undefined)
    throw new Error(`The private incident ${ticket} holds no audit record. Store it before acting`);
  const record = parseAuditRecord(JSON.parse(stored));
  if (record.incident.ticket !== ticket)
    throw new Error(`The audit record stored on ${ticket} belongs to ${record.incident.ticket}`);
  return record;
}

export function storeRecord(record: AuditRecord, ports: IncidentPorts) {
  const checked = parseAuditRecord(record);
  ports.writeRecord(checked.incident.ticket, serialize(checked));
  const stored = ports.readRecord(checked.incident.ticket);
  if (
    stored === undefined ||
    serialize(parseAuditRecord(JSON.parse(stored))) !== serialize(checked)
  )
    throw new Error(
      `The private incident ${checked.incident.ticket} did not keep the audit record. Write it again and read it back before acting`,
    );
  return checked;
}

function afterAction(record: AuditRecord, ports: IncidentPorts, done: string) {
  try {
    return storeRecord(record, ports);
  } catch (error) {
    throw new Error(
      `${done}, but ${error instanceof Error ? error.message : String(error)}. Add it to the private record by hand so it is not repeated`,
      { cause: error },
    );
  }
}

export function notifyOwner(
  ticket: string,
  destination: ChatDestination,
  ports: IncidentPorts,
  now: number,
): AuditRecord {
  if (!sameDestination(destination))
    throw new Error(
      "Emergency notices go only to the team lead's direct Grok Bot chat with the maintainer, never Slack or any shared channel",
    );
  const record = readStored(ticket, ports);
  if (record.noticeSentAt !== undefined) return record;
  ports.send(ownerChat, ownerNotice(record));
  const sentAt = new Date(now).toISOString();
  return afterAction(
    { ...record, noticeSentAt: sentAt },
    ports,
    `The notice was sent at ${sentAt}`,
  );
}

export function recordMerge(ticket: string, mergedAt: string, ports: IncidentPorts) {
  const record = readStored(ticket, ports);
  if (record.mergedAt !== undefined && record.mergedAt !== mergedAt)
    throw new Error(`The private record already holds a merge at ${record.mergedAt}`);
  return storeRecord({ ...record, mergedAt }, ports);
}

export function recordRetrospective(ticket: string, reviewedAt: string, ports: IncidentPorts) {
  return storeRecord({ ...readStored(ticket, ports), reviewedAt }, ports);
}

export function advanceRetrospective(
  ticket: string,
  now: number,
  ports: IncidentPorts,
): AuditRecord {
  let record = readStored(ticket, ports);
  if (record.mergedAt === undefined) return record;
  const merged = utcInstant(record.mergedAt);
  const { incident, authorization } = record;
  const subject = `${authorization.repository} PR ${authorization.pullRequest}`;
  if (record.followUp === undefined) {
    const followUp = ports.openFollowUp({
      linkedTo: incident.ticket,
      private: true,
      title: `Retrospective review for ${subject}`,
      body: `Complete the normal independent review of ${authorization.base}..${authorization.head} within 24 hours of the merge at ${record.mergedAt}. Authorization run ${authorization.run} deferred it for ${authorization.reason}. Include any exemption rationale.`,
    });
    record = afterAction({ ...record, followUp }, ports, `Follow-up ${followUp} was opened`);
  }
  const due = merged + retrospectiveWindow;
  const reviewed = record.reviewedAt === undefined ? undefined : utcInstant(record.reviewedAt);
  const missed = reviewed === undefined ? now >= due : reviewed >= due;
  if (!missed || record.escalatedAt !== undefined) return record;
  const late =
    record.reviewedAt === undefined ? '' : ` It was completed late at ${record.reviewedAt}.`;
  ports.send(
    ownerChat,
    `Retrospective review overdue for ${subject}: due ${new Date(due).toISOString()}, follow-up ${record.followUp}, incident ${incident.ticket}.${late}`,
  );
  const escalatedAt = new Date(now).toISOString();
  return afterAction(
    { ...record, escalatedAt },
    ports,
    `The overdue review was escalated at ${escalatedAt}`,
  );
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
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
      `${describeAuthorization(authorization)}. Fix proof: ${proof}.\n\n${ownerNotice(record)}\n\nPrivate audit record. Store it on the incident, read it back, and only then send the notice:\n${serialize(record)}\n`,
    );
  } catch (error) {
    process.stderr.write(
      (error instanceof Error && !('stderr' in error)
        ? error.message
        : 'Unable to read Git or GitHub evidence') + '\n',
    );
    process.exitCode = 1;
  }
}
