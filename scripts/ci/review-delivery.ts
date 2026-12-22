import { isDeepStrictEqual } from 'node:util';

import { admit, ghReader, readQueueFacts } from './queue-admission.ts';
import { GitHubFailure, readArtifact } from './review-artifacts.ts';
import { fullSha, parseDecision, positiveId, type ReviewDecision } from './review-decision.ts';
import { awaitSuccessfulRun, dispatch, liveComparison, repository } from './review-dispatch.ts';
import { reviewGitText } from './review-git.ts';
import { currentRecord, readDecision } from './review-record.ts';
import { compareRecords } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

type Target = { pullRequest: number; head: string; base: string };
type Published = ReturnType<typeof readDecision>;
type Purpose = 'handoff' | 'prequeue';

const usage =
  'Usage: review-delivery.ts record <decision-json> | resume <pr> <head> <decision-run> [handoff-run] | queue <receipt-json> | check-only <receipt-json>';

function targetInputs({ pullRequest, head }: Target) {
  return { 'pull-request': String(pullRequest), head };
}

function recordInputs(decision: ReviewDecision) {
  const { base, prRun, round, verdict, reviewedRun, refreshOf, goAhead } = decision;
  return {
    ...targetInputs(decision),
    base,
    'pr-run': String(prRun),
    round: String(round),
    verdict,
    ...(reviewedRun === undefined ? {} : { 'reviewed-run': String(reviewedRun) }),
    ...(refreshOf === undefined ? {} : { 'refresh-of': refreshOf }),
    ...(goAhead === undefined ? {} : { 'go-ahead': goAhead }),
  };
}

function checkout() {
  const root = process.cwd();
  const base = reviewGitText(root, 'rev-parse', 'HEAD').trim();
  if (!fullSha(base) || reviewGitText(root, 'status', '--porcelain'))
    throw new Error('Run delivery from a clean checkout of current main');
  return base;
}

function published(target: Target, decisionRun: number) {
  const { pullRequest, base, head } = target;
  const { openedAt } = liveComparison(pullRequest, base, head);
  const record = currentRecord(repository, pullRequest, openedAt);
  if (record.id !== decisionRun || record.base !== base)
    throw new Error(
      `Expected decision ${decisionRun} at ${base}, found ${record.id} at ${record.base}`,
    );
  const result = readDecision(repository, pullRequest, record);
  if (result.decision.head !== head)
    throw new Error(`Decision ${decisionRun} covers another PR head`);
  return result;
}

function requireReady({ decision }: Published) {
  if (decision.verdict === 'hold' || decision.verdict === 'emergency')
    throw new Error('Only a ready decision can be handed off');
}

function confirmLatest({ decision, record }: Published) {
  const { pullRequest, base, head } = decision;
  const { openedAt } = liveComparison(pullRequest, base, head);
  const now = currentRecord(repository, pullRequest, openedAt);
  if (compareRecords(record, now).kind !== 'unchanged')
    throw new Error(`Decision ${record.id} is no longer confirmed as latest. Check run ${now.id}.`);
}

function receipt({ decision, recordId }: Published, handoffRun: number) {
  const { pullRequest, base, head, prRun } = decision;
  return { repository, pullRequest, base, head, prRun, decisionRun: recordId, handoffRun };
}

function verifyCheck({ decision, recordId }: Published, purpose: Purpose, id: number) {
  const { pullRequest, base, head } = decision;
  const title = `Review ${purpose} PR ${pullRequest} ${head} decision ${recordId}`;
  return awaitSuccessfulRun('review-handoff.yml', id, base, title);
}

async function check(result: Published, purpose: Purpose, earlier?: number) {
  const id = dispatch('review-handoff.yml', {
    ...targetInputs(result.decision),
    decision: String(result.recordId),
    purpose,
  });
  if (id === earlier || id === result.recordId)
    throw new Error('Expected a distinct handoff check run');
  await verifyCheck(result, purpose, id);
  return id;
}

async function prepare(result: Published, passed?: number) {
  requireReady(result);
  if (passed !== undefined) await verifyCheck(result, 'handoff', passed);
  const handoffRun = passed ?? (await check(result, 'handoff'));
  confirmLatest(result);
  return receipt(result, handoffRun);
}

async function record(decision: ReviewDecision) {
  const { pullRequest, base, head, prRun, verdict } = decision;
  if (checkout() !== base) throw new Error('Check out the reviewed main commit before recording');
  liveComparison(pullRequest, base, head);
  readArtifact(repository, prRun, 'stendar-review-plan', 'stendar-review-plan.json');
  const decisionRun = dispatch('review-coverage.yml', recordInputs(decision));
  await awaitSuccessfulRun(
    'review-coverage.yml',
    decisionRun,
    base,
    `Review coverage for PR ${pullRequest}`,
  );
  const result = published(decision, decisionRun);
  if (!isDeepStrictEqual(result.decision, decision))
    throw new Error(`Published decision ${decisionRun} differs from the submitted decision`);
  if (verdict === 'hold' || verdict === 'emergency') return { decisionRun, verdict };
  return prepare(result);
}

async function prequeue(operation: 'queue' | 'check-only', value: unknown) {
  const pullRequest = fieldOf(value, 'pullRequest');
  const head = fieldOf(value, 'head');
  const decisionRun = fieldOf(value, 'decisionRun');
  const handoffRun = fieldOf(value, 'handoffRun');
  if (
    !positiveId(pullRequest) ||
    !fullSha(head) ||
    !positiveId(decisionRun) ||
    !positiveId(handoffRun)
  )
    throw new Error('Expected a complete handoff receipt');
  const base = checkout();
  const result = published({ pullRequest, base, head }, decisionRun);
  requireReady(result);
  const first = receipt(result, handoffRun);
  if (!isDeepStrictEqual(first, value))
    throw new Error('Receipt does not match the published decision');
  await verifyCheck(result, 'handoff', handoffRun);
  const prequeueRun = await check(result, 'prequeue', handoffRun);
  await verifyCheck(result, 'handoff', handoffRun);
  const { actor } = liveComparison(pullRequest, base, head);
  const request = { pullRequest, head, actor };
  const admission = admit(request, await readQueueFacts(ghReader(), repository, request));
  if (admission.kind === 'refused') throw new Error(admission.reasons.join('\n'));
  confirmLatest(result);
  const checked = { ...first, prequeueRun };
  if (operation === 'check-only') return checked;
  const queueRun = dispatch('merge-queue.yml', targetInputs(result.decision));
  return { ...checked, queueRun };
}

function resume([number, head, ...runs]: string[]) {
  const [pullRequest, decisionRun, handoffRun] = [number, ...runs].map((text) =>
    text && /^[1-9]\d*$/.test(text) ? Number(text) : undefined,
  );
  if (
    !positiveId(pullRequest) ||
    !fullSha(head) ||
    !positiveId(decisionRun) ||
    runs.length > 2 ||
    (runs.length === 2 && !positiveId(handoffRun))
  )
    throw new Error(usage);
  return prepare(published({ pullRequest, base: checkout(), head }, decisionRun), handoffRun);
}

async function main([operation, ...args]: string[]) {
  if (!process.env.GH_TOKEN) throw new Error('Set GH_TOKEN for the authorized delivery account');
  if (operation === 'resume') return resume(args);
  const [input, ...extra] = args;
  if (input && !extra.length) {
    if (operation === 'record') return record(parseDecision(JSON.parse(input)));
    if (operation === 'queue' || operation === 'check-only')
      return prequeue(operation, JSON.parse(input));
  }
  throw new Error(usage);
}

try {
  process.stdout.write(JSON.stringify(await main(process.argv.slice(2))) + '\n');
} catch (error) {
  const message =
    error instanceof SyntaxError
      ? 'Invalid JSON'
      : error instanceof GitHubFailure
        ? `${error.message}. Reconcile any run linked above before retrying.`
        : error instanceof Error && !('stderr' in error)
          ? error.message
          : 'Could not verify delivery. Reconcile any dispatch before retrying.';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
}
