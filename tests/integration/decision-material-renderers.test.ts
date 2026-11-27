import {
  DecisionMaterialSchema,
  type DecisionMaterial,
} from '@stendar/control/contracts/decision-material';
import { describe, expect, it } from 'vitest';

import { proposalTerms as phonePageTerms } from '../../apps/phone-page/src/terms.ts';
import { proposalTerms as terminalTerms } from '../../interfaces/cli/src/integration/proposal-terms.ts';

const actionId = `act_${'7f'.repeat(16)}`;
const unbrokenScreen = { rows: 4_000, columns: 4_000 };
const terminalColumns = 80;

const hostileMaterial = (overrides: Partial<DecisionMaterial> = {}): DecisionMaterial =>
  DecisionMaterialSchema.parse({
    revision: 'decision-material.v1',
    effectType: 'exchange_order',
    title: 'Buy ВТС ‮etonk‬',
    lines: [
      { label: `Side${String.fromCharCode(7)}`, value: 'buy "‮yas"', disclosureClass: 'terms' },
      {
        label: 'Venue account',
        value: `acct-${'é'.repeat(40)}`,
        disclosureClass: 'identifier',
      },
    ],
    consequences: 'Spends up to 1,040 USD. Café \u{1f600}',
    feeExplanation: 'Coinbase charges up to 6 USD.\nNo refund.',
    expiresAt: '2026-11-24T10:00:00.000Z',
    ...overrides,
  });

const terminalRows = (material: DecisionMaterial): readonly string[] => {
  const shown = terminalTerms(actionId, material);
  if (shown.kind !== 'paged') throw new TypeError('the terminal shows a proposal in pages');
  const screens = shown.screensFor(unbrokenScreen);
  if (screens === 'terminal-too-small') throw new TypeError('the screen holds every row');
  return [...screens.pages.flatMap((page) => page.terms), ...screens.last];
};

const phonePageRows = (material: DecisionMaterial): readonly string[] =>
  phonePageTerms(actionId, material).map((row) => `${row.label}: ${row.value}`);

describe('the proposal terms the terminal and the paired phone show', () => {
  it('shows the same escaped row for every row of a proposal whose control characters, direction overrides and look-alike letters a terminal can hold', () => {
    const material = hostileMaterial();
    const rows = terminalRows(material);

    expect(rows[0]).toBe('Proposed action');
    expect(rows.slice(1)).toEqual(phonePageRows(material));
    expect(rows.join('\n')).toMatch(/^[\x20-\x7e\n]*$/u);
  });

  it('shortens only the terminal row for a value too long for its columns, keeping the escaping the phone shows in full', () => {
    const tail = 'kraken-spot-'.repeat(12);
    const material = hostileMaterial({
      lines: [{ label: 'Quantity', value: `${'‮'.repeat(20)}${tail}`, disclosureClass: 'terms' }],
    });
    const escaped = `${'\\u202e'.repeat(20)}${tail}`;
    const label = 'Quantity: ';
    const shortened = terminalRows(material)
      .find((row) => row.startsWith(label))
      ?.slice(label.length);
    const kept = /^"(.*)"\.\.\."(.*)"$/u.exec(shortened ?? '');

    expect(phonePageRows(material)).toContain(`${label}"${escaped}"`);
    expect(label.length + (shortened?.length ?? 0)).toBeLessThanOrEqual(terminalColumns);
    expect(kept?.[1]).toSatisfy((start: string) => start.length > 0 && escaped.startsWith(start));
    expect(kept?.[2]).toSatisfy((end: string) => end.length > 0 && escaped.endsWith(end));
  });
});
