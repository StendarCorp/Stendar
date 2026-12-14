import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { describeAuthorization } from './emergency-review.ts';
import {
  isMerged,
  newestEmergencyRun,
  NoEmergency,
  verifyEmergency,
} from './emergency-evidence.ts';
import { admit, ghReader, readQueueFacts } from './queue-admission.ts';
import { githubJson } from './review-artifacts.ts';
import { checkPlans } from './review-coverage-plans.ts';
import { fullSha, type ReviewDecision } from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import { currentRecord, hasRecord, loadRecord } from './review-record.ts';
import { checkCandidate, queueCandidate, type Candidate } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const planJob = 'Plan change verification and review';
const planWait = { attempts: 45, interval: 10_000 };

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

async function queueRun(repo: string, ref: string, base: string, head: string) {
  const path = `repos/${repo}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${head}&per_page=100`;
  for (let attempt = 1; ; attempt += 1) {
    const runs = fieldOf(githubJson(path), 'workflow_runs');
    if (!Array.isArray(runs)) throw new Error('Could not read merge group CI runs');
    const matching: unknown[] = runs.filter(
      (run: unknown) =>
        fieldOf(run, 'head_sha') === head &&
        fieldOf(run, 'event') === 'merge_group' &&
        fieldOf(run, 'path') === '.github/workflows/ci.yml' &&
        fieldOf(fieldOf(run, 'repository'), 'full_name') === repo &&
        fieldOf(fieldOf(run, 'head_repository'), 'full_name') === repo,
    );
    if (matching.length > 1) throw new Error(`More than one CI run claims merge group ${head}`);
    const [run] = matching;
    const id = fieldOf(run, 'id');
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) {
      if (fieldOf(run, 'run_attempt') !== 1)
        throw new Error('A rerun of merge group CI cannot supply the candidate plan');
      const jobs = fieldOf(
        githubJson(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`),
        'jobs',
      );
      const plan: unknown = Array.isArray(jobs)
        ? jobs.find((job: unknown) => fieldOf(job, 'name') === planJob)
        : undefined;
      if (fieldOf(plan, 'status') === 'completed') {
        if (fieldOf(plan, 'conclusion') !== 'success')
          throw new Error(`Merge group CI run ${id} did not plan the candidate successfully`);
        return queueCandidate(ref, base, head, id);
      }
    }
    if (attempt >= planWait.attempts)
      throw new Error(
        `Merge group CI has not planned candidate ${head}; the candidate stays unconfirmed`,
      );
    await sleep(planWait.interval);
  }
}

function reason(error: unknown) {
  if (error instanceof Error && 'stderr' in error) return 'Unable to read Git or GitHub evidence';
  return error instanceof Error ? error.message : String(error);
}

type Context = {
  readonly repo: string;
  readonly policy: string;
  readonly pullRequest: number;
  readonly head: string;
  readonly base: string;
  readonly candidate: Candidate | undefined;
};

function reviewed(context: Context) {
  const { repo, pullRequest, head, base, candidate } = context;
  if (!hasRecord(repo, pullRequest))
    return {
      kind: 'missing',
      reason: `No review decision is recorded for PR ${pullRequest}`,
    } as const;
  const record = loadRecord(repo, pullRequest);
  const { decision } = record;
  if (decision.verdict === 'hold')
    throw new Error(
      `Review of PR ${pullRequest} is on hold. A hold stays in force until a new decision replaces it, and an emergency exception does not lift it`,
    );
  if (decision.verdict === 'emergency')
    return {
      kind: 'missing',
      reason: `The latest review decision for PR ${pullRequest} is an emergency simulation, which never authorizes a merge`,
    } as const;
  if (decision.head !== head)
    return {
      kind: 'missing',
      reason: `The latest review decision for PR ${pullRequest} covers head ${decision.head}, but the PR is at ${head}`,
    } as const;
  if (!candidate && decision.base !== base)
    return {
      kind: 'missing',
      reason: `The latest review decision for PR ${pullRequest} covers base ${decision.base}, but main is at ${base}`,
    } as const;
  return { kind: 'reviewed', record } as const;
}

function emergency(context: Context, live: unknown) {
  const { repo, pullRequest, head, base, candidate, policy } = context;
  const authorization = verifyEmergency({
    repo,
    pullRequest,
    policy,
    cwd: process.cwd(),
    now: Date.now(),
  });
  if (fieldOf(live, 'merged') !== false || isMerged(process.cwd(), authorization.head, policy))
    throw new Error(
      `PR ${pullRequest} at ${authorization.head} is already merged. An emergency exception ends at merge and cannot be reused`,
    );
  if (authorization.head !== head)
    throw new Error(
      `The emergency exception covers head ${authorization.head}, but PR ${pullRequest} is at ${head}. A changed head ends the exception`,
    );
  const comparedBase = candidate?.base ?? base;
  if (authorization.base !== comparedBase)
    throw new Error(
      `The emergency exception covers base ${authorization.base}, but the ${candidate ? 'merge group' : 'main'} base is ${comparedBase}. A changed base ends the exception`,
    );
  return authorization;
}

async function judge(): Promise<string> {
  const event = required('GITHUB_EVENT_NAME');
  const repo = required('GITHUB_REPOSITORY');
  const policy = required('REVIEW_POLICY_SHA');
  if (!fullSha(policy)) throw new Error('The protected policy must be a full commit SHA');
  if (event === 'pull_request') {
    if (required('GITHUB_BASE_REF') !== 'main')
      throw new Error('The review policy judges only pull requests into main');
    return `Protected review policy ${policy} loaded from main, outside this change. Review coverage is judged at queue admission and on every merge candidate, including manual queue entries`;
  }
  if (event !== 'merge_group' && event !== 'workflow_dispatch')
    throw new Error(`The review policy does not judge ${event} events`);
  if (required('GITHUB_RUN_ATTEMPT') !== '1')
    throw new Error('A rerun cannot supply review evidence');
  const candidate =
    event === 'merge_group'
      ? await queueRun(repo, required('GROUP_REF'), required('GROUP_BASE'), required('GROUP_HEAD'))
      : undefined;
  if (candidate && candidate.head !== required('GITHUB_SHA'))
    throw new Error('Unexpected merge group');
  if (
    !candidate &&
    (required('GITHUB_REF') !== 'refs/heads/main' || required('GITHUB_SHA') !== policy)
  )
    throw new Error('Queue admission is judged on main with the policy from that commit');
  const pullRequest = candidate?.pullRequest ?? Number(required('REVIEW_PR'));
  const live = githubJson(`repos/${repo}/pulls/${pullRequest}`);
  const head = fieldOf(fieldOf(live, 'head'), 'sha');
  if (!fullSha(head)) throw new Error(`Could not read the head of PR ${pullRequest}`);
  if (!candidate && head !== required('REVIEW_HEAD'))
    throw new Error(
      `PR ${pullRequest} is at ${head}, not the requested head ${required('REVIEW_HEAD')}`,
    );
  const base = candidate?.base ?? required('GITHUB_SHA');
  if (candidate) {
    const tree = reviewGitText(
      process.cwd(),
      'merge-tree',
      '--write-tree',
      candidate.base,
      head,
    ).trim();
    checkCandidate(githubJson(`repos/${repo}/commits/${candidate.head}`), candidate, tree);
  }
  const context = { repo, policy, pullRequest, head, base, candidate };
  const review = reviewed(context);
  let decision: ReviewDecision;
  let actor: string;
  let coverage: string;
  let emergencyRun: unknown;
  if (review.kind === 'reviewed') {
    ({ decision, actor } = review.record);
    coverage =
      decision.verdict === 'both-ready'
        ? 'Both reviewers reported ready'
        : 'Primary review reported ready';
  } else {
    let authorization;
    try {
      authorization = emergency(context, live);
    } catch (error) {
      throw new Error(
        `${review.reason}. ${error instanceof NoEmergency ? 'No emergency exception applies either' : reason(error)}`,
        { cause: error },
      );
    }
    emergencyRun = fieldOf(newestEmergencyRun(repo, pullRequest), 'id');
    actor = authorization.githubActor;
    decision = {
      pullRequest,
      base: authorization.base,
      head: authorization.head,
      prRun: authorization.prRun,
      round: 0,
      verdict: 'emergency',
    };
    coverage = describeAuthorization(authorization);
  }
  const { count, needsFixProof } = checkPlans(repo, decision, candidate);
  if (decision.verdict === 'primary-ready' && count === 2)
    throw new Error('The second reviewer is still required');
  const request = { pullRequest, head, actor };
  const result = admit(request, await readQueueFacts(ghReader(), repo, request));
  if (result.kind !== 'admitted')
    throw new Error('PR admission requirements are not met: ' + result.reasons.join('; '));
  if (review.kind === 'reviewed' && currentRecord(repo, pullRequest).id !== review.record.recordId)
    throw new Error('Review decision changed during comparison');
  if (
    emergencyRun !== undefined &&
    fieldOf(newestEmergencyRun(repo, pullRequest), 'id') !== emergencyRun
  )
    throw new Error('Emergency exception changed during comparison');
  if (!candidate && fieldOf(githubJson(`repos/${repo}/commits/main`), 'sha') !== base)
    throw new Error('Main moved during review policy checks');
  const queue = candidate ? `, queue ${candidate.base}..${candidate.head}` : '';
  const proof = needsFixProof
    ? '\n\nPR fix proof is checked privately before queueing and cannot be supplied or waived here.'
    : '';
  return `${coverage}. PR ${pullRequest}, current ${base}..${head}${queue}, required reviewers ${count}, policy ${policy}.${proof}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = required('GITHUB_STEP_SUMMARY');
  try {
    appendFileSync(summary, (await judge()) + '\n');
  } catch (error) {
    appendFileSync(summary, 'Review coverage is not confirmed: ' + reason(error) + '\n');
    process.stderr.write(reason(error) + '\n');
    process.exitCode = 1;
  }
}
