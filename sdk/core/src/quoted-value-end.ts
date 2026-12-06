import { QUOTE_CHARACTER_SET } from './keyed-value-probes.js';

type QuoteText = Pick<string, 'length' | 'charAt'>;

export type QuotedValueEnd = (start: number, opening: string) => number;
export type QuotedValueEndAtWidth = (start: number, width: number, delimiter: string) => number;

const recordMatchingWidths = (
  byWidth: Map<number, number>,
  closingWidth: number,
  offset: number,
): void => {
  for (let divisor = 1; divisor * divisor <= closingWidth; divisor += 1) {
    if (closingWidth % divisor !== 0) continue;
    const other = closingWidth / divisor;
    if (other % 2 === 1) byWidth.set(divisor, offset);
    if (other !== divisor && divisor % 2 === 1) byWidth.set(other, offset);
  }
};

const indexQuotedEnds = (text: QuoteText): Uint32Array => {
  const ends = new Uint32Array(text.length);
  const closures = new Map<string, Map<number, number>>();
  let line = text.length;
  const recordBoundary = (character: string, offset: number, runWidth: number): void => {
    if (character === '\n' && runWidth % 2 === 1) line = offset;
    if (!QUOTE_CHARACTER_SET.has(character)) return;
    let byWidth = closures.get(character);
    if (byWidth === undefined) {
      byWidth = new Map<number, number>();
      closures.set(character, byWidth);
    }
    for (let openingWidth = 1; openingWidth <= runWidth; openingWidth += 1) {
      const close = byWidth.get(openingWidth);
      ends[offset + 1 - openingWidth] = close === undefined ? line : Math.min(line, close + 1);
    }
    recordMatchingWidths(byWidth, runWidth, offset);
  };
  let pendingOffset = text.length;
  let pendingCharacter = '';
  for (let offset = text.length - 1; offset >= 0; offset -= 1) {
    const character = text.charAt(offset);
    if (character === '\\') continue;
    recordBoundary(pendingCharacter, pendingOffset, pendingOffset - offset);
    pendingOffset = offset;
    pendingCharacter = character;
  }
  recordBoundary(pendingCharacter, pendingOffset, pendingOffset + 1);
  return ends;
};

const DELIMITER_BLOCK_WIDTH = 32;

export const quotedDelimiterLookup = (positions: readonly number[], length: number) => {
  if (positions.length === 0) return (_start: number): number | undefined => undefined;
  const positionAtBlock = new Uint32Array(Math.ceil(length / DELIMITER_BLOCK_WIDTH));
  let index = 0;
  for (let block = 0; block < positionAtBlock.length; block += 1) {
    const blockStart = block * DELIMITER_BLOCK_WIDTH;
    while ((positions[index] ?? length) < blockStart) index += 1;
    positionAtBlock[block] = index;
  }
  return (start: number): number | undefined => {
    const first = positionAtBlock[Math.floor(start / DELIMITER_BLOCK_WIDTH)];
    if (first === undefined) return undefined;
    let index = first;
    let position = positions[index];
    while (position !== undefined && position < start) {
      index += 1;
      position = positions[index];
    }
    return position;
  };
};

export const quotedValueEndLookups = (text: QuoteText) => {
  let ends: Uint32Array | undefined;
  const endAt = (openingStart: number): number => {
    const end = (ends ??= indexQuotedEnds(text))[openingStart];
    return end === undefined || end === 0 ? text.length : end;
  };
  const atWidth: QuotedValueEndAtWidth = endAt;
  const withOpening: QuotedValueEnd = endAt;
  return { atWidth, withOpening };
};
