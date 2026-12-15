import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { describeAuthorization } from './emergency-review.ts';
import {
  fileBlob,
  newestEmergencyRun,
  NoEmergency,
  readLiveComparison,
  requireExactComparison,
  readEvidence,
  requireUnexpired,
  verifyEmergency,
  type EvidenceTime,
  type LiveComparison,
} from './emergency-evidence.ts';
import type { EmergencyAuthorization } from './emergency-review.ts';
import { admit, ghReader, readQueueFacts } from './queue-admission.ts';
import { githubJson } from './review-artifacts.ts';
import { checkPlans } from './review-coverage-plans.ts';
import { fullSha, type ReviewDecision } from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import { currentRecord, hasRecord, loadRecord } from './review-record.ts';
import { checkCandidate, queueCandidate, type Candidate } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const planJob = 'Plan change verification and review';
const policyWorkflow = '.github/workflows/review-policy.yml';
const policyCallers = [policyWorkflow, '.github/workflows/merge-queue.yml'];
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
  readonly cwd: string;
  readonly repo: string;
  readonly policy: string;
  readonly pullRequest: number;
  readonly head: string;
  readonly base: string;
  readonly candidate: Candidate | undefined;
  readonly openedAt: string;
};

export type JudgedState = {
  readonly head: string;
  readonly merged: boolean;
  readonly main: string | undefined;
  readonly record: number | undefined;
  readonly recordNumber?: number | undefined;
  readonly emergency: number | undefined;
};

export function requireDefinition(input: {
  readonly cwd: string;
  readonly repo: string;
  readonly policy: string;
  readonly workflowRef: string;
  readonly workflowSha: string;
}) {
  const { cwd, repo, policy, workflowRef, workflowSha } = input;
  const prefix = repo + '/';
  const at = workflowRef.lastIndexOf('@');
  const path =
    workflowRef.startsWith(prefix) && at > prefix.length
      ? workflowRef.slice(prefix.length, at)
      : undefined;
  if (path === undefined || !policyCallers.includes(path))
    throw new Error(
      `The review policy ran from ${workflowRef}, not from the review policy or queue workflow of ${repo}`,
    );
  const running = fullSha(workflowSha) ? fileBlob(cwd, workflowSha, policyWorkflow) : undefined;
  const expected = fileBlob(cwd, policy, policyWorkflow);
  if (running === undefined || expected === undefined || running !== expected)
    throw new Error(
      `The workflow definition at ${workflowSha} differs from the protected review policy workflow at ${policy}. A proposed definition cannot judge its own change`,
    );
  return `Workflow ${path} at ${workflowSha} defines the judge as at ${policy}, and the judge scripts come from ${policy}`;
}

export function confirmJudged(
  judged: JudgedState,
  current: JudgedState,
  authorization: EmergencyAuthorization | undefined,
  now: EvidenceTime,
) {
  if (current.merged)
    throw new Error('The PR merged during the review policy checks. Its coverage cannot be judged');
  if (current.head !== judged.head)
    throw new Error(
      `The PR moved from ${judged.head} to ${current.head} during the review policy checks`,
    );
  if (judged.main !== undefined && current.main !== judged.main)
    throw new Error('Main moved during review policy checks');
  if (
    current.record !== judged.record ||
    (judged.record !== undefined && current.recordNumber !== judged.recordNumber)
  ) {
    const recordedLater =
      current.record !== undefined &&
      (judged.record === undefined ||
        (current.recordNumber !== undefined &&
          judged.recordNumber !== undefined &&
          current.recordNumber > judged.recordNumber));
    if (!recordedLater)
      throw new Error(
        `Review history could not be confirmed again during the review policy checks: it no longer lists decision run ${String(judged.record)} as it was judged, and nothing recorded after it replaced it`,
      );
    throw new Error(
      'Review decision changed during comparison. A new decision, including a hold, needs a new judgment',
    );
  }
  if (authorization === undefined) return;
  if (current.emergency !== authorization.run)
    throw new Error('Emergency exception changed during comparison');
  requireUnexpired(authorization, now);
}

function latestRecordSeen(repo: string, pullRequest: number, openedAt: string) {
  if (!hasRecord(repo, pullRequest, openedAt))
    return { record: undefined, recordNumber: undefined };
  const { id, sequence } = currentRecord(repo, pullRequest, openedAt);
  return { record: id, recordNumber: sequence };
}

function latestEmergencyId(repo: string, pullRequest: number) {
  try {
    return Number(fieldOf(newestEmergencyRun(repo, pullRequest), 'id'));
  } catch (error) {
    if (error instanceof NoEmergency) return undefined;
    throw error;
  }
}

function reviewed(context: Context) {
  const { repo, pullRequest, head, base, candidate, openedAt } = context;
  if (!hasRecord(repo, pullRequest, openedAt))
    return {
      kind: 'missing',
      recordId: undefined,
      recordNumber: undefined,
      reason: `No review decision is recorded for PR ${pullRequest}`,
    } as const;
  const record = loadRecord(repo, pullRequest, openedAt);
  const { decision, recordId } = record;
  const recordNumber = record.record.sequence;
  if (decision.verdict === 'hold')
    throw new Error(
      `Review of PR ${pullRequest} is on hold. A hold stays in force until a new decision replaces it, and an emergency exception does not lift it`,
    );
  if (decision.verdict === 'emergency')
    return {
      kind: 'missing',
      recordId,
      recordNumber,
      reason: `The latest review decision for PR ${pullRequest} is an emergency simulation, which never authorizes a merge`,
    } as const;
  if (decision.head !== head)
    return {
      kind: 'missing',
      recordId,
      recordNumber,
      reason: `The latest review decision for PR ${pullRequest} covers head ${decision.head}, but the PR is at ${head}`,
    } as const;
  if (!candidate && decision.base !== base)
    return {
      kind: 'missing',
      recordId,
      recordNumber,
      reason: `The latest review decision for PR ${pullRequest} covers base ${decision.base}, but main is at ${base}`,
    } as const;
  return { kind: 'reviewed', recordId, recordNumber, record } as const;
}

type Evaluation = {
  readonly recordId: number | undefined;
  readonly recordNumber: number | undefined;
  readonly decision: ReviewDecision;
  readonly actor: string;
  readonly coverage: string;
  readonly authorization: EmergencyAuthorization | undefined;
};

function evaluate(context: Context, live: LiveComparison): Evaluation {
  const { cwd, repo, policy, pullRequest, base, candidate } = context;
  const review = reviewed(context);
  if (review.kind === 'reviewed') {
    const { decision, actor } = review.record;
    return {
      recordId: review.recordId,
      recordNumber: review.recordNumber,
      decision,
      actor,
      coverage:
        decision.verdict === 'both-ready'
          ? 'Both reviewers reported ready'
          : 'Primary review reported ready',
      authorization: undefined,
    };
  }
  let authorization: EmergencyAuthorization;
  try {
    authorization = verifyEmergency({ repo, pullRequest, policy, cwd });
    requireExactComparison({ authorization, live, base, queued: !!candidate, cwd, policy });
  } catch (error) {
    throw new Error(
      `${review.reason}. ${error instanceof NoEmergency ? 'No emergency exception applies either' : reason(error)}`,
      { cause: error },
    );
  }
  return {
    recordId: review.recordId,
    recordNumber: review.recordNumber,
    decision: {
      pullRequest,
      base: authorization.base,
      head: authorization.head,
      prRun: authorization.prRun,
      round: 0,
      verdict: 'emergency',
    },
    actor: authorization.githubActor,
    coverage: describeAuthorization(authorization),
    authorization,
  };
}

async function judge(): Promise<string> {
  const event = required('GITHUB_EVENT_NAME');
  const repo = required('GITHUB_REPOSITORY');
  const policy = required('REVIEW_POLICY_SHA');
  if (!fullSha(policy)) throw new Error('The protected policy must be a full commit SHA');
  const cwd = process.cwd();
  const origins = requireDefinition({
    cwd,
    repo,
    policy,
    workflowRef: required('GITHUB_WORKFLOW_REF'),
    workflowSha: required('GITHUB_WORKFLOW_SHA'),
  });
  if (event === 'pull_request') {
    if (required('GITHUB_BASE_REF') !== 'main')
      throw new Error('The review policy judges only pull requests into main');
    return `Protected review policy ${policy} loaded from main, outside this change. Review coverage is judged at queue admission and on every merge candidate, including manual queue entries. ${origins}.`;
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
  const live: LiveComparison = readLiveComparison(repo, pullRequest);
  const { head, openedAt } = live;
  if (openedAt === undefined || !Number.isFinite(Date.parse(openedAt)))
    throw new Error(`Could not read when PR ${pullRequest} opened`);
  if (!candidate && head !== required('REVIEW_HEAD'))
    throw new Error(
      `PR ${pullRequest} is at ${head}, not the requested head ${required('REVIEW_HEAD')}`,
    );
  const base = candidate?.base ?? required('GITHUB_SHA');
  if (candidate) {
    const tree = reviewGitText(cwd, 'merge-tree', '--write-tree', candidate.base, head).trim();
    checkCandidate(githubJson(`repos/${repo}/commits/${candidate.head}`), candidate, tree);
  }
  const context = { cwd, repo, policy, pullRequest, head, base, candidate, openedAt };
  const first = readEvidence(() => evaluate(context, live));
  const judged = first.evidence;
  const { decision, actor, coverage, authorization } = judged;
  if (authorization) requireUnexpired(authorization, first.at);
  const { count, needsFixProof } = checkPlans(repo, decision, candidate);
  if (decision.verdict === 'primary-ready' && count === 2)
    throw new Error('The second reviewer is still required');
  const request = { pullRequest, head, actor };
  const result = admit(request, await readQueueFacts(ghReader(), repo, request));
  if (result.kind !== 'admitted')
    throw new Error('PR admission requirements are not met: ' + result.reasons.join('; '));
  const last = readEvidence(() => {
    const now = readLiveComparison(repo, pullRequest);
    const current: JudgedState = {
      head: now.head,
      merged: now.merged,
      main: now.main,
      ...latestRecordSeen(repo, pullRequest, openedAt),
      emergency: authorization ? latestEmergencyId(repo, pullRequest) : undefined,
    };
    try {
      return { current, again: evaluate(context, now) };
    } catch (error) {
      return { current, failure: error };
    }
  });
  confirmJudged(
    {
      head,
      merged: live.merged,
      main: candidate ? undefined : base,
      record: judged.recordId,
      recordNumber: judged.recordNumber,
      emergency: authorization?.run,
    },
    last.evidence.current,
    authorization,
    last.at,
  );
  if ('failure' in last.evidence) throw last.evidence.failure;
  if (!isDeepStrictEqual(last.evidence.again, judged))
    throw new Error(
      'Review evidence changed during comparison. The evidence read again at the end is not the evidence that was judged',
    );
  const queue = candidate ? `, queue ${candidate.base}..${candidate.head}` : '';
  const proof = needsFixProof
    ? '\n\nPR fix proof is checked privately before queueing and cannot be supplied or waived here.'
    : '';
  return `${coverage}. PR ${pullRequest}, current ${base}..${head}${queue}, required reviewers ${count}, policy ${policy}. ${origins}.${proof}`;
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
