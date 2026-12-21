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
import { githubJson, readArtifact } from './review-artifacts.ts';
import { fullSha } from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import {
  incompleteRunFields,
  RefusedEvidence,
  UnavailableEvidence,
  UnconfirmedHistory,
} from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const history = (repo: string) =>
  `repos/${repo}/actions/workflows/emergency-review.yml/runs?event=workflow_dispatch&per_page=100`;

export class NoEmergency extends Error {}

export function newestEmergencyRun(repo: string, pullRequest: number): unknown {
  const runs = fieldOf(githubJson(history(repo)), 'workflow_runs');
  if (!Array.isArray(runs))
    throw new UnconfirmedHistory('Could not read emergency exception history');
  const matching: unknown[] = runs.filter(
    (run: unknown) => fieldOf(run, 'display_title') === emergencyTitle(pullRequest),
  );
  const numbers = matching.map((run) => fieldOf(run, 'run_number'));
  if (
    !numbers.every(
      (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
    ) ||
    new Set(numbers).size !== numbers.length
  )
    throw new UnconfirmedHistory('Ambiguous emergency exception history');
  const [run] = matching.toSorted(
    (a, b) => Number(fieldOf(b, 'run_number')) - Number(fieldOf(a, 'run_number')),
  );
  if (!run) throw new NoEmergency(`No emergency exception is recorded for PR ${pullRequest}`);
  return run;
}

export type EmergencyObservation = {
  readonly run: unknown;
  readonly id: number;
  readonly sequence: number;
};

export function observeEmergency(repo: string, pullRequest: number): EmergencyObservation {
  const run = newestEmergencyRun(repo, pullRequest);
  const id = fieldOf(run, 'id');
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
    throw new UnconfirmedHistory('Emergency exception history lists a run without a valid id');
  return { run, id, sequence: Number(fieldOf(run, 'run_number')) };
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
  readonly observed?: EmergencyObservation;
}): EmergencyAuthorization {
  const { repo, pullRequest, policy, cwd, observed } = input;
  const run = observed ? observed.run : newestEmergencyRun(repo, pullRequest);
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
  if (fieldOf(run, 'status') !== 'completed')
    throw new UnavailableEvidence(
      `Emergency run ${String(id)} did not complete successfully: it has not finished`,
    );
  if (fieldOf(run, 'conclusion') !== 'success')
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
  if (!(issued <= now && now < issued + emergencyLifetime))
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
