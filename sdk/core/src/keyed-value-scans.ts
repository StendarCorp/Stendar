import {
  characterRunEndLookup,
  characterRunStartLookup,
  codePointRunEndLookup,
} from './character-run-end.js';
import {
  nextKeyCandidate,
  type CompoundKeyCandidate,
  type KeyCandidateAt,
  type KeyCandidateStart,
} from './compound-key-candidates.js';
import {
  ASSIGNMENT_CHARACTERS,
  isUnquotedValueDelimiter,
  isWhitespace,
  QUOTE_CHARACTER_SET,
  type KeyedValueProbes,
} from './keyed-value-probes.js';
import type { Span } from './span-coverage.js';
import { valueTokenClassifiers } from './value-token-classifiers.js';

const KEY_SPACING = /^[\s\p{Cf}]$/u;
const KEY_CHARACTER = /^[A-Za-z0-9_.$-]$/u;
const GROUP_OR_CALL_OPENINGS = new Set(['[', '{', '(']);
const WORD_CHARACTER = /^[\p{L}\p{M}\p{N}.-]$/u;
const NUMBER_CHARACTER = /^\p{N}$/u;
const WORD_END = /^[\s&;,"'`}\]]$/u;

interface ValueRange {
  readonly start: number;
  readonly end: number;
}

interface AssignedValueBounds {
  readonly end: number;
  readonly opening: string;
  readonly closing: string;
}

export interface UnquotedToken {
  readonly end: number;
  readonly innerKeyStart: number;
}

export interface KeyedSpan {
  readonly span: Span;
  readonly resumeAt: number;
}

export const collectKeyedSpans = (
  length: number,
  candidateAt: KeyCandidateAt,
  recover: (candidate: CompoundKeyCandidate, redactedUpTo: number) => KeyedSpan | null,
  startAtOrAfter?: KeyCandidateStart,
): readonly Span[] => {
  const spans: Span[] = [];
  let from = 0;
  let redactedUpTo = 0;
  for (
    let found = nextKeyCandidate(length, from, candidateAt, startAtOrAfter);
    found !== null;
    found = nextKeyCandidate(length, from, candidateAt, startAtOrAfter)
  ) {
    const value = recover(found, redactedUpTo);
    if (value === null) {
      from = found.resumeAt;
      continue;
    }
    spans.push(value.span);
    redactedUpTo = Math.max(redactedUpTo, value.span.end);
    from = value.resumeAt;
  }
  return spans;
};

type ValueText = Pick<string, 'length' | 'charAt' | 'slice'>;

export const keyedValueScans = (
  text: ValueText,
  { afterHorizontalSpace }: Pick<KeyedValueProbes, 'afterHorizontalSpace'>,
  sensitiveKeyEndAt: (start: number) => number,
) => {
  const quoteOrBackslash = (character: string): boolean =>
    character === '\\' || QUOTE_CHARACTER_SET.has(character);
  const beforeTail = characterRunStartLookup(
    text,
    (character) => isWhitespace(character) || quoteOrBackslash(character),
  );
  const beforeAssignment = characterRunStartLookup(text, (character) =>
    ASSIGNMENT_CHARACTERS.has(character),
  );
  const beforeKeySpacing = characterRunStartLookup(text, (character) =>
    KEY_SPACING.test(character),
  );
  const beforeQuote = characterRunStartLookup(text, quoteOrBackslash);
  const beforeKey = characterRunStartLookup(text, (character) => KEY_CHARACTER.test(character));
  const afterToken = characterRunEndLookup(
    text,
    (character) => !isUnquotedValueDelimiter(character),
  );
  const afterWord = codePointRunEndLookup(text, (character) => WORD_CHARACTER.test(character));
  const afterNumber = codePointRunEndLookup(text, (character) => NUMBER_CHARACTER.test(character));
  const tokens = valueTokenClassifiers(text, afterNumber);
  const nestedEnds = new Map<number, number>();
  const afterUnquoted = characterRunEndLookup(text, (character, index) => {
    if (isUnquotedValueDelimiter(character)) return false;
    if (!GROUP_OR_CALL_OPENINGS.has(character)) return true;
    let end = nestedEnds.get(index);
    if (end === undefined) {
      end = sensitiveKeyEndAt(index + 1);
      nestedEnds.set(index, end);
    }
    return end <= index + 1;
  });

  const unquotedBoundsAt = (start: number): UnquotedToken => {
    const end = afterUnquoted(start);
    const nestedEnd = nestedEnds.get(end);
    if (nestedEnd !== undefined && nestedEnd > end + 1 && text.charAt(end) === '(') {
      return { end: nestedEnd, innerKeyStart: end + 1 };
    }
    return { end, innerKeyStart: -1 };
  };

  const followingTokenAt = (from: number) => {
    const start = afterHorizontalSpace(from);
    if (start === from) return undefined;
    const end = afterToken(start);
    return end > start ? { start, end } : undefined;
  };

  const wordAt = (start: number): ValueRange | undefined => {
    const end = afterWord(start);
    const following = text.charAt(end);
    return end > start && (following === '' || WORD_END.test(following))
      ? { start, end }
      : undefined;
  };

  const followingWordAt = (from: number): ValueRange | undefined => {
    const spaced = afterHorizontalSpace(from);
    const comma = text.charAt(spaced) === ',';
    if (!comma && spaced === from) return undefined;
    const start = comma ? afterHorizontalSpace(spaced + 1) : spaced;
    const numberEnd = afterNumber(start);
    if (numberEnd > start) {
      const marker = text.charAt(numberEnd);
      const ordinalEnd = numberEnd + (marker === '.' || marker === ')' ? 1 : 0);
      const afterOrdinal = afterHorizontalSpace(ordinalEnd);
      if (afterOrdinal > ordinalEnd) {
        const numbered = wordAt(afterOrdinal);
        if (numbered !== undefined) return numbered;
      }
    }
    return wordAt(start);
  };

  const trailingKeyStart = (start: number, value: AssignedValueBounds): number => {
    const contentStart = start + value.opening.length;
    const end = value.end - value.closing.length;
    if (end <= contentStart) return value.end;
    const contentEnd = Math.max(contentStart, beforeTail(end));
    const last = text.charAt(contentEnd - 1);
    const arrow = last === '>' && text.charAt(contentEnd - 2) === '=';
    if (contentEnd <= contentStart || (!arrow && !ASSIGNMENT_CHARACTERS.has(last)))
      return value.end;

    const operator = contentEnd - (arrow ? 2 : 1);
    if (operator <= contentStart) return value.end;
    const assignment = Math.max(contentStart, beforeAssignment(operator));
    const spacing = Math.max(contentStart, beforeKeySpacing(assignment));
    const keyEnd = Math.max(contentStart, beforeQuote(spacing));
    const key = Math.max(contentStart, beforeKey(keyEnd));
    return key === keyEnd ? value.end : Math.max(contentStart, beforeQuote(key));
  };

  return {
    unquotedBoundsAt,
    tokens,
    followingTokenAt,
    followingWordAt,
    trailingKeyStart,
  };
};

export type KeyedValueScans = ReturnType<typeof keyedValueScans>;
