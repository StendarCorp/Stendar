import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ExceptionExpired, readLiveComparison } from './emergency-evidence.ts';
import { checkPlans } from './review-coverage-plans.ts';
import { admit, ghReader, readQueueFacts, type Refusal } from './queue-admission.ts';
import { githubJson } from './review-artifacts.ts';
import {
  assessDecision,
  DecisionRefusal,
  describeRound,
  simulateEmergency,
  parseDecision,
  type ReviewDecision,
} from './review-decision.ts';
import { readEnforcement } from './review-enforcement.ts';
import { reviewGitText } from './review-git.ts';
import {
  coveredBy,
  judgeCoverage,
  JudgmentStop,
  notAdmitted,
  unavailable,
  type Judgment,
} from './review-judgment.ts';
import { checkRefresh } from './review-refresh.ts';
import { fieldOf } from './unknown-fields.ts';
import { currentRecord, loadRecord, observedRecord, readDecision } from './review-record.ts';
import {
  checkCandidate,
  compareRecords,
  NoReviewDecision,
  queueCandidate,
  UnconfirmedHistory,
  type ReviewRecord,
} from './review-run.ts';

type CoverageStopKind =
  | 'missing'
  | 'unconfirmed'
  | 'old-request'
  | 'stale'
  | 'mismatch'
  | 'changed';

type Stop =
  | { readonly kind: CoverageStopKind | DecisionRefusal['kind'] | 'expired' | 'other' }
  | { readonly kind: 'admission'; readonly reasons: readonly [Refusal, ...Refusal[]] };

class CoverageStop extends Error {
  readonly stop: Stop;
  constructor(stop: Stop | CoverageStopKind, message: string) {
    super(message);
    this.stop = typeof stop === 'string' ? { kind: stop } : stop;
  }
}

function judged<Result>(read: () => Result): Result {
  try {
    return read();
  } catch (error) {
    if (error instanceof JudgmentStop) throw new CoverageStop(error.kind, error.message);
    throw error;
  }
}

function simulationOnly(assess: () => string): never {
  try {
    assess();
  } catch (error) {
    if (error instanceof Error) throw new CoverageStop('stale', error.message);
    throw error;
  }
  throw new CoverageStop('stale', 'An emergency simulation never authorizes a merge');
}

const admissionStop = (reasons: readonly [Refusal, ...Refusal[]]) =>
  new CoverageStop({ kind: 'admission', reasons }, notAdmitted(reasons));

type Comparison = { base: string; head: string };

type HandoffFacts = {
  repository?: string;
  pullRequest?: number;
  expected?: Comparison;
  current?: Comparison;
  decision?: ReviewDecision;
  decisionRun?: number;
  latestRun?: number;
  exception?: Comparison & { run: number };
};

const sha = /^[a-f0-9]{40}$/;

function liveRead(pullRequest: number, what: string, read: () => unknown) {
  let value: unknown;
  try {
    value = read();
  } catch {
    value = undefined;
  }
  if (
    typeof value !== 'string' ||
    !(what === 'opening time' ? Number.isFinite(Date.parse(value)) : sha.test(value))
  )
    throw new CoverageStop(
      'unconfirmed',
      `GitHub did not return the current ${what === 'opening time' ? `opening time of PR ${pullRequest}` : what}, so the comparison for PR ${pullRequest} cannot be confirmed`,
    );
  return value;
}

function readPull(repo: string, pullRequest: number) {
  try {
    return githubJson(`repos/${repo}/pulls/${pullRequest}`);
  } catch {
    return undefined;
  }
}

const openedAtOf = (pullRequest: number, pull: unknown) =>
  liveRead(pullRequest, 'opening time', () => fieldOf(pull, 'created_at'));

function comparisonOf(repo: string, pullRequest: number, pull: unknown): Comparison {
  const head = liveRead(pullRequest, `head of PR ${pullRequest}`, () =>
    fieldOf(fieldOf(pull, 'head'), 'sha'),
  );
  const base = liveRead(pullRequest, 'commit of main', () =>
    fieldOf(githubJson(`repos/${repo}/commits/main`), 'sha'),
  );
  return { base, head };
}

function confirmComparison(
  facts: HandoffFacts,
  pullRequest: number,
  expected: Comparison,
  observed: Partial<Comparison>,
  when: string,
) {
  const moved =
    observed.head !== undefined && observed.head !== expected.head
      ? `PR ${pullRequest} moved from ${expected.head} to ${observed.head}`
      : observed.base !== undefined && observed.base !== expected.base
        ? `Main moved from ${expected.base} to ${observed.base}`
        : undefined;
  if (!moved) return;
  if (observed.base !== undefined && observed.head !== undefined)
    facts.current = { base: observed.base, head: observed.head };
  throw new CoverageStop(
    'unconfirmed',
    `${moved} ${when}, so the comparison for PR ${pullRequest} cannot be confirmed`,
  );
}

const reason = (error: unknown) =>
  error instanceof Error && 'stderr' in error
    ? 'GitHub did not return it'
    : error instanceof Error
      ? error.message.replace(/\.$/, '')
      : 'it is unreadable';

const readerFacts: readonly (readonly [RegExp, string?])[] = [
  [/^Expected a successful first attempt of the selected GitHub workflow$/],
  [
    /^Review history could not be read back to when PR \d+ opened$/,
    'Review history could not be read back to when the PR opened',
  ],
  [/^No recent review decision from main for PR \d+\./, 'No recent review decision from main'],
  [/^The review-decision\.json file is not valid JSON$/],
  [/^Expected one review-decision artifact for run \d+$/],
  [/^Invalid or expired review-decision artifact for run \d+$/],
  [/^Digest mismatch for review-decision artifact \d+$/],
  [/^Expected only review-decision\.json in artifact \d+$/],
  [/^Invalid review decision$/],
  [/^Decision does not match the recording workflow$/],
];

const readerFact = (error: unknown) => {
  if (error instanceof Error && 'stderr' in error) return 'GitHub did not return it';
  if (error instanceof SyntaxError) return 'GitHub returned text that is not valid JSON';
  const message = error instanceof Error ? error.message : '';
  const known = readerFacts.find(([pattern]) => pattern.test(message));
  if (known) return known[1] ?? message;
  return error instanceof UnconfirmedHistory ? message : 'the review reader did not accept it';
};

function handoffRecord(facts: HandoffFacts, repo: string, pullRequest: number, openedAt: string) {
  let record: ReviewRecord;
  try {
    record = currentRecord(repo, pullRequest, openedAt);
  } catch (error) {
    if (error instanceof NoReviewDecision) throw new CoverageStop('missing', reason(error));
    throw new CoverageStop(
      'unconfirmed',
      `The review history for PR ${pullRequest} could not be read or confirmed (${readerFact(error)}), so it is unknown whether PR ${pullRequest} has a current decision`,
    );
  }
  facts.decisionRun = record.id;
  try {
    return readDecision(repo, pullRequest, record);
  } catch (error) {
    throw new CoverageStop(
      'unconfirmed',
      `The decision recorded by run ${record.id} for PR ${pullRequest} could not be read or verified (${readerFact(error)}), so it neither covers nor clears the PR`,
    );
  }
}

function confirmRecordUnchanged(repo: string, pullRequest: number, read: ReviewRecord) {
  const change = compareRecords(read, observedRecord(repo, pullRequest));
  if (change.kind === 'later') throw new Error('Review decision changed during comparison');
  if (change.kind === 'unconfirmed')
    throw new UnconfirmedHistory(
      `Review history could not be confirmed again during the check: ${change.fact}`,
    );
}

function confirmLatest(
  facts: HandoffFacts,
  repo: string,
  pullRequest: number,
  openedAt: string,
  read: ReviewRecord,
) {
  const unconfirmedAgain = (fact: string) =>
    new CoverageStop(
      'unconfirmed',
      `The review history could not be confirmed again during the check (${fact}), so decision run ${read.id} is no longer confirmed as the latest record`,
    );
  let latest: ReviewRecord | undefined;
  try {
    latest = observedRecord(repo, pullRequest, openedAt);
  } catch (error) {
    throw unconfirmedAgain(readerFact(error));
  }
  const change = compareRecords(read, latest);
  if (change.kind === 'unchanged') return;
  if (change.kind === 'unconfirmed') throw unconfirmedAgain(change.fact);
  facts.latestRun = change.now.id;
  throw new CoverageStop(
    'changed',
    `The review decision changed during the check: the latest decision for PR ${pullRequest} is now decision run ${change.now.id}, not decision run ${read.id} that was read`,
  );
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
    record: undefined,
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

function expectedRun(pullRequest: number, covering: number | undefined) {
  const expected = process.env.REVIEW_EXPECTED_DECISION;
  if (!expected) return;
  if (!/^[1-9]\d{0,15}$/.test(expected))
    throw new CoverageStop('unconfirmed', 'Expected a decision run ID');
  if (expected !== String(covering))
    throw new CoverageStop(
      'changed',
      `Expected decision run ${expected} for PR ${pullRequest}, but the latest decision is run ${covering}`,
    );
}

async function trustedHandoff(facts: HandoffFacts, repo: string, pullRequest: number) {
  const base = required('GITHUB_SHA');
  const head = required('REVIEW_HEAD');
  if (required('GITHUB_REF') !== 'refs/heads/main')
    throw new Error('The decision must match the requested PR head and protected main');
  facts.expected = { base, head };
  let live: ReturnType<typeof readLiveComparison>;
  try {
    live = readLiveComparison(repo, pullRequest);
  } catch (error) {
    throw new CoverageStop(
      'unconfirmed',
      `GitHub did not return the current comparison of PR ${pullRequest} (${reason(error)}), so it cannot be confirmed`,
    );
  }
  const openedAt = live.openedAt;
  if (openedAt === undefined || !Number.isFinite(Date.parse(openedAt)))
    throw new CoverageStop(
      'unconfirmed',
      `GitHub did not return the current opening time of PR ${pullRequest}, so the comparison for PR ${pullRequest} cannot be confirmed`,
    );
  confirmComparison(
    facts,
    pullRequest,
    facts.expected,
    { base: live.main, head: live.head },
    'when the check started',
  );
  const context = { cwd: process.cwd(), repo, policy: base, pullRequest, head, base };
  let judgment: Judgment;
  try {
    judgment = await judgeCoverage({ ...context, candidate: undefined }, live, openedAt);
  } catch (error) {
    if (error instanceof JudgmentStop) throw new CoverageStop(error.kind, error.message);
    throw error;
  }
  const { evaluation } = judgment;
  const { authorization, record } = evaluation;
  if (authorization)
    facts.exception = {
      run: authorization.run,
      base: authorization.base,
      head: authorization.head,
    };
  else {
    facts.decision = evaluation.decision;
    if (record) facts.decisionRun = record.id;
  }
  expectedRun(pullRequest, authorization?.run ?? record?.id);
  if (judgment.kind === 'blocked') throw admissionStop(judgment.reasons);
  const { count, needsFixProof } = judgment;
  const proof = needsFixProof ? '\n\nPR fix proof requires a separate private check.' : '';
  return `${evaluation.coverage}. PR ${pullRequest}, current ${base}..${head}, required reviewers ${count}, policy ${base}.${proof}`;
}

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
  const handoff = phase === 'handoff';
  if (handoff && readEnforcement(process.cwd()) === 'enforced')
    return trustedHandoff(facts, repo, pullRequest);
  if (handoff) facts.expected = { base: required('GITHUB_SHA'), head: required('REVIEW_HEAD') };
  const pull = handoff ? readPull(repo, pullRequest) : undefined;
  const openedAt = handoff ? openedAtOf(pullRequest, pull) : undefined;
  const { decision, actor, recordId, record } =
    phase === 'record'
      ? dispatch()
      : openedAt === undefined
        ? loadRecord(repo, pullRequest)
        : handoffRecord(facts, repo, pullRequest, openedAt);
  facts.decision = decision;
  if (recordId !== undefined) facts.decisionRun = recordId;
  if (handoff && decision.verdict === 'hold')
    throw new DecisionRefusal('hold', 'Review is on hold');
  if (handoff) expectedRun(pullRequest, recordId);
  const live = handoff ? comparisonOf(repo, pullRequest, pull) : undefined;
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
    (phase !== 'record' && phase !== 'admission' && !handoff) ||
    required('GITHUB_REF') !== 'refs/heads/main'
  )
    throw new Error('The decision must match the requested PR head and protected main');
  else if (required('GITHUB_SHA') !== base || required('REVIEW_HEAD') !== head)
    throw live
      ? handoffMismatch(pullRequest, decision, facts, live)
      : new Error('The decision must match the requested PR head and protected main');
  const expected: Comparison = { base, head };
  if (live) confirmComparison(facts, pullRequest, expected, live, 'when the check started');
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
  const { count, reviewed, needsFixProof } = handoff
    ? judged(() => coveredBy(() => checkPlans(repo, decision, candidate)))
    : checkPlans(repo, decision, candidate);
  const request = { pullRequest, head, actor };
  let queueFacts: Awaited<ReturnType<typeof readQueueFacts>>;
  try {
    queueFacts = await readQueueFacts(ghReader(), repo, request);
  } catch (error) {
    if (!live) throw error;
    throw new CoverageStop(
      'unconfirmed',
      `GitHub did not return queue admission facts for PR ${pullRequest} that could be read (${reason(error)}), so its admission cannot be confirmed`,
    );
  }
  if (live)
    confirmComparison(
      facts,
      pullRequest,
      expected,
      {
        head: liveRead(pullRequest, `head of PR ${pullRequest}`, () => queueFacts.pullRequest.head),
      },
      'during the check',
    );
  const result = admit(request, queueFacts);
  if (result.kind !== 'admitted' && !handoff) throw admissionStop(result.reasons);
  if (openedAt !== undefined) {
    if (record !== undefined) confirmLatest(facts, repo, pullRequest, openedAt, record);
    const now = comparisonOf(repo, pullRequest, readPull(repo, pullRequest));
    confirmComparison(facts, pullRequest, expected, now, 'during the check');
  } else {
    if (record !== undefined) confirmRecordUnchanged(repo, pullRequest, record);
    if (fieldOf(githubJson(`repos/${repo}/commits/main`), 'sha') !== (candidate?.base ?? base))
      throw new Error('Main moved during review coverage checks');
  }
  const assess = () => assessDecision(decision, count, process.env.REVIEW_EXCEPTION, Date.now());
  const message =
    phase === 'record' && verdict === 'hold'
      ? 'Hold recorded'
      : phase === 'record' && verdict === 'emergency'
        ? simulateEmergency(decision, process.env.REVIEW_EXCEPTION, Date.now())
        : handoff && verdict === 'emergency'
          ? simulationOnly(assess)
          : assess();
  if (result.kind !== 'admitted') throw admissionStop(result.reasons);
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

const pair = (value: Comparison | undefined) =>
  value ? `${value.base}..${value.head}` : 'unknown';

function handoffMismatch(
  pullRequest: number,
  decision: ReviewDecision,
  facts: HandoffFacts,
  current: Comparison,
) {
  facts.current = { base: current.base, head: current.head };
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

function nextStep(facts: HandoffFacts, stop: Stop) {
  const pr = `PR ${facts.pullRequest ?? 'unknown'}`;
  const current = facts.current ? pair(facts.current) : `the current comparison of ${pr}`;
  const id = facts.latestRun ?? facts.decisionRun;
  const run = id === undefined ? 'the decision run' : `decision run ${id}`;
  switch (stop.kind) {
    case 'changed':
      return `run this check again so it reads the latest decision. Do not record another decision meanwhile`;
    case 'old-request':
      return `run this check again with the current head ${facts.current?.head ?? 'of ' + pr}. Do not record a new decision for the old head`;
    case 'unconfirmed':
      return `do not hand off or queue ${pr} yet. This does not show that ${pr} has no decision. Run this check again, and if the evidence still cannot be confirmed, check ${run} and the review history by hand before recording anything`;
    case 'mismatch':
      return `do not hand off or queue ${pr}. Confirm its current comparison ${current} and run this check with that head. Record a fresh decision only after verifying the review of that comparison`;
    case 'admission':
      return stop.reasons.every(({ kind }) => kind === 'waiting')
        ? `wait for the required checks still running at ${facts.expected?.head ?? 'the expected head'} to finish, then run this check again for that head. Its review coverage was confirmed, so do not record a new decision or review ${pr} again for this`
        : `do not hand off or queue ${pr}. Resolve the admission reasons above, then run this check again. They do not show that ${pr} needs a new review decision`;
    case 'hold':
      return `do not hand off or queue ${pr}. Its latest review decision is a hold, which stays in force until the hold is resolved and a new decision replaces it. Resolve the hold, then run this check again`;
    case 'expired':
      return `do not hand off or queue ${pr}. The emergency exception that covered it expired, so it no longer has current authorized coverage. Verify the review of ${current} and record its actual decision with Observe review coverage, or record a new exception if one still qualifies, then run this check again`;
    case 'other':
      return `do not hand off or queue ${pr}. Resolve the reason above, then run this check again. It does not show that ${pr} needs a new review decision`;
    case 'missing':
    case 'stale':
    case 'second-review':
      return `do not hand off or queue ${pr}. Resolve the reason, verify the review of ${current}, record its actual decision with Observe review coverage, then run this check again`;
  }
}

function stopOf(error: Error, evidence: boolean): Stop {
  if (error instanceof CoverageStop) return error.stop;
  if (error instanceof DecisionRefusal) return { kind: error.kind };
  if (error instanceof ExceptionExpired) return { kind: 'expired' };
  return { kind: evidence || unavailable(error) ? 'unconfirmed' : 'other' };
}

function handoffReport(facts: HandoffFacts, outcome: string, stop?: Stop) {
  const { repository, pullRequest, expected, current, decision, decisionRun, latestRun } = facts;
  const { exception } = facts;
  const runs = exception
    ? `, exception run ${exception.run}`
    : decision
      ? `, decision run ${decisionRun ?? 'unknown'}, PR CI run ${decision.prRun}` +
        (decision.reviewedRun === undefined ? '' : `, reviewed CI run ${decision.reviewedRun}`) +
        `, round ${decision.round}` +
        (latestRun === undefined ? '' : `, latest decision run now ${latestRun}`)
      : '';
  const recorded = exception
    ? pair(exception)
    : decision
      ? pair(decision)
      : stop?.kind === 'missing'
        ? 'none'
        : decisionRun === undefined
          ? 'unknown'
          : `unverified in decision run ${decisionRun}`;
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
      const line = handoffReport(
        facts,
        (evidence ? 'Unable to read Git or GitHub evidence' : error.message.replace(/\.$/, '')) +
          '.',
        stopOf(error, evidence),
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
