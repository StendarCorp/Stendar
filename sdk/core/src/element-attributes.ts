import { characterRunEndLookup } from './character-run-end.js';
import { ANGLE_MARKERS, type KeyedValueProbes } from './keyed-value-probes.js';
import type { QuotedValueEndAtWidth } from './quoted-value-end.js';
import type { Span } from './span-coverage.js';

type AttributeText = Pick<string, 'length' | 'charAt' | 'codePointAt' | 'slice'>;

const ATTRIBUTE_SPACING = /^[\s\p{Cf}]$/u;
const UNCLOSED_VALUE_FIRST = /^[A-Za-z0-9_+/=-]$/u;

const codePointAt = (text: AttributeText, index: number): string => {
  const point = text.codePointAt(index);
  return point === undefined ? '' : String.fromCodePoint(point);
};

const afterSpacing = (text: AttributeText, start: number): number => {
  let index = start;
  while (index < text.length) {
    const character = codePointAt(text, index);
    if (!ATTRIBUTE_SPACING.test(character)) break;
    index += character.length;
  }
  return index;
};

const endOfAttributeRun = (text: AttributeText, start: number, part: 'name' | 'value'): number => {
  let index = start;
  while (index < text.length) {
    const character = codePointAt(text, index);
    if (
      character === ANGLE_MARKERS.open ||
      character === ANGLE_MARKERS.close ||
      (part === 'name' && character === '=') ||
      (character === '/' && text.charAt(index + 1) === ANGLE_MARKERS.close) ||
      ATTRIBUTE_SPACING.test(character)
    ) {
      break;
    }
    index += character.length;
  }
  return index;
};

interface AttributePrefix {
  readonly end: number;
  readonly assignedName: string | undefined;
}

export const scanAttributePrefix = (text: AttributeText, start: number): AttributePrefix => {
  const nameStart = afterSpacing(text, start);
  const nameEnd = endOfAttributeRun(text, nameStart, 'name');
  const end = afterSpacing(text, nameEnd);
  return text.charAt(end) === '='
    ? { end: afterSpacing(text, end + 1), assignedName: text.slice(nameStart, nameEnd) }
    : { end, assignedName: undefined };
};

export const scanUnquotedAttributeEnd = (text: AttributeText, start: number): number =>
  endOfAttributeRun(text, start, 'value');

interface AttributeValue {
  readonly value: Span;
  readonly end: number;
  readonly closed: boolean;
}

export type ElementAttributeValueAt = (start: number) => AttributeValue;

export const elementAttributeValueLookup =
  (
    text: AttributeText,
    quoteEndAt: KeyedValueProbes['quoteEndAt'],
    quotedEndAt: QuotedValueEndAtWidth,
  ): ElementAttributeValueAt =>
  (start) => {
    const openingEnd = quoteEndAt(start);
    if (openingEnd === undefined) {
      const end = scanUnquotedAttributeEnd(text, start);
      return { value: { start, end }, end, closed: true };
    }
    const width = openingEnd - start;
    const delimiter = text.charAt(openingEnd - 1);
    const end = quotedEndAt(start, width, delimiter);
    const closed = end > openingEnd && text.charAt(end - 1) === delimiter;
    return { value: { start: openingEnd, end: closed ? end - width : end }, end, closed };
  };

export const unclosedElementEndLookup = (text: Pick<string, 'length' | 'charAt'>) => {
  const endAt = characterRunEndLookup(
    text,
    (character) => character !== '\n' && character !== ANGLE_MARKERS.open,
  );
  return (start: number): number =>
    UNCLOSED_VALUE_FIRST.test(text.charAt(start)) ? endAt(start) : start;
};
