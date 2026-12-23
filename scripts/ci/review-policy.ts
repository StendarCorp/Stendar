import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { fileBlob, readLiveComparison, type LiveComparison } from './emergency-evidence.ts';
import { queueRun, waitFor } from './queue-runs.ts';
import { githubJson } from './review-artifacts.ts';
import { planSaved } from './review-coverage-plans.ts';
import { fullSha, positiveId } from './review-decision.ts';
import { reason, reviewGitText } from './review-git.ts';
import {
  judgeCoverage,
  notAdmitted,
  policyWorkflow,
  type QueuedCandidate,
} from './review-judgment.ts';
import { checkCandidate, queueCandidate } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const policyCallers = [policyWorkflow, '.github/workflows/merge-queue.yml'];
const minute = 60_000;
export const waitMinutes = { plan: 4, ahead: 10 };

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

function plannedRun(repo: string, head: string) {
  const path = `repos/${repo}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${head}&per_page=100`;
  const id = fieldOf(queueRun(githubJson(path), repo, 'ci.yml', head), 'id');
  return positiveId(id) && planSaved(repo, id) ? id : undefined;
}

async function plannedCandidate(repo: string): Promise<QueuedCandidate> {
  const started = Date.now();
  const [ref, base, head] = [required('GROUP_REF'), required('GROUP_BASE'), required('GROUP_HEAD')];
  const run = await waitFor(() => plannedRun(repo, head), {
    until: started + waitMinutes.plan * minute,
    missing: `Merge group CI has not saved a plan for candidate ${head}; the candidate stays unconfirmed`,
  });
  return { ...queueCandidate(ref, base, head, run), until: started + waitMinutes.ahead * minute };
}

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

type Judged = {
  readonly summary: string;
  readonly judgment:
    | { pullRequest: number; base: string; head: string; runAttempt: number }
    | undefined;
};

async function judge(): Promise<Judged> {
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
    return {
      summary: `Protected review policy ${policy} loaded from main, outside this change. Review coverage is judged at queue admission and on every merge candidate, including manual queue entries. ${origins}.`,
      judgment: undefined,
    };
  }
  if (event !== 'merge_group' && event !== 'workflow_dispatch')
    throw new Error(`The review policy does not judge ${event} events`);
  if (required('GITHUB_RUN_ATTEMPT') !== '1')
    throw new Error('A rerun cannot supply review evidence');
  const candidate = event === 'merge_group' ? await plannedCandidate(repo) : undefined;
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
  const context = { cwd, repo, policy, pullRequest, head, base, candidate };
  const judged = await judgeCoverage(context, live, openedAt);
  if (judged.kind === 'blocked') throw new Error(notAdmitted(judged.reasons));
  const { evaluation, count, needsFixProof } = judged;
  const queue = candidate ? `, queue ${candidate.base}..${candidate.head}` : '';
  const proof = needsFixProof
    ? '\n\nPR fix proof is checked privately before queueing and cannot be supplied or waived here.'
    : '';
  const summary = `${evaluation.coverage}. PR ${pullRequest}, current ${base}..${head}${queue}, required reviewers ${count}, policy ${policy}. ${origins}.${proof}`;
  const judgment = candidate
    ? undefined
    : { pullRequest, base, head, runAttempt: Number(required('GITHUB_RUN_ATTEMPT')) };
  return { summary, judgment };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = required('GITHUB_STEP_SUMMARY');
  try {
    const judged = await judge();
    appendFileSync(summary, judged.summary + '\n');
    if (judged.judgment)
      appendFileSync(required('GITHUB_OUTPUT'), `judgment=${JSON.stringify(judged.judgment)}\n`);
  } catch (error) {
    appendFileSync(summary, 'Review coverage is not confirmed: ' + reason(error) + '\n');
    process.stderr.write(reason(error) + '\n');
    process.exitCode = 1;
  }
}
