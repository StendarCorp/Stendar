import {
  ControlChangeSameTermsWireSchema,
  type ControlChangeGrantTerms,
  type ControlChangeSameTerms,
} from '@stendar/control/authority/control-changes';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { fullRow, inFull, joined, lines, literal, type TermsText } from './terminal-terms.js';

type GrantKind = ControlChangeGrantTerms['kind'];

const grantNouns = {
  create_standing_authorization: 'standing authorization',
  grant_emergency_authority: 'emergency grant',
  issue_credential: 'credential',
} as const satisfies Readonly<Record<GrantKind, string>>;

export const isGrantKind = (kind: string | undefined): kind is GrantKind =>
  kind !== undefined && Object.hasOwn(grantNouns, kind);

export type SameTerms = ControlChangeSameTerms & { readonly grant: GrantKind };

export type SameTermsRead =
  | { readonly kind: 'read'; readonly sameTerms: SameTerms | null }
  | { readonly kind: 'malformed' };

export const sameTermsRead = (value: unknown, kind: string | undefined): SameTermsRead => {
  if (value === null) return { kind: 'read', sameTerms: null };
  const parsed = ControlChangeSameTermsWireSchema.safeParse(value);
  if (!parsed.success || !isGrantKind(kind)) return { kind: 'malformed' };
  return { kind: 'read', sameTerms: { ...parsed.data, grant: kind } };
};

export interface ActiveSameTerms {
  readonly grant: GrantKind;
  readonly active: readonly [string, ...string[]];
}

export const activeSameTerms = (sameTerms: SameTerms | null): ActiveSameTerms | undefined => {
  if (sameTerms === null || !sameTerms.refusesWhileActive) return undefined;
  const [first, ...rest] = sameTerms.active;
  return first === undefined ? undefined : { grant: sameTerms.grant, active: [first, ...rest] };
};

export type WithdrawalFailure =
  | 'refused'
  | 'answer-lost'
  | 'connection-failed'
  | 'unexpected-answer';

export type SameTermsOutcome =
  | { readonly kind: 'not-created' }
  | { readonly kind: 'pending-for-rejection'; readonly requestId: string }
  | { readonly kind: 'withdrawn'; readonly requestId: string }
  | { readonly kind: 'already-decided'; readonly requestId: string }
  | { readonly kind: 'approval-expired'; readonly requestId: string }
  | {
      readonly kind: 'still-pending';
      readonly requestId: string;
      readonly failure: WithdrawalFailure;
    };

export type WithdrawalOutcome = Exclude<
  SameTermsOutcome,
  { readonly kind: 'not-created' | 'pending-for-rejection' }
>;

const withdrawalFailureClause: Readonly<Record<WithdrawalFailure, string>> = {
  refused: 'the runtime refused the withdrawal',
  'answer-lost': 'the answer to the withdrawal was lost',
  'connection-failed': 'the connection to the runtime failed',
  'unexpected-answer': 'the runtime did not report the request as withdrawn',
};

export const withdrawalOutcome = (input: {
  readonly requestId: string;
  readonly answer: string | undefined;
  readonly failure?: WithdrawalFailure;
}): WithdrawalOutcome => {
  const { requestId } = input;
  if (input.failure !== undefined) {
    return { kind: 'still-pending', requestId, failure: input.failure };
  }
  switch (input.answer) {
    case 'requester_withdrawn':
      return { kind: 'withdrawn', requestId };
    case 'already_decided':
      return { kind: 'already-decided', requestId };
    case 'approval_expired':
      return { kind: 'approval-expired', requestId };
    case undefined:
    default:
      return { kind: 'still-pending', requestId, failure: 'unexpected-answer' };
  }
};

export type SameTermsDeclinedResult =
  | { readonly kind: 'same-terms-grant-active'; readonly sameTermsActive: readonly string[] }
  | {
      readonly kind: 'requests-decide-declined';
      readonly requestId: string;
      readonly sameTermsActive: readonly string[];
    };

export interface SameTermsDeclined {
  readonly result: SameTermsDeclinedResult;
  readonly message: string;
}

const outcomeSentence = (
  outcome: Exclude<SameTermsOutcome, { readonly kind: 'not-created' }>,
): string => {
  switch (outcome.kind) {
    case 'pending-for-rejection':
      return 'Reject this request with --reject.';
    case 'withdrawn':
      return 'Stendar withdrew the request it created.';
    case 'already-decided':
      return 'The request Stendar created was decided already, so nothing is left pending.';
    case 'approval-expired':
      return 'The approval window of the request Stendar created has closed, so nothing is left pending.';
    case 'still-pending':
      return `Stendar could not withdraw the request it created, because ${withdrawalFailureClause[outcome.failure]}. Reject the request Stendar created with: stendar requests decide ${posixWord(outcome.requestId)} --reject`;
  }
};

const declinedResult = (
  refused: ActiveSameTerms,
  outcome: SameTermsOutcome,
): SameTermsDeclinedResult =>
  outcome.kind === 'not-created'
    ? { kind: 'same-terms-grant-active', sameTermsActive: [...refused.active] }
    : {
        kind: 'requests-decide-declined',
        requestId: outcome.requestId,
        sameTermsActive: [...refused.active],
      };

const declinedSentences = (
  outcome: SameTermsOutcome,
): { readonly lead: string; readonly trailing: string } =>
  outcome.kind === 'not-created'
    ? { lead: 'Stendar created no request.', trailing: '' }
    : { lead: 'The request was not accepted.', trailing: ` ${outcomeSentence(outcome)}` };

export const sameTermsDeclined = (
  refused: ActiveSameTerms,
  outcome: SameTermsOutcome,
): SameTermsDeclined => {
  const { lead, trailing } = declinedSentences(outcome);
  return {
    result: declinedResult(refused, outcome),
    message: `${lead} An active ${grantNouns[refused.grant]} already has these terms: ${refused.active
      .map(inFull)
      .join(', ')}. Stendar accepts no second one while it stays active.${trailing}`,
  };
};

export const sameTermsDisclosures = (sameTerms: SameTerms | null): readonly TermsText[] => {
  if (sameTerms === null) return [];
  const noun = literal(grantNouns[sameTerms.grant]);
  const activeLabel = joined(literal('Already active with the same terms: '), noun, literal(' '));
  const active = sameTerms.active.map((id) => fullRow(activeLabel, id));
  const pending = sameTerms.pending.map((id) =>
    fullRow(literal('Also pending with the same terms: request '), id),
  );
  if (active.length + pending.length === 0) return [];
  const consequence = sameTerms.refusesWhileActive
    ? literal('Stendar accepts only one of these requests while its grant stays active.')
    : joined(literal('Accepting issues another '), noun, literal(' with these terms.'));
  return [lines([...active, ...pending, consequence])];
};
