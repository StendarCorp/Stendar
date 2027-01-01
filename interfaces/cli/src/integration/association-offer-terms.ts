import type { UnrestrictedAssociationTerms } from '@stendar/control/identity/owner/operations';
import {
  confirmationPhrase,
  stopPagingAnswer,
  type ShownTerms,
  type SummaryScreens,
} from './terms-confirmation.js';
import {
  brokenRows,
  counted,
  escaped,
  fitsLaidOut,
  joined,
  literal,
  shownRowOn,
  token,
  type TermsText,
  type TerminalScreen,
} from './terminal-terms.js';

export const offerPrompt = literal(
  `Offer this association to the agent? Type ${confirmationPhrase} to continue: `,
);

export const noExpiryPhrase = 'no expiry';

export const noExpiryPrompt = literal(
  `This association never ends by itself. It lasts until you revoke it. Type ${noExpiryPhrase} to allow it: `,
);

export const sameComputerDisclosure = literal(
  'You confirm this offer on this computer. The audit records it as a same-computer confirmation, which is weaker than one from a separate device.',
);

const nextPagePrompt = literal(
  `Press Enter to see more of what the agent could do, or type ${stopPagingAnswer} to stop: `,
);

const pageEcho = `${nextPagePrompt}${stopPagingAnswer}`;

const lastEcho = `${offerPrompt}${confirmationPhrase}`;

const fitsWith = (rows: readonly TermsText[], prompt: string, screen: TerminalScreen): boolean =>
  fitsLaidOut([...rows, '', prompt], screen);

const termsRows = (
  terms: UnrestrictedAssociationTerms,
  screen: TerminalScreen,
): readonly TermsText[] => [
  literal('Unrestricted owner association'),
  joined(literal('Agent: '), token(terms.agentId)),
  shownRowOn(screen, literal('Agent name: '), terms.agentDisplayName),
  joined(literal('Credential: '), token(terms.credentialId)),
  joined(literal('Credential issued: '), escaped(terms.credentialIssuedAt)),
  joined(
    literal('Credential scopes: '),
    terms.credentialScopes.length === 0
      ? literal('none')
      : escaped(terms.credentialScopes.join(', ')),
  ),
  joined(literal('Credential expires: '), escaped(terms.credentialExpiresAt)),
  joined(
    literal('Association ends: '),
    terms.expiresAt === null ? literal('never, until you revoke it') : escaped(terms.expiresAt),
  ),
  joined(
    literal('The agent could use your owner view in '),
    counted(terms.ownerView.length, 'operation'),
    literal(':'),
  ),
  ...terms.ownerView.map((operation) => joined(literal('  '), token(operation))),
  literal('It cannot change who owns this installation or make owner decisions for you.'),
];

const offerScreens = (
  terms: UnrestrictedAssociationTerms,
  screen: TerminalScreen,
): SummaryScreens | 'terminal-too-small' => {
  const rows = brokenRows(termsRows(terms, screen), screen);
  let lastFirst = rows.length;
  while (lastFirst > 0 && fitsWith(rows.slice(lastFirst - 1), lastEcho, screen)) {
    lastFirst -= 1;
  }
  const last = rows.slice(lastFirst);
  if (!fitsWith(last, lastEcho, screen)) return 'terminal-too-small';
  const pages: (readonly TermsText[])[] = [];
  let first = 0;
  while (first < lastFirst) {
    let end = first;
    while (end < lastFirst && fitsWith(rows.slice(first, end + 1), pageEcho, screen)) end += 1;
    if (end === first) return 'terminal-too-small';
    pages.push(rows.slice(first, end));
    first = end;
  }
  return {
    above: [],
    pages: pages.map((page) => ({ terms: page, next: nextPagePrompt })),
    last,
  };
};

export const associationOfferTerms = (terms: UnrestrictedAssociationTerms): ShownTerms => ({
  kind: 'paged',
  screensFor: (screen) => offerScreens(terms, screen),
});
