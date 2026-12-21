import {
  emergencyArtifact,
  emergencyFile,
  emergencyLifetime,
  emergencyPolicyFiles,
  emergencyTitle,
  emergencyWorkflow,
  parseAuthorization,
  utcInstant,
  type EmergencyAuthorization,
} from './emergency-review.ts';
import { githubJson, githubPages, readArtifact } from './review-artifacts.ts';
import { fullSha } from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import {
  incompleteRunFields,
  knownConclusion,
  newestRunSinceOpened,
  RefusedEvidence,
  UnavailableEvidence,
} from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const history = (repo: string) =>
  `repos/${repo}/actions/workflows/emergency-review.yml/runs?event=workflow_dispatch&per_page=100`;

export class NoEmergency extends Error {}

export type ListedException = { readonly id: number; readonly sequence: number };

export type EmergencyObservation = ListedException & { readonly run: unknown };

const listedAs = (exception: ListedException | undefined) =>
  exception === undefined
    ? 'no exception'
    : `exception run ${exception.id} (run number ${exception.sequence})`;

export type ExceptionChange<Listed extends ListedException> =
  | { readonly kind: 'unchanged'; readonly now: Listed }
  | { readonly kind: 'later'; readonly now: Listed }
  | { readonly kind: 'unconfirmed'; readonly fact: string };

export function compareExceptions<Listed extends ListedException>(
  read: ListedException | undefined,
  now: Listed | undefined,
): ExceptionChange<Listed> {
  if (read !== undefined && now !== undefined) {
    if (now.id === read.id && now.sequence === read.sequence) return { kind: 'unchanged', now };
    if (now.id !== read.id && now.sequence > read.sequence) return { kind: 'later', now };
  }
  return {
    kind: 'unconfirmed',
    fact: `it lists ${listedAs(now)} where it listed ${listedAs(read)}`,
  };
}

export function observeEmergency(
  repo: string,
  pullRequest: number,
  openedAt: string,
): EmergencyObservation {
  const newest = newestRunSinceOpened(
    githubPages(history(repo)),
    { name: 'Emergency exception history', title: emergencyTitle(pullRequest) },
    pullRequest,
    openedAt,
  );
  if (newest === undefined)
    throw new NoEmergency(`No emergency exception is recorded for PR ${pullRequest}`);
  return { run: newest.row, id: newest.id, sequence: newest.sequence };
}

const runFacts = {
  run_number: (run: unknown) => fieldOf(run, 'run_number'),
  run_attempt: (run: unknown) => fieldOf(run, 'run_attempt'),
  status: (run: unknown) => fieldOf(run, 'status'),
  conclusion: (run: unknown) => fieldOf(run, 'conclusion'),
  head_sha: (run: unknown) => fieldOf(run, 'head_sha'),
  head_branch: (run: unknown) => fieldOf(run, 'head_branch'),
  path: (run: unknown) => fieldOf(run, 'path'),
  event: (run: unknown) => fieldOf(run, 'event'),
  actor: (run: unknown) => fieldOf(fieldOf(run, 'actor'), 'login'),
  repository: (run: unknown) => fieldOf(fieldOf(run, 'repository'), 'full_name'),
  head_repository: (run: unknown) => fieldOf(fieldOf(run, 'head_repository'), 'full_name'),
  created_at: (run: unknown) => utcInstant(fieldOf(run, 'created_at')),
} as const;

export function differingRunFacts(read: unknown, now: unknown): readonly string[] {
  return Object.entries(runFacts)
    .filter(([, fact]) => !Object.is(fact(read), fact(now)))
    .map(([name]) => name);
}

export function gitSucceeds(cwd: string, ...args: string[]) {
  try {
    reviewGitText(cwd, ...args);
    return true;
  } catch {
    return false;
  }
}

export function fileBlob(cwd: string, commit: string, path: string) {
  try {
    return reviewGitText(cwd, 'rev-parse', '--verify', '--quiet', `${commit}:${path}`).trim();
  } catch {
    return undefined;
  }
}

function isMerged(cwd: string, head: string, policy: string) {
  return gitSucceeds(cwd, 'merge-base', '--is-ancestor', head, policy);
}

export function verifyEmergency(input: {
  readonly repo: string;
  readonly pullRequest: number;
  readonly policy: string;
  readonly cwd: string;
  readonly observed: EmergencyObservation;
}): EmergencyAuthorization {
  const { repo, pullRequest, policy, cwd, observed } = input;
  const { run } = observed;
  const incomplete = [
    ...incompleteRunFields(run),
    ...(typeof fieldOf(run, 'head_branch') === 'string' && fieldOf(run, 'head_branch') !== ''
      ? []
      : ['head_branch']),
    ...(Number.isFinite(utcInstant(fieldOf(run, 'created_at'))) ? [] : ['created_at']),
  ];
  if (incomplete.length)
    throw new UnavailableEvidence(`Emergency run metadata is incomplete: ${incomplete.join(', ')}`);
  const id = Number(fieldOf(run, 'id'));
  const actor = String(fieldOf(fieldOf(run, 'actor'), 'login'));
  const branch = fieldOf(run, 'head_branch');
  const commit = String(fieldOf(run, 'head_sha'));
  if (
    fieldOf(fieldOf(run, 'repository'), 'full_name') !== repo ||
    fieldOf(fieldOf(run, 'head_repository'), 'full_name') !== repo
  )
    throw new RefusedEvidence(`Emergency run ${String(id)} did not run in ${repo}`);
  if (fieldOf(run, 'path') !== emergencyWorkflow || fieldOf(run, 'event') !== 'workflow_dispatch')
    throw new RefusedEvidence(
      `Emergency run ${String(id)} is not a dispatch of the trusted workflow ${emergencyWorkflow}`,
    );
  if (branch !== 'main')
    throw new RefusedEvidence(
      `Emergency run ${String(id)} ran from ${String(branch)}, not refs/heads/main. Only a run on main can record an exception, even with an identical workflow`,
    );
  const conclusion = knownConclusion(run, 'Emergency exception history', id);
  if (fieldOf(run, 'status') !== 'completed')
    throw new UnavailableEvidence(
      `Emergency run ${String(id)} did not complete successfully: it has not finished`,
    );
  if (conclusion !== 'success')
    throw new RefusedEvidence(`Emergency run ${String(id)} did not complete successfully`);
  if (fieldOf(run, 'run_attempt') !== 1)
    throw new RefusedEvidence(
      `Emergency run ${String(id)} was rerun. A rerun cannot renew or extend an exception; record a new one`,
    );
  if (!gitSucceeds(cwd, 'cat-file', '-e', `${commit}^{commit}`) || !isMerged(cwd, commit, policy))
    throw new RefusedEvidence(
      `Unverifiable provenance: emergency run ${id} names commit ${String(commit)}, which is not in the protected history of ${policy}`,
    );
  const changed = emergencyPolicyFiles.filter((path) => {
    const recorded = fileBlob(cwd, commit, path);
    return recorded === undefined || recorded !== fileBlob(cwd, policy, path);
  });
  if (changed.length)
    throw new RefusedEvidence(
      `The recording workflow or policy code used by emergency run ${id} differs from the protected version at ${policy}: ${changed.join(', ')}. Record a new exception`,
    );
  const recorded: unknown = JSON.parse(
    readArtifact(repo, id, emergencyArtifact, emergencyFile).toString('utf8'),
  );
  let authorization: EmergencyAuthorization;
  try {
    authorization = parseAuthorization(recorded);
  } catch (error) {
    throw new UnavailableEvidence(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
  const created = utcInstant(fieldOf(run, 'created_at'));
  if (
    authorization.repository !== repo ||
    authorization.run !== id ||
    authorization.pullRequest !== pullRequest ||
    authorization.base !== commit ||
    authorization.githubActor !== actor ||
    utcInstant(authorization.issuedAt) !== created
  )
    throw new RefusedEvidence(
      `The authorization from emergency run ${id} does not match its GitHub run`,
    );
  return authorization;
}

declare const readAfterEvidence: unique symbol;

export type EvidenceTime = number & { readonly [readAfterEvidence]: true };

export function readEvidence<Evidence>(read: () => Evidence): {
  readonly evidence: Evidence;
  readonly at: EvidenceTime;
} {
  const evidence = read();
  return { evidence, at: Date.now() as EvidenceTime };
}

export class ExceptionExpired extends Error {}

export function requireUnexpired(authorization: EmergencyAuthorization, now: EvidenceTime) {
  const issued = utcInstant(authorization.issuedAt);
  if (!(issued <= now))
    throw new UnavailableEvidence(
      `The emergency exception from run ${authorization.run} was issued at ${authorization.issuedAt}, after this check read the clock at ${new Date(now).toISOString()}, so its time cannot be confirmed`,
    );
  if (!(now < issued + emergencyLifetime))
    throw new ExceptionExpired(
      `The emergency exception from run ${authorization.run} expired at ${authorization.expiresAt}, four hours after it was issued`,
    );
}

export type LiveComparison = {
  readonly head: string;
  readonly merged: boolean;
  readonly main: string;
  readonly openedAt: string | undefined;
};

export function readLiveComparison(repo: string, pullRequest: number): LiveComparison {
  const live = githubJson(`repos/${repo}/pulls/${pullRequest}`);
  const head = fieldOf(fieldOf(live, 'head'), 'sha');
  if (!fullSha(head)) throw new Error(`Could not read the head of PR ${pullRequest}`);
  const main = fieldOf(githubJson(`repos/${repo}/commits/main`), 'sha');
  if (!fullSha(main)) throw new Error('Could not read the tip of main');
  const opened = fieldOf(live, 'created_at');
  return {
    head,
    merged: fieldOf(live, 'merged') !== false,
    main,
    openedAt: typeof opened === 'string' ? opened : undefined,
  };
}

export function requireExactComparison(input: {
  readonly authorization: EmergencyAuthorization;
  readonly live: LiveComparison;
  readonly base: string;
  readonly queued: boolean;
  readonly cwd: string;
  readonly policy: string;
}) {
  const { authorization, live, base, queued, cwd, policy } = input;
  if (live.merged || isMerged(cwd, authorization.head, policy))
    throw new RefusedEvidence(
      `PR ${authorization.pullRequest} at ${authorization.head} is already merged. An emergency exception ends at merge and cannot be reused`,
    );
  if (authorization.head !== live.head)
    throw new RefusedEvidence(
      `The emergency exception covers head ${authorization.head}, but PR ${authorization.pullRequest} is at ${live.head}. A changed head ends the exception`,
    );
  if (authorization.base !== base)
    throw new RefusedEvidence(
      `The emergency exception covers base ${authorization.base}, but the ${queued ? 'merge group' : 'main'} base is ${base}. A changed base ends the exception`,
    );
}
