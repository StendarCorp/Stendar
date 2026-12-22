import type { UnrestrictedAssociationTerms } from '@stendar/control/identity/owner/operations';
import { pagedTerms } from './paged-terms.js';
import { confirmationPhrase, stopPagingAnswer, type ShownTerms } from './terms-confirmation.js';
import { counted, escaped, joined, literal, token, type TermsText } from './terminal-terms.js';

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

const lastEcho = `${offerPrompt}${confirmationPhrase}`;

const askedNote = {
  always: literal(', and asks you each time'),
  'when-it-widens': literal(', and asks you if it gives more authority'),
} as const;

const readRows = (terms: UnrestrictedAssociationTerms): readonly TermsText[] =>
  terms.revision === 3
    ? [
        joined(
          literal('The credential could read, as you, in '),
          counted(terms.ownerReads.length, 'operation'),
          literal(':'),
        ),
        ...terms.ownerReads.map((operation) => joined(literal('  '), token(operation))),
      ]
    : [literal('It could read nothing else as you.')];

const decisionRows = (terms: UnrestrictedAssociationTerms): readonly TermsText[] => {
  if (terms.revision === 1) {
    return [
      literal('It cannot change who owns this installation or make owner decisions for you.'),
    ];
  }
  if (terms.ownerDecisions.length === 0) {
    return [
      literal(
        'It could make no owner decisions for you: its credential holds none of the scopes they need.',
      ),
      literal('It cannot change who owns this installation.'),
    ];
  }
  return [
    joined(
      literal('The credential could make owner decisions for you in '),
      counted(terms.ownerDecisions.length, 'operation'),
      literal(':'),
    ),
    ...terms.ownerDecisions.map((decision) =>
      joined(literal('  '), token(decision.operationId), askedNote[decision.ownerConfirms]),
    ),
    literal('Each one is recorded as your decision, made through this association.'),
    literal('It cannot change who owns this installation.'),
  ];
};

const termsRows = (terms: UnrestrictedAssociationTerms): readonly TermsText[] => [
  literal('Unrestricted owner association'),
  joined(literal('Agent: '), token(terms.agentId)),
  joined(literal('Credential: '), token(terms.credentialId)),
  joined(
    literal('Credential scopes: '),
    terms.credentialScopes.length === 0
      ? literal('none')
      : escaped(terms.credentialScopes.join(', ')),
  ),
  joined(
    literal('Ends: '),
    terms.expiresAt === null ? literal('never, until you revoke it') : escaped(terms.expiresAt),
  ),
  joined(
    literal('The credential could use your owner view in '),
    counted(terms.ownerView.length, 'operation'),
    literal(':'),
  ),
  ...terms.ownerView.map((operation) => joined(literal('  '), token(operation))),
  ...readRows(terms),
  ...decisionRows(terms),
];

export const associationOfferTerms = (terms: UnrestrictedAssociationTerms): ShownTerms =>
  pagedTerms(termsRows(terms), { next: nextPagePrompt, lastEcho });
