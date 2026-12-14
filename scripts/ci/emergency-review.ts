import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { githubJson } from './review-artifacts.ts';
import { fullSha } from './review-decision.ts';
import { requireRun } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export const emergencyWorkflow = '.github/workflows/emergency-review.yml';
export const emergencyArtifact = 'emergency-review-authorization';
export const emergencyFile = 'emergency-review-authorization.json';
export const emergencyLifetime = 4 * 60 * 60 * 1000;
export const emergencyTitle = (pullRequest: number) => 'Emergency review for PR ' + pullRequest;

export const emergencyPolicyFiles = [
  emergencyWorkflow,
  'scripts/ci/emergency-review.ts',
  'scripts/ci/review-artifacts.ts',
  'scripts/ci/review-decision.ts',
  'scripts/ci/review-run.ts',
  'scripts/ci/unknown-fields.ts',
] as const;

export const declaredActors = ['maintainer', 'implementer', 'reviewer', 'team-lead'] as const;
export const emergencyReasons = ['main-ci-blocked', 'security', 'financial-harm'] as const;

export type DeclaredActor = (typeof declaredActors)[number];
export type EmergencyReason = (typeof emergencyReasons)[number];

export type EmergencyAuthorization = {
  readonly version: 1;
  readonly repository: string;
  readonly workflow: typeof emergencyWorkflow;
  readonly ref: 'refs/heads/main';
  readonly run: number;
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
  readonly prRun: number;
  readonly declaredActor: DeclaredActor;
  readonly githubActor: string;
  readonly reason: EmergencyReason;
  readonly reviewOutage: boolean;
  readonly incidentRecordedFirst: true;
  readonly issuedAt: string;
  readonly expiresAt: string;
};

const fields = [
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
];

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const isDeclaredActor = (value: unknown): value is DeclaredActor =>
  declaredActors.some((actor) => actor === value);

export const isEmergencyReason = (value: unknown): value is EmergencyReason =>
  emergencyReasons.some((reason) => reason === value);

export function utcInstant(value: unknown): number {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  )
    return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19)
    ? time
    : NaN;
}

export function requireEligibility(declaredActor: unknown, reason: unknown, outage: unknown) {
  if (!isDeclaredActor(declaredActor))
    throw new Error(
      `The declared actor must be one of ${declaredActors.join(', ')}, not ${JSON.stringify(declaredActor)}`,
    );
  if (!isEmergencyReason(reason))
    throw new Error(
      `An emergency exception needs failing main CI that blocks every PR, an urgent security issue or active financial harm. ${JSON.stringify(reason)} does not qualify, and a review outage qualifies only alongside one of them`,
    );
  if (typeof outage !== 'boolean') throw new Error('The review outage flag must be true or false');
  return { declaredActor, reason, reviewOutage: outage };
}

export function parseAuthorization(value: unknown): EmergencyAuthorization {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(value, field))
  )
    throw new Error('Invalid emergency authorization');
  const repository = fieldOf(value, 'repository');
  const run = fieldOf(value, 'run');
  const pullRequest = fieldOf(value, 'pullRequest');
  const base = fieldOf(value, 'base');
  const head = fieldOf(value, 'head');
  const prRun = fieldOf(value, 'prRun');
  const githubActor = fieldOf(value, 'githubActor');
  const issuedAt = fieldOf(value, 'issuedAt');
  const expiresAt = fieldOf(value, 'expiresAt');
  if (
    fieldOf(value, 'version') !== 1 ||
    typeof repository !== 'string' ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
    fieldOf(value, 'workflow') !== emergencyWorkflow ||
    fieldOf(value, 'ref') !== 'refs/heads/main' ||
    !positiveId(run) ||
    !positiveId(pullRequest) ||
    !fullSha(base) ||
    !fullSha(head) ||
    !positiveId(prRun) ||
    typeof githubActor !== 'string' ||
    !githubActor ||
    typeof issuedAt !== 'string' ||
    typeof expiresAt !== 'string' ||
    !(utcInstant(expiresAt) - utcInstant(issuedAt) === emergencyLifetime)
  )
    throw new Error('Invalid emergency authorization');
  if (fieldOf(value, 'incidentRecordedFirst') !== true)
    throw new Error('Open the private incident ticket before recording an emergency exception');
  const { declaredActor, reason, reviewOutage } = requireEligibility(
    fieldOf(value, 'declaredActor'),
    fieldOf(value, 'reason'),
    fieldOf(value, 'reviewOutage'),
  );
  return {
    version: 1,
    repository,
    workflow: emergencyWorkflow,
    ref: 'refs/heads/main',
    run,
    pullRequest,
    base,
    head,
    prRun,
    declaredActor,
    githubActor,
    reason,
    reviewOutage,
    incidentRecordedFirst: true,
    issuedAt,
    expiresAt,
  };
}

export function describeAuthorization(authorization: EmergencyAuthorization) {
  const outage = authorization.reviewOutage ? ' with a review outage' : '';
  return `Emergency exception for PR ${authorization.pullRequest}, ${authorization.base}..${authorization.head}, declared by the ${authorization.declaredActor} through ${authorization.githubActor} for ${authorization.reason}${outage}, recorded by run ${authorization.run} at ${authorization.issuedAt}, expires ${authorization.expiresAt}. Once a maintainer activates the judge, it defers only independent pre-merge review, and a retrospective review is due within 24 hours of merge. Until then ordinary review stays mandatory`;
}

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

function record(): EmergencyAuthorization {
  const repository = required('GITHUB_REPOSITORY');
  const runId = Number(required('GITHUB_RUN_ID'));
  if (required('GITHUB_REF') !== 'refs/heads/main' || required('GITHUB_RUN_ATTEMPT') !== '1')
    throw new Error('Record an emergency exception from the first attempt of a run on main');
  if (required('EMERGENCY_INCIDENT_RECORDED') !== 'true')
    throw new Error('Open the private incident ticket before recording an emergency exception');
  const outage = required('EMERGENCY_REVIEW_OUTAGE');
  const eligibility = requireEligibility(
    required('EMERGENCY_DECLARED_ACTOR'),
    required('EMERGENCY_REASON'),
    outage === 'true' ? true : outage === 'false' ? false : outage,
  );
  const pullRequest = Number(required('EMERGENCY_PR'));
  const prRun = Number(required('EMERGENCY_PR_RUN'));
  const base = required('EMERGENCY_BASE');
  const head = required('EMERGENCY_HEAD');
  if (!positiveId(pullRequest) || !positiveId(prRun) || !fullSha(base) || !fullSha(head))
    throw new Error('Give the PR number, full base and head SHAs and the PR CI run ID');
  const self = githubJson(`repos/${repository}/actions/runs/${runId}`);
  const issued = utcInstant(fieldOf(self, 'created_at'));
  if (
    fieldOf(self, 'id') !== runId ||
    fieldOf(self, 'path') !== emergencyWorkflow ||
    fieldOf(self, 'run_attempt') !== 1 ||
    fieldOf(self, 'head_sha') !== required('GITHUB_SHA') ||
    !Number.isFinite(issued)
  )
    throw new Error('This run does not match the recording workflow on main');
  if (base !== required('GITHUB_SHA'))
    throw new Error(
      `The base must be the main commit this run started from, ${required('GITHUB_SHA')}`,
    );
  if (fieldOf(githubJson(`repos/${repository}/commits/main`), 'sha') !== base)
    throw new Error('Main moved; record the exception against the current main commit');
  const pull = githubJson(`repos/${repository}/pulls/${pullRequest}`);
  if (
    fieldOf(pull, 'state') !== 'open' ||
    fieldOf(pull, 'merged') !== false ||
    fieldOf(fieldOf(pull, 'base'), 'ref') !== 'main' ||
    fieldOf(fieldOf(fieldOf(pull, 'head'), 'repo'), 'full_name') !== repository
  )
    throw new Error(`PR ${pullRequest} must be an open PR into main from this repository`);
  const live = fieldOf(fieldOf(pull, 'head'), 'sha');
  if (live !== head) throw new Error(`PR ${pullRequest} is at ${String(live)}, not ${head}`);
  const ci = githubJson(`repos/${repository}/actions/runs/${prRun}`);
  requireRun(ci, repository, 'pull_request', 'ci.yml');
  if (fieldOf(ci, 'head_sha') !== head) throw new Error('The PR CI run does not cover the PR head');
  return {
    version: 1,
    repository,
    workflow: emergencyWorkflow,
    ref: 'refs/heads/main',
    run: runId,
    pullRequest,
    base,
    head,
    prRun,
    ...eligibility,
    githubActor: required('GITHUB_ACTOR'),
    incidentRecordedFirst: true,
    issuedAt: new Date(issued).toISOString(),
    expiresAt: new Date(issued + emergencyLifetime).toISOString(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = required('GITHUB_STEP_SUMMARY');
  try {
    const authorization = parseAuthorization(record());
    writeFileSync(join(required('RUNNER_TEMP'), emergencyFile), JSON.stringify(authorization));
    appendFileSync(summary, describeAuthorization(authorization) + '.\n');
  } catch (error) {
    appendFileSync(summary, 'No emergency exception was recorded.\n');
    if (!(error instanceof Error && 'stderr' in error)) throw error;
    process.stderr.write('Unable to read GitHub evidence.\n');
    process.exitCode = 1;
  }
}
