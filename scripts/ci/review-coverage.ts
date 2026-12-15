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
import {
  checkCandidate,
  CoverageStop,
  historyPageSize,
  latestRecord,
  queueCandidate,
  type CoverageStopKind,
} from './review-run.ts';

const history = (repo: string) =>
  'repos/' +
  repo +
  `/actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=${historyPageSize}`;

function readHistory(repo: string, pullRequest: number) {
  let runs: unknown;
  try {
    runs = githubJson(history(repo));
  } catch {
    throw new CoverageStop(
      'unreadable',
      `GitHub did not return the review history, so it is unknown whether PR ${pullRequest} has a decision`,
    );
  }
  return latestRecord(runs, repo, pullRequest);
}

function recheckRecord(
  repo: string,
  pullRequest: number,
  record: { id: number; sequence: number },
) {
  const recordId = record.id;
  const regressed = new CoverageStop(
    'unreadable',
    `The review history changed during the check without a newer run, and decision run ${recordId} is no longer the latest record for PR ${pullRequest}, so its decision cannot be confirmed`,
  );
  let latest: ReturnType<typeof latestRecord>;
  try {
    latest = readHistory(repo, pullRequest);
  } catch (error) {
    if (error instanceof CoverageStop && error.kind === 'missing')
      throw new CoverageStop(
        'unreadable',
        `The review history no longer lists decision run ${recordId} for PR ${pullRequest}, so its decision cannot be confirmed`,
      );
    if (
      error instanceof CoverageStop &&
      error.run !== undefined &&
      (error.sequence === undefined || error.sequence <= record.sequence)
    )
      throw regressed;
    throw error;
  }
  if (latest.id === recordId && latest.sequence === record.sequence) return;
  if (latest.sequence <= record.sequence) throw regressed;
  if (latest.id !== recordId)
    throw new CoverageStop(
      'changed',
      `The review decision changed during the check: decision run ${latest.id} for PR ${pullRequest} was recorded after decision run ${recordId} was read`,
      latest.id,
    );
}

function liveSha(pullRequest: number, what: string, read: () => unknown) {
  let value: unknown;
  try {
    value = read();
  } catch {
    value = undefined;
  }
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value))
    throw new CoverageStop(
      'unreadable',
      `GitHub did not return the current ${what}, so the comparison for PR ${pullRequest} cannot be confirmed`,
    );
  return value;
}

const mainNow = (repo: string, pullRequest: number) =>
  liveSha(pullRequest, 'commit of main', () =>
    fieldOf(githubJson(`repos/${repo}/commits/main`), 'sha'),
  );

const headNow = (repo: string, pullRequest: number) =>
  liveSha(pullRequest, `head of PR ${pullRequest}`, () =>
    fieldOf(fieldOf(githubJson(`repos/${repo}/pulls/${pullRequest}`), 'head'), 'sha'),
  );

const fromGitHub = (error: unknown) => error instanceof Error && 'stderr' in error;

function loadRecord(repo: string, pullRequest: number, selected?: (run: number) => void) {
  const record = readHistory(repo, pullRequest);
  selected?.(record.id);
  let decision: ReviewDecision;
  try {
    const raw = readArtifact(repo, record.id, 'review-decision', 'review-decision.json');
    decision = parseDecision(JSON.parse(raw.toString('utf8')));
  } catch (error) {
    const detail = fromGitHub(error)
      ? 'GitHub did not return it'
      : error instanceof Error
        ? error.message.replace(/\.$/, '')
        : 'it is unreadable';
    throw new CoverageStop(
      'unreadable',
      `The decision recorded by run ${record.id} for PR ${pullRequest} could not be read or verified (${detail}), so it neither covers nor clears the PR`,
      record.id,
    );
  }
  if (decision.base !== record.base || decision.pullRequest !== pullRequest)
    throw new CoverageStop(
      'unreadable',
      `The decision recorded by run ${record.id} for PR ${pullRequest} does not match the run that recorded it, so it neither covers nor clears the PR`,
      record.id,
    );
  return { decision, actor: record.actor, recordId: record.id, recordSequence: record.sequence };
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
    recordSequence: undefined,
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
  current?: Comparison;
  decision?: ReviewDecision;
  decisionRun?: number | undefined;
  blockingRun?: number | undefined;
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
  const { decision, actor, recordId, recordSequence } =
    phase === 'record'
      ? dispatch()
      : loadRecord(repo, pullRequest, (run) => {
          facts.decisionRun = run;
        });
  facts.decision = decision;
  facts.decisionRun = recordId;
  const { base, head, verdict } = decision;
  if (candidate) {
    if (
      candidate.head !== required('GITHUB_SHA') ||
      required('GITHUB_EVENT_NAME') !== 'merge_group'
    )
      throw new Error('Unexpected merge group');
    const queued = headNow(repo, pullRequest);
    if (queued !== head)
      throw new Error(
        `The latest review decision for PR ${pullRequest} covers head ${head}, but the queued PR is at ${queued}. Record a fresh decision for the queued head.`,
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
    throw phase === 'record'
      ? new Error('The decision must match the requested PR head and protected main')
      : phase === 'handoff'
        ? handoffMismatch(repo, pullRequest, decision, facts)
        : new Error(
            `The latest review decision for PR ${pullRequest} covers ${base}..${head}, not the expected ${required('GITHUB_SHA')}..${required('REVIEW_HEAD')}, so it is stale`,
          );
  if (verdict === 'emergency' && candidate && candidate.base !== base)
    throw new Error('Emergency approval cannot carry to a different base');
  const { count, reviewed, needsFixProof } = checkPlans(repo, decision, candidate);
  if (phase === 'admission' || phase === 'handoff') {
    headNow(repo, pullRequest);
    mainNow(repo, pullRequest);
  }
  const request = { pullRequest, head, actor };
  let queueFacts: Awaited<ReturnType<typeof readQueueFacts>>;
  try {
    queueFacts = await readQueueFacts(ghReader(), repo, request);
  } catch (error) {
    throw new CoverageStop(
      'unreadable',
      `GitHub did not return queue admission facts for PR ${pullRequest} that could be read (${error instanceof Error ? error.message.replace(/\.$/, '') : 'unknown error'}), so its admission cannot be confirmed`,
    );
  }
  if (phase === 'admission' || phase === 'handoff') {
    const listed = liveSha(
      pullRequest,
      `head of PR ${pullRequest}`,
      () => queueFacts.pullRequest.head,
    );
    if (listed !== head)
      throw new Error(`PR ${pullRequest} moved from ${head} to ${listed} during the check`);
  }
  const result = admit(request, queueFacts);
  if (result.kind !== 'admitted')
    throw new Error('PR admission requirements are not met: ' + result.reasons.join('; '));
  if (recordId !== undefined && recordSequence !== undefined)
    recheckRecord(repo, pullRequest, { id: recordId, sequence: recordSequence });
  if (phase === 'admission' || phase === 'handoff') {
    const now = headNow(repo, pullRequest);
    if (now !== head)
      throw new Error(`PR ${pullRequest} moved from ${head} to ${now} during the check`);
  }
  if (mainNow(repo, pullRequest) !== (candidate?.base ?? base))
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

const pair = (value: Comparison | undefined) =>
  value ? `${value.base}..${value.head}` : 'unknown';

function handoffMismatch(
  repo: string,
  pullRequest: number,
  decision: ReviewDecision,
  facts: HandoffFacts,
) {
  const current = { base: mainNow(repo, pullRequest), head: headNow(repo, pullRequest) };
  facts.current = current;
  const same = (a: Comparison | undefined, b: Comparison) =>
    a?.base === b.base && a.head === b.head;
  if (same(decision, current))
    return new CoverageStop(
      'old-request',
      `The check asked about ${pair(facts.expected)}, but PR ${pullRequest} is now at ${pair(current)}, which the latest decision covers, so the request is out of date`,
    );
  if (same(facts.expected, current))
    return new CoverageStop(
      'stale',
      `The latest review decision for PR ${pullRequest} covers ${pair(decision)}, not the current ${pair(current)}, so the decision is stale`,
    );
  return new CoverageStop(
    'mismatch',
    `The latest review decision for PR ${pullRequest} covers ${pair(decision)}, the check asked about ${pair(facts.expected)}, and PR ${pullRequest} is now at ${pair(current)}, so neither the request nor the decision matches the current comparison`,
  );
}

function nextStep(facts: HandoffFacts, stop: CoverageStopKind | 'other') {
  const pr = `PR ${facts.pullRequest ?? 'unknown'}`;
  const current = facts.current ? pair(facts.current) : `the current comparison of ${pr}`;
  const id = facts.blockingRun ?? facts.decisionRun;
  const run = id === undefined ? 'the decision run' : `decision run ${id}`;
  switch (stop) {
    case 'changed':
      return `run this check again so it reads ${run}. Do not record another decision meanwhile`;
    case 'old-request':
      return `run this check again with the current head ${facts.current?.head ?? 'of ' + pr}. Do not record a new decision for the old head`;
    case 'pending':
      return `wait for ${run} to finish, then run this check again. Do not record another decision meanwhile`;
    case 'unreadable':
      return `do not hand off or queue ${pr} yet. This does not show that ${pr} has no decision. Run this check again, and if the evidence still cannot be read, check ${run} and the review history by hand before recording anything`;
    case 'mismatch':
      return `do not hand off or queue ${pr}. Confirm its current comparison ${current} and run this check with that head. Record a fresh decision only after verifying the review of that comparison`;
    case 'missing':
    case 'failed':
    case 'stale':
    case 'other':
      return `do not hand off or queue ${pr}. Resolve the reason, verify the review of ${current}, record its actual decision with Observe review coverage, then run this check again`;
  }
}

function handoffReport(facts: HandoffFacts, outcome: string, stop?: CoverageStopKind | 'other') {
  const { repository, pullRequest, expected, current, decision, decisionRun, blockingRun } = facts;
  const state =
    stop === 'pending'
      ? 'pending'
      : stop === 'failed'
        ? 'failed'
        : stop === 'changed'
          ? 'recorded'
          : 'unverified';
  const runs = decision
    ? `, decision run ${decisionRun ?? 'unknown'}, PR CI run ${decision.prRun}` +
      (decision.reviewedRun === undefined ? '' : `, reviewed CI run ${decision.reviewedRun}`) +
      `, round ${decision.round}` +
      (blockingRun === undefined ? '' : `, newer decision run ${blockingRun} ${state}`)
    : '';
  const recorded = decision
    ? pair(decision)
    : decisionRun !== undefined
      ? `${state} in decision run ${decisionRun}`
      : stop === 'missing'
        ? 'none'
        : 'unknown';
  const now = current && !(current.base === expected?.base && current.head === expected.head);
  const next =
    stop === undefined
      ? `hand off PR ${pullRequest} at ${expected?.head ?? 'its expected head'}, and whoever queues it runs this check again just before queueing`
      : nextStep(facts, stop);
  return `${stop === undefined ? 'Ready to hand off' : 'Not ready to hand off'}: ${outcome} Repository ${repository ?? 'unknown'}, PR ${pullRequest ?? 'unknown'}, expected ${pair(expected)}${now ? `, current ${pair(current)}` : ''}, recorded ${recorded}${runs}. Next step: ${next}.`;
}

const annotation = (level: 'notice' | 'error', title: string, text: string) =>
  `::${level} title=${title}::${text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}\n`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = required('GITHUB_STEP_SUMMARY');
  const handoff = process.env.REVIEW_PHASE === 'handoff';
  const facts: HandoffFacts = {};
  try {
    const result = await observe(facts);
    const line = handoff ? handoffReport(facts, result) : result;
    appendFileSync(summary, 'Observation only. ' + line + '\n');
    if (handoff) process.stdout.write(annotation('notice', 'Ready to hand off', line));
  } catch (error) {
    const evidence = error instanceof Error && 'stderr' in error;
    if (!handoff) {
      appendFileSync(summary, 'Observation only. Review coverage could not be confirmed.\n');
      if (!evidence) throw error;
    } else {
      if (!(error instanceof Error)) throw error;
      if (error instanceof CoverageStop && error.run !== undefined) {
        if (!facts.decision) facts.decisionRun ??= error.run;
        else if (error.run !== facts.decisionRun) facts.blockingRun = error.run;
      }
      const line = handoffReport(
        facts,
        (evidence ? 'Unable to read Git or GitHub evidence' : error.message.replace(/\.$/, '')) +
          '.',
        error instanceof CoverageStop ? error.kind : evidence ? 'unreadable' : 'other',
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
