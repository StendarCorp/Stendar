import { describe, expect, it } from 'vitest';
import {
  DecisionMaterialSchema,
  decisionMaterialRowInFull,
  decisionMaterialRows,
  escapedTermsText,
  expiryTermsText,
  quotedTermsText,
  type DecisionMaterial,
} from '@stendar/control/contracts/decision-material';

const actionId = `act_${'a'.repeat(32)}`;
const material: DecisionMaterial = DecisionMaterialSchema.parse({
  revision: 'decision-material.v1',
  effectType: 'exchange_order',
  title: 'Buy BTC',
  lines: [
    { label: 'Account', value: 'acct-1', disclosureClass: 'identifier' },
    { label: 'Quantity', value: '0.5', disclosureClass: 'terms' },
  ],
  consequences: 'The order is placed.',
  feeExplanation: 'No fee.',
  expiresAt: '2026-11-24T12:00:00.000Z',
});

describe('the decision material a person reads', () => {
  it('escapes quotes, backslashes, line breaks and every code unit outside printable ASCII', () => {
    const value = ['say "hi"', '\\', '\n', String.fromCharCode(7), 'é', '😀'].join('');

    expect(escapedTermsText(value)).toBe('say \\"hi\\"\\\\\\n\\u0007\\u00e9\\ud83d\\ude00');
    expect(quotedTermsText('a"b')).toBe('"a\\"b"');
    expect(escapedTermsText(value)).toMatch(/^[\x20-\x7e]*$/u);
  });

  it('lists the action, the title and each line before the consequences, fees and expiry, quoting identifiers in full', () => {
    expect(decisionMaterialRows(actionId, material)).toEqual({
      details: [
        { label: 'Action ID', value: actionId, form: 'quoted-in-full' },
        { label: 'Title', value: 'Buy BTC', form: 'quoted-in-full' },
        { label: 'Account', value: 'acct-1', form: 'quoted-in-full' },
        { label: 'Quantity', value: '0.5', form: 'quoted-to-fit' },
      ],
      closing: [
        { label: 'Consequences', value: 'The order is placed.', form: 'text' },
        { label: 'Fees', value: 'No fee.', form: 'text' },
        { label: 'Expiry', value: '2026-11-24T12:00:00.000Z', form: 'expiry' },
      ],
    });
  });

  it('shows each row in full with its label escaped, its value quoted or left as escaped text, and the expiry in words', () => {
    const { details, closing } = decisionMaterialRows(
      actionId,
      DecisionMaterialSchema.parse({
        ...material,
        lines: [{ label: 'Side\n', value: 'buy "ВТС"', disclosureClass: 'terms' }],
      }),
    );

    expect([...details, ...closing].map(decisionMaterialRowInFull)).toEqual([
      { label: 'Action ID', value: `"act_${'a'.repeat(32)}"` },
      { label: 'Title', value: '"Buy BTC"' },
      { label: 'Side\\n', value: '"buy \\"\\u0412\\u0422\\u0421\\""' },
      { label: 'Consequences', value: 'The order is placed.' },
      { label: 'Fees', value: 'No fee.' },
      {
        label: 'Expiry',
        value: 'ends Tuesday, November 24, 2026 at 12:00:00 PM UTC (2026-11-24T12:00:00.000Z)',
      },
    ]);
  });

  it('writes the expiry as the end time in words and as the ISO time it came from', () => {
    expect(expiryTermsText('2026-11-24T12:00:00.000Z')).toBe(
      'ends Tuesday, November 24, 2026 at 12:00:00 PM UTC (2026-11-24T12:00:00.000Z)',
    );
  });
});
