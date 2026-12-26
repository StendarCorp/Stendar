import { describe, expect, it } from 'vitest';
import type { UnrestrictedAssociationTerms } from '@stendar/control/identity/owner/operations';
import { associationOfferTerms } from '../src/integration/association-offer-terms.js';

const earlierTerms = {
  revision: 1,
  ownerId: 'human-1',
  ownerAuthorityEpoch: 1,
  credentialId: 'cred-agent',
  agentId: 'agent-1',
  credentialScopes: ['actions:read', 'audit:read'],
  credentialExpiresAt: '2027-03-01T00:00:00.000Z',
  access: 'unrestricted',
  expiresAt: '2027-01-20T00:00:00.000Z',
  ownerView: ['action.list', 'audit.read'],
} as const satisfies UnrestrictedAssociationTerms;

const shownRows = (terms: UnrestrictedAssociationTerms): readonly string[] => {
  const shown = associationOfferTerms(terms);
  if (shown.kind !== 'paged') throw new Error(`offer terms are paged, not ${shown.kind}`);
  const screens = shown.screensFor({ rows: 100_000, columns: 200 });
  if (screens === 'terminal-too-small') throw new Error('a tall screen fits the offer');
  return [...screens.pages.flatMap((page) => page.terms), ...screens.last];
};

describe('association offer terms', () => {
  it('lists each owner decision the credential could make, and says which ones still ask the owner', () => {
    expect(
      shownRows({
        ...earlierTerms,
        revision: 2,
        ownerDecisions: [
          { operationId: 'authority.card-approval-cap.set', ownerConfirms: 'when-it-widens' },
          {
            operationId: 'authority.agent-card-approvals.set',
            ownerConfirms: 'when-it-widens',
          },
          { operationId: 'action.restart-hold.clear', ownerConfirms: 'always' },
        ],
      }).slice(-6),
    ).toEqual([
      'The credential could make owner decisions for you in 3 operations:',
      '  authority.card-approval-cap.set, and asks you if it gives more authority',
      '  authority.agent-card-approvals.set, and asks you if it gives more authority',
      '  action.restart-hold.clear, and asks you each time',
      'Each one is recorded as your decision, made through this association.',
      'It cannot change who owns this installation.',
    ]);
  });

  it('warns the owner when the credential reaches no owner decision, and still shows the offer', () => {
    expect(shownRows({ ...earlierTerms, revision: 2, ownerDecisions: [] }).slice(-2)).toEqual([
      'It could make no owner decisions for you: its credential holds none of the scopes they need.',
      'It cannot change who owns this installation.',
    ]);
  });

  it('shows an offer written before owner decisions were listed as granting none', () => {
    expect(shownRows(earlierTerms).at(-1)).toBe(
      'It cannot change who owns this installation or make owner decisions for you.',
    );
  });
});
