import { SafePrincipalSummaryWireSchema } from '@stendar/control/contracts/domain-envelopes';
import { record, type RecordValue } from './curated-support.js';
import { joined, lines, literal, shownRow, token, type TermsText } from './terminal-terms.js';

interface RequesterPrincipal {
  readonly kind: string;
  readonly id: string;
}

class ShownRequester {
  readonly #row: TermsText;
  readonly #principal: RequesterPrincipal;

  constructor(row: TermsText, principal: RequesterPrincipal) {
    this.#row = row;
    this.#principal = principal;
  }

  get row(): TermsText {
    return this.#row;
  }

  isPrincipal(principal: RequesterPrincipal): boolean {
    return principal.kind === this.#principal.kind && principal.id === this.#principal.id;
  }
}

export type { ShownRequester };

const requesterKinds = new Set(['human', 'agent', 'automation']);

const visibleName = (name: string | undefined): boolean => name === undefined || /\S/u.test(name);

const requesterRow = (kind: string, id: string, displayName: string | undefined): TermsText => {
  const requestedBy = joined(literal('Requested by: '), token(kind));
  return lines([
    displayName === undefined
      ? requestedBy
      : shownRow(joined(requestedBy, literal(' ')), displayName),
    joined(literal('Requester ID: '), token(id)),
  ]);
};

export type RequesterReading =
  | { readonly kind: 'shown'; readonly requester: ShownRequester }
  | { readonly kind: 'invalid' };

const promptAgrees = (
  read: { readonly requestId: string; readonly prompt: unknown },
  principal: RequesterPrincipal,
): boolean => {
  if (read.prompt === null || read.prompt === undefined) return true;
  const prompt = record(read.prompt);
  const actor = record(prompt?.actor);
  return (
    prompt?.requestId === read.requestId &&
    actor?.kind === principal.kind &&
    actor.id === principal.id
  );
};

export const requesterOf = (
  request: RecordValue,
  read: { readonly requestId: string; readonly prompt: unknown },
): RequesterReading => {
  const parsed = SafePrincipalSummaryWireSchema.safeParse(request.requester);
  if (
    !parsed.success ||
    !requesterKinds.has(parsed.data.principalKind) ||
    !visibleName(parsed.data.displayName)
  )
    return { kind: 'invalid' };
  const { principalKind, principalId, displayName } = parsed.data;
  const principal = { kind: principalKind, id: principalId };
  if (request.id !== read.requestId || !promptAgrees(read, principal)) return { kind: 'invalid' };
  return {
    kind: 'shown',
    requester: new ShownRequester(requesterRow(principalKind, principalId, displayName), principal),
  };
};
