import { ControlChangeSameTermsWireSchema } from '@stendar/control/authority/control-changes';
import { output } from './curated-support.js';
import type { TermsConfirmationRuntime } from './terms-confirmation.js';
import { fullRow, inFull, lines, literal, type TermsText } from './terminal-terms.js';

export type SameTerms = ReturnType<typeof ControlChangeSameTermsWireSchema.parse>;

export type SameTermsRead =
  | { readonly kind: 'read'; readonly sameTerms: SameTerms | null }
  | { readonly kind: 'malformed' };

export const sameTermsRead = (value: unknown): SameTermsRead => {
  if (value === undefined || value === null) return { kind: 'read', sameTerms: null };
  const parsed = ControlChangeSameTermsWireSchema.safeParse(value);
  return parsed.success ? { kind: 'read', sameTerms: parsed.data } : { kind: 'malformed' };
};

type GrantKind = 'create_standing_authorization' | 'grant_emergency_authority' | 'issue_credential';

interface ShownGrant {
  readonly noun: string;
  readonly activeLabel: TermsText;
}

const grantKinds: Readonly<Record<GrantKind, ShownGrant>> = {
  create_standing_authorization: {
    noun: 'standing authorization',
    activeLabel: literal('Already active with the same terms: standing authorization '),
  },
  grant_emergency_authority: {
    noun: 'emergency grant',
    activeLabel: literal('Already active with the same terms: emergency grant '),
  },
  issue_credential: {
    noun: 'credential',
    activeLabel: literal('Already active with the same terms: credential '),
  },
};

const isGrantKind = (kind: string | undefined): kind is GrantKind =>
  kind !== undefined && Object.hasOwn(grantKinds, kind);

export const refusedForActiveSameTerms = (
  runtime: TermsConfirmationRuntime,
  input: {
    readonly requestId: string;
    readonly kind: string | undefined;
    readonly sameTerms: SameTerms | null;
  },
): number | undefined => {
  const { kind, sameTerms } = input;
  if (
    sameTerms === null ||
    sameTerms.active.length === 0 ||
    !isGrantKind(kind) ||
    kind === 'issue_credential'
  ) {
    return undefined;
  }
  output(runtime, {
    kind: 'requests-decide-declined',
    requestId: input.requestId,
    sameTermsActive: sameTerms.active,
  });
  runtime.afterOutput(
    `The request was not accepted. An active ${grantKinds[kind].noun} already has these terms: ${sameTerms.active.map(inFull).join(', ')}. Stendar accepts no second one while it stays active. Reject this request with --reject.\n`,
  );
  return 2;
};

export const sameTermsDisclosures = (
  kind: string | undefined,
  sameTerms: SameTerms | null,
): readonly TermsText[] => {
  if (sameTerms === null || !isGrantKind(kind)) return [];
  const active = sameTerms.active.map((id) => fullRow(grantKinds[kind].activeLabel, id));
  const pending = sameTerms.pending.map((id) =>
    fullRow(literal('Also pending with the same terms: request '), id),
  );
  if (active.length + pending.length === 0) return [];
  const consequence =
    kind === 'issue_credential'
      ? literal('Accepting issues another credential with these terms.')
      : literal('Stendar accepts only one of these requests while its grant stays active.');
  return [lines([...active, ...pending, consequence])];
};
