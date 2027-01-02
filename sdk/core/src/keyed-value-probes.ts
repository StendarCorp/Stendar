import { characterRunEndLookup, codePointRunEndLookup } from './character-run-end.js';

export const REDACTED_VALUE = '[REDACTED]';
export const SEPARATOR_CHARACTER_CLASS = String.raw`[\p{Zs}\t]`;
export const QUOTE_CHARACTERS = ['"', "'", '`'] as const;
export const QUOTE_CHARACTER_SET: ReadonlySet<string> = new Set(QUOTE_CHARACTERS);
export const GROUP_BRACE_CHARACTERS = { open: ['{', '['], close: ['}', ']'] } as const;
export const GROUP_BRACE_OPENINGS: ReadonlySet<string> = new Set(GROUP_BRACE_CHARACTERS.open);
export const ANGLE_MARKERS = { open: '<', close: '>' } as const;
export const ASSIGNMENT_CHARACTERS: ReadonlySet<string> = new Set([':', '=', '\uff1a']);
const STRUCTURE_CLOSERS = [')', ']', '}'] as const;
export const STRUCTURE_CLOSE_SET: ReadonlySet<string> = new Set(STRUCTURE_CLOSERS);
export const STRUCTURE_CLOSE_CHARACTERS = STRUCTURE_CLOSERS.map((character) =>
  character === ']' ? '\\]' : character,
).join('');

const HORIZONTAL_SPACE = new RegExp(SEPARATOR_CHARACTER_CLASS, 'u');
const WHITESPACE = /\s/u;
const ASSIGNMENT_SPACING = /^[\s\p{Cf}]$/u;
const KEY_LEAD_CHARACTER = /^[_$0-9.-]$/u;
const UNQUOTED_VALUE_DELIMITERS = new Set(['&', ';', ',', '"', "'"]);

export const isHorizontalSpace = (character: string): boolean => HORIZONTAL_SPACE.test(character);
export const isWhitespace = (character: string): boolean => WHITESPACE.test(character);
export const isKeyLeadCharacter = (character: string): boolean =>
  KEY_LEAD_CHARACTER.test(character);

export const isUnquotedValueDelimiter = (character: string): boolean =>
  UNQUOTED_VALUE_DELIMITERS.has(character) || isWhitespace(character);

export const assignmentOperatorEndAt = (
  text: Pick<string, 'charAt'>,
  start: number,
  form: 'baseline' | 'nested' | 'compound',
): number | undefined => {
  const first = text.charAt(start);
  if (ASSIGNMENT_CHARACTERS.has(first)) {
    const second = text.charAt(start + 1);
    if (form === 'baseline' && (first === '\uff1a' || second === '>')) return undefined;
    return start + (first === '=' && second === '>' ? 2 : 1);
  }
  if (form !== 'compound') return undefined;
  const second = text.charAt(start + 1);
  if (first === '+' && second === '=') return start + 2;
  if ((first === '|' || first === '?') && second === first && text.charAt(start + 2) === '=')
    return start + 3;
  return undefined;
};

export const startsComment = (text: Pick<string, 'charAt'>, start: number): boolean => {
  if (text.charAt(start) !== '/' || text.charAt(start + 1) !== '/') return false;
  const following = text.charAt(start + 2);
  return following === '' || isWhitespace(following);
};

type ProbeText = Pick<string, 'length' | 'charAt' | 'slice' | 'startsWith'>;

export const keyedValueProbes = (text: ProbeText) => {
  const afterHorizontalSpace = characterRunEndLookup(text, isHorizontalSpace);
  const afterWhitespace = characterRunEndLookup(text, isWhitespace);
  const afterOperators = characterRunEndLookup(text, (character) =>
    ASSIGNMENT_CHARACTERS.has(character),
  );
  const afterEscapes = characterRunEndLookup(text, (character) => character === '\\');
  const afterKeyLead = characterRunEndLookup(text, isKeyLeadCharacter);
  const afterDollarLead = characterRunEndLookup(
    text,
    (character) => character !== '$' && isKeyLeadCharacter(character),
  );
  const afterAssignmentSpacing = codePointRunEndLookup(text, (character) =>
    ASSIGNMENT_SPACING.test(character),
  );

  const assignmentAheadAt = (start: number): boolean =>
    ASSIGNMENT_CHARACTERS.has(text.charAt(afterAssignmentSpacing(start)));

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
    return (character === ANGLE_MARKERS.open || GROUP_BRACE_OPENINGS.has(character)) &&
      (character !== '[' || !text.startsWith(REDACTED_VALUE, group))
      ? group
      : undefined;
  };

  let openings: Map<number, string> | undefined;
  const openingQuoteAt = (start: number): string => {
    const known = openings?.get(start);
    if (known !== undefined) return known;
    const end = quoteEnd(start);
    if (end === undefined) return '';
    const opening = text.slice(start, end);
    (openings ??= new Map<number, string>()).set(start, opening);
    return opening;
  };

  return {
    afterAssignmentSpacing,
    afterDollarLead,
    afterEscapes,
    afterHorizontalSpace,
    afterKeyLead,
    afterWhitespace,
    assignmentAheadAt,
    operatorTailEnd,
    continuedQuoteAt,
    followingGroupAt,
    openingQuoteAt,
    quoteEndAt: quoteEnd,
  };
};

export type KeyedValueProbes = ReturnType<typeof keyedValueProbes>;
