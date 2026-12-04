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

const isGrantKind = (kind: string | undefined): kind is GrantKind =>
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
  readonly requestId: string;
  readonly grant: GrantKind;
  readonly active: readonly [string, ...string[]];
}

export const activeSameTerms = (input: {
  readonly requestId: string;
  readonly sameTerms: SameTerms | null;
}): ActiveSameTerms | undefined => {
  const { sameTerms } = input;
  if (sameTerms === null || !sameTerms.refusesWhileActive) return undefined;
  const [first, ...rest] = sameTerms.active;
  return first === undefined
    ? undefined
    : { requestId: input.requestId, grant: sameTerms.grant, active: [first, ...rest] };
};

export type SameTermsOutcome = 'pending-for-rejection' | 'withdrawn' | 'still-pending';

export interface SameTermsDeclined {
  readonly result: {
    readonly kind: 'requests-decide-declined';
    readonly requestId: string;
    readonly sameTermsActive: readonly string[];
  };
  readonly message: string;
}

const outcomeSentence = (refused: ActiveSameTerms, outcome: SameTermsOutcome): string => {
  switch (outcome) {
    case 'pending-for-rejection':
      return 'Reject this request with --reject.';
    case 'withdrawn':
      return 'Stendar withdrew the request it created.';
    case 'still-pending':
      return `Reject the request Stendar created with: stendar requests decide ${posixWord(refused.requestId)} --reject`;
  }
};

export const sameTermsDeclined = (
  refused: ActiveSameTerms,
  outcome: SameTermsOutcome,
): SameTermsDeclined => ({
  result: {
    kind: 'requests-decide-declined',
    requestId: refused.requestId,
    sameTermsActive: [...refused.active],
  },
  message: `The request was not accepted. An active ${grantNouns[refused.grant]} already has these terms: ${refused.active
    .map(inFull)
    .join(
      ', ',
    )}. Stendar accepts no second one while it stays active. ${outcomeSentence(refused, outcome)}`,
});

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
