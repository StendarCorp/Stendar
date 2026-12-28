import { requireNotStopped, type NotStopped } from '../authority/emergency/assembly.js';
import type { TransactionContext } from '../resources/index.js';
import type {
  ActionAttempt,
  ActionId,
  AttemptId,
  LookupResult,
  RecordedOutcomeEvidence,
  StoredPlan,
} from './index.js';

declare const SubmissionAuthorizationTypeId: unique symbol;
declare const ProvenAbsenceTypeId: unique symbol;

export interface SubmissionAuthorization {
  readonly [SubmissionAuthorizationTypeId]: true;
  readonly actionId: ActionId;
}

export interface ProvenAbsence {
  readonly [ProvenAbsenceTypeId]: true;
  readonly actionId: ActionId;
  readonly attemptId: AttemptId;
}

const authorizations = new WeakMap<object, TransactionContext>();
const absences = new WeakSet<object>();

const isSubmissionAuthorization = (value: object): value is SubmissionAuthorization =>
  authorizations.has(value);

const isProvenAbsence = (value: object): value is ProvenAbsence => absences.has(value);

export const mintSubmissionAuthorization = (
  context: TransactionContext,
  notStopped: NotStopped,
  actionId: ActionId,
): SubmissionAuthorization => {
  requireNotStopped(context, notStopped, actionId);
  const authorization = Object.freeze({ actionId });
  authorizations.set(authorization, context);
  if (!isSubmissionAuthorization(authorization)) {
    throw new TypeError(`authorization for ${actionId} was not recorded`);
  }
  return authorization;
};

export const spendSubmissionAuthorization = (
  context: TransactionContext,
  authorization: SubmissionAuthorization,
  actionId: ActionId,
): void => {
  if (authorizations.get(authorization) !== context || authorization.actionId !== actionId) {
    throw new TypeError(`submission for ${actionId} lacks a current authority check`);
  }
  authorizations.delete(authorization);
};

export const proveAbsence = (input: {
  readonly plan: StoredPlan;
  readonly attempt: ActionAttempt;
  readonly lookup: LookupResult;
}): ProvenAbsence | null => {
  const { plan, attempt, lookup } = input;
  if (plan.effectFacts.recoveryStrength !== 'conclusive_lookup') return null;
  if (lookup.kind !== 'not_found' || !lookup.acceptanceClosed) return null;
  if (attempt.kind !== 'submission') return null;
  const absence = Object.freeze({
    actionId: attempt.actionId,
    attemptId: attempt.id,
  });
  absences.add(absence);
  if (!isProvenAbsence(absence)) {
    throw new TypeError(`absence proof for ${attempt.id} was not recorded`);
  }
  return absence;
};

export const provenAbsenceHolds = (
  absence: ProvenAbsence,
  attempt: ActionAttempt,
  recorded: readonly RecordedOutcomeEvidence[],
): boolean => {
  if (!isProvenAbsence(absence)) {
    throw new TypeError(`attempt ${attempt.id} has no proof that the venue holds no order`);
  }
  return (
    absence.attemptId === attempt.id &&
    attempt.status === 'open' &&
    !recorded.some((item) => item.attemptId === attempt.id)
  );
};
