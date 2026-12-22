import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { fileBlob, readLiveComparison, type LiveComparison } from './emergency-evidence.ts';
import { githubJson } from './review-artifacts.ts';
import { fullSha } from './review-decision.ts';
import { reason, reviewGitText } from './review-git.ts';
import { judgeCoverage } from './review-judgment.ts';
import { checkCandidate, queueCandidate } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

const planJob = 'Plan change verification and review';
export const planStep = 'Save the plan';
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
      const steps = fieldOf(plan, 'steps');
      const saved: unknown = Array.isArray(steps)
        ? steps.find((step: unknown) => fieldOf(step, 'name') === planStep)
        : undefined;
      if (fieldOf(saved, 'conclusion') === 'success') return queueCandidate(ref, base, head, id);
      if (fieldOf(plan, 'status') === 'completed')
        throw new Error(`Merge group CI run ${id} did not plan the candidate successfully`);
    }
    if (attempt >= planWait.attempts)
      throw new Error(
        `Merge group CI has not planned candidate ${head}; the candidate stays unconfirmed`,
      );
    await sleep(planWait.interval);
  }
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
  const context = { cwd, repo, policy, pullRequest, head, base, candidate };
  const { evaluation, count, needsFixProof } = await judgeCoverage(context, live, openedAt);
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
