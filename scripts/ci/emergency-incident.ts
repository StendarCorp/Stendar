import { pathToFileURL } from 'node:url';
import { verifyEmergency } from './emergency-evidence.ts';
import {
  describeAuthorization,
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
}

export type Retrospective = {
  readonly link: IncidentLink;
  readonly mergedAt?: string;
  readonly followUp?: string;
  readonly reviewedAt?: string;
  readonly escalatedAt?: string;
};

const retrospectiveWindow = 24 * 60 * 60 * 1000;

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

function requireEmergencyFixProof(
  obligation:
    | {
        readonly cwd: string;
        readonly base: string;
        readonly head: string;
        readonly mergeBase: string;
      }
    | undefined,
  proof: string | undefined,
) {
  if (!obligation) return 'not-required';
  if (!proof)
    throw new Error(
      'This PR owes fix proof. An emergency defers only independent review, so provide the current PR fix proof in STENDAR_REVIEW_FIX_PROOF',
    );
  return requireReviewFixProof(
    {
      cwd: obligation.cwd,
      base: obligation.base,
      head: obligation.head,
      comparison: `${obligation.mergeBase}..${obligation.head}`,
    },
    proof,
  );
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

export function notifyOwner(
  link: IncidentLink,
  destination: ChatDestination,
  ports: IncidentPorts,
) {
  if (!sameDestination(destination))
    throw new Error(
      "Emergency notices go only to the team lead's direct Grok Bot chat with the maintainer, never Slack or any shared channel",
    );
  ports.send(ownerChat, ownerNotice(link));
}

export function advanceRetrospective(
  state: Retrospective,
  now: number,
  ports: IncidentPorts,
): Retrospective {
  if (state.mergedAt === undefined) return state;
  const merged = utcInstant(state.mergedAt);
  if (!Number.isFinite(merged)) throw new Error('Record when the PR merged as a UTC timestamp');
  const { incident, authorization } = state.link;
  const subject = `${authorization.repository} PR ${authorization.pullRequest}`;
  const followUp =
    state.followUp ??
    ports.openFollowUp({
      linkedTo: incident.ticket,
      private: true,
      title: `Retrospective review for ${subject}`,
      body: `Complete the normal independent review of ${authorization.base}..${authorization.head} within 24 hours of the merge at ${state.mergedAt}. Authorization run ${authorization.run} deferred it for ${authorization.reason}. Include any exemption rationale.`,
    });
  if (
    state.reviewedAt !== undefined ||
    state.escalatedAt !== undefined ||
    now < merged + retrospectiveWindow
  )
    return { ...state, followUp };
  ports.send(
    ownerChat,
    `Retrospective review overdue for ${subject}: due ${new Date(merged + retrospectiveWindow).toISOString()}, follow-up ${followUp}, incident ${incident.ticket}.`,
  );
  return { ...state, followUp, escalatedAt: new Date(now).toISOString() };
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
    const link = linkIncident(incident, authorization);
    const { fixProof } = checkPlans(incident.repository, {
      pullRequest: authorization.pullRequest,
      base: authorization.base,
      head: authorization.head,
      prRun: authorization.prRun,
      round: 0,
      verdict: 'emergency',
    });
    const proof = requireEmergencyFixProof(
      fixProof && { cwd, ...fixProof },
      process.env.STENDAR_REVIEW_FIX_PROOF,
    );
    process.stdout.write(
      `${describeAuthorization(authorization)}. Fix proof: ${proof}.\n\n${ownerNotice(link)}\n`,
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
