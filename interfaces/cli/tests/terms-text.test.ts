import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { assertProperty } from '../../../sdk/core/tests/support/property-runs.js';
import {
  brokenRows,
  fullRow,
  lines,
  listedRows,
  literal,
  shownListLimit,
  shownRow,
  token,
  viewOf,
  windowText,
} from '../src/integration/terminal-terms.js';

const controlCharacter = fc.constantFrom(
  '\n',
  '\r',
  '\t',
  '\u0000',
  '\u0007',
  '\u001b',
  '\u001b[2J',
  '\u001b[1A',
  '\u0085',
  ' ',
  ' ',
  '‮',
  '​',
);

const wideCharacter = fc.constantFrom('全', '界', '🙂', '👍🏽', 'é', '\ud800', '\udfff');

const agentPiece = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 24 }),
  controlCharacter,
  wideCharacter,
  fc.constantFrom('"', '\\', ' ', 'Scope: ', 'Effect: allow', '...'),
);

const agentString = fc.oneof(
  fc.array(agentPiece, { maxLength: 12 }).map((pieces) => pieces.join('')),
  fc.string({ unit: 'binary', minLength: 80, maxLength: 600 }),
  fc
    .tuple(fc.constantFrom('acct_', 'con_', 'BTC-'), fc.string({ minLength: 100, maxLength: 300 }))
    .map(([prefix, rest]) => `${prefix}${rest}`),
);

const printableAscii = /^[\x20-\x7e]*$/u;

const label = literal('Account: ');

const unquoted = (shown: string): string => JSON.parse(shown) as string;

describe('consent terms text', () => {
  it('keeps every shown row to one line of printable ASCII within 80 columns', () => {
    assertProperty(
      fc.property(agentString, (value) => {
        const row = shownRow(label, value);
        expect(row).toMatch(printableAscii);
        expect(row.length).toBeLessThanOrEqual(80);
        expect(row.startsWith(label)).toBe(true);
      }),
    );
  });

  it('says a shown value was shortened whenever it does not show the value in full', () => {
    assertProperty(
      fc.property(agentString, (value) => {
        const shown = shownRow(label, value).slice(label.length);
        if (shown.includes('"..."')) return;
        expect(unquoted(shown)).toBe(value);
      }),
    );
  });

  it('shows an identifier in full, escaped, never shortened', () => {
    assertProperty(
      fc.property(agentString, (value) => {
        const row = fullRow(label, value);
        expect(row).toMatch(printableAscii);
        expect(unquoted(row.slice(label.length))).toBe(value);
      }),
    );
  });

  it('shows a token as one word of printable ASCII that reads back as the value', () => {
    assertProperty(
      fc.property(agentString, (value) => {
        const shown = token(value);
        expect(shown).toMatch(/^[\x21-\x7e]*$/u);
        expect(unquoted(`"${shown}"`)).toBe(value);
      }),
    );
  });

  it('never lets agent text add a line to the terms', () => {
    assertProperty(
      fc.property(fc.array(agentString, { minLength: 1, maxLength: 12 }), (values) => {
        const rows = values.flatMap((value) => [
          shownRow(label, value),
          fullRow(label, value),
          token(value),
        ]);
        expect(lines(rows).split('\n')).toHaveLength(rows.length);
      }),
    );
  });

  it('shows at most eight values of a long list and counts the rest', () => {
    assertProperty(
      fc.property(fc.array(agentString, { minLength: 0, maxLength: 40 }), (values) => {
        const rows = listedRows(literal('Account'), { kind: 'list', values }, (value) => value);
        const hidden = values.length - shownListLimit;
        expect(rows).toHaveLength(Math.min(values.length, shownListLimit) + (hidden > 0 ? 1 : 0));
        if (hidden > 0) expect(rows.at(-1)).toBe(`Account: ${String(hidden)} more, not shown`);
      }),
    );
  });
});

describe('consent terms wording', () => {
  it('names a window in the largest whole unit it fills', () => {
    expect([
      windowText(2 * 86_400_000),
      windowText(3 * 3_600_000),
      windowText(90 * 60_000),
      windowText(1 * 60_000),
      windowText(90_000),
      windowText(1),
    ]).toEqual([
      '2 days',
      '3 hours',
      '90 minutes',
      '1 minute',
      '90000 milliseconds',
      '1 millisecond',
    ]);
  });

  it('refuses terms text that is not printable ASCII or a line break', () => {
    expect(() => literal('caf\u00e9')).toThrow(
      new TypeError('terms text must hold only printable ASCII and line breaks'),
    );
  });

  it('shows a value in full when its quoted form fills the row exactly', () => {
    const value = 'a'.repeat(80 - label.length - 2);

    expect(shownRow(label, value)).toBe(`${label}"${value}"`);
  });

  it('keeps an empty row as one blank row when it breaks rows to the screen width', () => {
    expect(brokenRows([literal(''), literal('abcdef')], { rows: 24, columns: 4 })).toEqual([
      '',
      'abc',
      'def',
    ]);
  });
});

describe('consent terms screen size', () => {
  it('lays out for 80 columns by 24 rows when the terminal reports no usable size', () => {
    const reported = [
      [0, 0],
      [-80, -24],
      [79.5, 23.5],
      [Number.NaN, Number.NaN],
      ['80', '24'],
    ];

    expect(reported.map((size) => viewOf({ getWindowSize: () => size }))).toEqual(
      reported.map(() => ({ screen: { rows: 24, columns: 80 }, width: 80 })),
    );
  });
});
