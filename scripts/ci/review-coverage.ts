import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPlans } from './review-coverage-plans.ts';
import { admit, ghReader, readQueueFacts } from './queue-admission.ts';
import { githubJson, readArtifact } from './review-artifacts.ts';
import {
  assessDecision,
  describeRound,
  simulateEmergency,
  parseDecision,
} from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import { checkRefresh } from './review-refresh.ts';
import { fieldOf } from './unknown-fields.ts';
import { checkCandidate, latestRecord, queueCandidate } from './review-run.ts';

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

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

function dispatch() {
  const reviewedRun = process.env.REVIEW_REVIEWED_RUN;
  if (reviewedRun && !/^[1-9]\d*$/.test(reviewedRun))
    throw new Error('Expected the original PR CI run ID');
  const goAhead = process.env.REVIEW_GO_AHEAD;
  const refreshOf = process.env.REVIEW_REFRESH_OF;
  return {
    actor: required('GITHUB_ACTOR'),
    recordId: undefined,
    decision: parseDecision({
      pullRequest: Number(required('REVIEW_PR')),
      base: required('REVIEW_BASE'),
      head: required('REVIEW_HEAD'),
      prRun: Number(required('REVIEW_PR_RUN')),
      ...(reviewedRun ? { reviewedRun: Number(reviewedRun) } : {}),
      round: Number(required('REVIEW_ROUND')),
      ...(goAhead ? { goAhead } : {}),
      ...(refreshOf ? { refreshOf } : {}),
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
    const queued = fieldOf(
      fieldOf(githubJson(`repos/${repo}/pulls/${pullRequest}`), 'head'),
      'sha',
    );
    if (queued !== head)
      throw new Error(
        `The latest review decision for PR ${pullRequest} covers head ${head}, but the queued PR is at ${String(queued)}. Record a fresh decision for the queued head.`,
      );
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
  if (phase === 'record' && decision.refreshOf)
    checkRefresh(
      process.cwd(),
      repo,
      decision,
      decision.refreshOf,
      Number(required('GITHUB_RUN_ID')),
    );
  const { count, reviewed, needsFixProof } = checkPlans(repo, decision, candidate);
  const request = { pullRequest, head, actor };
  const result = admit(request, await readQueueFacts(ghReader(), repo, request));
  if (result.kind !== 'admitted')
    throw new Error('PR admission requirements are not met: ' + result.reasons.join('; '));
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
  const comparison =
    verdict === 'hold' || verdict === 'emergency'
      ? `current ${base}..${head}`
      : `reviewed ${reviewed.base}..${reviewed.head}` +
        (reviewed.base === base && reviewed.head === head ? '' : `, current ${base}..${head}`);
  const queue = candidate ? `, queue ${candidate.base}..${candidate.head}` : '';
  const proof = needsFixProof ? '\n\nPR fix proof requires a separate private check.' : '';
  return `${message}. PR ${pullRequest}, ${comparison}${queue}, ${describeRound(decision)}, required reviewers ${count}.${proof}`;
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
