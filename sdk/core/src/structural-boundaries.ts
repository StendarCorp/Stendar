import {
  ANGLE_MARKERS,
  GROUP_BRACE_CHARACTERS,
  QUOTE_CHARACTERS,
  QUOTE_CHARACTER_SET,
} from './keyed-value-probes.js';
import type { SanitizerWork } from './sanitizer-work.js';

export type StructuralText = string | (Pick<string, 'charAt'> & { readonly text: string });

export interface StructuralBoundaryTable {
  readonly size: number;
  readonly retainedSlots: number;
  readonly offsetAt: (index: number) => number;
  readonly characterAt: (index: number) => string;
  readonly escapeStartAt: (index: number) => number;
  readonly window: (first: number, end: number, origin: number) => StructuralBoundaryTable;
}

export type StructuralScan = (source: StructuralText) => StructuralBoundaryTable;
export type StructuralBoundaries = () => StructuralBoundaryTable;

const BOUNDARY_ROW_WIDTH = 3;
const MARKER_CLASS = [
  ...QUOTE_CHARACTERS,
  ...GROUP_BRACE_CHARACTERS.open,
  ...GROUP_BRACE_CHARACTERS.close,
  ANGLE_MARKERS.open,
  ANGLE_MARKERS.close,
]
  .map((marker) => (marker === '[' || marker === ']' ? `\\${marker}` : marker))
  .join('');

const boundaryWindow = (
  rows: readonly number[],
  first: number,
  end: number,
  origin: number,
): StructuralBoundaryTable => ({
  size: end - first,
  retainedSlots: rows.length,
  offsetAt: (index) => (rows[(first + index) * BOUNDARY_ROW_WIDTH] ?? origin) - origin,
  characterAt: (index) => String.fromCharCode(rows[(first + index) * BOUNDARY_ROW_WIDTH + 1] ?? 0),
  escapeStartAt: (index) =>
    Math.max(0, (rows[(first + index) * BOUNDARY_ROW_WIDTH + 2] ?? origin) - origin),
  window: (startRow, endRow, startOffset) =>
    boundaryWindow(rows, first + startRow, first + endRow, origin + startOffset),
});

export const scanStructuralBoundaries: StructuralScan = (source) => {
  const text = typeof source === 'string' ? source : source.text;
  const markers = new RegExp(String.raw`[${MARKER_CLASS}\n]`, 'g');
  const rows: number[] = [];
  for (let found = markers.exec(text); found !== null; found = markers.exec(text)) {
    const [character] = found;
    const offset = found.index;
    let escapeStart = offset;
    if (character === '\n' || QUOTE_CHARACTER_SET.has(character)) {
      while (escapeStart > 0 && source.charAt(escapeStart - 1) === '\\') escapeStart -= 1;
    }
    rows.push(offset, character.charCodeAt(0), escapeStart);
  }
  return boundaryWindow(rows, 0, rows.length / BOUNDARY_ROW_WIDTH, 0);
};

export const observeStructuralReads = (
  table: StructuralBoundaryTable,
  work: SanitizerWork,
): StructuralBoundaryTable => {
  const observe =
    <Value>(read: (index: number) => Value) =>
    (index: number): Value => {
      work('structuralRowReads', 1);
      return read(index);
    };
  return {
    size: table.size,
    retainedSlots: table.retainedSlots,
    offsetAt: observe((index) => table.offsetAt(index)),
    characterAt: observe((index) => table.characterAt(index)),
    escapeStartAt: observe((index) => table.escapeStartAt(index)),
    window: (first, end, origin) => observeStructuralReads(table.window(first, end, origin), work),
  };
};

export const structuralBoundaries = (
  source: StructuralText,
  scan: StructuralScan = scanStructuralBoundaries,
): StructuralBoundaries => {
  let boundaries: StructuralBoundaryTable | undefined;
  return () => (boundaries ??= scan(source));
};

export const forwardBoundaryWindows = (boundaries: StructuralBoundaries) => {
  let cursor = 0;
  return (start: number, end: number): StructuralBoundaries => {
    const rows = boundaries();
    while (cursor < rows.size && rows.offsetAt(cursor) < start) cursor += 1;
    const first = cursor;
    while (cursor < rows.size && rows.offsetAt(cursor) < end) cursor += 1;
    const window = rows.window(first, cursor, start);
    return () => window;
  };
};
