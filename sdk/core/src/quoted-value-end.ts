import { QUOTE_CHARACTER_SET } from './keyed-value-probes.js';

type QuoteText = Pick<string, 'length' | 'charAt'>;

export type QuotedValueEnd = (start: number, opening: string) => number;
export type QuotedValueEndAtWidth = (start: number, width: number, delimiter: string) => number;

const recordClosure = (byWidth: Map<number, number[]>, width: number, offset: number): void => {
  const positions = byWidth.get(width);
  if (positions === undefined) byWidth.set(width, [offset]);
  else positions.push(offset);
};

const recordMatchingWidths = (
  byWidth: Map<number, number[]>,
  closingWidth: number,
  offset: number,
): void => {
  for (let divisor = 1; divisor * divisor <= closingWidth; divisor += 1) {
    if (closingWidth % divisor !== 0) continue;
    const other = closingWidth / divisor;
    if (other % 2 === 1) recordClosure(byWidth, divisor, offset);
    if (other !== divisor && divisor % 2 === 1) recordClosure(byWidth, other, offset);
  }
};

const indexQuoteBoundaries = (text: QuoteText) => {
  const lineBreaks: number[] = [];
  const closures = new Map<string, Map<number, number[]>>();
  let escapes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === '\\') {
      escapes += 1;
      continue;
    }
    if (character === '\n' && escapes % 2 === 0) lineBreaks.push(index);
    if (QUOTE_CHARACTER_SET.has(character)) {
      let byWidth = closures.get(character);
      if (byWidth === undefined) {
        byWidth = new Map<number, number[]>();
        closures.set(character, byWidth);
      }
      recordMatchingWidths(byWidth, escapes + 1, index);
    }
    escapes = 0;
  }
  return { lineBreaks, closures };
};

export const firstPositionAtOrAfter = (
  positions: readonly number[],
  start: number,
): number | undefined => {
  let lower = 0;
  let upper = positions.length;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if ((positions[middle] ?? start) < start) lower = middle + 1;
    else upper = middle;
  }
  return positions[lower];
};

export const quotedValueEndLookups = (text: QuoteText) => {
  let boundaries: ReturnType<typeof indexQuoteBoundaries> | undefined;
  const atWidth: QuotedValueEndAtWidth = (start, width, delimiter) => {
    const { lineBreaks, closures } = (boundaries ??= indexQuoteBoundaries(text));
    const contentStart = start + width;
    const line = firstPositionAtOrAfter(lineBreaks, contentStart) ?? text.length;
    const closingPositions = closures.get(delimiter)?.get(width);
    const found = closingPositions && firstPositionAtOrAfter(closingPositions, contentStart);
    return found === undefined ? line : Math.min(line, found + 1);
  };
  const withOpening: QuotedValueEnd = (start, opening) =>
    atWidth(start, opening.length, opening.charAt(opening.length - 1));
  return { atWidth, withOpening };
};
