import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { describeAuthorization } from './emergency-review.ts';
import {
  compareExceptions,
  gitSucceeds,
  NoEmergency,
  observeEmergency,
  readLiveComparison,
  requireExactComparison,
  readEvidence,
  requireUnexpired,
  emergencyEvidence,
  type EmergencyObservation,
  type EvidenceTime,
  type ListedException,
  type LiveComparison,
} from './emergency-evidence.ts';
import type { EmergencyAuthorization } from './emergency-review.ts';
import {
  admit,
  confirmQueueAccess,
  ghReader,
  readQueueFacts,
  type Refusal,
} from './queue-admission.ts';
import { DecisionRefusal, type ReviewDecision } from './review-decision.ts';
import { reason } from './review-git.ts';
import { readPrPlans } from './review-plan-evidence.ts';
import { observedRecord, readDecision } from './review-record.ts';
import {
  compareRecords,
  knownConclusion,
  UnavailableEvidence,
  type Candidate,
  type ReviewRecord,
} from './review-run.ts';

export type QueuedCandidate = Candidate & { readonly plan: Buffer };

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
  const exception = compareExceptions(judged.emergency, current.emergency);
  if (exception.kind === 'later')
    throw new JudgmentStop('changed', 'Emergency exception changed during comparison');
  if (exception.kind === 'unconfirmed')
    throw new JudgmentStop(
      'unconfirmed',
      `Emergency exception history ${again}: ${exception.fact}`,
    );
  if (exception.now.id !== authorization.run)
    throw new JudgmentStop('unconfirmed', 'Emergency authorization does not match its run');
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

function reviewed(context: Context, seen: ReviewRecord | undefined) {
  const { repo, pullRequest, head, base, candidate } = context;
  if (seen === undefined)
    return {
      kind: 'missing',
      seen,
      artifact: undefined,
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
      artifact: record.artifact,
      reason: `The latest review decision for PR ${pullRequest} is an emergency simulation, which never authorizes a merge`,
    } as const;
  if (decision.head !== head)
    return {
      kind: 'missing',
      seen,
      artifact: record.artifact,
      reason: `The latest review decision for PR ${pullRequest} covers head ${decision.head}, but the PR is at ${head}`,
    } as const;
  if (!candidate && decision.base !== base)
    return {
      kind: 'missing',
      seen,
      artifact: record.artifact,
      reason: `The latest review decision for PR ${pullRequest} covers base ${decision.base}, but main is at ${base}`,
    } as const;
  return { kind: 'reviewed', seen, record, artifact: record.artifact } as const;
}

type Artifact = { readonly id: number; readonly digest: string };

type Evaluation = {
  readonly decisionArtifact: Artifact | undefined;
  readonly exceptionArtifact: Artifact | undefined;
  readonly record: ReviewRecord | undefined;
  readonly decision: ReviewDecision;
  readonly actor: string;
  readonly coverage: string;
  readonly authorization: EmergencyAuthorization | undefined;
  readonly exception: ListedException | undefined;
};

function reviewEvidence(
  evaluation: Evaluation,
  plans: ReturnType<typeof readPrPlans>['identities'],
) {
  return {
    record: evaluation.record ?? null,
    exception: evaluation.exception ?? null,
    digest: hash('sha256', JSON.stringify({ evaluation, plans })),
  };
}

export type ReviewEvidence = ReturnType<typeof reviewEvidence>;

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
      decisionArtifact: review.artifact,
      exceptionArtifact: undefined,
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
  let exceptionArtifact: Artifact;
  let observed: EmergencyObservation;
  try {
    observed = observe();
    ({ authorization, artifact: exceptionArtifact } = emergencyEvidence({
      repo,
      pullRequest,
      policy,
      cwd,
      observed,
    }));
    requireExactComparison({ authorization, live, base, queued: !!candidate, cwd, policy });
  } catch (error) {
    const message = `${review.reason}. ${error instanceof NoEmergency ? 'No emergency exception applies either' : reason(error)}`;
    if (unavailable(error) || unread(error))
      throw new JudgmentStop('unconfirmed', message, { cause: error });
    throw new Error(message, { cause: error });
  }
  return {
    record: review.seen,
    decisionArtifact: review.artifact,
    exceptionArtifact,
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

type OpenComparison = LiveComparison & { readonly merged: false };

function stillOpen(live: LiveComparison): OpenComparison {
  if (live.merged)
    throw new Error('The PR merged during the review policy checks. Its coverage cannot be judged');
  return { ...live, merged: false };
}

function queuedOn(cwd: string, { main }: OpenComparison, { base, head }: Candidate) {
  const contains = (newer: string, older: string) =>
    gitSucceeds(cwd, 'merge-base', '--is-ancestor', older, newer);
  if (contains(base, main)) return main;
  if (contains(main, head)) return base;
  throw new JudgmentStop(
    'changed',
    `Main is at ${main}, which queue base ${base} does not build on. The queue was rebuilt or has moved on, so this queue commit can no longer be judged`,
  );
}

export const notAdmitted = (reasons: readonly Refusal[]) =>
  'PR admission requirements are not met: ' + reasons.map(({ reason }) => reason).join('; ');

export type Judgment =
  | {
      readonly kind: 'ready';
      readonly evaluation: Evaluation;
      readonly evidence: ReviewEvidence;
      readonly count: 1 | 2;
      readonly needsFixProof: boolean;
    }
  | {
      readonly kind: 'blocked';
      readonly evaluation: Evaluation;
      readonly reasons: readonly [Refusal, ...Refusal[]];
    };

function readEvaluation(context: Context, live: LiveComparison, openedAt: string) {
  const { repo, pullRequest } = context;
  return evaluate(
    context,
    live,
    confirmed(() => observedRecord(repo, pullRequest, openedAt)),
    () => observeEmergency(repo, pullRequest, openedAt),
  );
}

export async function confirmAdmission(
  context: Context,
  judged: ReviewEvidence,
  dispatcher: string,
) {
  const { repo, pullRequest, head, base } = context;
  const live = stillOpen(readLiveComparison(repo, pullRequest));
  if (!live.openedAt) throw new Error(`Could not read when PR ${pullRequest} opened`);
  const evaluation = readEvaluation(context, live, live.openedAt);
  const request = { pullRequest, head, actor: evaluation.actor };
  const admission = await confirmQueueAccess(ghReader(), repo, request, dispatcher);
  if (admission.kind === 'refused')
    throw new JudgmentStop('unconfirmed', notAdmitted(admission.reasons));
  const { evidence: plans, at } = readEvidence(() => readPrPlans(repo, evaluation.decision));
  const current = reviewEvidence(evaluation, plans.identities);
  confirmJudged(
    {
      head,
      main: base,
      record: judged.record ?? undefined,
      emergency: judged.exception ?? undefined,
    },
    {
      head: live.head,
      main: live.main,
      record: evaluation.record,
      emergency: evaluation.exception,
    },
    evaluation.authorization,
    at,
  );
  if (!isDeepStrictEqual(current, judged))
    throw new JudgmentStop('unconfirmed', 'Review evidence changed after the admission judgment');
  reconfirmEvaluation(context, live.openedAt, evaluation);
  const { authorization, decisionArtifact, exceptionArtifact } = evaluation;
  const selected =
    plans.current === plans.original ? [plans.current] : [plans.current, plans.original];
  return {
    openedAt: live.openedAt,
    author: admission.author,
    dispatcher,
    checkDigest: admission.checkDigest,
    plans: selected.map(({ head, identity }) => ({ head, ...identity })),
    record: current.record && { ...current.record, artifact: decisionArtifact },
    exception:
      authorization && current.exception
        ? {
            ...current.exception,
            artifact: exceptionArtifact,
            actor: authorization.githubActor,
            base: authorization.base,
            issuedAt: authorization.issuedAt,
            expiresAt: authorization.expiresAt,
          }
        : null,
  };
}

function reconfirmEvaluation(context: Context, openedAt: string, judged: Evaluation) {
  const { cwd, repo, pullRequest, head, base, candidate } = context;
  const { authorization } = judged;
  const last = readEvidence(() => {
    const now = stillOpen(confirmed(() => readLiveComparison(repo, pullRequest)));
    if (candidate) queuedOn(cwd, now, candidate);
    const record = confirmed(() => observedRecord(repo, pullRequest, openedAt));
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
}

export async function judgeCoverage(
  context: Context,
  live: LiveComparison,
  openedAt: string,
): Promise<Judgment> {
  const { cwd, repo, pullRequest, head, candidate } = context;
  const { checkPlans } = await import('./review-coverage-plans.ts');
  const first = readEvidence(() => readEvaluation(context, live, openedAt));
  const judged = first.evidence;
  const { decision, actor, authorization } = judged;
  if (authorization) requireUnexpired(authorization, first.at);
  const queued = candidate && { ...candidate, main: queuedOn(cwd, stillOpen(live), candidate) };
  const { count, needsFixProof, identities } = classified(() => checkPlans(repo, decision, queued));
  if (decision.verdict === 'primary-ready' && count === 2)
    throw new DecisionRefusal('second-review', 'The second reviewer is still required');
  const request = { pullRequest, head, actor };
  const queueFacts = await readQueueFacts(ghReader(), repo, request);
  const result = admit(request, queueFacts);
  if (result.kind !== 'admitted' && queueFacts.pullRequest.head !== head)
    throw new JudgmentStop('unconfirmed', notAdmitted(result.reasons));
  reconfirmEvaluation(context, openedAt, judged);
  if (result.kind !== 'admitted')
    return { kind: 'blocked', evaluation: judged, reasons: result.reasons };
  return {
    kind: 'ready',
    evaluation: judged,
    evidence: reviewEvidence(judged, identities),
    count,
    needsFixProof,
  };
}
