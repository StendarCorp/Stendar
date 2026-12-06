import { characterRunEndLookup } from './character-run-end.js';
import {
  assignmentOperatorEndAt,
  isKeyLeadCharacter,
  QUOTE_CHARACTER_SET,
  type KeyedValueProbes,
} from './keyed-value-probes.js';
import type { StructuralBoundaries } from './structural-boundaries.js';

const KEY_FIRST = /^[A-Za-z]$/u;
const KEY_CHARACTER = /^[A-Za-z0-9_.-]$/u;
const FLAG_LEAD = /^[_0-9]$/u;
const FLAG_CHARACTER = /^[A-Za-z0-9_-]$/u;
const IDENTIFIER_FIRST = /^[A-Za-z_]$/u;
const IDENTIFIER_CHARACTER = /^[A-Za-z0-9_]$/u;
const HEADER_FIRST = /^[A-Za-z]$/iu;
const HEADER_CHARACTER = /^[A-Za-z0-9_]$/iu;
const SIMPLE_HEADER = /^(?:cookie|authorization)$/iu;
const LONGEST_SIMPLE_HEADER = 'authorization'.length;
const DECIMAL = /^[0-9]$/u;

type CandidateText = Pick<string, 'length' | 'charAt' | 'slice'>;

export interface CompoundKeyCandidate {
  readonly key: string;
  readonly keyStart: number;
  readonly valueStart: number;
  readonly resumeAt: number;
  readonly holderClosed: boolean;
  readonly quotedKey: boolean;
}

export type KeyCandidateAt = (start: number) => CompoundKeyCandidate | undefined;
export type KeyCandidateStart = (from: number) => number;

const sameStart: KeyCandidateStart = (from) => from;

export const quotedKeyStarts = (
  length: number,
  boundaries: StructuralBoundaries,
): KeyCandidateStart => {
  let index = 0;
  let previousFrom = 0;
  return (from) => {
    if (from < previousFrom) index = 0;
    previousFrom = from;
    const entries = boundaries();
    for (; index < entries.size; index += 1) {
      const offset = entries.offsetAt(index);
      if (offset < from || !QUOTE_CHARACTER_SET.has(entries.characterAt(index))) continue;
      const escapeStart = entries.escapeStartAt(index);
      return escapeStart >= from ? escapeStart : offset;
    }
    return length;
  };
};

export const nextKeyCandidate = (
  length: number,
  from: number,
  at: KeyCandidateAt,
  startAtOrAfter: KeyCandidateStart = sameStart,
): CompoundKeyCandidate | null => {
  for (let start = startAtOrAfter(from); start < length; start = startAtOrAfter(start + 1)) {
    const found = at(start);
    if (found !== undefined) return found;
  }
  return null;
};

export const compoundKeyCandidates = (text: CandidateText, probes: KeyedValueProbes) => {
  const {
    afterHorizontalSpace,
    afterWhitespace,
    afterAssignmentSpacing,
    afterDollarLead,
    afterEscapes,
    afterKeyLead,
    quoteEndAt,
  } = probes;
  const afterKey = characterRunEndLookup(text, (character) => KEY_CHARACTER.test(character));
  const afterFlagLead = characterRunEndLookup(text, (character) => FLAG_LEAD.test(character));
  const afterFlag = characterRunEndLookup(text, (character) => FLAG_CHARACTER.test(character));
  const afterHeaderPart = characterRunEndLookup(text, (character) =>
    HEADER_CHARACTER.test(character),
  );
  const afterIdentifier = characterRunEndLookup(text, (character) =>
    IDENTIFIER_CHARACTER.test(character),
  );
  const afterDecimal = characterRunEndLookup(text, (character) => DECIMAL.test(character));
  const afterDoubleQuoted = characterRunEndLookup(
    text,
    (character) => character !== '"' && character !== '\r' && character !== '\n',
  );
  const afterSingleQuoted = characterRunEndLookup(
    text,
    (character) => character !== "'" && character !== '\r' && character !== '\n',
  );

  const record = (
    keyStart: number,
    nameStart: number,
    nameEnd: number,
    valueStart: number,
    resumeAt: number,
    holderClosed: boolean,
    quotedKey = false,
  ): CompoundKeyCandidate => ({
    key: text.slice(nameStart, nameEnd),
    keyStart,
    valueStart,
    resumeAt,
    holderClosed,
    quotedKey,
  });

  const startsQuote = (character: string): boolean =>
    character === '\\' || QUOTE_CHARACTER_SET.has(character);

  const inEscapeRun = (start: number): boolean =>
    text.charAt(start) === '\\' && text.charAt(start - 1) === '\\';

  const allowedBareKeyStart = (start: number, character: string): boolean => {
    if (!KEY_FIRST.test(character) && !isKeyLeadCharacter(character)) return false;
    const previous = text.charAt(start - 1);
    return (
      (!KEY_CHARACTER.test(previous) && previous !== '$') ||
      (previous === '$' && KEY_FIRST.test(text.charAt(afterDollarLead(start))))
    );
  };

  const matchedClosing = (
    openingStart: number,
    openingEnd: number,
    closingStart: number,
  ): number | undefined => {
    const end = quoteEndAt(closingStart);
    if (end === undefined || end - closingStart !== openingEnd - openingStart) return undefined;
    return text.charAt(end - 1) === text.charAt(openingEnd - 1) ? end : undefined;
  };

  const assignmentOperatorEnd = (start: number): number | undefined => {
    const bracket = afterWhitespace(start);
    const operator = afterAssignmentSpacing(text.charAt(bracket) === ']' ? bracket + 1 : start);
    return assignmentOperatorEndAt(text, operator, 'compound');
  };

  const nestedAssignmentAt: KeyCandidateAt = (start) => {
    const prefix = afterEscapes(start);
    const quoted = QUOTE_CHARACTER_SET.has(text.charAt(prefix));
    const nameStart = afterKeyLead(prefix + (quoted ? 1 : 0));
    if (!KEY_FIRST.test(text.charAt(nameStart))) return undefined;
    const nameEnd = afterKey(nameStart);
    const operator = afterAssignmentSpacing(quoteEndAt(nameEnd) ?? nameEnd);
    const end = assignmentOperatorEndAt(text, operator, 'nested');
    if (end === undefined) return undefined;
    return record(start, nameStart, nameEnd, end, end, false, quoted);
  };

  const assignmentAt: KeyCandidateAt = (start) => {
    const character = text.charAt(start);
    const quoted = startsQuote(character);
    if (quoted ? inEscapeRun(start) : !allowedBareKeyStart(start, character)) return undefined;
    const opening = quoted ? quoteEndAt(start) : undefined;
    if (quoted && opening === undefined) return undefined;
    const nameStart = afterKeyLead(opening ?? start);
    if (!KEY_FIRST.test(text.charAt(nameStart))) return undefined;
    const nameEnd = afterKey(nameStart);
    const afterName =
      opening === undefined
        ? (quoteEndAt(nameEnd) ?? nameEnd)
        : matchedClosing(start, opening, nameEnd);
    if (afterName === undefined) return undefined;
    const operatorEnd = assignmentOperatorEnd(afterName);
    if (operatorEnd === undefined) return undefined;
    return record(
      start,
      nameStart,
      nameEnd,
      afterWhitespace(operatorEnd),
      operatorEnd,
      false,
      opening !== undefined,
    );
  };

  const spacedAssignmentAt: KeyCandidateAt = (start) => {
    if (!startsQuote(text.charAt(start)) || inEscapeRun(start)) return undefined;
    const nameStart = quoteEndAt(start);
    if (nameStart === undefined || !KEY_FIRST.test(text.charAt(nameStart))) return undefined;
    let nameEnd = afterKey(nameStart);
    let spaces = 0;
    for (; spaces < 3; spaces += 1) {
      const nextStart = afterHorizontalSpace(nameEnd);
      if (nextStart === nameEnd || !KEY_CHARACTER.test(text.charAt(nextStart))) break;
      nameEnd = afterKey(nextStart);
    }
    if (spaces === 0) return undefined;
    const closing = matchedClosing(start, nameStart, nameEnd);
    const operatorEnd = closing === undefined ? undefined : assignmentOperatorEnd(closing);
    if (operatorEnd === undefined) return undefined;
    return record(
      start,
      nameStart,
      nameEnd,
      afterWhitespace(operatorEnd),
      operatorEnd,
      false,
      true,
    );
  };

  const headerAt: KeyCandidateAt = (start) => {
    if (!startsQuote(text.charAt(start)) || inEscapeRun(start)) return undefined;
    const nameStart = quoteEndAt(start);
    if (nameStart === undefined || !HEADER_FIRST.test(text.charAt(nameStart))) return undefined;
    const firstEnd = afterHeaderPart(nameStart);
    let nameEnd = firstEnd;
    while (text.charAt(nameEnd) === '-' && HEADER_CHARACTER.test(text.charAt(nameEnd + 1))) {
      nameEnd = afterHeaderPart(nameEnd + 1);
    }
    if (
      nameEnd === firstEnd &&
      (firstEnd - nameStart > LONGEST_SIMPLE_HEADER ||
        !SIMPLE_HEADER.test(text.slice(nameStart, firstEnd)))
    )
      return undefined;
    const closing = matchedClosing(start, nameStart, nameEnd);
    if (closing === undefined) return undefined;
    const comma = afterHorizontalSpace(closing);
    if (text.charAt(comma) !== ',') return undefined;
    const valueStart = afterWhitespace(comma + 1);
    if (quoteEndAt(valueStart) === undefined) return undefined;
    return record(start, nameStart, nameEnd, valueStart, valueStart, true, true);
  };

  const flagAt: KeyCandidateAt = (start) => {
    const character = text.charAt(start);
    if (character !== '-' && !FLAG_LEAD.test(character)) return undefined;
    if (FLAG_CHARACTER.test(text.charAt(start - 1))) return undefined;
    const dash = character === '-' ? start : afterFlagLead(start);
    if (text.charAt(dash) !== '-') return undefined;
    const nameStart = dash + (text.charAt(dash + 1) === '-' ? 2 : 1);
    if (!KEY_FIRST.test(text.charAt(nameStart))) return undefined;
    const nameEnd = afterFlag(nameStart);
    if (text.charAt(nameEnd) === '=')
      return record(start, nameStart, nameEnd, nameEnd + 1, nameEnd + 1, false);
    const spaced = afterHorizontalSpace(nameEnd);
    if (spaced > nameEnd) return record(start, nameStart, nameEnd, spaced, spaced, false);
    const quoteEnd = quoteEndAt(nameEnd);
    if (quoteEnd === undefined) return undefined;
    const comma = afterHorizontalSpace(quoteEnd);
    if (text.charAt(comma) !== ',') return undefined;
    let end = afterHorizontalSpace(comma + 1);
    if (text.charAt(end) === '\n') end = afterHorizontalSpace(end + 1);
    else if (text.charAt(end) === '\r' && text.charAt(end + 1) === '\n')
      end = afterHorizontalSpace(end + 2);
    return record(start, nameStart, nameEnd, end, end, true);
  };

  const pathEnds = new Map<number, number>();
  const afterIdentifierPath = (firstEnd: number): number => {
    const visited: number[] = [];
    let end = firstEnd;
    for (;;) {
      const known = pathEnds.get(end);
      if (known !== undefined) {
        end = known;
        break;
      }
      const separator = text.charAt(end);
      const next =
        separator === '.'
          ? end + 1
          : separator === ':' && text.charAt(end + 1) === ':'
            ? end + 2
            : end;
      if (next === end || !IDENTIFIER_FIRST.test(text.charAt(next))) break;
      visited.push(end);
      end = afterIdentifier(next);
    }
    for (const start of visited) pathEnds.set(start, end);
    return end;
  };

  const afterArgument = (start: number): number | undefined => {
    let position = start + (text.charAt(start) === ':' ? 1 : 0);
    const first = text.charAt(position);
    if (first === '"' || first === "'") {
      const end = (first === '"' ? afterDoubleQuoted : afterSingleQuoted)(position + 1);
      return text.charAt(end) === first ? end + 1 : undefined;
    }
    if (DECIMAL.test(first)) return afterDecimal(position);
    for (let count = 0; count < 2; count += 1) {
      const prefix = text.charAt(position);
      if (prefix !== '@' && prefix !== '$') break;
      position += 1;
    }
    if (!IDENTIFIER_FIRST.test(text.charAt(position))) return undefined;
    const end = afterIdentifierPath(afterIdentifier(position));
    const suffix = text.charAt(end);
    return suffix === '!' || suffix === '?' ? end + 1 : end;
  };

  const callAt: KeyCandidateAt = (start) => {
    if (!allowedBareKeyStart(start, text.charAt(start))) return undefined;
    const nameStart = afterKeyLead(start);
    if (!KEY_FIRST.test(text.charAt(nameStart))) return undefined;
    const nameEnd = afterKey(nameStart);
    const suffix = text.charAt(nameEnd);
    const keyEnd = nameEnd + (suffix === '!' || suffix === '?' ? 1 : 0);
    let argument = afterHorizontalSpace(keyEnd);
    if (text.charAt(argument) === '(') argument = afterWhitespace(argument + 1);
    else if (argument === keyEnd) return undefined;
    if (text.charAt(argument) === '{') argument = afterWhitespace(argument + 1);
    for (let count = 0; count < 9; count += 1) {
      const end = afterArgument(argument);
      if (end === undefined) return undefined;
      const separator = afterWhitespace(end);
      if (text.charAt(separator) === '=' && text.charAt(separator + 1) === '>') {
        return record(
          start,
          nameStart,
          nameEnd,
          afterWhitespace(separator + 2),
          start + nameEnd - nameStart,
          true,
        );
      }
      if (text.charAt(separator) !== ',') return undefined;
      argument = afterWhitespace(separator + 1);
    }
    return undefined;
  };

  return { assignmentAt, spacedAssignmentAt, headerAt, flagAt, callAt, nestedAssignmentAt };
};
