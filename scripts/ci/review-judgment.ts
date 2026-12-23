import { isDeepStrictEqual } from 'node:util';
import { describeAuthorization } from './emergency-review.ts';
import {
  compareExceptions,
  fileBlob,
  gitSucceeds,
  NoEmergency,
  observeEmergency,
  readLiveComparison,
  requireExactComparison,
  readEvidence,
  requireUnexpired,
  verifyEmergency,
  type EmergencyObservation,
  type EvidenceTime,
  type ListedException,
  type LiveComparison,
} from './emergency-evidence.ts';
import type { EmergencyAuthorization } from './emergency-review.ts';
import { passedAhead, waitFor, type PassedAhead } from './queue-runs.ts';
import { admit, ghReader, readQueueFacts, type Refusal } from './queue-admission.ts';
import { githubJson } from './review-artifacts.ts';
import { checkPlans } from './review-coverage-plans.ts';
import { DecisionRefusal, type ReviewDecision } from './review-decision.ts';
import { reason, reviewGitText } from './review-git.ts';
import { observedRecord, observeHistory, readDecision } from './review-record.ts';
import {
  compareRecords,
  knownConclusion,
  UnavailableEvidence,
  type Candidate,
  type ReviewRecord,
} from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export const policyWorkflow = '.github/workflows/review-policy.yml';

export type QueuedCandidate = Candidate & { readonly until: number };

export type Context = {
  readonly cwd: string;
  readonly repo: string;
  readonly policy: string;
  readonly pullRequest: number;
  readonly head: string;
  readonly base: string;
  readonly candidate: QueuedCandidate | undefined;
};

export class JudgmentStop extends Error {
  readonly kind: 'unconfirmed' | 'changed' | 'mismatch';
  constructor(kind: JudgmentStop['kind'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}

const unread = (error: unknown) => error instanceof Error && 'stderr' in error;

export const unavailable = (error: unknown) =>
  error instanceof UnavailableEvidence || error instanceof SyntaxError;

function classified<Evidence>(read: () => Evidence): Evidence {
  try {
    return read();
  } catch (error) {
    if (!unavailable(error) || !(error instanceof Error)) throw error;
    throw new JudgmentStop('unconfirmed', error.message, { cause: error });
  }
}

function confirmed<Evidence>(read: () => Evidence): Evidence {
  try {
    return read();
  } catch (error) {
    if (error instanceof JudgmentStop || unread(error) || !(error instanceof Error)) throw error;
    throw new JudgmentStop('unconfirmed', error.message, { cause: error });
  }
}

const again = 'could not be confirmed again during the review policy checks';

export type JudgedState = {
  readonly head: string;
  readonly merged: boolean;
  readonly main: string | undefined;
  readonly record: ReviewRecord | undefined;
  readonly emergency: ListedException | undefined;
};

export function confirmJudged(
  judged: JudgedState,
  current: JudgedState,
  authorization: EmergencyAuthorization | undefined,
  now: EvidenceTime,
) {
  if (current.merged)
    throw new Error('The PR merged during the review policy checks. Its coverage cannot be judged');
  if (current.head !== judged.head)
    throw new JudgmentStop(
      'mismatch',
      `The PR moved from ${judged.head} to ${current.head} during the review policy checks`,
    );
  if (judged.main !== undefined && current.main !== judged.main)
    throw new JudgmentStop('mismatch', 'Main moved during review policy checks');
  const change = compareRecords(judged.record, current.record);
  if (change.kind === 'unconfirmed')
    throw new JudgmentStop('unconfirmed', `Review history ${again}: ${change.fact}`);
  if (change.kind === 'later')
    throw new JudgmentStop(
      'changed',
      'Review decision changed during comparison. A new decision, including a hold, needs a new judgment',
    );
  if (authorization === undefined) return;
  const was = judged.emergency?.id === authorization.run ? judged.emergency : undefined;
  const exception = compareExceptions(was, current.emergency);
  if (exception.kind === 'later')
    throw new JudgmentStop('changed', 'Emergency exception changed during comparison');
  if (exception.kind === 'unconfirmed')
    throw new JudgmentStop(
      'unconfirmed',
      `Emergency exception history ${again}: ${exception.fact}`,
    );
  requireUnexpired(authorization, now);
}

function latestException(repo: string, pullRequest: number, openedAt: string) {
  try {
    return observeEmergency(repo, pullRequest, openedAt);
  } catch (error) {
    if (error instanceof NoEmergency) return undefined;
    throw error;
  }
}

type Subject = Pick<Context, 'repo' | 'pullRequest' | 'head' | 'base' | 'candidate'>;

function reviewed(subject: Subject, seen: ReviewRecord | undefined) {
  const { repo, pullRequest, head, base, candidate } = subject;
  if (seen === undefined)
    return {
      kind: 'missing',
      seen,
      reason: `No review decision is recorded for PR ${pullRequest}`,
    } as const;
  const record = confirmed(() => readDecision(repo, pullRequest, seen));
  const { decision } = record;
  if (decision.verdict === 'hold')
    throw new DecisionRefusal(
      'hold',
      `Review of PR ${pullRequest} is on hold. A hold stays in force until a new decision replaces it, and an emergency exception does not lift it`,
    );
  if (decision.verdict === 'emergency')
    return {
      kind: 'missing',
      seen,
      reason: `The latest review decision for PR ${pullRequest} is an emergency simulation, which never authorizes a merge`,
    } as const;
  if (decision.head !== head)
    return {
      kind: 'missing',
      seen,
      reason: `The latest review decision for PR ${pullRequest} covers head ${decision.head}, but the PR is at ${head}`,
    } as const;
  if (!candidate && decision.base !== base)
    return {
      kind: 'missing',
      seen,
      reason: `The latest review decision for PR ${pullRequest} covers base ${decision.base}, but main is at ${base}`,
    } as const;
  return { kind: 'reviewed', seen, record } as const;
}

type Evaluation = {
  readonly record: ReviewRecord | undefined;
  readonly decision: ReviewDecision;
  readonly actor: string;
  readonly coverage: string;
  readonly authorization: EmergencyAuthorization | undefined;
  readonly exception: ListedException | undefined;
};

function evaluate(
  context: Context,
  live: LiveComparison,
  seen: ReviewRecord | undefined,
  observe: () => EmergencyObservation,
): Evaluation {
  const { cwd, repo, policy, pullRequest, base, candidate } = context;
  const review = reviewed(context, seen);
  if (review.kind === 'reviewed') {
    const { decision, actor } = review.record;
    return {
      record: review.seen,
      decision,
      actor,
      coverage:
        decision.verdict === 'both-ready'
          ? 'Both reviewers reported ready'
          : 'Primary review reported ready',
      authorization: undefined,
      exception: undefined,
    };
  }
  let authorization: EmergencyAuthorization;
  let observed: EmergencyObservation;
  try {
    observed = observe();
    authorization = verifyEmergency({ repo, pullRequest, policy, cwd, observed });
    requireExactComparison({ authorization, live, base, queued: !!candidate, cwd, policy });
  } catch (error) {
    const message = `${review.reason}. ${error instanceof NoEmergency ? 'No emergency exception applies either' : reason(error)}`;
    if (unavailable(error) || unread(error))
      throw new JudgmentStop('unconfirmed', message, { cause: error });
    throw new Error(message, { cause: error });
  }
  return {
    record: review.seen,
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
    exception: { id: observed.id, sequence: observed.sequence },
  };
}

function requireQueuedOn(cwd: string, main: string | undefined, base: string) {
  if (main === undefined || !gitSucceeds(cwd, 'merge-base', '--is-ancestor', main, base))
    throw new JudgmentStop(
      'changed',
      `Main is at ${String(main)}, which queue base ${base} does not build on. The queue was rebuilt, so this candidate can no longer land`,
    );
  return main;
}

async function confirmAhead(
  { cwd, repo, policy }: Context,
  { base, until, main }: QueuedCandidate & { readonly main: string },
) {
  const ahead: PassedAhead[] = [];
  const queued = reviewGitText(cwd, 'rev-list', '--first-parent', '--parents', `${main}..${base}`);
  for (const line of queued.split('\n').filter(Boolean)) {
    const [commit = '', parent = ''] = line.split(' ');
    const passed = await waitFor(
      () => {
        const now = fieldOf(githubJson(`repos/${repo}/commits/main`), 'sha');
        if (typeof now === 'string' && gitSucceeds(cwd, 'merge-base', '--is-ancestor', commit, now))
          return 'landed';
        if (fileBlob(cwd, commit, policyWorkflow) !== fileBlob(cwd, policy, policyWorkflow))
          throw new Error(
            `A change queued ahead, at ${commit}, changes the review policy workflow, so its run cannot vouch for it`,
          );
        const path = `repos/${repo}/actions/workflows/review-policy.yml/runs?event=merge_group&head_sha=${commit}&per_page=100`;
        return passedAhead(githubJson(path), repo, { base: parent, commit });
      },
      {
        until,
        missing: `The run ahead didn't finish: the review policy has not passed merge group ${commit}, which this candidate is queued on`,
      },
    );
    if (passed === 'landed') break;
    ahead.push(passed);
  }
  return ahead;
}

type AheadFault = { readonly kind: 'changed' | 'unconfirmed'; readonly fact: string };

type AheadEvidence = PassedAhead & {
  readonly openedAt?: string | undefined;
  readonly record?: ReviewRecord | undefined;
  readonly fault?: AheadFault | undefined;
};

const newerDecision = (run: number): AheadFault => ({
  kind: 'changed',
  fact: `has a newer decision than the one its review policy run ${run} passed. A new decision, including a hold, needs a new judgment`,
});

async function faultAhead(
  { repo, candidate }: Context,
  { pullRequest, base, run, judgedAt }: PassedAhead,
  {
    head,
    record,
    groupTree,
  }: { head: string; record: ReviewRecord | undefined; groupTree: string | undefined },
): Promise<AheadFault | undefined> {
  if (record && record.recordedAt >= judgedAt) return newerDecision(run);
  const review = reviewed({ repo, pullRequest, head, base, candidate }, record);
  if (review.kind !== 'reviewed')
    return { kind: 'unconfirmed', fact: `has no review that covers it. ${review.reason}` };
  if (groupTree !== undefined && review.record.decision.groupTree !== groupTree)
    return {
      kind: 'unconfirmed',
      fact: `was not reviewed on top of the changes ahead of it at ${base}`,
    };
  const request = { pullRequest, head, actor: review.record.actor };
  const facts = await readQueueFacts(ghReader(), repo, request);
  const result = admit(request, facts);
  if (result.kind === 'admitted' || facts.pullRequest.merged) return undefined;
  return { kind: 'changed', fact: `can no longer be queued. ${notAdmitted(result.reasons)}` };
}

async function collectAhead(context: Context, ahead: readonly PassedAhead[]) {
  const { cwd, repo } = context;
  const history = observeHistory(repo);
  const collected: AheadEvidence[] = [];
  for (const passed of ahead) {
    const { pullRequest, base } = passed;
    try {
      const { head, merged, openedAt } = readLiveComparison(repo, pullRequest);
      if (merged) continue;
      const record = history(pullRequest, openedAt);
      const groupTree =
        passed === ahead.at(-1)
          ? undefined
          : reviewGitText(cwd, 'rev-parse', `${base}^{tree}`).trim();
      const fault = await faultAhead(context, passed, { head, record, groupTree });
      collected.push({ ...passed, openedAt, record, fault });
    } catch (error) {
      if (unread(error) || !(error instanceof Error)) throw error;
      const fault: AheadFault =
        error instanceof DecisionRefusal
          ? { kind: 'changed', fact: `can no longer be queued. ${error.message}` }
          : { kind: 'unconfirmed', fact: `could not be confirmed: ${error.message}` };
      collected.push({ ...passed, fault });
    }
  }
  return collected;
}

function requireAheadStands(
  { pullRequest, openedAt, run, record, fault }: AheadEvidence,
  history: ReturnType<typeof observeHistory>,
) {
  const change = fault ? undefined : compareRecords(record, history(pullRequest, openedAt));
  const stop =
    change?.kind === 'later'
      ? newerDecision(run)
      : change?.kind === 'unconfirmed'
        ? ({
            kind: 'unconfirmed',
            fact: `has a review history that ${again}: ${change.fact}`,
          } as const)
        : fault;
  if (stop) throw new JudgmentStop(stop.kind, `PR ${pullRequest}, queued ahead, ${stop.fact}`);
}

export const notAdmitted = (reasons: readonly Refusal[]) =>
  'PR admission requirements are not met: ' + reasons.map(({ reason }) => reason).join('; ');

export type Judgment =
  | {
      readonly kind: 'ready';
      readonly evaluation: Evaluation;
      readonly count: 1 | 2;
      readonly needsFixProof: boolean;
    }
  | {
      readonly kind: 'blocked';
      readonly evaluation: Evaluation;
      readonly reasons: readonly [Refusal, ...Refusal[]];
    };

export async function judgeCoverage(
  context: Context,
  live: LiveComparison,
  openedAt: string,
): Promise<Judgment> {
  const { cwd, repo, pullRequest, head, base, candidate } = context;
  const first = readEvidence(() =>
    evaluate(
      context,
      live,
      confirmed(() => observedRecord(repo, pullRequest, openedAt)),
      () => observeEmergency(repo, pullRequest, openedAt),
    ),
  );
  const judged = first.evidence;
  const { decision, actor, authorization } = judged;
  if (authorization) requireUnexpired(authorization, first.at);
  const queued = candidate && { ...candidate, main: requireQueuedOn(cwd, live.main, base) };
  const { count, needsFixProof } = classified(() => checkPlans(repo, decision, queued));
  if (decision.verdict === 'primary-ready' && count === 2)
    throw new DecisionRefusal('second-review', 'The second reviewer is still required');
  const ahead = queued ? await confirmAhead(context, queued) : [];
  const request = { pullRequest, head, actor };
  const queueFacts = await readQueueFacts(ghReader(), repo, request);
  const result = admit(request, queueFacts);
  if (result.kind !== 'admitted' && queueFacts.pullRequest.head !== head)
    throw new JudgmentStop('unconfirmed', notAdmitted(result.reasons));
  const judgedAhead = await collectAhead(context, ahead);
  const last = readEvidence(() => {
    const now = confirmed(() => readLiveComparison(repo, pullRequest));
    if (candidate && !now.merged) requireQueuedOn(cwd, now.main, base);
    const history = observeHistory(repo);
    const record = confirmed(() => history(pullRequest, openedAt));
    for (const member of judgedAhead) {
      const { commit } = member;
      if (now.main && gitSucceeds(cwd, 'merge-base', '--is-ancestor', commit, now.main)) continue;
      confirmed(() => requireAheadStands(member, history));
    }
    const listed = authorization
      ? confirmed(() => {
          const now = latestException(repo, pullRequest, openedAt);
          if (now !== undefined && now.id !== authorization.run)
            knownConclusion(now.run, 'Emergency exception history', now.id);
          return now;
        })
      : undefined;
    const current: JudgedState = {
      head: now.head,
      merged: now.merged,
      main: now.main,
      record,
      emergency: listed && { id: listed.id, sequence: listed.sequence },
    };
    const observe = () => {
      if (!authorization) return observeEmergency(repo, pullRequest, openedAt);
      if (!listed)
        throw new NoEmergency(`No emergency exception is recorded for PR ${pullRequest}`);
      return listed;
    };
    try {
      return { current, again: evaluate(context, now, record, observe) };
    } catch (error) {
      return { current, failure: error };
    }
  });
  confirmJudged(
    {
      head,
      merged: live.merged,
      main: candidate ? undefined : base,
      record: judged.record,
      emergency: judged.exception,
    },
    last.evidence.current,
    authorization,
    last.at,
  );
  if ('failure' in last.evidence) {
    const { failure } = last.evidence;
    const confirmedStop = failure instanceof JudgmentStop && failure.kind !== 'unconfirmed';
    if (confirmedStop || unread(failure) || !(failure instanceof Error)) throw failure;
    throw new JudgmentStop('unconfirmed', `Review evidence ${again}: ${failure.message}`, {
      cause: failure,
    });
  }
  if (!isDeepStrictEqual(last.evidence.again, judged))
    throw new JudgmentStop(
      'unconfirmed',
      'Review evidence changed during comparison. The evidence read again at the end is not the evidence that was judged',
    );
  if (result.kind !== 'admitted')
    return { kind: 'blocked', evaluation: judged, reasons: result.reasons };
  return { kind: 'ready', evaluation: judged, count, needsFixProof };
}
