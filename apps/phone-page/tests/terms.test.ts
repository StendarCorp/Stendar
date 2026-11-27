import {
  decisionMaterialRowInFull,
  decisionMaterialRows,
  expiryTermsText,
  quotedTermsText,
} from '@stendar/control/contracts/decision-material';
import type { DecisionMaterial } from '@stendar/paired-phone-protocol';
import { describe, expect, it } from 'vitest';

import { proposalTerms, waitingProposalRow } from '../src/terms.js';

const actionId = `act_${'4b'.repeat(16)}`;

const material: DecisionMaterial = {
  revision: 'decision-material.v1',
  effectType: 'exchange',
  title: 'Buy 0.01 BTC with USD',
  lines: [
    { label: 'Side', value: 'buy', disclosureClass: 'terms' },
    { label: 'Venue account', value: 'coinbase main', disclosureClass: 'identifier' },
  ],
  consequences: 'Spends up to 1,040 USD.',
  feeExplanation: 'Coinbase charges up to 6 USD.',
  expiresAt: '2026-11-24T10:00:00.000Z',
};

const summary = {
  actionId,
  title: 'Sell ½ ETH',
  effectType: 'exchange' as const,
  assignedAt: '2026-11-24T09:50:00.000Z',
  expiresAt: '2026-11-24T10:00:00.000Z',
};

describe('the terms the phone page shows for a proposal', () => {
  it('shows every row stendar proposals decide shows, in its order and each one in full', () => {
    const { details, closing } = decisionMaterialRows(actionId, material);

    expect(proposalTerms(actionId, material)).toEqual(
      [...details, ...closing].map(decisionMaterialRowInFull),
    );
  });

  it('lists a waiting proposal by its quoted title and the expiry in words', () => {
    expect(waitingProposalRow(summary)).toEqual({
      title: quotedTermsText(summary.title),
      expiry: expiryTermsText(summary.expiresAt),
    });
  });
});
