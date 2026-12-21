import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  compareExceptions,
  differingRunFacts,
  gitSucceeds,
  NoEmergency,
  observeEmergency,
  readLiveComparison,
  requireExactComparison,
  readEvidence,
  requireUnexpired,
  verifyEmergency,
  type EmergencyObservation,
  type EvidenceTime,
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
import { githubJson } from './review-artifacts.ts';
import { fullSha } from './review-decision.ts';
import { knownConclusion, UnconfirmedHistory } from './review-run.ts';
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

export type Landing = 'covered' | 'unverified' | 'superseded';

const owesRetrospective = (landing: Landing | undefined) =>
  landing === 'covered' || landing === 'unverified';

export type AuditRecord = IncidentLink & {
  readonly version: 1;
  readonly noticeSentAt?: string;
  readonly mergedAt?: string;
  readonly landedCommit?: string;
  readonly landing?: Landing;
  readonly followUp?: string;
  readonly reviewedAt?: string;
  readonly reviewRecordedAt?: string;
  readonly escalatedAt?: string;
};

export type IncidentFacts = {
  readonly mergedAt?: string | undefined;
  readonly landedCommit?: string | undefined;
  readonly landing?: Landing | undefined;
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

const landingText: Record<Landing, string> = {
  covered: 'the change this exception covered',
  unverified: 'the covered head, but the landed tree was not shown to be the covered change',
  superseded: 'a different head from the one this exception covered',
};

const noticeHeadline: Record<Landing | 'unmerged', string> = {
  unmerged: 'Emergency review exception used.',
  covered: 'Emergency review exception used.',
  unverified:
    'Emergency review exception use not confirmed. A retrospective review of what landed is owed as a precaution.',
  superseded: 'Emergency review exception recorded, but not used for what landed.',
};

const mergedAfterExpiry = ({ mergedAt, authorization }: AuditRecord) =>
  mergedAt !== undefined && utcInstant(mergedAt) >= utcInstant(authorization.expiresAt);

function headline(record: AuditRecord) {
  if (record.landing === 'covered' && mergedAfterExpiry(record)) return noticeHeadline.unverified;
  return noticeHeadline[record.landing ?? 'unmerged'];
}

function landingLine(record: AuditRecord) {
  const { mergedAt, landedCommit, landing, authorization } = record;
  if (mergedAt === undefined || landedCommit === undefined || landing === undefined) return [];
  const late = mergedAfterExpiry(record)
    ? `, after the exception expired at ${authorization.expiresAt}`
    : '';
  return [`Landed: ${landedCommit} at ${mergedAt}, ${landingText[landing]}${late}`];
}

function ownerNotice(record: AuditRecord) {
  const { incident, authorization } = record;
  const outage = authorization.reviewOutage ? ' with a review outage' : '';
  return [
    headline(record),
    `Declared invoker: ${incident.invoker} (${authorization.declaredActor}, GitHub ${authorization.githubActor})`,
    `Reason: ${authorization.reason}${outage}`,
    `PR: ${authorization.repository} PR ${authorization.pullRequest}, ${authorization.base}..${authorization.head}`,
    `Incident: ${incident.ticket}`,
    `Authorization run ${authorization.run}, issued ${authorization.issuedAt}, expires ${authorization.expiresAt}`,
    ...landingLine(record),
  ].join('\n');
}

export function parseAuditRecord(value: unknown): AuditRecord {
  const allowed = new Set([
    'version',
    'incident',
    'authorization',
    'followUp',
    'landedCommit',
    'landing',
    ...lifecycle,
  ]);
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
  const landedCommit = fieldOf(value, 'landedCommit');
  const landing = fieldOf(value, 'landing');
  if (
    (landedCommit !== undefined && !fullSha(landedCommit)) ||
    (landing !== undefined &&
      landing !== 'covered' &&
      landing !== 'unverified' &&
      landing !== 'superseded') ||
    (times.mergedAt === undefined) !== (landedCommit === undefined) ||
    (times.mergedAt === undefined) !== (landing === undefined)
  )
    throw new Error(
      'The private audit record must keep the merge time, landed commit and landing together',
    );
  if (
    landing !== undefined &&
    !owesRetrospective(landing) &&
    (followUp !== undefined || times.reviewedAt !== undefined || times.escalatedAt !== undefined)
  )
    throw new Error(
      'The private audit record has a retrospective for a change this exception did not cover',
    );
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
  return {
    version: 1,
    ...link,
    ...times,
    ...(landedCommit === undefined || landing === undefined ? {} : { landedCommit, landing }),
    ...(followUp === undefined ? {} : { followUp }),
  };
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

function withFacts(record: AuditRecord, facts: IncidentFacts, now: EvidenceTime) {
  if (facts.reviewedAt !== undefined && utcInstant(facts.reviewedAt) > now)
    throw new Error('Record reviewedAt once it has happened, not ahead of time');
  let next = once(record, 'mergedAt', facts.mergedAt);
  next = once(next, 'landedCommit', facts.landedCommit);
  next = once(next, 'landing', facts.landing);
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
  now: EvidenceTime,
): { readonly record: AuditRecord; readonly action: IncidentAction | undefined } {
  const record = withFacts(parseAuditRecord(stored), facts, now);
  const time = new Date(now).toISOString();
  if (record.noticeSentAt === undefined)
    return {
      record: { ...record, noticeSentAt: time },
      action: { kind: 'notice', to: ownerChat, text: ownerNotice(record) },
    };
  if (record.mergedAt === undefined || !owesRetrospective(record.landing))
    return { record, action: undefined };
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
        body:
          record.landing === 'covered'
            ? `Complete the normal independent review of ${authorization.base}..${authorization.head} within 24 hours of the merge at ${record.mergedAt}. ${
                mergedAfterExpiry(record)
                  ? `It merged after authorization run ${authorization.run} for ${authorization.reason} expired at ${authorization.expiresAt}, so its use is not confirmed and this review is owed as a precaution.`
                  : `Authorization run ${authorization.run} deferred it for ${authorization.reason}.`
              } Include any exemption rationale.`
            : `Complete the normal independent review of what landed, ${authorization.base}..${String(record.landedCommit)}, within 24 hours of the merge at ${record.mergedAt}. The landed tree was not shown to be the change authorization run ${authorization.run} covered for ${authorization.reason}, so its use is not confirmed and this review is owed as a precaution. Include any exemption rationale.`,
      },
    },
  };
}

function instructions(record: AuditRecord, action: IncidentAction | undefined) {
  const { authorization, landedCommit } = record;
  if (action === undefined && record.landing !== undefined && !owesRetrospective(record.landing))
    return `Nothing is due now. PR ${authorization.pullRequest} landed as ${String(landedCommit)}, ${landingText[record.landing]}. Authorization run ${authorization.run} owes no retrospective review for that landing.`;
  if (action === undefined) return 'Nothing is due now.';
  if (action.kind === 'follow-up')
    return `Open a private follow-up linked to ${action.request.linkedTo}, titled "${action.request.title}":\n${action.request.body}\nRun the next step with its ID in STENDAR_EMERGENCY_FOLLOW_UP.`;
  return `Send this ${action.kind} only in the team lead's direct Grok Bot chat with the maintainer, never Slack or a shared channel:\n${action.text}`;
}

function printRecord(record: AuditRecord) {
  return `Private audit record. Store it on the incident, read it back and pass the readback to the next step with this digest:\n${serialize(record)}\nDigest: ${recordDigest(record)}`;
}

async function emergencyFixProof(
  cwd: string,
  authorization: EmergencyAuthorization,
  proof: string | undefined,
) {
  const [{ checkPlans }, { requireReviewFixProof }] = await Promise.all([
    import('./review-coverage-plans.ts'),
    import('./prove-fix.ts'),
  ]);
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

function openedAt(repo: string, pullRequest: number) {
  const { openedAt } = readLiveComparison(repo, pullRequest);
  if (openedAt === undefined) throw new Error(`Could not read when PR ${pullRequest} opened`);
  return openedAt;
}

function recordedException(repo: string, run: number): EmergencyObservation {
  const listed = githubJson(`repos/${repo}/actions/runs/${run}`);
  const sequence = fieldOf(listed, 'run_number');
  if (
    fieldOf(listed, 'id') !== run ||
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  )
    throw new UnconfirmedHistory(
      `Emergency exception history could not be confirmed: GitHub lists exception run ${run} without its run number`,
    );
  return { run: listed, id: run, sequence };
}

function readCurrent(cwd: string, policy: string, authorization: EmergencyAuthorization) {
  const live = readLiveComparison(authorization.repository, authorization.pullRequest);
  if (live.main !== policy)
    throw new Error(
      `This checkout is at ${policy}, but main is at ${live.main}. Run the check from a fresh checkout of main`,
    );
  requireExactComparison({ authorization, live, base: live.main, queued: false, cwd, policy });
  return live;
}

function listedNow(repo: string, pullRequest: number) {
  try {
    return observeEmergency(repo, pullRequest, openedAt(repo, pullRequest));
  } catch (error) {
    if (error instanceof NoEmergency) return undefined;
    throw error;
  }
}

const unconfirmedAgain = (fact: string) =>
  new UnconfirmedHistory(
    `Emergency exception history could not be confirmed again during the private incident check: ${fact}`,
  );

function readEligible(
  cwd: string,
  policy: string,
  authorization: EmergencyAuthorization,
  expected: { readonly observed: EmergencyObservation; readonly from: string },
) {
  const { repository: repo, pullRequest } = authorization;
  const change = compareExceptions(expected.observed, listedNow(repo, pullRequest));
  if (change.kind === 'later') {
    knownConclusion(change.now.run, 'Emergency exception history', change.now.id);
    throw new Error('Emergency exception changed during the private incident check');
  }
  if (change.kind === 'unconfirmed') throw unconfirmedAgain(change.fact);
  const differing = differingRunFacts(expected.observed.run, change.now.run);
  if (differing.length)
    throw unconfirmedAgain(
      `it lists exception run ${change.now.id} with a different ${differing.join(', ')} from ${expected.from}`,
    );
  const current = verifyEmergency({ repo, pullRequest, policy, cwd, observed: change.now });
  if (!isDeepStrictEqual(current, authorization))
    throw new Error(
      `The emergency exception from run ${authorization.run} no longer matches the one this record holds`,
    );
  return readCurrent(cwd, policy, authorization);
}

const treeDepthLimited = (cwd: string) =>
  reviewGitText(cwd, 'rev-parse', '--is-shallow-repository').trim() !== 'false';

function treeOf(cwd: string, revision: string) {
  return reviewGitText(cwd, 'rev-parse', `${revision}^{tree}`).trim();
}

const exitedOne = (error: unknown) =>
  typeof error === 'object' && error !== null && 'status' in error && error.status === 1;

function gitTest(cwd: string, ...args: string[]) {
  try {
    reviewGitText(cwd, ...args);
    return true;
  } catch (error) {
    if (exitedOne(error)) return false;
    throw error;
  }
}

function mergedTree(cwd: string, base: string, head: string) {
  const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(reviewGitText(cwd, 'version')) ?? [])
    .slice(1)
    .map(Number);
  if (major < 2 || (major === 2 && minor < 40))
    throw new Error('Comparing an emergency landing needs git 2.40 or later');
  const scratch = mkdtempSync(join(tmpdir(), 'stendar-landing-'));
  try {
    reviewGitText(scratch, 'init', '-q', '--bare', '--template=');
    const objects = reviewGitText(
      cwd,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
    );
    mkdirSync(join(scratch, 'objects', 'info'), { recursive: true });
    writeFileSync(join(scratch, 'objects', 'info', 'alternates'), objects);
    const empty = reviewGitText(scratch, 'hash-object', '-t', 'tree', '-w', devNull).trim();
    return mergedWithoutAttributes(scratch, empty, base, head);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function mergedWithoutAttributes(scratch: string, empty: string, base: string, head: string) {
  try {
    return reviewGitText(
      scratch,
      `--attr-source=${empty}`,
      'merge-tree',
      '--write-tree',
      base,
      head,
    ).trim();
  } catch (error) {
    if (exitedOne(error)) return undefined;
    throw error;
  }
}

export function classify(
  cwd: string,
  authorization: EmergencyAuthorization,
  landing: { readonly commit: string; readonly head: string },
): Landing {
  const { commit, head } = landing;
  if (head !== authorization.head) return 'superseded';
  for (const [name, revision] of [
    ['head', head],
    ['base', authorization.base],
  ] as const)
    if (!gitSucceeds(cwd, 'cat-file', '-e', `${revision}^{commit}`))
      throw new Error(
        `Fetch the ${name} ${revision} of PR ${authorization.pullRequest} into this checkout so the step can compare it with what landed`,
      );
  const expected = mergedTree(cwd, authorization.base, head);
  return expected !== undefined &&
    gitTest(cwd, 'merge-base', '--is-ancestor', authorization.base, commit) &&
    expected === treeOf(cwd, commit)
    ? 'covered'
    : 'unverified';
}

function landed(cwd: string, policy: string, record: AuditRecord): IncidentFacts | undefined {
  const { repository, pullRequest, issuedAt, run } = record.authorization;
  const live = githubJson(`repos/${repository}/pulls/${pullRequest}`);
  const merged = fieldOf(live, 'merged_at');
  if (fieldOf(live, 'number') !== pullRequest || merged === undefined)
    throw new Error(`Could not read when PR ${pullRequest} merged`);
  if (merged === null) {
    if (record.mergedAt !== undefined)
      throw new Error(
        `The private audit record holds a merge at ${record.mergedAt}, but GitHub reports PR ${pullRequest} unmerged`,
      );
    return undefined;
  }
  if (treeDepthLimited(cwd))
    throw new Error(
      `PR ${pullRequest} merged, and this checkout is shallow, so the step cannot compare the landing. Run git fetch --unshallow origin main, or use a full clone of main`,
    );
  const commit = fieldOf(live, 'merge_commit_sha');
  const head = fieldOf(fieldOf(live, 'head'), 'sha');
  if (
    typeof merged !== 'string' ||
    !Number.isFinite(utcInstant(merged)) ||
    !fullSha(commit) ||
    !fullSha(head)
  )
    throw new Error(`Could not read when PR ${pullRequest} merged`);
  if (record.mergedAt !== undefined && merged !== record.mergedAt)
    throw new Error(`The private audit record already holds mergedAt ${record.mergedAt}`);
  if (record.landedCommit !== undefined && commit !== record.landedCommit)
    throw new Error(`The private audit record already holds landedCommit ${record.landedCommit}`);
  const main = fieldOf(githubJson(`repos/${repository}/commits/main`), 'sha');
  if (!fullSha(main)) throw new Error(`Could not read main of ${repository}`);
  if (!gitSucceeds(cwd, 'cat-file', '-e', `${main}^{commit}`))
    throw new Error(
      `Fetch main at ${main} into this checkout. The step compares what landed with main as GitHub reports it`,
    );
  if (
    !gitSucceeds(cwd, 'cat-file', '-e', `${commit}^{commit}`) ||
    !gitTest(cwd, 'merge-base', '--is-ancestor', commit, policy)
  )
    throw new Error(
      `PR ${pullRequest} landed as ${commit}, which is not in the history of this checkout at ${policy}. Run the step from a fresh checkout of main`,
    );
  if (!gitTest(cwd, 'merge-base', '--is-ancestor', commit, main))
    throw new Error(`PR ${pullRequest} landed as ${commit}, which is not on main at ${main}`);
  if (utcInstant(merged) < utcInstant(issuedAt))
    throw new Error(
      `PR ${pullRequest} merged at ${merged}, before authorization run ${run} was issued, so it never used this exception. Close the incident without a retrospective`,
    );
  const landing = classify(cwd, record.authorization, { commit, head });
  if (record.landing !== undefined && record.landing !== landing)
    throw new Error(
      `The private audit record says PR ${pullRequest} landed as ${landingText[record.landing]}, but GitHub and this checkout now show ${landingText[landing]}. Run the step again from a full fresh checkout of main with the base and PR head fetched. If it still disagrees, the maintainer decides the landing on the incident, the retrospective review of ${record.authorization.base}..${commit} stays owed and the team lead tracks it by hand on the incident`,
    );
  return { mergedAt: merged, landedCommit: commit, landing };
}

function step(env: NodeJS.ProcessEnv) {
  const stored = confirmStored(
    JSON.parse(env.STENDAR_EMERGENCY_RECORD ?? 'null'),
    env.STENDAR_EMERGENCY_RECORD_DIGEST,
  );
  const fact = (name: string) => {
    const value = env[name];
    return value === undefined || value === '' ? undefined : value;
  };
  const cwd = process.cwd();
  const policy = reviewGitText(cwd, 'rev-parse', 'HEAD').trim();
  const beforeNotice = stored.noticeSentAt === undefined;
  const { evidence: landing, at } = readEvidence(() => {
    const merged = landed(cwd, policy, stored);
    if (beforeNotice && merged === undefined) {
      const { authorization } = stored;
      const observed = recordedException(authorization.repository, authorization.run);
      readEligible(cwd, policy, authorization, { observed, from: 'its own run page' });
    }
    return merged;
  });
  if (beforeNotice && landing === undefined) requireUnexpired(stored.authorization, at);
  const { record, action } = advanceRecord(
    stored,
    {
      ...landing,
      followUp: fact('STENDAR_EMERGENCY_FOLLOW_UP'),
      reviewedAt: fact('STENDAR_EMERGENCY_REVIEWED_AT'),
    },
    at,
  );
  return `${instructions(record, action)}\n\n${printRecord(record)}\n`;
}

async function check() {
  const incident = parseIncident(JSON.parse(process.env.STENDAR_EMERGENCY_INCIDENT ?? 'null'));
  const cwd = process.cwd();
  const policy = reviewGitText(cwd, 'rev-parse', 'HEAD').trim();
  const before = readEvidence(() => {
    const { repository: repo, pullRequest } = incident;
    const observed = observeEmergency(repo, pullRequest, openedAt(repo, pullRequest));
    const authorization = verifyEmergency({ repo, pullRequest, policy, cwd, observed });
    return { authorization, observed, live: readCurrent(cwd, policy, authorization) };
  });
  const { authorization } = before.evidence;
  requireUnexpired(authorization, before.at);
  const record = auditRecord(linkIncident(incident, authorization));
  const proof = await emergencyFixProof(cwd, authorization, process.env.STENDAR_REVIEW_FIX_PROOF);
  const after = readEvidence(() =>
    readEligible(cwd, policy, authorization, {
      observed: before.evidence.observed,
      from: 'the earlier read',
    }),
  );
  if (
    after.evidence.head !== before.evidence.live.head ||
    after.evidence.main !== before.evidence.live.main
  )
    throw new Error('The PR or main moved during the private incident check');
  requireUnexpired(authorization, after.at);
  process.stdout.write(
    `${describeAuthorization(authorization)}. Fix proof: ${proof}.\n\nRun the step command with this record to get the notice.\n\n${printRecord(record)}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'step') process.stdout.write(step(process.env));
    else await check();
  } catch (error) {
    process.stderr.write(
      (error instanceof Error && !('stderr' in error)
        ? error.message
        : 'Unable to read Git or GitHub evidence') + '\n',
    );
    process.exitCode = 1;
  }
}
