import {
  ControlChangeSameTermsWireSchema,
  type ControlChangeGrantTerms,
  type ControlChangeSameTerms,
} from '@stendar/control/authority/control-changes';
import { output } from './curated-support.js';
import type { TermsConfirmationRuntime } from './terms-confirmation.js';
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

export const refusedForActiveSameTerms = (
  runtime: TermsConfirmationRuntime,
  input: { readonly requestId: string; readonly sameTerms: SameTerms | null },
): number | undefined => {
  const { sameTerms } = input;
  if (sameTerms === null || !sameTerms.refusesWhileActive || sameTerms.active.length === 0) {
    return undefined;
  }
  output(runtime, {
    kind: 'requests-decide-declined',
    requestId: input.requestId,
    sameTermsActive: sameTerms.active,
  });
  runtime.afterOutput(
    `The request was not accepted. An active ${grantNouns[sameTerms.grant]} already has these terms: ${sameTerms.active.map(inFull).join(', ')}. Stendar accepts no second one while it stays active. Reject this request with --reject.\n`,
  );
  return 2;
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
