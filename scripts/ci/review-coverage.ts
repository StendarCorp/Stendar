import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareReviewPlans } from './compare-review-plans.ts';
import { admit, ghReader, readQueueFacts } from './queue-admission.ts';
import { githubJson, readArtifact } from './review-artifacts.ts';
import {
  assessDecision,
  simulateEmergency,
  parseDecision,
  type ReviewDecision,
} from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import { fieldOf } from './unknown-fields.ts';
import {
  checkCandidate,
  latestRecord,
  queueCandidate,
  requireRun,
  type Candidate,
} from './review-run.ts';

function currentRecord(repo: string, pullRequest: number) {
  const path =
    'repos/' +
    repo +
    '/actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100';
  return latestRecord(githubJson(path), repo, pullRequest);
}

function loadRecord(repo: string, pullRequest: number) {
  const record = currentRecord(repo, pullRequest);
  const raw = readArtifact(repo, record.id, 'review-decision', 'review-decision.json');
  const decision = parseDecision(JSON.parse(raw.toString('utf8')));
  if (decision.base !== record.base || decision.pullRequest !== pullRequest)
    throw new Error('Decision does not match the recording workflow');
  return { decision, actor: record.actor, recordId: record.id };
}

function planArtifact(repo: string, id: number) {
  return readArtifact(repo, id, 'stendar-review-plan', 'stendar-review-plan.json');
}

function checkPlans(repo: string, decision: ReviewDecision, candidate?: Candidate) {
  const { prRun, head, base } = decision;
  const run = githubJson(`repos/${repo}/actions/runs/${prRun}`);
  if (
    requireRun(run, repo, 'pull_request', 'ci.yml').id !== prRun ||
    fieldOf(run, 'head_sha') !== head
  )
    throw new Error('The CI run does not cover the reviewed head');
  const jobs = githubJson(`repos/${repo}/actions/runs/${prRun}/jobs?per_page=100`);
  const entries = fieldOf(jobs, 'jobs');
  if (
    !Array.isArray(entries) ||
    !entries.some(
      (job: unknown) =>
        fieldOf(job, 'name') === 'Plan change verification and review' &&
        fieldOf(job, 'conclusion') === 'success',
    )
  )
    throw new Error('Missing successful PR planning job');
  const plan = planArtifact(repo, prRun);
  const count = fieldOf(JSON.parse(plan.toString('utf8')), 'reviewerCount');
  if (count !== 1 && count !== 2) throw new Error('Unknown reviewer count');
  const directory = mkdtempSync(join(tmpdir(), 'coverage-'));
  try {
    const prPath = join(directory, 'pr.json');
    writeFileSync(prPath, plan);
    const args = [candidate ? 'queue' : 'pr', process.cwd(), base, head, prPath, prPath];
    if (candidate) {
      const queuePath = join(directory, 'queue.json');
      writeFileSync(queuePath, planArtifact(repo, candidate.run));
      args.push(candidate.head, queuePath, '--queue-base', candidate.base);
    }
    compareReviewPlans(args);
    return count;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

function dispatch() {
  return {
    actor: required('GITHUB_ACTOR'),
    recordId: undefined,
    decision: parseDecision({
      pullRequest: Number(required('REVIEW_PR')),
      base: required('REVIEW_BASE'),
      head: required('REVIEW_HEAD'),
      prRun: Number(required('REVIEW_PR_RUN')),
      round: Number(required('REVIEW_ROUND')),
      verdict: required('REVIEW_VERDICT'),
    }),
  };
}

async function observe() {
  const phase = required('REVIEW_PHASE');
  const repo = required('GITHUB_REPOSITORY');
  if (required('GITHUB_RUN_ATTEMPT') !== '1')
    throw new Error('A rerun cannot supply review evidence');
  const candidate =
    phase === 'candidate'
      ? queueCandidate(
          required('GROUP_REF'),
          required('GROUP_BASE'),
          required('GROUP_HEAD'),
          Number(required('GITHUB_RUN_ID')),
        )
      : undefined;
  const pullRequest = candidate?.pullRequest ?? Number(required('REVIEW_PR'));
  const { decision, actor, recordId } =
    phase === 'record' ? dispatch() : loadRecord(repo, pullRequest);
  const { base, head, verdict } = decision;
  if (candidate) {
    if (
      candidate.head !== required('GITHUB_SHA') ||
      required('GITHUB_EVENT_NAME') !== 'merge_group'
    )
      throw new Error('Unexpected merge group');
    const tree = reviewGitText(
      process.cwd(),
      'merge-tree',
      '--write-tree',
      candidate.base,
      head,
    ).trim();
    checkCandidate(githubJson(`repos/${repo}/commits/${candidate.head}`), candidate, tree);
  } else if (
    (phase !== 'record' && phase !== 'admission') ||
    required('GITHUB_REF') !== 'refs/heads/main' ||
    required('GITHUB_SHA') !== base ||
    required('REVIEW_HEAD') !== head
  )
    throw new Error('The decision must match the requested PR head and protected main');
  if (verdict === 'emergency' && candidate && candidate.base !== base)
    throw new Error('Emergency approval cannot carry to a different base');
  const count = checkPlans(repo, decision, candidate);
  const request = { pullRequest, head, actor };
  const result = admit(request, await readQueueFacts(ghReader(), repo, request));
  if (result.kind !== 'admitted') throw new Error('PR admission requirements are not met');
  if (recordId !== undefined && currentRecord(repo, pullRequest).id !== recordId)
    throw new Error('Review decision changed during comparison');
  if (fieldOf(githubJson(`repos/${repo}/commits/main`), 'sha') !== (candidate?.base ?? base))
    throw new Error('Main moved during review coverage checks');
  const message =
    phase === 'record' && verdict === 'hold'
      ? 'Hold recorded'
      : phase === 'record' && verdict === 'emergency'
        ? simulateEmergency(decision, process.env.REVIEW_EXCEPTION, Date.now())
        : assessDecision(decision, count, process.env.REVIEW_EXCEPTION, Date.now());
  if (phase === 'record')
    writeFileSync(join(required('RUNNER_TEMP'), 'review-decision.json'), JSON.stringify(decision));
  return `${message}. PR ${pullRequest}, reviewed ${base}..${head}, round ${decision.round}, required reviewers ${count}.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = required('GITHUB_STEP_SUMMARY');
  try {
    appendFileSync(summary, 'Observation only. ' + (await observe()) + '\n');
  } catch (error) {
    appendFileSync(summary, 'Observation only. Review coverage could not be confirmed.\n');
    if (!(error instanceof Error && 'stderr' in error)) throw error;
    process.stderr.write('Unable to read Git or GitHub evidence.\n');
    process.exitCode = 1;
  }
}
