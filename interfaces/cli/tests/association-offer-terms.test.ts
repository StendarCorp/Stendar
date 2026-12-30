import { expect, it } from 'vitest';
import { associationOfferTerms } from '../src/integration/association-offer-terms.js';

const shownRowsFor = (agentDisplayName: string, columns: number): readonly string[] => {
  const shown = associationOfferTerms({
    revision: 2,
    ownerId: 'human-1',
    ownerAuthorityEpoch: 1,
    credentialId: `ncr_${'1'.repeat(32)}`,
    agentId: `nhp_${'2'.repeat(32)}`,
    agentDisplayName,
    credentialIssuedAt: '2026-12-01T00:00:00.000Z',
    credentialExpiresAt: '2027-01-01T00:00:00.000Z',
    credentialScopes: ['actions:read', 'audit:read'],
    access: 'unrestricted',
    expiresAt: '2027-01-20T00:00:00.000Z',
    ownerView: ['action.list', 'audit.read'],
  });
  if (shown.kind !== 'paged') throw new Error('expected pages');
  const screens = shown.screensFor({ rows: 24, columns });
  if (screens === 'terminal-too-small') throw new Error('expected screens');
  return [...screens.above, ...screens.pages.flatMap((page) => page.terms), ...screens.last];
};

const isNameRow = (row: string): boolean => row.startsWith('Agent name: ');

it.each(
  [80, 60, 40].flatMap((columns) =>
    [columns - 16, columns - 15, columns - 14, columns - 13, 175, 256].map((length) => ({
      columns,
      length,
    })),
  ),
)(
  'keeps an agent name of $length characters on its own row at $columns columns and leaves every other row unchanged',
  ({ columns, length }) => {
    const rows = shownRowsFor('one two three '.repeat(20).slice(0, length), columns);
    const nameRows = rows.filter(isNameRow);

    expect(nameRows).toHaveLength(1);
    expect(nameRows[0]).toMatch(/^Agent name: "one two .*"$/u);
    expect(rows.filter((row) => !isNameRow(row))).toEqual(
      shownRowsFor('Reader', columns).filter((row) => !isNameRow(row)),
    );
  },
);
