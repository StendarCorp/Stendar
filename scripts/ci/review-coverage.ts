import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPlans } from './review-coverage-plans.ts';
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
      verdict: required('REVIEW_VERDICT'),
    }),
  };
}

type Comparison = { base: string; head: string };

type HandoffFacts = {
  repository?: string;
  pullRequest?: number;
  expected?: Comparison;
  decision?: ReviewDecision;
  decisionRun?: number | undefined;
};

async function observe(facts: HandoffFacts) {
  const phase = required('REVIEW_PHASE');
  const repo = required('GITHUB_REPOSITORY');
  facts.repository = repo;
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
  facts.pullRequest = pullRequest;
  if (phase === 'handoff')
    facts.expected = { base: required('GITHUB_SHA'), head: required('REVIEW_HEAD') };
  const { decision, actor, recordId } =
    phase === 'record' ? dispatch() : loadRecord(repo, pullRequest);
  facts.decision = decision;
  facts.decisionRun = recordId;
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
    (phase !== 'record' && phase !== 'admission' && phase !== 'handoff') ||
    required('GITHUB_REF') !== 'refs/heads/main'
  )
    throw new Error('The decision must match the requested PR head and protected main');
  else if (required('GITHUB_SHA') !== base || required('REVIEW_HEAD') !== head)
    throw new Error(
      phase === 'record'
        ? 'The decision must match the requested PR head and protected main'
        : `The latest review decision for PR ${pullRequest} covers ${base}..${head}, not the expected ${required('GITHUB_SHA')}..${required('REVIEW_HEAD')}, so it is stale`,
    );
  if (verdict === 'emergency' && candidate && candidate.base !== base)
    throw new Error('Emergency approval cannot carry to a different base');
  const { count, reviewed, needsFixProof } = checkPlans(repo, decision, candidate);
  const request = { pullRequest, head, actor };
  const result = admit(request, await readQueueFacts(ghReader(), repo, request));
  if (result.kind !== 'admitted')
    throw new Error('PR admission requirements are not met: ' + result.reasons.join('; '));
  if (recordId !== undefined && currentRecord(repo, pullRequest).id !== recordId)
    throw new Error('Review decision changed during comparison');
  if (phase === 'admission' || phase === 'handoff') {
    const now = fieldOf(fieldOf(githubJson(`repos/${repo}/pulls/${pullRequest}`), 'head'), 'sha');
    if (now !== head)
      throw new Error(`PR ${pullRequest} moved from ${head} to ${String(now)} during the check`);
  }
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
  return `${message}. PR ${pullRequest}, ${comparison}${queue}, round ${decision.round}${decision.goAhead ? ` (${decision.goAhead})` : ''}, required reviewers ${count}.${proof}`;
}

function handoffReport(facts: HandoffFacts, outcome: string, ready: boolean) {
  const { repository, pullRequest, expected, decision, decisionRun } = facts;
  const pair = (value: Comparison | undefined) =>
    value ? `${value.base}..${value.head}` : 'unknown';
  const runs = decision
    ? `, decision run ${decisionRun ?? 'unknown'}, PR CI run ${decision.prRun}` +
      (decision.reviewedRun === undefined ? '' : `, reviewed CI run ${decision.reviewedRun}`) +
      `, round ${decision.round}`
    : '';
  const next = ready
    ? `hand off PR ${pullRequest} at ${expected?.head ?? 'its expected head'}, and whoever queues it runs this check again just before queueing`
    : `do not hand off or queue PR ${pullRequest ?? ''}. Resolve the reason, verify the review of the expected comparison, record its actual decision with Observe review coverage, then run this check again`;
  return `${ready ? 'Ready to hand off' : 'Not ready to hand off'}: ${outcome} Repository ${repository ?? 'unknown'}, PR ${pullRequest ?? 'unknown'}, expected ${pair(expected)}, recorded ${decision ? pair(decision) : 'none'}${runs}. Next step: ${next}.`;
}

const annotation = (level: 'notice' | 'error', title: string, text: string) =>
  `::${level} title=${title}::${text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}\n`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = required('GITHUB_STEP_SUMMARY');
  const handoff = process.env.REVIEW_PHASE === 'handoff';
  const facts: HandoffFacts = {};
  try {
    const result = await observe(facts);
    const line = handoff ? handoffReport(facts, result, true) : result;
    appendFileSync(summary, 'Observation only. ' + line + '\n');
    if (handoff) process.stdout.write(annotation('notice', 'Ready to hand off', line));
  } catch (error) {
    const evidence = error instanceof Error && 'stderr' in error;
    if (!handoff) {
      appendFileSync(summary, 'Observation only. Review coverage could not be confirmed.\n');
      if (!evidence) throw error;
    } else {
      if (!(error instanceof Error)) throw error;
      const line = handoffReport(
        facts,
        (evidence ? 'Unable to read Git or GitHub evidence' : error.message.replace(/\.$/, '')) +
          '.',
        false,
      );
      appendFileSync(
        summary,
        'Observation only. Review coverage could not be confirmed. ' + line + '\n',
      );
      process.stdout.write(annotation('error', 'Not ready to hand off', line));
    }
    if (evidence) process.stderr.write('Unable to read Git or GitHub evidence.\n');
    process.exitCode = 1;
  }
}
