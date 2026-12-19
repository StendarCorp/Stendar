import { QUOTE_CHARACTER_SET } from './keyed-value-probes.js';
import type { StructuralBoundaries, StructuralBoundaryTable } from './structural-boundaries.js';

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

const indexQuotedEnds = (
  length: number,
  boundaries: StructuralBoundaryTable,
): ReadonlyMap<number, Uint32Array> => {
  const ends = new Map<number, Uint32Array>();
  const closingsByCharacter = new Map<string, Map<number, number>>();
  let line = length;
  for (let index = boundaries.size - 1; index >= 0; index -= 1) {
    const character = boundaries.characterAt(index);
    if (character !== '\n' && !QUOTE_CHARACTER_SET.has(character)) continue;
    const offset = boundaries.offsetAt(index);
    const runWidth = offset - boundaries.escapeStartAt(index) + 1;
    if (character === '\n') {
      if (runWidth % 2 === 1) line = offset;
      continue;
    }
    let byWidth = closingsByCharacter.get(character);
    if (byWidth === undefined) {
      byWidth = new Map<number, number>();
      closingsByCharacter.set(character, byWidth);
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
            length - blockIndex * ENDPOINT_BLOCK_WIDTH,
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

export const quotedValueEndLookups = (length: number, boundaries: StructuralBoundaries) => {
  let ends: ReadonlyMap<number, Uint32Array> | undefined;
  const endAt = (openingStart: number): number => {
    const block = (ends ??= indexQuotedEnds(length, boundaries())).get(
      Math.floor(openingStart / ENDPOINT_BLOCK_WIDTH),
    );
    const end = block?.[openingStart % ENDPOINT_BLOCK_WIDTH];
    return end === undefined || end === 0 ? length : end;
  };
  const atWidth: QuotedValueEndAtWidth = endAt;
  const withOpening: QuotedValueEnd = endAt;
  return { atWidth, withOpening };
};
