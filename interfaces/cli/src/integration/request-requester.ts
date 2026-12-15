import { SafePrincipalSummaryWireSchema } from '@stendar/control/contracts/domain-envelopes';
import type { RecordValue } from './curated-support.js';
import {
  joined,
  lines,
  literal,
  shownRow,
  shownValueWidth,
  token,
  type TermsText,
} from './terminal-terms.js';

class ShownRequester {
  readonly #row: TermsText;

  constructor(row: TermsText) {
    this.#row = row;
  }

  get row(): TermsText {
    return this.#row;
  }
}

export type { ShownRequester };

const requesterKinds = new Set(['human', 'agent', 'automation']);

const shortestShownName = '"0123456789"..."0123456789"'.length;

const requesterRow = (kind: string, id: string, displayName: string | undefined): TermsText => {
  const requestedBy = joined(literal('Requested by: '), token(kind), literal(' '));
  const idText = joined(literal('(ID '), token(id), literal(')'));
  if (displayName === undefined) return joined(requestedBy, idText);
  const suffix = joined(literal(' '), idText);
  return shownValueWidth(requestedBy, suffix) >= shortestShownName
    ? shownRow(requestedBy, displayName, suffix)
    : lines([shownRow(requestedBy, displayName), joined(literal('Requester ID: '), token(id))]);
};

export type RequesterReading =
  | { readonly kind: 'shown'; readonly requester: ShownRequester }
  | { readonly kind: 'invalid' };

export const requesterOf = (request: RecordValue): RequesterReading => {
  const parsed = SafePrincipalSummaryWireSchema.safeParse(request.requester);
  if (!parsed.success || !requesterKinds.has(parsed.data.principalKind)) return { kind: 'invalid' };
  const { principalKind, principalId, displayName } = parsed.data;
  return {
    kind: 'shown',
    requester: new ShownRequester(requesterRow(principalKind, principalId, displayName)),
  };
};
