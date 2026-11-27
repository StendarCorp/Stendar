import {
  decisionMaterialRowInFull,
  decisionMaterialRows,
  expiryTermsText,
  quotedTermsText,
} from '@stendar/control/contracts/decision-material';
import type { DecisionMaterial, WaitingProposalSummary } from '@stendar/paired-phone-protocol';

export interface TermsRow {
  readonly label: string;
  readonly value: string;
}

export const proposalTerms = (
  actionId: string,
  material: DecisionMaterial,
): readonly TermsRow[] => {
  const { details, closing } = decisionMaterialRows(actionId, material);
  return [...details, ...closing].map(decisionMaterialRowInFull);
};

export const waitingProposalRow = (
  proposal: WaitingProposalSummary,
): { readonly title: string; readonly expiry: string } => ({
  title: quotedTermsText(proposal.title),
  expiry: expiryTermsText(proposal.expiresAt),
});
