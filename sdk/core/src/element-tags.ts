import { ANGLE_MARKERS } from './keyed-value-probes.js';
import type { StructuralBoundaries } from './structural-boundaries.js';

type TagText = Pick<string, 'length' | 'charAt' | 'slice'>;

const ELEMENT_NAME_START = /^[A-Za-z]$/u;
const ELEMENT_NAME_BODY = /^[A-Za-z0-9_.:-]$/u;
const WHITESPACE = /^\s$/u;

export interface ElementTagStart {
  readonly name: string;
  readonly start: number;
  readonly nameEnd: number;
}

interface CompleteElementOpening extends ElementTagStart {
  readonly end: number;
}

export interface ElementTags {
  readonly openings: ReadonlyMap<string, readonly number[]>;
  readonly closings: ReadonlyMap<string, readonly number[]>;
  readonly starts: readonly ElementTagStart[];
  readonly completeOpenings: readonly CompleteElementOpening[];
}

const recordPosition = (positions: Map<string, number[]>, name: string, start: number): void => {
  const previous = positions.get(name);
  if (previous === undefined) positions.set(name, [start]);
  else previous.push(start);
};

export const scanElementTags = (text: TagText, boundaries: StructuralBoundaries): ElementTags => {
  const openings = new Map<string, number[]>();
  const closings = new Map<string, number[]>();
  const starts: ElementTagStart[] = [];
  const completeOpenings: CompleteElementOpening[] = [];

  let index = 0;
  const rows = boundaries();
  for (let row = 0; row < rows.size; row += 1) {
    if (rows.characterAt(row) !== ANGLE_MARKERS.open) continue;
    const start = rows.offsetAt(row);
    if (start < index) continue;
    index = start + 1;

    const closing = text.charAt(index) === '/';
    if (closing) index += 1;
    const nameStart = index;
    if (!ELEMENT_NAME_START.test(text.charAt(index))) continue;
    index += 1;
    while (ELEMENT_NAME_BODY.test(text.charAt(index))) index += 1;
    const nameEnd = index;

    if (closing) {
      while (WHITESPACE.test(text.charAt(index))) index += 1;
      if (text.charAt(index) === ANGLE_MARKERS.close) {
        recordPosition(closings, text.slice(nameStart, nameEnd), start);
        index += 1;
      }
      continue;
    }

    const afterName = text.charAt(index);
    const hasSpacing = WHITESPACE.test(afterName);
    if (!hasSpacing && afterName !== '/' && afterName !== ANGLE_MARKERS.close) continue;
    const name = text.slice(nameStart, nameEnd);
    const tag = { name, start, nameEnd };
    starts.push(tag);
    if (hasSpacing) {
      let angleRow = row + 1;
      for (; angleRow < rows.size; angleRow += 1) {
        const character = rows.characterAt(angleRow);
        if (character === ANGLE_MARKERS.open || character === ANGLE_MARKERS.close) break;
      }
      index = angleRow < rows.size ? rows.offsetAt(angleRow) : text.length;
      row = angleRow - 1;
    }
    if (text.charAt(index) === ANGLE_MARKERS.close && text.charAt(index - 1) !== '/') {
      recordPosition(openings, name, start);
      index += 1;
      completeOpenings.push({ ...tag, end: index });
    }
  }

  return { openings, closings, starts, completeOpenings };
};
