import { QUOTE_CHARACTERS } from './keyed-value-probes.js';

type QuoteText = Pick<string, 'length' | 'charAt' | 'lastIndexOf'>;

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

const ENDPOINT_BLOCK_WIDTH = 64;

const indexQuotedEnds = (text: QuoteText): ReadonlyMap<number, Uint32Array> => {
  const ends = new Map<number, Uint32Array>();
  const boundaries = [...QUOTE_CHARACTERS, '\n'].map((character) => ({
    character,
    offset: text.lastIndexOf(character),
    byWidth: new Map<number, number>(),
  }));
  let line = text.length;
  for (let remaining = text.length; remaining > 0; remaining -= 1) {
    let latest = boundaries[0];
    for (const boundary of boundaries) {
      if (latest === undefined || boundary.offset > latest.offset) latest = boundary;
    }
    if (latest === undefined || latest.offset < 0) return ends;
    const { character, offset, byWidth } = latest;
    latest.offset = offset === 0 ? -1 : text.lastIndexOf(character, offset - 1);
    let runStart = offset;
    while (runStart > 0 && text.charAt(runStart - 1) === '\\') runStart -= 1;
    const runWidth = offset - runStart + 1;
    if (character === '\n') {
      if (runWidth % 2 === 1) line = offset;
      continue;
    }

    let blockIndex = -1;
    let block: Uint32Array | undefined;
    for (let openingWidth = 1; openingWidth <= runWidth; openingWidth += 1) {
      const start = offset + 1 - openingWidth;
      const nextBlockIndex = Math.floor(start / ENDPOINT_BLOCK_WIDTH);
      if (block === undefined || blockIndex !== nextBlockIndex) {
        blockIndex = nextBlockIndex;
        block = ends.get(blockIndex);
        if (block === undefined) {
          const blockSize = Math.min(
            ENDPOINT_BLOCK_WIDTH,
            text.length - blockIndex * ENDPOINT_BLOCK_WIDTH,
          );
          block = new Uint32Array(blockSize);
          ends.set(blockIndex, block);
        }
      }
      const close = byWidth.get(openingWidth);
      block[start % ENDPOINT_BLOCK_WIDTH] = close === undefined ? line : Math.min(line, close + 1);
    }
    recordMatchingWidths(byWidth, runWidth, offset);
  }
  return ends;
};

const DELIMITER_BLOCK_WIDTH = 32;

export const quotedDelimiterLookup = (positions: readonly number[], length: number) => {
  if (positions.length <= 1) {
    const position = positions[0];
    return (start: number): number | undefined =>
      position !== undefined && start >= 0 && start <= position ? position : undefined;
  }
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
  let ends: ReadonlyMap<number, Uint32Array> | undefined;
  const endAt = (openingStart: number): number => {
    const block = (ends ??= indexQuotedEnds(text)).get(
      Math.floor(openingStart / ENDPOINT_BLOCK_WIDTH),
    );
    const end = block?.[openingStart % ENDPOINT_BLOCK_WIDTH];
    return end === undefined || end === 0 ? text.length : end;
  };
  const atWidth: QuotedValueEndAtWidth = endAt;
  const withOpening: QuotedValueEnd = endAt;
  return { atWidth, withOpening };
};
