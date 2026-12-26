import { characterRunEndLookup, codePointRunEndLookup } from './character-run-end.js';
import { STRUCTURE_CLOSE_SET } from './keyed-value-probes.js';

const AUTHORIZATION_SCHEMES = ['basic', 'bearer', 'digest', 'negotiate', 'token'] as const;
export const AUTHORIZATION_SCHEME_SOURCE = `(?:${AUTHORIZATION_SCHEMES.join('|')})`;
const EXACT_AUTHORIZATION_SCHEME = new RegExp(`^${AUTHORIZATION_SCHEME_SOURCE}$`, 'i');
const LONGEST_AUTHORIZATION_SCHEME = Math.max(
  ...AUTHORIZATION_SCHEMES.map((scheme) => scheme.length),
);
const LIST_MARKER_CHARACTER = /^[\p{Pd}*\u2022\u00b7#]$/u;
const LETTER_OR_MARK = /^[\p{L}\p{M}]$/u;
const PLACEHOLDER_FIRST_LETTER = /^[a-z]$/u;
const PLACEHOLDER_NAME_CHARACTER = /^[a-z-]$/u;
const HIGH_SURROGATE = /^[\ud800-\udbff]$/u;

type TokenText = Pick<string, 'length' | 'charAt' | 'slice'>;
type RunEndAt = (start: number) => number;

export const valueTokenClassifiers = (text: TokenText, afterNumber: RunEndAt) => {
  const afterNonEquals = characterRunEndLookup(text, (character) => character !== '=');
  const afterMarkers = codePointRunEndLookup(text, (character) =>
    LIST_MARKER_CHARACTER.test(character),
  );
  const afterLetters = codePointRunEndLookup(text, (character) => LETTER_OR_MARK.test(character));
  const afterClosers = characterRunEndLookup(text, (character) =>
    STRUCTURE_CLOSE_SET.has(character),
  );
  const afterPlaceholderName = characterRunEndLookup(text, (character) =>
    PLACEHOLDER_NAME_CHARACTER.test(character),
  );
  const wordEnds = new Map<number, number>();

  const hasEquals = (start: number, end: number): boolean =>
    start < end && afterNonEquals(start) < end;

  const isAuthorizationScheme = (start: number, end: number): boolean =>
    start < end &&
    end - start <= LONGEST_AUTHORIZATION_SCHEME &&
    EXACT_AUTHORIZATION_SCHEME.test(text.slice(start, end));

  const endsWithWholeCodePoint = (end: number): boolean =>
    !HIGH_SURROGATE.test(text.charAt(end - 1));

  const isBareNumber = (start: number, end: number): boolean =>
    start < end && endsWithWholeCodePoint(end) && afterNumber(start) >= end;

  const isOrdinalPunctuation = (character: string): boolean =>
    character === '.' || character === ')';

  const isListMarker = (start: number, end: number): boolean => {
    if (start >= end) return false;
    if (isOrdinalPunctuation(text.charAt(end - 1))) return isBareNumber(start, end - 1);
    return endsWithWholeCodePoint(end) && afterMarkers(start) >= end;
  };

  const hyphenatedWordEnd = (firstEnd: number): number => {
    const traversed: number[] = [];
    let end = firstEnd;
    for (;;) {
      const known = wordEnds.get(end);
      if (known !== undefined) {
        end = known;
        break;
      }
      if (text.charAt(end) !== '-') break;
      const next = afterLetters(end + 1);
      if (next === end + 1) break;
      traversed.push(end);
      end = next;
    }
    for (const offset of traversed) wordEnds.set(offset, end);
    return end;
  };

  const isFirstListedWord = (start: number, end: number): boolean => {
    if (start >= end || !endsWithWholeCodePoint(end) || text.charAt(end - 1) === '-') return false;
    const number = afterNumber(start);
    const numbered = number > start;
    if (numbered && !isOrdinalPunctuation(text.charAt(number))) return false;
    const word = numbered ? number + 1 : start;
    if (word >= end) return false;
    const firstEnd = afterLetters(word);
    return firstEnd > word && (firstEnd >= end || hyphenatedWordEnd(firstEnd) >= end);
  };

  const isStructureCloseOnly = (start: number, end: number): boolean =>
    start < end && afterClosers(start) >= end;

  const isUsagePlaceholder = (start: number, end: number): boolean =>
    end - start >= 3 &&
    text.charAt(start) === '<' &&
    PLACEHOLDER_FIRST_LETTER.test(text.charAt(start + 1)) &&
    text.charAt(end - 1) === '>' &&
    afterPlaceholderName(start + 1) === end - 1;

  return {
    hasEquals,
    isAuthorizationScheme,
    isBareNumber,
    isListMarker,
    isFirstListedWord,
    isStructureCloseOnly,
    isUsagePlaceholder,
  };
};
