import {
  decisionMaterialRowInFull,
  escapedTermsText,
  expiryTermsText,
  quotedTermsText,
  type DecisionMaterialRow,
} from '@stendar/control/contracts/decision-material';

const dayMilliseconds = 86_400_000;

const terminalColumns = 80;
const shortenedMarkupLength = '""...""'.length;

const escapedWithin = (
  characters: readonly string[],
  width: number,
  joined: (shown: string, escaped: string) => string,
): string => {
  let shown = '';
  for (const character of characters) {
    const next = joined(shown, escapedTermsText(character));
    if (next.length > width) return shown;
    shown = next;
  }
  return shown;
};

declare const termsTextBrand: unique symbol;

export type TermsText = string & { readonly [termsTextBrand]: true };

type Literal<T extends string> = T extends string
  ? string extends T
    ? never
    : Record<never, never> extends Record<T, true>
      ? never
      : T
  : never;

const terminalSafeText = /^[\x20-\x7e\n]*$/u;

const isTermsText = (text: string): text is TermsText => terminalSafeText.test(text);

const termsText = (text: string): TermsText => {
  if (!isTermsText(text)) {
    throw new TypeError('terms text must hold only printable ASCII and line breaks');
  }
  return text;
};

export const literal = <const T extends string>(text: Literal<T>): TermsText => termsText(text);

export const joined = (...parts: readonly TermsText[]): TermsText => termsText(parts.join(''));

export const joinedWith = <const T extends string>(
  parts: readonly TermsText[],
  separator: Literal<T>,
): TermsText => termsText(parts.join(separator));

export const numeral = (value: number): TermsText =>
  Number.isFinite(value) ? termsText(String(value)) : escaped(String(value));

export const escaped = (value: string): TermsText => termsText(escapedTermsText(value));

export const token = (value: string): TermsText =>
  termsText(escapedTermsText(value).replaceAll(' ', '\\u0020'));

export const lines = (rows: readonly TermsText[]): TermsText => joinedWith(rows, '\n');

export const inFull = (value: string): TermsText => termsText(quotedTermsText(value));

export const rowValueInFull = (row: DecisionMaterialRow): TermsText =>
  termsText(decisionMaterialRowInFull(row).value);

const quotedWithin = (value: string, width: number): string => {
  const shown = quotedTermsText(value);
  if (shown.length <= width) return shown;
  const side = Math.floor((width - shortenedMarkupLength) / 2);
  const characters = Array.from(value);
  const start = escapedWithin(characters, side, (shown, escaped) => `${shown}${escaped}`);
  const end = escapedWithin(
    [...characters].reverse(),
    side,
    (shown, escaped) => `${escaped}${shown}`,
  );
  return `"${start}"..."${end}"`;
};

export interface TerminalScreen {
  readonly rows: number;
  readonly columns: number;
}

const standardScreen: TerminalScreen = { rows: 24, columns: terminalColumns };

export const isTerminalOutput = (output: object): boolean =>
  'isTTY' in output && output.isTTY === true;

const reportedCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

interface ReportedSize {
  readonly rows?: unknown;
  readonly columns?: unknown;
}

const windowSize = (output: object): ReportedSize | undefined => {
  if (!('getWindowSize' in output) || typeof output.getWindowSize !== 'function') return undefined;
  try {
    const size: unknown = Reflect.apply(output.getWindowSize, output, []);
    return Array.isArray(size) ? { columns: size[0], rows: size[1] } : undefined;
  } catch {
    return undefined;
  }
};

const reportedSize = (output: object): ReportedSize => windowSize(output) ?? output;

export const screenOf = (output: object): TerminalScreen => {
  const reported = reportedSize(output);
  return {
    rows: Math.min(reportedCount(reported.rows) ?? standardScreen.rows, standardScreen.rows),
    columns: Math.min(
      reportedCount(reported.columns) ?? standardScreen.columns,
      standardScreen.columns,
    ),
  };
};

const rowsOnScreen = (row: string, screen: TerminalScreen): number =>
  Math.floor(row.length / screen.columns) + 1;

const rowsTaken = (rows: readonly string[], screen: TerminalScreen): number =>
  rows.reduce((used, row) => used + rowsOnScreen(row, screen), 0);

const fitsOnScreen = (rows: readonly string[], screen: TerminalScreen): boolean =>
  rowsTaken(rows, screen) <= screen.rows;

export const screenBelow = (
  shownBelow: readonly TermsText[],
  screen: TerminalScreen,
): TerminalScreen => ({
  rows: Math.max(
    screen.rows -
      shownBelow.reduce((used, text) => used + rowsTaken(text.split('\n'), screen) + 1, 0),
    0,
  ),
  columns: screen.columns,
});

export const shownRow = (
  label: TermsText,
  value: string,
  suffix: TermsText = literal(''),
): TermsText =>
  termsText(
    `${label}${quotedWithin(value, terminalColumns - label.length - suffix.length)}${suffix}`,
  );

export const fullRow = (label: TermsText, value: string): TermsText => joined(label, inFull(value));

const rowWidthOn = (screen: TerminalScreen): number => Math.max(screen.columns - 1, 1);

export const shownRowOn = (screen: TerminalScreen, label: TermsText, value: string): TermsText =>
  termsText(`${label}${quotedWithin(value, rowWidthOn(screen) - label.length)}`);

const readableOnScreen = (text: string, screen: TerminalScreen): boolean => {
  const rows = text.split('\n');
  return (
    rows.slice(0, -1).every((row) => row.length <= rowWidthOn(screen)) && fitsOnScreen(rows, screen)
  );
};

export interface TerminalView {
  readonly screen: TerminalScreen;
  readonly width: number;
}

export const viewOf = (output: object): TerminalView => {
  const reported = reportedSize(output);
  const width = reportedCount(reported.columns) ?? standardScreen.columns;
  return {
    screen: {
      rows: reportedCount(reported.rows) ?? standardScreen.rows,
      columns: Math.min(width, standardScreen.columns),
    },
    width,
  };
};

export const readableAfterResize = ({
  text,
  written,
  now,
}: {
  readonly text: string;
  readonly written: TerminalView;
  readonly now: TerminalView;
}): boolean =>
  now.width >= written.width
    ? fitsOnScreen(text.split('\n'), { rows: now.screen.rows, columns: written.screen.columns })
    : readableOnScreen(text, { rows: now.screen.rows, columns: now.width });

export const fitsLaidOut = (rows: readonly string[], screen: TerminalScreen): boolean => {
  const laidOut = { screen, width: screen.columns };
  return readableAfterResize({ text: rows.join('\n'), written: laidOut, now: laidOut });
};

export const brokenRows = (
  rows: readonly TermsText[],
  screen: TerminalScreen,
): readonly TermsText[] => {
  const width = rowWidthOn(screen);
  return rows.flatMap((row) =>
    row.length === 0
      ? [row]
      : Array.from({ length: Math.ceil(row.length / width) }, (_, index) =>
          termsText(row.slice(index * width, (index + 1) * width)),
        ),
  );
};

export const counted = <const T extends string>(count: number, unit: Literal<T>): TermsText =>
  joined(numeral(count), literal(' '), termsText(unit), count === 1 ? literal('') : literal('s'));

export const windowText = (milliseconds: number): TermsText => {
  if (milliseconds % dayMilliseconds === 0) return counted(milliseconds / dayMilliseconds, 'day');
  if (milliseconds % 3_600_000 === 0) return counted(milliseconds / 3_600_000, 'hour');
  if (milliseconds % 60_000 === 0) return counted(milliseconds / 60_000, 'minute');
  return counted(milliseconds, 'millisecond');
};

export type Filter<T> =
  | { readonly kind: 'any' }
  | { readonly kind: 'list'; readonly values: readonly T[] };

export const filterText = <T>(filter: Filter<T>, show: (value: T) => TermsText): TermsText =>
  filter.kind === 'any' ? literal('any') : joinedWith(filter.values.map(show), ', ');

export const endText = (expiresAt: string): TermsText => termsText(expiryTermsText(expiresAt));

export const shownListLimit = 8;

export const isShortened = <T>(filter: Filter<T>): boolean =>
  filter.kind === 'list' && filter.values.length > shownListLimit;

export const listedRows = <T>(
  label: TermsText,
  filter: Filter<T>,
  shownValue: (value: T) => string,
  suffix: (value: T) => TermsText = () => literal(''),
): readonly TermsText[] => {
  if (filter.kind === 'any') return [];
  const hidden = filter.values.length - shownListLimit;
  return [
    ...filter.values
      .slice(0, shownListLimit)
      .map((value) => shownRow(joined(label, literal(': ')), shownValue(value), suffix(value))),
    ...(hidden > 0
      ? [joined(label, literal(': '), numeral(hidden), literal(' more, not shown'))]
      : []),
  ];
};
