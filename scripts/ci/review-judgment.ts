import { isDeepStrictEqual } from 'node:util';
import { describeAuthorization } from './emergency-review.ts';
import {
  NoEmergency,
  observeEmergency,
  readLiveComparison,
  requireExactComparison,
  readEvidence,
  requireUnexpired,
  verifyEmergency,
  type EmergencyObservation,
  type EvidenceTime,
  type LiveComparison,
} from './emergency-evidence.ts';
import type { EmergencyAuthorization } from './emergency-review.ts';
import { admit, ghReader, readQueueFacts, type Refusal } from './queue-admission.ts';
import { checkPlans } from './review-coverage-plans.ts';
import { DecisionRefusal, type ReviewDecision } from './review-decision.ts';
import { reason } from './review-git.ts';
import { observedRecord, readDecision } from './review-record.ts';
import {
  compareRecords,
  RefusedEvidence,
  UnavailableEvidence,
  type Candidate,
  type ReviewRecord,
} from './review-run.ts';

export type Context = {
  readonly cwd: string;
  readonly repo: string;
  readonly policy: string;
  readonly pullRequest: number;
  readonly head: string;
  readonly base: string;
  readonly candidate: Candidate | undefined;
};

export class JudgmentStop extends Error {
  readonly kind: 'unconfirmed' | 'changed' | 'mismatch' | 'missing' | 'stale';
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

export function coveredBy<Plans>(read: () => Plans): Plans {
  try {
    return classified(read);
  } catch (error) {
    if (error instanceof JudgmentStop || unread(error) || !(error instanceof Error)) throw error;
    throw new JudgmentStop(
      error instanceof RefusedEvidence ? 'stale' : 'unconfirmed',
      error.message,
      { cause: error },
    );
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
  readonly emergency: Exception | undefined;
};

type Exception = { readonly id: number; readonly sequence: number };

const exceptionRun = (exception: Exception | undefined) =>
  exception === undefined
    ? 'no exception'
    : `exception run ${exception.id} (run number ${exception.sequence})`;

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
  const was = judged.emergency;
  const listed = current.emergency;
  if (was !== undefined && listed !== undefined && listed.sequence > was.sequence)
    throw new JudgmentStop('changed', 'Emergency exception changed during comparison');
  if (
    was === undefined ||
    was.id !== authorization.run ||
    listed === undefined ||
    listed.sequence !== was.sequence ||
    listed.id !== was.id
  )
    throw new JudgmentStop(
      'unconfirmed',
      `Emergency exception history ${again}: it lists ${exceptionRun(listed)} where it listed ${exceptionRun(was)}`,
    );
  requireUnexpired(authorization, now);
}

function latestException(repo: string, pullRequest: number) {
  try {
    return observeEmergency(repo, pullRequest);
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
  readonly exception: Exception | undefined;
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
    if (!(error instanceof NoEmergency || error instanceof RefusedEvidence)) {
      if (unread(error)) throw error;
      throw new JudgmentStop('unconfirmed', message, { cause: error });
    }
    throw new JudgmentStop(review.seen === undefined ? 'missing' : 'stale', message, {
      cause: error,
    });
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
  const { repo, pullRequest, head, base, candidate } = context;
  const first = readEvidence(() =>
    evaluate(
      context,
      live,
      confirmed(() => observedRecord(repo, pullRequest, openedAt)),
      () => observeEmergency(repo, pullRequest),
    ),
  );
  const judged = first.evidence;
  const { decision, actor, authorization } = judged;
  if (authorization) requireUnexpired(authorization, first.at);
  const { count, needsFixProof } = coveredBy(() => checkPlans(repo, decision, candidate));
  if (decision.verdict === 'primary-ready' && count === 2)
    throw new DecisionRefusal('second-review', 'The second reviewer is still required');
  const request = { pullRequest, head, actor };
  const result = admit(request, await readQueueFacts(ghReader(), repo, request));
  const last = readEvidence(() => {
    const now = confirmed(() => readLiveComparison(repo, pullRequest));
    const record = confirmed(() => observedRecord(repo, pullRequest, openedAt));
    const listed = authorization ? confirmed(() => latestException(repo, pullRequest)) : undefined;
    const current: JudgedState = {
      head: now.head,
      merged: now.merged,
      main: now.main,
      record,
      emergency: listed && { id: listed.id, sequence: listed.sequence },
    };
    const observe = () => {
      if (!authorization) return observeEmergency(repo, pullRequest);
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
    const confirmedStop =
      failure instanceof JudgmentStop &&
      (failure.kind === 'changed' || failure.kind === 'mismatch');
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
