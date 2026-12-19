import { characterRunEndLookup } from './character-run-end.js';

type LineText = Pick<string, 'length' | 'charAt'>;

export type LineEndLookup = (start: number) => number;

export const isLineBreak = (character: string): boolean => character === '\r' || character === '\n';

export const lineEndLookup = (text: LineText): LineEndLookup =>
  characterRunEndLookup(text, (character) => !isLineBreak(character));
