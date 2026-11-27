import {
  decisionMaterialRows,
  type DecisionMaterial,
  type DecisionMaterialRow,
} from '@stendar/control/contracts/decision-material';
import {
  changesAnswer,
  confirmationPhrase,
  rejectAnswer,
  stopPagingAnswer,
  type ShownTerms,
  type SummaryScreens,
} from './terms-confirmation.js';
import {
  brokenRows,
  escaped,
  fitsLaidOut,
  joined,
  literal,
  rowValueInFull,
  shownRow,
  type TermsText,
  type TerminalScreen,
} from './terminal-terms.js';

export const approvalPrompt = literal(
  `Approve this proposal? Type ${confirmationPhrase} to continue: `,
);

const nextPagePrompt = literal(
  `Press Enter to see more of the proposal, or type ${stopPagingAnswer} to stop: `,
);

const materialRow = (row: DecisionMaterialRow): TermsText => {
  const label = joined(escaped(row.label), literal(': '));
  return row.form === 'quoted-to-fit'
    ? shownRow(label, row.value)
    : joined(label, rowValueInFull(row));
};

const fitsWith = (rows: readonly TermsText[], prompt: string, screen: TerminalScreen): boolean =>
  fitsLaidOut([...rows, '', prompt], screen);

const approvalScreenEcho = `${approvalPrompt}${confirmationPhrase}`;

export const reviewPrompt = literal(
  `Type ${confirmationPhrase} to approve, ${rejectAnswer} to reject, ${changesAnswer} to request changes, or press Enter to skip: `,
);

const reviewScreenEcho = `${reviewPrompt}${changesAnswer}`;
const pageScreenEcho = `${nextPagePrompt}${stopPagingAnswer}`;

const proposalScreens = (
  actionId: string,
  material: DecisionMaterial,
  screen: TerminalScreen,
  lastEcho: string,
): SummaryScreens | 'terminal-too-small' => {
  const rows = decisionMaterialRows(actionId, material);
  const details = brokenRows(
    [literal('Proposed action'), ...rows.details.map(materialRow)],
    screen,
  );
  const closing = brokenRows(rows.closing.map(materialRow), screen);
  let lastFirst = details.length;
  while (
    lastFirst > 0 &&
    fitsWith([...details.slice(lastFirst - 1), ...closing], lastEcho, screen)
  ) {
    lastFirst -= 1;
  }
  const last = [...details.slice(lastFirst), ...closing];
  if (!fitsWith(last, lastEcho, screen)) return 'terminal-too-small';
  const pages: (readonly TermsText[])[] = [];
  let first = 0;
  while (first < lastFirst) {
    let end = first;
    while (end < lastFirst && fitsWith(details.slice(first, end + 1), pageScreenEcho, screen))
      end += 1;
    if (end === first) return 'terminal-too-small';
    pages.push(details.slice(first, end));
    first = end;
  }
  return {
    above: [],
    pages: pages.map((terms) => ({ terms, next: nextPagePrompt })),
    last,
  };
};

export const proposalTerms = (actionId: string, material: DecisionMaterial): ShownTerms => ({
  kind: 'paged',
  screensFor: (screen) => proposalScreens(actionId, material, screen, approvalScreenEcho),
});

export const reviewedProposalTerms = (
  actionId: string,
  material: DecisionMaterial,
): ShownTerms => ({
  kind: 'paged',
  screensFor: (screen) => proposalScreens(actionId, material, screen, reviewScreenEcho),
});
