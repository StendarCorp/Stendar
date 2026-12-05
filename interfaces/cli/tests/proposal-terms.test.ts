import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { DecisionMaterial } from '@stendar/control/contracts/decision-material';
import { assertProperty } from '../../../sdk/core/tests/support/property-runs.js';
import { proposalTerms, reviewedProposalTerms } from '../src/integration/proposal-terms.js';
import type { TerminalScreen } from '../src/integration/terminal-terms.js';
import type { ShownTerms } from '../src/integration/terms-confirmation.js';
import { immediateWrapRows } from './terminal-wrap.ts';

const actionId = `act_${'a'.repeat(32)}`;

const pageEcho = 'Press Enter to see more of the proposal, or type no to stop: no';
const approvalEcho = 'Approve this proposal? Type yes to continue: yes';
const reviewEcho =
  'Type yes to approve, reject to reject, changes to request changes, or press Enter to skip: changes';

const shownViews = [
  { terms: proposalTerms, lastEcho: approvalEcho },
  { terms: reviewedProposalTerms, lastEcho: reviewEcho },
] as const;

const fits = (rows: readonly string[], echo: string, screen: TerminalScreen): boolean =>
  [...rows, '', echo].reduce((used, row) => used + immediateWrapRows(row, screen.columns), 0) <=
  screen.rows;

const material = fc.record({
  revision: fc.constant('decision-material.v1' as const),
  effectType: fc.constant('exchange_order'),
  title: fc.string({ minLength: 1, maxLength: 128 }),
  lines: fc.array(
    fc.record({
      label: fc.string({ minLength: 1, maxLength: 64 }),
      value: fc.string({ minLength: 1, maxLength: 256 }),
      disclosureClass: fc.constantFrom('terms' as const, 'identifier' as const),
    }),
    { minLength: 1, maxLength: 32 },
  ),
  consequences: fc.string({ minLength: 1, maxLength: 512 }),
  feeExplanation: fc.string({ minLength: 1, maxLength: 512 }),
  expiresAt: fc.constant('2026-10-11T12:15:00.000Z'),
});

const narrowestColumns = 10;

const screen = fc.record({
  rows: fc.integer({ min: 3, max: 30 }),
  columns: fc.integer({ min: narrowestColumns, max: 80 }),
});

const consequencesLabelOnNarrowestRow = 'Consequences: '.slice(0, narrowestColumns - 1);

const view = fc.constantFrom(...shownViews);

const tallScreen = (columns: number): TerminalScreen => ({ rows: 100_000, columns });

const pagedScreens = (shown: ShownTerms, size: TerminalScreen) => {
  if (shown.kind !== 'paged') throw new Error(`proposal terms are paged, not ${shown.kind}`);
  return shown.screensFor(size);
};

describe('proposal terms on a terminal screen', () => {
  it('shows every row of the proposal on one screen, broken at the screen width, when it fits', () => {
    const shown: DecisionMaterial = {
      revision: 'decision-material.v1',
      effectType: 'exchange_order',
      title: 'Buy 0.1 BTC',
      lines: [
        { label: 'Account', value: 'venue-account-1', disclosureClass: 'identifier' },
        { label: 'Amount', value: '0.1 BTC', disclosureClass: 'terms' },
      ],
      consequences: 'Debits the venue account.',
      feeExplanation: 'Venue fee applies.',
      expiresAt: '2026-10-11T12:15:00.000Z',
    };

    expect(pagedScreens(proposalTerms(actionId, shown), { rows: 24, columns: 80 })).toEqual({
      above: [],
      pages: [],
      last: [
        'Proposed action',
        `Action ID: "${actionId}"`,
        'Title: "Buy 0.1 BTC"',
        'Account: "venue-account-1"',
        'Amount: "0.1 BTC"',
        'Consequences: Debits the venue account.',
        'Fees: Venue fee applies.',
        'Expiry: ends Sunday, October 11, 2026 at 12:15:00 PM UTC (2026-10-11T12:15:00.0',
        '00Z)',
      ],
    });
  });

  it('shortens a terms value to fit its row and shows an identifier value in full', () => {
    const long = 'x'.repeat(200);
    const shown: DecisionMaterial = {
      revision: 'decision-material.v1',
      effectType: 'exchange_order',
      title: 'Buy 0.1 BTC',
      lines: [
        { label: 'Note', value: long, disclosureClass: 'terms' },
        { label: 'Account', value: long, disclosureClass: 'identifier' },
      ],
      consequences: 'Debits the venue account.',
      feeExplanation: 'Venue fee applies.',
      expiresAt: '2026-10-11T12:15:00.000Z',
    };
    const whole = pagedScreens(proposalTerms(actionId, shown), tallScreen(80));
    if (whole === 'terminal-too-small') throw new Error('a tall screen always fits');
    const note = whole.last.find((row) => row.startsWith('Note: '));
    const account = whole.last.findIndex((row) => row.startsWith('Account: '));

    expect(note).toMatch(/^Note: "x+"\.\.\."x+"$/u);
    expect(note?.length).toBeLessThanOrEqual(79);
    expect(whole.last.slice(account, account + 3).join('')).toBe(`Account: "${long}"`);
  });

  it('pages a proposal without losing, repeating or reordering a row', () => {
    assertProperty(
      fc.property(material, screen, view, (shown, size, { terms }) => {
        const paged = pagedScreens(terms(actionId, shown), size);
        const whole = pagedScreens(terms(actionId, shown), tallScreen(size.columns));
        if (paged === 'terminal-too-small' || whole === 'terminal-too-small') return;
        expect(whole.pages).toEqual([]);
        expect(paged.above).toEqual([]);
        expect([...paged.pages.flatMap((page) => page.terms), ...paged.last]).toEqual(whole.last);
      }),
    );
  });

  it('fits each page with its prompt, and the last screen with the answer prompt', () => {
    assertProperty(
      fc.property(material, screen, view, (shown, size, { terms, lastEcho }) => {
        const paged = pagedScreens(terms(actionId, shown), size);
        if (paged === 'terminal-too-small') return;
        for (const page of paged.pages) {
          expect(page.terms.length).toBeGreaterThan(0);
          expect(`${page.next}no`).toBe(pageEcho);
          expect(fits(page.terms, pageEcho, size)).toBe(true);
        }
        expect(fits(paged.last, lastEcho, size)).toBe(true);
      }),
    );
  });

  it('fills the last screen and every page before it as far as the screen allows', () => {
    assertProperty(
      fc.property(material, screen, view, (shown, size, { terms, lastEcho }) => {
        const paged = pagedScreens(terms(actionId, shown), size);
        if (paged === 'terminal-too-small') return;
        const { pages, last } = paged;
        const final = pages.at(-1);
        if (final !== undefined) {
          expect(fits([final.terms.at(-1) ?? '', ...last], lastEcho, size)).toBe(false);
        }
        pages.slice(0, -1).forEach((page, index) => {
          const next = pages[index + 1]?.terms[0] ?? '';
          expect(fits([...page.terms, next], pageEcho, size)).toBe(false);
        });
      }),
    );
  });

  it('says the terminal is too small only when the closing rows or one row will not fit', () => {
    assertProperty(
      fc.property(material, screen, view, (shown, size, { terms, lastEcho }) => {
        const paged = pagedScreens(terms(actionId, shown), size);
        if (paged !== 'terminal-too-small') return;
        const whole = pagedScreens(terms(actionId, shown), tallScreen(size.columns));
        if (whole === 'terminal-too-small') throw new Error('a tall screen always fits');
        const closing = whole.last.slice(
          whole.last.findLastIndex((row) => row.startsWith(consequencesLabelOnNarrowestRow)),
        );
        const oneRowTooTall = whole.last.some((row) => !fits([row], pageEcho, size));
        expect(oneRowTooTall || !fits(closing, lastEcho, size)).toBe(true);
      }),
    );
  });
});
