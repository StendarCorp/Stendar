import { characterRunEndLookup } from './character-run-end.js';

export const REDACTED_VALUE = '[REDACTED]';
export const SEPARATOR_CHARACTER_CLASS = String.raw`[\p{Zs}\t]`;
export const QUOTE_CHARACTERS = ['"', "'", '`'] as const;
export const QUOTE_CHARACTER_SET: ReadonlySet<string> = new Set(QUOTE_CHARACTERS);
export const ASSIGNMENT_CHARACTERS: ReadonlySet<string> = new Set([':', '=', '\uff1a']);

const HORIZONTAL_SPACE = new RegExp(SEPARATOR_CHARACTER_CLASS, 'u');
const WHITESPACE = /\s/u;

type ProbeText = Pick<string, 'length' | 'charAt' | 'slice' | 'startsWith'>;

export const keyedValueProbes = (text: ProbeText) => {
  const afterHorizontalSpace = characterRunEndLookup(text, (character) =>
    HORIZONTAL_SPACE.test(character),
  );
  const afterWhitespace = characterRunEndLookup(text, (character) => WHITESPACE.test(character));
  const afterOperators = characterRunEndLookup(text, (character) =>
    ASSIGNMENT_CHARACTERS.has(character),
  );
  const afterEscapes = characterRunEndLookup(text, (character) => character === '\\');

  const quoteEnd = (start: number): number | undefined => {
    const endOfEscapes = afterEscapes(start);
    return QUOTE_CHARACTER_SET.has(text.charAt(endOfEscapes)) ? endOfEscapes + 1 : undefined;
  };

  const operatorTailEnd = (start: number): number => {
    const previous = text.charAt(start - 1);
    const first = text.charAt(start);
    const followsColon = previous === ':' || previous === '\uff1a';
    const continuesAssignment = previous === '=' && (first === ':' || first === '\uff1a');
    if (!(followsColon && ASSIGNMENT_CHARACTERS.has(first)) && !continuesAssignment) return start;

    const end = afterOperators(start);
    const whitespaceEnd = afterWhitespace(end);
    if (whitespaceEnd > end && whitespaceEnd < text.length) return whitespaceEnd;
    return quoteEnd(end) === undefined ? start : end;
  };

  const continuedQuoteAt = (start: number): number | undefined => {
    const plus = afterHorizontalSpace(start);
    if (text.charAt(plus) !== '+') return undefined;
    let quote = afterHorizontalSpace(plus + 1);
    const line = text.charAt(quote);
    if (line === '\r' && text.charAt(quote + 1) === '\n') quote = afterHorizontalSpace(quote + 2);
    else if (line === '\n') quote = afterHorizontalSpace(quote + 1);
    return quoteEnd(quote) === undefined ? undefined : quote;
  };

  const followingGroupAt = (start: number): number | undefined => {
    const group = afterHorizontalSpace(start);
    const character = text.charAt(group);
    return character === '{' ||
      character === '<' ||
      (character === '[' && !text.startsWith(REDACTED_VALUE, group))
      ? group
      : undefined;
  };

  const openingQuoteAt = (start: number): string => {
    const end = quoteEnd(start);
    return end === undefined ? '' : text.slice(start, end);
  };

  return {
    afterHorizontalSpace,
    operatorTailEnd,
    continuedQuoteAt,
    followingGroupAt,
    openingQuoteAt,
  };
};

export type KeyedValueProbes = ReturnType<typeof keyedValueProbes>;
